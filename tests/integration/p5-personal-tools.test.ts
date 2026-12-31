/**
 * P5 第一片：个人空间那一轮协调助手的待办工具（todo_add / todo_update / todo_list）。
 * 重点是「等你确认」改完成、「要你验收」改成不要：只认你本人直接说的一句话唤醒的那一轮，
 * 且到这次调用为止只调过待办工具、执行器没用过自己的工具。判不了就不改，转成问你。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelNotifier, CoordinatorService, DeliveryService, ensurePersonalSpace, McpGateway, PlanService, PreferenceService, RunSupervisor, TaskGraphScheduler, TaskService, TodoService } from '@paldock/application';
import { mcpToolsFor, type MainSessionRecord, type PersistentEvent, RunStartRequest, type RuntimeAdapter, type RuntimeEvent, type ToolActivityKind, type TodoRecord } from '@paldock/contracts';
import { localMinute, P2_DEFAULTS, parseLocalMinute, SECRET_RECEIPT, recordedDay } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
let preferences: PreferenceService;
let notifier: ChannelNotifier;
let delivery: DeliveryService;
/** 真的渠道转发发出去的卡片（哪些消息转到外部聊天，监督审 f35801d E1）。 */
const forwarded: { kind: string; to: string; card: string }[] = [];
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
    preferences.onEvents(batch);
    notifier.onEvents(batch);
  };
  const log = (message: string) => logs.push(message);
  gateway = new McpGateway({
    store,
    publish,
    plans: () => plans,
    coordinator: () => coordinator,
    todos: () => todos,
    preferences: () => preferences,
    delivery: () => delivery,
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
  preferences = new PreferenceService({ store, publish });
  delivery = new DeliveryService({ store, publish, publishEphemeral: () => {}, log, presence: () => ({ uiRunning: true, locked: false, idle: false }), sessionOfTask: () => undefined, toPhone: () => false });
  // 宿主先认「记住…」（P5-04）；待办的宿主先认这里不接（这个文件测的是待办工具）
  coordinator = new CoordinatorService({ store, supervisor, publish, log, intercept: (...args) => preferences.intercept(...args) });
  tasks = new TaskService({ store, supervisor, scheduler, dataRoot, publish });
  todos = new TodoService({ store, publish, log, delivery: () => undefined, toConversation: () => true });
  notifier = new ChannelNotifier({ store, publish: () => {}, send: (c, card) => forwarded.push({ kind: c.kind, to: c.id, card: JSON.stringify(card) }), presence: () => ({ uiRunning: true, locked: false, idle: false }), attached: () => true, now: () => new Date(), limits: P2_DEFAULTS });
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
  forwarded.length = 0;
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

const lastSystem = (sessionId: string) => store.db.get<{ body: string }>(`SELECT body FROM messages WHERE session_id = ? AND role = 'system' ORDER BY id DESC LIMIT 1`, sessionId)?.body;
/** 本机时间写法：从现在起 hours 小时后（整分）。 */
const later = (hours: number) => localMinute(new Date(Date.now() + hours * 3_600_000));
const confirmAudit = () => store.db.all<{ target: string }>(`SELECT target FROM audit_log WHERE action = 'todo.confirmed_by_user_round'`);
const deniedOf = (tool: string) => store.db.all<{ result: string }>(`SELECT result FROM audit_log WHERE action = ? ORDER BY id`, `mcp.${tool}`).map((r) => r.result);

describe('个人空间的待办工具', () => {
  it('个人空间那一轮列出来；项目主对话那一轮的只管那个项目（见 p62-assistant-tools），个人的一条都没有', async () => {
    await boot();
    const { session } = personalSession();
    coordinator.send(session.sessionId, '我还有什么没做', 'say-1');
    const run = await roundOf(0);
    const caller = gateway.authenticate(run.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
    const names = gateway.list(caller).map((t) => t.name);
    // 偏好工具（P5-04）、固定安静时段的工具跟在待办工具后面
    expect(names.slice(-7)).toEqual(['todo_add', 'todo_update', 'todo_list', 'pref_save', 'pref_list', 'pref_update', 'quiet_hours']);
    const added = run.call('todo_add', { title: '交房租', plannedOn: '2026-12-20', importance: 3 }) as { id: string };
    expect(store.todos.get(added.id)).toMatchObject({ title: '交房租', plannedOn: '2026-12-20', importance: 3, source: 'assistant' });
    expect(run.call('todo_list')).toMatchObject({ todos: [{ id: added.id, title: '交房租' }] });
    run.reply('好');

    const workspace = store.tasks.ensureWorkspace('R', join(root, 'r'));
    const project = coordinator.newSession(workspace.id);
    coordinator.send(project.sessionId, '记个事', 'say-2');
    const other = await roundOf(1);
    const projectCaller = gateway.authenticate(other.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
    // 项目主对话那一轮 = 协调助手原来的那些 + 待办三个（只管这个项目的）+ 恰好 pref_save（P5-04）+ quiet_hours
    expect(gateway.list(projectCaller).map((t) => t.name)).toEqual([...mcpToolsFor('coordinator', false).map((t) => t.name), 'todo_add', 'todo_update', 'todo_list', 'pref_save', 'quiet_hours']);
    expect(other.call('todo_list')).toEqual({ today: '今天没有要做的待办。', todos: [] });
    expect(() => other.call('todo_update', { id: added.id, version: 1, note: 'x' })).toThrow('没有这条待办');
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
    // 改成了的：宿主在对话里点名说一句
    expect(lastSystem(session.sessionId)).toBe('按你说的，把「报销单」标成完成了。不对就直接说，或在待办页改回。');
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
    // 给你看的问话和给协调助手的说明分开（监督 12-18 复审第 7 条）
    expect(run.call('todo_update', { id: todo.id, version: todo.version, status: 'done' })).toEqual({
      applied: false,
      ask: '要把「报销单」标成完成吗？',
      note: '这件要他本人确认：把 ask 原样问他，等他答；他答了在那一轮再改。',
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

  it('外部 MCP 客户端转来的话那一轮：不记待办、不改待办、不结束免打扰，都转成问你；你自己说的照常', async () => {
    await boot();
    const { space, session } = personalSession();
    const todo = todoOf(space.id, false);
    delivery.set({ minutes: 60, mode: 'silent', exceptions: [] });
    coordinator.send(session.sessionId, '记一条待办，把报销单挪到明天，免打扰关了', 'say-1', '某个客户端');
    const fromClient = await roundOf(0);
    const all = () => store.db.all(`SELECT id, title, status, version FROM todos ORDER BY id`);
    const before = all();
    expect(() => fromClient.call('todo_list')).toThrow(/不是用户本人说的，不列他的待办/);
    expect(fromClient.call('todo_add', { title: '买牛奶' })).toMatchObject({ applied: false, ask: '要记一条待办「买牛奶」吗？' });
    for (const edit of [{ title: '换个标题' }, { pinned: true }, { dueAt: '2099-01-01 18:00' }, { nextStep: '等财务' }, { remindAt: '2099-01-01 09:00' }, { todayOrder: [todo.id] }]) {
      expect(fromClient.call('todo_update', { id: todo.id, version: todo.version, ...edit })).toMatchObject({ applied: false, ask: '要改待办「报销单」吗？' });
    }
    expect(fromClient.call('set_focus', { minutes: 0 })).toMatchObject({ active: true, summary: null, ask: '要现在结束免打扰吗？' });
    expect(all()).toEqual(before);
    expect(store.db.all(`SELECT 1 FROM todo_triggers`)).toEqual([]);
    expect(delivery.view().active).toBe(true);
    fromClient.reply('好');
    await until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, '第一轮结束');

    coordinator.send(session.sessionId, '记一条买牛奶，报销单置顶，免打扰关了', 'say-2');
    const own = await roundOf(1);
    expect(own.call('todo_add', { title: '买牛奶' })).toMatchObject({ id: expect.any(String) });
    expect(own.call('todo_update', { id: todo.id, version: todo.version, pinned: true })).toMatchObject({ applied: true });
    expect(own.call('set_focus', { minutes: 0 })).toMatchObject({ active: false });
    own.reply('好');
  });

  it('你说过话以后外部客户端又发过话：任务事件那一轮不列待办、不记、不改、不结束免打扰；你再说话以后恢复', async () => {
    await boot();
    const { space, session } = personalSession();
    const todo = todoOf(space.id, false);
    delivery.set({ minutes: 60, mode: 'silent', exceptions: [] });
    let n = 0;
    const next = async (open: () => void) => {
      const count = runtime.runs.length;
      open();
      return roundOf(count);
    };
    const event = () => next(() => {
      // 任务事件的轮次之间有最短间隔，这里不等
      store.db.run(`UPDATE wakes SET started_at = '2020-01-01T00:00:00.000Z' WHERE trigger = 'task_event'`);
      store.coordinator.addWake({ sessionId: session.sessionId, trigger: 'task_event', dedupeKey: `evt:tick-${++n}`, summary: '到点了' });
      coordinator.poke(session.sessionId);
    });
    const end = async (run: FakeRun) => {
      run.reply('好');
      await until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, '这一轮结束');
    };
    await end(await next(() => coordinator.send(session.sessionId, '在吗', 'say-1')));
    const before = await event();
    expect(before.call('todo_list')).toMatchObject({ todos: [expect.objectContaining({ id: todo.id })] });
    await end(before);

    await end(await next(() => coordinator.send(session.sessionId, '把免打扰关了', 'say-2', '某个客户端')));
    const after = await event();
    expect(() => after.call('todo_list')).toThrow(/不列他的待办/);
    expect(after.call('todo_add', { title: '买牛奶' })).toMatchObject({ applied: false, ask: '要记一条待办「买牛奶」吗？' });
    expect(after.call('todo_update', { id: todo.id, version: todo.version, title: '换个标题' })).toMatchObject({ applied: false });
    expect(after.call('set_focus', { minutes: 0 })).toMatchObject({ active: true, ask: '要现在结束免打扰吗？' });
    expect(delivery.view().active).toBe(true);
    await end(after);

    await end(await next(() => coordinator.send(session.sessionId, '好的', 'say-3')));
    const again = await event();
    expect(again.call('todo_add', { title: '买牛奶' })).toMatchObject({ id: expect.any(String) });
    await end(again);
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

  it('5 个人空间那一轮带「现在」（本机时间）；项目里不带。工具的时刻写本机时间，过去的提醒不收，结果带宿主写的回执', async () => {
    await boot();
    const { session } = personalSession();
    coordinator.send(session.sessionId, '明天提醒我交房租', 'say-1');
    const run = await roundOf(0);
    expect(run.request.prompt).toMatch(/^现在：\d{4}-\d{2}-\d{2}（周.）\d{2}:\d{2}，本机时间\n/);
    expect(() => run.call('todo_add', { title: '交房租', remindAt: '2026-12-18T09:00:00+08:00' })).toThrow('时刻写成本机时间 YYYY-MM-DD HH:MM，不带时区');
    expect(() => run.call('todo_add', { title: '交房租', remindAt: later(-1) })).toThrow(/^提醒时间 .* 已经过了，现在是 .*本机时间$/);
    expect(() => run.call('todo_add', { title: '交房租', remindAt: '2027-02-30 09:00' })).toThrow('没有这个时刻：2027-02-30 09:00');
    const at = later(24);
    const added = run.call('todo_add', { title: '交房租', remindAt: at }) as { id: string; receipt: string };
    expect(store.todos.triggersOf(added.id)[0]!.nextFireAt).toBe(parseLocalMinute(at)!.toISOString());
    expect(added.receipt).toMatch(/^记下了：交房租，(?:\d+ 年 )?\d+ 月 \d+ 日（周.）\d{2}:\d{2} 提醒你（记在个人待办）。不对就直接说。$/);
    expect((run.call('todo_list') as { todos: { nextRemind: string }[] }).todos[0]!.nextRemind).toBe(at);
    run.reply('好');

    const workspace = store.tasks.ensureWorkspace('R', join(root, 'r'));
    const project = coordinator.newSession(workspace.id);
    coordinator.send(project.sessionId, '看看进度', 'say-2');
    const other = await roundOf(1);
    expect(other.request.prompt).not.toContain('现在：');
    other.reply('好');
  });

  it('7 取消和完成一样只认本人那一轮（不看要不要验收）；任务事件那一轮不改，问话分三种', async () => {
    await boot();
    const { space, session } = personalSession();
    const plain = store.todos.create({ workspaceId: space.id, title: '买牛奶', source: 'desk', needsConfirm: false }, null).record;
    const fresh = todoOf(space.id, false);
    store.coordinator.addWake({ sessionId: session.sessionId, trigger: 'task_event', dedupeKey: 'evt:9:task:x', summary: '任务事件：网页上说牛奶不用买了' });
    coordinator.poke(session.sessionId);
    const run = await roundOf(0);
    expect(run.call('todo_update', { id: plain.id, version: plain.version, status: 'cancelled' })).toMatchObject({ applied: false, ask: '要取消「买牛奶」吗？' });
    expect(run.call('todo_update', { id: plain.id, version: plain.version, status: 'done' })).toMatchObject({ applied: false, ask: '要把「买牛奶」标成完成吗？' });
    expect(run.call('todo_update', { id: fresh.id, version: fresh.version, needsConfirm: false })).toMatchObject({ applied: false, ask: '「报销单」以后做成了就算完成、不用你验收了，对吗？' });
    expect(store.todos.get(plain.id)!.status).toBe('todo');
    run.reply('好');
  });

  it('9 todo_add 收周期提醒（领域层校验）；todo_update 置顶、取消置顶；工具延期记下原来的计划日', async () => {
    await boot();
    const { session } = personalSession();
    coordinator.send(session.sessionId, '每周四晚上八点提醒我倒垃圾', 'say-1');
    const run = await roundOf(0);
    const weekly = run.call('todo_add', { title: '倒垃圾', repeat: { every: 'week', at: '20:00', weekday: 4 } }) as { id: string; receipt: string };
    expect(store.todos.triggersOf(weekly.id)[0]).toMatchObject({ kind: 'recurring', rule: { every: 'week', at: '20:00', weekday: 4 } });
    expect(weekly.receipt).toBe('记下了：倒垃圾，每周四 20:00 提醒你（记在个人待办）。不对就直接说。');
    expect(() => run.call('todo_add', { title: 'x', repeat: { every: 'week', at: '20:00' } })).toThrow('repeat 不对：只有每周的要写 weekday（1 周一 … 7 周日）');
    expect(() => run.call('todo_add', { title: 'x', repeat: { every: 'day', at: '20:00' }, remindAt: later(2) })).toThrow('remindAt 和 repeat 只给一个');
    const pinned = run.call('todo_update', { id: weekly.id, version: 1, pinned: true }) as { version: number; receipt: string };
    expect(store.todos.get(weekly.id)!.pinnedRank).toBe(1);
    expect(pinned.receipt).toMatch(/^改好了：「倒垃圾」，待办，置顶，下次 .* 提醒。$/);
    const unpinned = run.call('todo_update', { id: weekly.id, version: pinned.version, pinned: false }) as { version: number };
    expect(store.todos.get(weekly.id)!.pinnedRank).toBeNull();
    run.call('todo_update', { id: weekly.id, version: unpinned.version, plannedOn: '2027-01-07' });
    run.call('todo_update', { id: weekly.id, version: unpinned.version + 1, status: 'postponed', plannedOn: '2027-01-14' });
    expect(store.todos.get(weekly.id)).toMatchObject({ status: 'postponed', plannedOn: '2027-01-14', postponedFrom: '2027-01-07' });
    run.reply('好');
  });
});

describe('监督 12-18 复审 3d3b85e', () => {
  it('A 工具把带周期提醒的改完成：不改，问是今天这次还是以后都不用；E 了结后的回执只写到状态', async () => {
    await boot();
    const { session } = personalSession();
    coordinator.send(session.sessionId, '吃药那个不用再提醒了', 'say-1');
    const run = await roundOf(0);
    const pills = run.call('todo_add', { title: '吃药', repeat: { every: 'day', at: '08:00' } }) as { id: string; version: number };
    expect(run.call('todo_update', { id: pills.id, version: pills.version, status: 'done' })).toEqual({
      applied: false,
      ask: '「吃药」是每天 08:00 的周期提醒。是今天这次做完了，还是以后都不用提醒了？',
      note: '把 ask 原样问他。今天这次做完了就不用改；以后都不用提醒了用 stopRemind（同样要他这一轮亲口说）。',
    });
    expect(store.todos.get(pills.id)!.status).toBe('todo');
    const cancelled = run.call('todo_update', { id: pills.id, version: pills.version, status: 'cancelled' }) as { applied: boolean; receipt: string };
    expect(cancelled).toMatchObject({ applied: true, receipt: '改好了：「吃药」，取消。' });
    expect(store.todos.triggersOf(pills.id)[0]!.nextFireAt).toBeNull();
    run.reply('好');
  });
});

describe('偏好（P5-04）：宿主先认和 pref_* 工具', () => {
  const prefs = () => store.preferences.all();
  const systemOf = (sessionId: string) => store.db.all<{ body: string }>(`SELECT body FROM messages WHERE session_id = ? AND role = 'system' ORDER BY id`, sessionId).map((m) => m.body);

  it('「记住…」宿主直接存、回执，不叫醒协调助手；「所有项目也用」把刚记的私事改成所有地方都用', async () => {
    await boot();
    const { session } = personalSession();
    coordinator.send(session.sessionId, '记住，我喜欢安静', 'say-1');
    await until(() => prefs().length, (n) => n === 1, '存下偏好');
    expect(prefs()[0]).toMatchObject({ scope: 'long', kind: 'personal', text: '我喜欢安静', status: 'active', source: 'own_words', channel: 'desk', sourceQuote: '记住，我喜欢安静' });
    expect(lastSystem(session.sessionId)).toBe('记住了：我喜欢安静（长期，只在个人空间用）。要所有项目也照做，说「所有项目也用」。偏好页能改、暂停或删。');
    coordinator.send(session.sessionId, '所有项目也用', 'say-2');
    await until(() => prefs().length, (n) => n === 2, '顶掉');
    expect(prefs().map((p) => [p.kind, p.status])).toEqual([['style', 'active'], ['personal', 'superseded']]);
    // 改种类是新的一条顶掉旧的，原话、渠道、原消息跟着新的走（监督 12-18 B7）
    const [now, before] = prefs();
    expect(before!.supersededBy).toBe(now!.id);
    expect(now).toMatchObject({ source: 'own_words', channel: 'desk', sourceQuote: '记住，我喜欢安静', sourceMessageId: before!.sourceMessageId });
    expect(lastSystem(session.sessionId)).toBe('好，「我喜欢安静」所有项目也照做了（长期）。偏好页能改、暂停或删。');
    // 再说一次不认（回执已经不是最后一条），交给协调助手
    coordinator.send(session.sessionId, '所有项目也用', 'say-3');
    const run = await roundOf(0);
    run.reply('好');
    expect(runtime.runs).toHaveLength(1);
  });

  it('通知规则存的时候才「同主题一条」：时段重叠的新的顶掉旧的、回执点名，不重叠的都留；新的 hold 顶掉旧的（监督 12-18 A3）', async () => {
    await boot();
    const { session } = personalSession();
    const say = async (text: string, n: number) => {
      coordinator.send(session.sessionId, text, `say-${n}`);
      await until(() => systemOf(session.sessionId).length, (k) => k === n, `第 ${n} 条回执`);
      return systemOf(session.sessionId).at(-1)!;
    };
    await say('以后上午别打扰', 1);
    expect(await say('以后中午别打扰', 2)).not.toContain('不再算');
    const third = await say('以后工作日上午完全静音', 3);
    expect(third).toMatch(/原来的「以后上午别打扰」不再算了，以这条为准。$/);
    expect(prefs().map((p) => [p.text, p.status])).toEqual([
      ['以后工作日上午完全静音', 'active'],
      ['以后中午别打扰', 'active'],
      ['以后上午别打扰', 'superseded'],
    ]);
    await say('今天别催我', 4);
    expect(await say('这两天别催我', 5)).toMatch(/原来的「今天别催我」不再算了，以这条为准。$/);
    expect(prefs().filter((p) => p.topic === 'notify.hold').map((p) => p.status)).toEqual(['active', 'superseded']);
    expect(runtime.runs).toHaveLength(0);
  });

  it('「今天别催我」的回执按已经存着的通知时段写告诉你的时刻；没有时段照旧 09:00（监督审 3d2bb9b M1）', async () => {
    await boot();
    const { session } = personalSession();
    const say = async (text: string, n: number) => {
      coordinator.send(session.sessionId, text, `say-${n}`);
      await until(() => systemOf(session.sessionId).length, (k) => k === n, `第 ${n} 条回执`);
      return systemOf(session.sessionId).at(-1)!;
    };
    expect(await say('今天别催我', 1)).toContain('明天 09:00 把今天压住的一起告诉你');
    await say('以后上午别打扰', 2);
    // 一样的那句会回「已经记着了」，换「这两天」：到期那天 09:00 上午那条在管，写 12:00
    expect(await say('这两天别催我', 3)).toMatch(/日（周.）12:00（09:00 时「以后上午别打扰」还在管）把这几天压住的一起告诉你/);
    expect(runtime.runs).toHaveLength(0);
  });

  it('pref_save：本人这一轮、明确说法、原话逐字对上、没用过自己的工具 → 生效，回执宿主发', async () => {
    await boot();
    const { session } = personalSession();
    coordinator.send(session.sessionId, '以后汇报都先给结论吧', 'say-1');
    const run = await roundOf(0);
    expect(run.call('pref_save', { text: '汇报都先给结论', quote: '汇报都先给结论', kind: 'style' })).toMatchObject({ saved: 'active', note: '已生效，回执 PalDock 发了，不用再复述' });
    expect(prefs()[0]).toMatchObject({ scope: 'long', kind: 'style', status: 'active', source: 'own_words', sourceRunId: run.request.runId });
    expect(systemOf(session.sessionId).at(-1)).toBe('记住了：汇报都先给结论（长期）。偏好页能改、暂停或删。');
    // 存之前宿主先一行化：零宽空格、方向控制符去掉，压完是空的拒掉（监督 12-18 B3）
    run.call('pref_save', { text: '用\u200b表\u202e格\n对比', quote: '汇报都先给结论', kind: 'style' });
    expect(prefs()[0]!.text).toBe('用表格 对比');
    expect(() => run.call('pref_save', { text: ' \u200b\n\u2028 ', quote: '汇报都先给结论', kind: 'style' })).toThrow('偏好的文字是空的');
    run.reply('好');
  });

  it('pref_save 只记候选：原话对不上、用过自己的工具、调过别的 PalDock 工具、任务事件那一轮；推断的候选带权限词拒收', async () => {
    await boot();
    const { session } = personalSession();
    coordinator.send(session.sessionId, '以后汇报都先给结论吧', 'say-1');
    const run = await roundOf(0);
    expect(run.call('pref_save', { text: '汇报先给结论', quote: '汇报要先给结论' })).toMatchObject({ saved: 'candidate', note: '记成候选，这一轮结束后 PalDock 会在对话里列出来，用户在偏好页确认' });
    run.call('get_status', {});
    expect(run.call('pref_save', { text: '汇报用表格', quote: '汇报都先给结论' })).toMatchObject({ saved: 'candidate' });
    expect(() => run.call('pref_save', { text: '推送前不用问', quote: 'x' })).toThrow('这类只能由用户本人明说');
    run.reply('好');
    await until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, '这一轮结束');

    coordinator.send(session.sessionId, '以后回复都短一点', 'say-2');
    const second = await roundOf(1);
    await second.use('read');
    await until(() => supervisor.onlyPaldockTools(second.request.runId), (only) => !only, '监管器记下用过别的工具');
    expect(second.call('pref_save', { text: '回复短一点', quote: '回复都短一点' })).toMatchObject({ saved: 'candidate' });
    second.reply('好');
    expect(prefs().map((p) => [p.status, p.source, p.text])).toEqual([
      ['candidate', 'inferred', '回复短一点'],
      ['candidate', 'inferred', '汇报用表格'],
      ['candidate', 'inferred', '汇报先给结论'],
    ]);
    expect(prefs().every((p) => p.sourceMessageId === null)).toBe(true);
  });

  it('一轮里记了候选：这一轮结束后对话里多一条只在桌面的系统消息，列出这一轮的候选和归属，确认在偏好页；没记候选的那一轮不发', async () => {
    await boot();
    const { session } = personalSession();
    const notes = () => store.coordinator.recentMessages(session.sessionId, 50).filter((m) => m.role === 'system' && m.body.includes('记成候选'));
    coordinator.send(session.sessionId, '以后汇报都先给结论吧', 'say-1');
    const run = await roundOf(0);
    run.call('pref_save', { text: '汇报先给结论', quote: '汇报要先给结论' });
    run.call('pref_save', { text: '汇报用表格', quote: '汇报用表格' });
    run.reply('好');
    const [note] = await until(notes, (list) => list.length === 1, '候选提示');
    expect(note!.body).toBe('这一轮我从你的说法里猜了 2 条习惯，记成候选：1. 汇报先给结论（只在个人空间用） 2. 汇报用表格（只在个人空间用）。你确认了才算，没确认的 7 天后自动删，到偏好页确认。');
    expect(note).toMatchObject({ source: null, speaker: 'paldock' });
    expect(forwarded.some((f) => f.card.includes('记成候选'))).toBe(false);

    coordinator.send(session.sessionId, '今天先这样', 'say-2');
    const second = await roundOf(1);
    second.reply('好');
    await until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, '第二轮结束');
    expect(notes()).toHaveLength(1);
  });

  it('set_focus(0)：手动的结束；通知规则的时段只有用户这一轮亲口说了才这次先关掉，否则照管并告诉助手（监督审 55ed1ba K6）', async () => {
    await boot();
    const { session } = personalSession();
    const hm = (ms: number) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
    const rule = store.preferences.create({ scope: 'long', kind: 'notify', status: 'active', source: 'own_words', topic: 'notify.quiet', rule: { v: 1, from: hm(Date.now() - 3_600_000), to: hm(Date.now() + 3_600_000), days: 'every', tier: 'quiet' }, text: '这两小时按安静工作处理' }).record;
    expect(delivery.view().active).toBe(true);
    // 读过任务状态那一轮：不算亲口说的
    coordinator.send(session.sessionId, '先看看任务，再把免打扰关了', 'say-1');
    const run = await roundOf(0);
    run.call('get_status', {});
    expect(run.call('set_focus', { minutes: 0 })).toMatchObject({ active: true, rules: delivery.view().rules, summary: null, next: expect.stringMatching(/^没有手动的免打扰；.*还在管。要这次先关掉/) });
    expect(store.preferences.get(rule.id)!.skipUntil).toBeNull();
    run.reply('好');
    await until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, '这一轮结束');
    coordinator.send(session.sessionId, '把免打扰关了', 'say-2');
    const second = await roundOf(1);
    expect(second.call('set_focus', { minutes: 0 })).toMatchObject({ active: false });
    expect(store.preferences.get(rule.id)!.skipUntil).not.toBeNull();
    expect(delivery.view().active).toBe(false);
    second.reply('好');
  });

  it('项目主对话：只有 pref_save（缺省记这个项目），pref_list 拒绝；私事记长期', async () => {
    await boot();
    const workspace = store.tasks.ensureWorkspace('R', join(root, 'r'));
    const project = coordinator.newSession(workspace.id);
    coordinator.send(project.sessionId, '以后提交说明都写中文', 'say-1');
    const run = await roundOf(0);
    expect(run.call('pref_save', { text: '提交说明都写中文', quote: '提交说明都写中文', kind: 'project_rule' })).toMatchObject({ saved: 'active' });
    expect(prefs()[0]).toMatchObject({ scope: 'project', workspaceId: workspace.id, kind: 'project_rule' });
    expect(() => run.call('pref_list')).toThrow('pref_list 只在和你的对话里能用');
    expect(deniedOf('pref_list')).toEqual(['denied:preference_only']);
    run.reply('好');
  });

  it('pref_list：合起来超过 1500 字、这一轮没列给助手的标出来（监督 12-18 B5）', async () => {
    await boot();
    const { session } = personalSession();
    for (let i = 0; i < 12; i++) store.preferences.create({ scope: 'long', kind: 'style', text: `${i}`.padEnd(300, '长'), status: 'active', source: 'settings' });
    coordinator.send(session.sessionId, '我的偏好有哪些', 'say-1');
    const run = await roundOf(0);
    const listed = (run.call('pref_list') as { preferences: { text: string; notSent?: string }[] }).preferences;
    const unsent = listed.filter((p) => p.notSent);
    expect(unsent).toHaveLength(8);
    expect(unsent[0]!.notSent).toBe('偏好合起来超过 1500 字，这条没发给助手');
    // 没发的正是注入那一层末尾说「另有 8 条」的那几条
    expect(run.request.prompt).toContain('另有 8 条长期偏好没列出');
    for (const p of unsent) expect(run.request.prompt).not.toContain(p.text);
    run.reply('好');
  });

  it('成批删：没回的候选 7 天后删、清除全部；都发删除事件、审计只记条数（监督 12-18 B8）', async () => {
    await boot();
    const sent: PersistentEvent[] = [];
    // 候选的建立时间是库的真实时钟：起点跟着今天走（写死 12-18 的话过了几天就到不了「7 天以前」，12-20 起这条就红了）
    let now = new Date();
    const service = new PreferenceService({ store, publish: (batch) => sent.push(...batch), now: () => now });
    store.preferences.create({ scope: 'long', kind: 'style', text: '喜欢表格', status: 'candidate', source: 'inferred', sourceRunId: 'run_1' });
    store.preferences.create({ scope: 'long', kind: 'style', text: '汇报简短', status: 'active', source: 'settings' });
    expect(service.pruneCandidates()).toBe(0);
    expect(sent).toEqual([]);
    now = new Date(now.getTime() + 8 * 86_400_000);
    expect(service.pruneCandidates()).toBe(1);
    expect(service.clearAll()).toBe(1);
    expect(sent.map((e) => [e.type, (e.payload as { removed: boolean; status: string }).status])).toEqual([
      ['preference.changed', 'candidate'],
      ['preference.changed', 'active'],
    ]);
    const audit = store.db.all<{ action: string; target: string; result: string }>(`SELECT action, target, result FROM audit_log WHERE action IN ('pref.prune', 'pref.clear') ORDER BY id`);
    expect(audit).toEqual([
      { action: 'pref.prune', target: 'preferences', result: 'count:1' },
      { action: 'pref.clear', target: 'preferences', result: 'count:1' },
    ]);
    expect(JSON.stringify(audit)).not.toContain('表格');
  });

  it('pref_update（个人空间）：本人那一轮才改；改字是新的一条顶掉旧的', async () => {
    await boot();
    const { session } = personalSession();
    const old = store.preferences.create({ scope: 'long', kind: 'style', text: '汇报简短', status: 'active', source: 'settings' }).record;
    coordinator.send(session.sessionId, '把汇报那条改成汇报先给结论', 'say-1');
    const run = await roundOf(0);
    expect(run.call('pref_list')).toMatchObject({ preferences: [{ id: old.id, version: 1, scope: '长期', status: 'active', text: '汇报简短' }] });
    expect(run.call('pref_update', { id: old.id, version: 1, action: 'edit', text: '汇报先给结论' })).toEqual({ applied: true, note: '回执 PalDock 发了，不用再复述' });
    expect(prefs().map((p) => [p.text, p.status])).toEqual([['汇报先给结论', 'active'], ['汇报简短', 'superseded']]);
    expect(lastSystem(session.sessionId)).toBe('改好了：「汇报先给结论」（原来是「汇报简短」）。偏好页能改、暂停或删。');
    run.reply('好');
  });
});

describe('偏好：监督审 f35801d 的 E1–E10', () => {
  const prefs = () => store.preferences.all();
  const groupOf = (sessionId: string) => {
    const group = store.channels.upsertConversation({ provider: 'feishu', account: 'app', tenant: '', chatId: 'g1', threadKey: '', kind: 'group' }, null, '项目群');
    store.channels.setConversation(group.id, group.version, { groupAllowed: true, defaultWorkspaceId: null });
    store.channels.setMainSession(group.id, sessionId);
    return group;
  };

  it('E1 对话接着群：桌面上说的「记住…」回执只留桌面，群收不到；接着单聊的照旧转到单聊', async () => {
    await boot();
    const workspace = store.tasks.ensureWorkspace('R', join(root, 'r'));
    const project = coordinator.newSession(workspace.id);
    groupOf(project.sessionId);
    coordinator.send(project.sessionId, '记住，我去医院复诊的事别在项目里提', 'say-1');
    await until(() => prefs().length, (n) => n === 1, '宿主记下');
    expect(lastSystem(project.sessionId)).toContain('去医院复诊');
    expect(store.db.get(`SELECT source, speaker FROM messages WHERE session_id = ? AND role = 'system' ORDER BY id DESC LIMIT 1`, project.sessionId)).toEqual({ source: null, speaker: 'paldock' });
    expect(forwarded.filter((f) => f.kind === 'group')).toEqual([]);

    const { session } = personalSession();
    const ref = { provider: 'telegram' as const, account: 'bot', tenant: '', chatId: 'c1', threadKey: '', kind: 'dm' as const };
    const account = store.channels.upsertAccount(ref, 'u1', '我');
    if (account.status !== 'active') store.channels.setAccountStatus(account.id, account.version, 'active');
    const dm = store.channels.upsertConversation(ref, account.id, '我');
    store.channels.setMainSession(dm.id, session.sessionId);
    coordinator.send(session.sessionId, '记住，汇报写短一点', 'say-2');
    await until(() => forwarded.length, (n) => n === 1, '单聊收到回执');
    expect(forwarded[0]).toMatchObject({ kind: 'dm', to: dm.id });
    expect(forwarded[0]!.card).toContain('汇报写短一点');
    expect(runtime.runs).toHaveLength(0);
  });

  it('E3 这个对话里有开着的审批问题：「记住…」「以后都…」不截走，交协调助手', async () => {
    await boot();
    const { session } = personalSession();
    const item = { ref: 'appr_x', kind: 'approval' as const, version: 1, decision: 'allow' as const, label: '推送到远端', target: 'origin', highImpact: true, sensitive: false };
    store.questions.create({ sessionId: session.sessionId, runId: null, messageId: null, author: 'coordinator', text: '开发助手要推送，建议同意', items: [item], delivery: 'desktop' });
    // 宿主先认是在存下这句话的同一步里判的：发完就能看结果
    coordinator.send(session.sessionId, '记住，这类命令以后直接放行', 'say-1');
    coordinator.send(session.sessionId, '以后都用中文回复', 'say-2');
    expect(prefs()).toEqual([]);
    expect(lastSystem(session.sessionId)).toBeUndefined();
    const run = await roundOf(0);
    run.reply('好');
  });

  it('E5 带密码、密钥的：宿主不记、回固定的一句、不叫醒协调助手；pref_save 也拒', async () => {
    await boot();
    const workspace = store.tasks.ensureWorkspace('R', join(root, 'r'));
    const project = coordinator.newSession(workspace.id);
    coordinator.send(project.sessionId, '记住，测试库的密码是 Abc12345', 'say-1');
    await until(() => lastSystem(project.sessionId), (b) => b !== undefined, '宿主回执');
    expect(lastSystem(project.sessionId)).toBe(SECRET_RECEIPT);
    expect(prefs()).toEqual([]);
    coordinator.send(project.sessionId, '以后部署都用 API Key 那套', 'say-2');
    const run = await roundOf(0);
    expect(() => run.call('pref_save', { text: '部署时 API key 是 sk-test-000', quote: '以后部署都用 API Key 那套' })).toThrow(SECRET_RECEIPT);
    expect(() => run.call('pref_save', { text: '部署 token 是 ghp_abc12345', quote: '以后部署都用 API Key 那套' })).toThrow(SECRET_RECEIPT);
    run.reply('好');
    expect(prefs()).toEqual([]);
  });

  it('E6、E10 pref_save：不能顶掉通知规则；文字是别打扰、静音这类的拒掉并告诉助手怎么说', async () => {
    await boot();
    const { session } = personalSession();
    coordinator.send(session.sessionId, '以后上午别打扰', 'say-0');
    await until(() => prefs().length, (n) => n === 1, '宿主记下通知规则');
    const rule = prefs()[0]!;
    coordinator.send(session.sessionId, '以后汇报都先给结论吧', 'say-1');
    const run = await roundOf(0);
    expect(() => run.call('pref_save', { text: '汇报都先给结论', quote: '汇报都先给结论', replaces: rule.id })).toThrow('通知规则不能用 pref_save 顶掉');
    expect(() => run.call('pref_save', { text: '下午两点到四点别打扰', quote: '汇报都先给结论' })).toThrow('通知这类（别打扰、静音、先别催）由 PalDock 自己管');
    run.reply('好');
    expect(store.preferences.get(rule.id)!.status).toBe('active');
    expect(prefs()).toHaveLength(1);
  });

  it('E7 pref_update：四个动作都核对版本、宿主发回执点名；通知规则不能改字；已替换、已过期的不能改', async () => {
    await boot();
    const { session } = personalSession();
    const make = (text: string, extra: object = {}) => store.preferences.create({ scope: 'long', kind: 'style', text, status: 'active', source: 'settings', ...extra }).record;
    const report = make('汇报简短');
    const name = make('别叫我老板');
    const expired = make('今天回复短一点', { validUntil: new Date(Date.now() - 1000).toISOString() });
    coordinator.send(session.sessionId, '以后上午别打扰', 'say-0');
    await until(() => prefs().length, (n) => n === 4, '宿主记下通知规则');
    const rule = prefs().find((p) => p.topic)!;
    coordinator.send(session.sessionId, '把老板那条删了，汇报先给结论', 'say-1');
    const run = await roundOf(0);
    expect(() => run.call('pref_update', { id: name.id, version: 99, action: 'delete' })).toThrow('这条偏好刚被改过');
    expect(store.preferences.get(name.id)).toBeDefined();
    expect(() => run.call('pref_update', { id: rule.id, version: rule.version, action: 'edit', text: '以后下午别打扰' })).toThrow('通知规则不用 pref_update 改字');
    expect(() => run.call('pref_update', { id: expired.id, version: expired.version, action: 'edit', text: '回复短一点' })).toThrow('已替换、已过期的不能改');
    expect(run.call('pref_update', { id: report.id, version: report.version, action: 'pause' })).toEqual({ applied: true, note: '回执 PalDock 发了，不用再复述' });
    expect(lastSystem(session.sessionId)).toBe('暂停了：「汇报简短」。在偏好页或说一声能恢复。');
    const paused = store.preferences.get(report.id)!;
    run.call('pref_update', { id: report.id, version: paused.version, action: 'resume' });
    expect(lastSystem(session.sessionId)).toBe('恢复了：「汇报简短」。');
    run.call('pref_update', { id: report.id, version: store.preferences.get(report.id)!.version, action: 'edit', text: '汇报先给结论' });
    expect(() => run.call('pref_update', { id: report.id, version: store.preferences.get(report.id)!.version, action: 'edit', text: '汇报写短' })).toThrow('已替换、已过期的不能改');
    run.call('pref_update', { id: name.id, version: name.version, action: 'delete' });
    expect(lastSystem(session.sessionId)).toBe(`删了 1 条偏好（${recordedDay(new Date().toISOString())}说话风格）。删了找不回来，要的话再说一遍。`);
    expect(store.preferences.get(name.id)).toBeUndefined();
    run.reply('好');
    expect(prefs().filter((p) => p.topic && p.status === 'active')).toHaveLength(1);
  });

  it('E8、E9 pref_save：原话不足 4 个字只记候选；一轮最多 5 条候选；一样的不另记', async () => {
    await boot();
    const { session } = personalSession();
    coordinator.send(session.sessionId, '以后汇报都先给结论吧', 'say-1');
    const run = await roundOf(0);
    expect(run.call('pref_save', { text: '每次回复都附上完整的命令输出', quote: '以' })).toMatchObject({ saved: 'candidate' });
    expect(run.call('pref_save', { text: '称呼用户为老板', quote: ' 吧 ' })).toMatchObject({ saved: 'candidate' });
    const first = run.call('pref_save', { text: '喜欢表格', quote: '表格' }) as { id: string };
    expect(run.call('pref_save', { text: '喜欢表格', quote: '还是表格' })).toEqual({ saved: 'candidate', id: first.id, note: '已经有一条一样的，没有另记' });
    run.call('pref_save', { text: '喜欢列表', quote: 'x' });
    run.call('pref_save', { text: '喜欢短句', quote: 'x' });
    expect(() => run.call('pref_save', { text: '喜欢长句', quote: 'x' })).toThrow('这一轮候选已经 5 条，挑要紧的');
    run.reply('好');
    expect(prefs().map((p) => p.status)).toEqual(Array(5).fill('candidate'));
  });
});

describe('偏好：监督审 e33f6b9 的 H1、H2、H4', () => {
  const prefs = () => store.preferences.all();

  it('H1 没带值的密码、密钥规矩照记（宿主先认、pref_save 都是）；带了值的拒，回固定的一句', async () => {
    await boot();
    const workspace = store.tasks.ensureWorkspace('R', join(root, 'r'));
    const project = coordinator.newSession(workspace.id);
    const said = ['密钥不要写进代码', '提交前检查有没有把密码提交上去', '每次汇报都写 token 用量', '汇报里别贴 api key'];
    said.forEach((text, i) => coordinator.send(project.sessionId, `记住，${text}`, `say-${i}`));
    await until(() => prefs().length, (n) => n === 4, '四条都记下');
    expect(prefs().map((p) => [p.text, p.kind, p.status]).sort()).toEqual(
      [
        ['密钥不要写进代码', 'project_rule', 'active'],
        ['提交前检查有没有把密码提交上去', 'project_rule', 'active'],
        ['每次汇报都写 token 用量', 'style', 'active'],
        ['汇报里别贴 api key', 'style', 'active'],
      ].sort(),
    );
    // 后两句：常见前缀的密钥、词中间有空格（监督审 f4387e6 R4，偏好和记忆用同一个检测）
    for (const [i, text] of ['测试库的密码是 Abc12345', 'API 密钥是 sk-test-000', 'token 是 ghp_xxxx', '密码 Abc12345 别忘了', '部署说明里写 sk-live-51HabcdefghijklmnopQRST1234567890', '跳板机 密 码 Qw3rty!9 别忘了'].entries()) {
      coordinator.send(project.sessionId, `记住，${text}`, `secret-${i}`);
      await until(() => lastSystem(project.sessionId), (b) => b === SECRET_RECEIPT, `「${text}」拒`);
      store.db.run(`DELETE FROM messages WHERE session_id = ? AND role = 'system'`, project.sessionId);
    }
    expect(prefs()).toHaveLength(4);
    coordinator.send(project.sessionId, '以后部署说明里都别贴 secret', 'say-tool');
    const run = await roundOf(0);
    expect(run.call('pref_save', { text: '部署说明里都别贴 secret', quote: '部署说明里都别贴 secret' })).toMatchObject({ saved: 'active' });
    expect(() => run.call('pref_save', { text: '部署 secret 换成 Zx9876543', quote: '部署说明里都别贴 secret' })).toThrow(SECRET_RECEIPT);
    expect(() => run.call('pref_save', { text: '部署时用 ghp_abcdefghijklmnopqrstuvwxyz0123', quote: '部署说明里都别贴 secret' })).toThrow(SECRET_RECEIPT);
    run.reply('好');
    expect(prefs()).toHaveLength(5);
  });

  it('H2 同一句说两遍：同级同对象已有一样的生效偏好，宿主和 pref_save 都不另记，回执写已经记着了', async () => {
    await boot();
    const { session } = personalSession();
    coordinator.send(session.sessionId, '记住，汇报写短一点', 'say-1');
    await until(() => prefs().length, (n) => n === 1, '记下第一条');
    coordinator.send(session.sessionId, '记住，汇报写短一点', 'say-2');
    await until(() => lastSystem(session.sessionId), (b) => b?.startsWith('这条已经记着了') ?? false, '第二遍的回执');
    expect(lastSystem(session.sessionId)).toBe('这条已经记着了：「汇报写短一点」。偏好页能改、暂停或删。');
    expect(prefs()).toHaveLength(1);
    coordinator.send(session.sessionId, '以后汇报都写短一点', 'say-3');
    const run = await roundOf(0);
    expect(run.call('pref_save', { text: '汇报写短一点', quote: '汇报都写短一点', scope: 'long' })).toMatchObject({ saved: 'active', id: prefs()[0]!.id });
    run.reply('好');
    expect(prefs()).toHaveLength(1);
  });

  it('H4 不是偏好、也不是「所有项目也用」的话不查在不在等；认出来要接了才查', async () => {
    await boot();
    const { session } = personalSession();
    const waiting = vi.spyOn(store.attention, 'waitingSessions');
    coordinator.send(session.sessionId, '今天天气不错', 'say-1');
    expect(waiting).not.toHaveBeenCalled();
    coordinator.send(session.sessionId, '记住，汇报用表格', 'say-2');
    expect(waiting).toHaveBeenCalledTimes(1);
    waiting.mockRestore();
    const run = await roundOf(0);
    run.reply('好');
  });
});

describe('偏好：正文要是他的原话，删除要他说删（独立审查第 3 条）', () => {
  const prefs = () => store.preferences.all();
  const VERBATIM = '正文不是他的原话，先记成候选；用他原话里完整的一句再记一次，就直接生效';

  it('pref_save：正文换了说法、去掉「不」的先成候选，note 教它用原话再记；同一轮用原话记成了，那条候选撤掉；存的是从原话里切出来的', async () => {
    await boot();
    const { session } = personalSession();
    coordinator.send(session.sessionId, '以后提交说明不用中文，写英文', 'say-1');
    const run = await roundOf(0);
    const quote = '以后提交说明不用中文';
    expect(run.call('pref_save', { text: '提交说明用中文', quote, kind: 'style' })).toMatchObject({ saved: 'candidate', note: VERBATIM });
    expect(prefs().map((p) => [p.status, p.text])).toEqual([['candidate', '提交说明用中文']]);
    expect(run.call('pref_save', { text: '提交说明不用中文,写英文。', quote, kind: 'style' })).toMatchObject({ saved: 'active' });
    expect(prefs().map((p) => [p.status, p.text])).toEqual([['active', '提交说明不用中文，写英文']]);
    run.reply('好');
  });

  it('pref_save：不许记成候选的那类（权限、密码），换了说法就拒，说清用原话再记', async () => {
    await boot();
    const { session } = personalSession();
    coordinator.send(session.sessionId, '以后密钥都别写进代码', 'say-1');
    const run = await roundOf(0);
    expect(() => run.call('pref_save', { text: '代码里不放密钥', quote: '以后密钥都别写进代码' })).toThrow('正文不是他的原话，这类不记成候选；用他原话里完整的一句再记一次');
    expect(prefs()).toEqual([]);
    expect(run.call('pref_save', { text: '密钥都别写进代码', quote: '以后密钥都别写进代码' })).toMatchObject({ saved: 'active' });
    run.reply('好');
  });

  it('pref_update 改字：新的文字不是他的原话就不改，请他到偏好页；「把那条改成…」后面的原话照改', async () => {
    await boot();
    const { session } = personalSession();
    const old = store.preferences.create({ scope: 'long', kind: 'style', text: '汇报简短', status: 'active', source: 'settings' }).record;
    coordinator.send(session.sessionId, '把汇报那条改成先说风险再说进度', 'say-1');
    const run = await roundOf(0);
    expect(run.call('pref_update', { id: old.id, version: 1, action: 'edit', text: '汇报先讲风险' })).toEqual({ applied: false, note: '新的正文不是他的原话，没改；用他原话里完整的一句再改一次，或请他到偏好页改' });
    expect(prefs()).toMatchObject([{ text: '汇报简短', version: 1, status: 'active' }]);
    expect(run.call('pref_update', { id: old.id, version: 1, action: 'edit', text: '先说风险再说进度' })).toMatchObject({ applied: true });
    expect(prefs()[0]).toMatchObject({ text: '先说风险再说进度', status: 'active' });
    run.reply('好');
  });

  it('pref_update 删：他没说删就不删；说了一轮只删一条，回执带哪天记的和类别、不带正文；暂停、恢复不加这道门', async () => {
    await boot();
    const { session } = personalSession();
    const make = (text: string) => store.preferences.create({ scope: 'long', kind: 'style', text, status: 'active', source: 'settings' }).record;
    const [a, b] = [make('汇报简短'), make('喜欢表格')];
    const del = (run: { call(tool: string, args?: unknown): unknown }, p: typeof a) => run.call('pref_update', { id: p.id, version: store.preferences.get(p.id)!.version, action: 'delete' });
    coordinator.send(session.sessionId, '汇报那条不要删', 'say-1');
    const run = await roundOf(0);
    expect(del(run, a)).toEqual({ applied: false, note: '他这句话里没有让你删，没删；请他明说删掉哪一条，或到偏好页删' });
    expect(run.call('pref_update', { id: a.id, version: a.version, action: 'pause' })).toMatchObject({ applied: true });
    run.reply('好');
    await until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, '第一轮结束');
    coordinator.send(session.sessionId, '这两条都删掉吧', 'say-2');
    const second = await roundOf(1);
    expect(del(second, a)).toMatchObject({ applied: true });
    expect(lastSystem(session.sessionId)).toBe(`删了 1 条偏好（${recordedDay(a.createdAt)}说话风格）。删了找不回来，要的话再说一遍。`);
    expect(lastSystem(session.sessionId)).not.toContain('汇报');
    expect(del(second, b)).toEqual({ applied: false, note: '一轮只能删一条；要删多条，请他到偏好页里删' });
    expect(prefs().map((p) => p.id)).toEqual([b.id]);
    second.reply('好');
    await until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, '第二轮结束');
    coordinator.send(session.sessionId, '表格那条也删了', 'say-3');
    const third = await roundOf(2);
    expect(del(third, b)).toMatchObject({ applied: true });
    third.reply('好');
  });
});
