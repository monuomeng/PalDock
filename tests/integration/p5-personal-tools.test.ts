/**
 * P5 第一片：个人空间那一轮协调助手的待办工具（todo_add / todo_update / todo_list）。
 * 重点是「等你确认」改完成、「要你验收」改成不要：只认你本人直接说的一句话唤醒的那一轮，
 * 且到这次调用为止只调过待办工具、执行器没用过自己的工具。判不了就不改，转成问你。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoordinatorService, ensurePersonalSpace, McpGateway, PlanService, RunSupervisor, TaskGraphScheduler, TaskService, TodoService } from '@paldock/application';
import type { MainSessionRecord, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeEvent, ToolActivityKind, TodoRecord } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

/** 执行器：开始后把这一轮交给测试（call 调 PalDock 工具，use 报一次执行器自己的工具，reply 结束这一轮）。 */
interface FakeRun {
  request: RunStartRequest;
  call(tool: string, args?: unknown): unknown;
  use(kind: ToolActivityKind): Promise<void>;
  reply(text: string): void;
}
class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  readonly runs: FakeRun[] = [];
  constructor(private readonly gateway: () => McpGateway) {}
  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const started = new Promise<void>((done) =>
      setImmediate(() => {
        onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
        onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
        done();
      }),
    );
    this.runs.push({
      request,
      call: (tool, args = {}) => {
        const gateway = this.gateway();
        return gateway.call(gateway.authenticate(request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!, tool, args);
      },
      use: (kind) => started.then(() => onEvent({ type: 'tool_activity', phase: 'start', kind })),
      reply: (text) => void started.then(() => onEvent({ type: 'completed', finalMessage: text })),
    });
    return { cancel: async () => {}, respondApproval: () => {}, dispose: async () => {} };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

let root = '';
let store: Store;
let runtime: FakeRuntime;
let gateway: McpGateway;
let supervisor: RunSupervisor;
let coordinator: CoordinatorService;
let tasks: TaskService;
let booted = false;
const logs: string[] = [];

async function boot() {
  root = mkdtempSync(join(tmpdir(), 'paldock-p5tools-'));
  const dataRoot = join(root, 'data');
  mkdirSync(dataRoot);
  store = await openStore(dataRoot);
  ensurePersonalSpace(store, dataRoot);
  let scheduler!: TaskGraphScheduler;
  let plans!: PlanService;
  let todos!: TodoService;
  const publish = (batch: PersistentEvent[]) => {
    scheduler.onEvents(batch);
    coordinator.onEvents(batch);
    todos.onEvents(batch);
  };
  const log = (message: string) => logs.push(message);
  gateway = new McpGateway({
    store,
    publish,
    plans: () => plans,
    coordinator: () => coordinator,
    todos: () => todos,
    onlyPaldockTools: (runId) => supervisor.onlyPaldockTools(runId),
  });
  runtime = new FakeRuntime(() => gateway);
  supervisor = new RunSupervisor({
    store,
    runtimes: { claude: runtime },
    mcp: { gateway, server: (token) => ({ name: 'paldock', command: 'node', args: [], env: { PALDOCK_MCP_TOKEN: token } }) },
    dataRoot,
    publish,
    publishEphemeral: () => {},
    log,
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  plans = new PlanService({ store, scheduler, publish });
  coordinator = new CoordinatorService({ store, supervisor, publish, log });
  tasks = new TaskService({ store, supervisor, scheduler, dataRoot, publish });
  todos = new TodoService({ store, publish, log, delivery: () => undefined, toConversation: () => true });
  coordinator.start();
  booted = true;
}

afterEach(async () => {
  if (booted) {
    booted = false;
    coordinator.stop();
    await supervisor.stop();
    store.close();
  }
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  root = '';
  logs.length = 0;
});

async function until<T>(read: () => T, ok: (value: T) => boolean, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}（日志 ${logs.join(' / ')}）`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const personalSession = () => {
  const space = store.tasks.listWorkspaces().find((w) => w.kind === 'personal')!;
  return { space, session: (coordinator.sessions(space.id) as MainSessionRecord[])[0]! };
};

/** 个人空间里一条要你验收的待办；waiting 为真时已到「等你确认」。 */
function todoOf(workspaceId: string, waiting: boolean): TodoRecord {
  const created = store.todos.create({ workspaceId, title: '报销单', source: 'desk' }, null).record;
  return waiting ? store.todos.update(created.id, created.version, { status: 'waiting_confirm' }).record : created;
}

/** 等第 n 轮协调助手开始（从 0 数）。 */
const roundOf = (n: number) => until(() => runtime.runs[n], (r) => r !== undefined, `第 ${n + 1} 轮开始`);

const confirmAudit = () => store.db.all<{ target: string }>(`SELECT target FROM audit_log WHERE action = 'todo.confirmed_by_user_round'`);
const deniedOf = (tool: string) => store.db.all<{ result: string }>(`SELECT result FROM audit_log WHERE action = ? ORDER BY id`, `mcp.${tool}`).map((r) => r.result);

describe('个人空间的待办工具', () => {
  it('只在个人空间那一轮列出来；项目里的协调助手看不到，调了也拒绝', async () => {
    await boot();
    const { session } = personalSession();
    coordinator.send(session.sessionId, '我还有什么没做', 'say-1');
    const run = await roundOf(0);
    const caller = gateway.authenticate(run.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
    const names = gateway.list(caller).map((t) => t.name);
    expect(names.slice(-3)).toEqual(['todo_add', 'todo_update', 'todo_list']);
    const added = run.call('todo_add', { title: '交房租', plannedOn: '2026-12-20', importance: 3 }) as { id: string };
    expect(store.todos.get(added.id)).toMatchObject({ title: '交房租', plannedOn: '2026-12-20', importance: 3, source: 'assistant' });
    expect(run.call('todo_list')).toMatchObject({ todos: [{ id: added.id, title: '交房租' }] });
    run.reply('好');

    const workspace = store.tasks.ensureWorkspace('R', join(root, 'r'));
    const project = coordinator.newSession(workspace.id);
    coordinator.send(project.sessionId, '记个事', 'say-2');
    const other = await roundOf(1);
    const projectCaller = gateway.authenticate(other.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
    expect(gateway.list(projectCaller).map((t) => t.name)).not.toContain('todo_add');
    expect(() => other.call('todo_add', { title: 'x' })).toThrow('todo_add 只在个人空间的对话里能用');
    expect(deniedOf('todo_add')).toEqual(['ok', 'denied:personal_only']);
    other.reply('好');
  });

  it('你在桌面直接说、这一轮只调过待办工具：等你确认的改完成，记审计', async () => {
    await boot();
    const { space, session } = personalSession();
    const todo = todoOf(space.id, true);
    coordinator.send(session.sessionId, '报销单我看过了，可以了', 'say-1');
    const run = await roundOf(0);
    run.call('todo_list');
    expect(run.call('todo_update', { id: todo.id, version: todo.version, status: 'done' })).toMatchObject({ applied: true });
    expect(store.todos.get(todo.id)?.status).toBe('done');
    expect(confirmAudit()).toEqual([{ target: todo.id }]);
    run.reply('好');
  });

  it('这一轮执行器用过自己的工具（读文件、读网页都算）：不改，转成问你', async () => {
    await boot();
    const { space, session } = personalSession();
    const todo = todoOf(space.id, true);
    coordinator.send(session.sessionId, '报销单可以了', 'say-1');
    const run = await roundOf(0);
    await run.use('read');
    await until(() => supervisor.onlyPaldockTools(run.request.runId), (only) => !only, '监管器记下用过别的工具');
    expect(run.call('todo_update', { id: todo.id, version: todo.version, status: 'done' })).toEqual({
      applied: false,
      ask: '要把「报销单」标成完成吗？（这件要你本人确认，问他一句，等他答）',
    });
    expect(store.todos.get(todo.id)?.status).toBe('waiting_confirm');
    expect(confirmAudit()).toEqual([]);
    run.reply('好');
  });

  it('这一轮先调过待办以外的 PalDock 工具（会读到任务输出）：不改', async () => {
    await boot();
    const { space, session } = personalSession();
    const todo = todoOf(space.id, true);
    coordinator.send(session.sessionId, '报销单可以了', 'say-1');
    const run = await roundOf(0);
    run.call('get_status', {});
    expect(run.call('todo_update', { id: todo.id, version: todo.version, status: 'done' })).toMatchObject({ applied: false });
    expect(store.todos.get(todo.id)?.status).toBe('waiting_confirm');
    run.reply('好');
  });

  it('任务事件唤醒的那一轮：等你确认的不改完成、要你验收的不改成不要、要你验收的也不能直接改完成；别的字段照改', async () => {
    await boot();
    const { space, session } = personalSession();
    const waiting = todoOf(space.id, true);
    const fresh = todoOf(space.id, false);
    store.coordinator.addWake({ sessionId: session.sessionId, trigger: 'task_event', dedupeKey: 'evt:1:task:x', summary: '任务事件：报销单的任务做完了' });
    coordinator.poke(session.sessionId);
    const run = await roundOf(0);
    expect(run.call('todo_update', { id: waiting.id, version: waiting.version, status: 'done' })).toMatchObject({ applied: false });
    expect(run.call('todo_update', { id: fresh.id, version: fresh.version, needsConfirm: false })).toMatchObject({ applied: false });
    expect(run.call('todo_update', { id: fresh.id, version: fresh.version, status: 'done' })).toMatchObject({ applied: false });
    expect(run.call('todo_update', { id: fresh.id, version: fresh.version, nextStep: '等财务回邮件' })).toMatchObject({ applied: true });
    expect(store.todos.get(waiting.id)).toMatchObject({ status: 'waiting_confirm', needsConfirm: true });
    expect(store.todos.get(fresh.id)).toMatchObject({ status: 'todo', needsConfirm: true, nextStep: '等财务回邮件' });
    run.reply('好');
  });

  it('外部 MCP 客户端转来的话、群里的话不算你本人直接说', async () => {
    await boot();
    const { space, session } = personalSession();
    const todo = todoOf(space.id, true);
    coordinator.send(session.sessionId, '报销单可以了', 'say-1', '某个客户端');
    const fromClient = await roundOf(0);
    expect(fromClient.call('todo_update', { id: todo.id, version: todo.version, status: 'done' })).toMatchObject({ applied: false });
    fromClient.reply('好');
    await until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, '第一轮结束');

    const conversation = store.channels.upsertConversation({ provider: 'feishu', account: 'app', tenant: '', chatId: 'g1', threadKey: '', kind: 'group' }, null, '家里群');
    store.channels.setMainSession(conversation.id, session.sessionId);
    coordinator.receiveExternal(session.sessionId, '报销单可以了', 'feishu', 'ev-1');
    const fromGroup = await roundOf(1);
    expect(fromGroup.call('todo_update', { id: todo.id, version: todo.version, status: 'done' })).toMatchObject({ applied: false });
    fromGroup.reply('好');
  });

  it('飞书单聊里你说的算', async () => {
    await boot();
    const { space, session } = personalSession();
    const todo = todoOf(space.id, true);
    const dm = store.channels.upsertConversation({ provider: 'feishu', account: 'app', tenant: '', chatId: 'u1', threadKey: '', kind: 'dm' }, null, '单聊');
    store.channels.setMainSession(dm.id, session.sessionId);
    coordinator.receiveExternal(session.sessionId, '报销单可以了', 'feishu', 'ev-2');
    const fromDm = await roundOf(0);
    expect(fromDm.call('todo_update', { id: todo.id, version: todo.version, status: 'done' })).toMatchObject({ applied: true });
    fromDm.reply('好');
  });
});
