/**
 * P5-12 M1 项目记忆的四个工具（离线，假进程）：谁拿得到（旧表加上正好这四个；成员只有 memory_recall 且要有当前的记忆；
 * 个人空间、接着群的对话没有）、存成正式还是候选（和偏好同四条）、改口和忘掉只认本人那一轮、回执照实说、候选在这一轮结束后列出来。
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChannelNotifier, CoordinatorService, DeliveryService, ensurePersonalSpace, McpGateway, MemoryService, PlanService, PreferenceService, RunSupervisor, TaskGraphScheduler, TaskService, TodoService } from '@paldock/application';
import { mcpToolsFor, type MainSessionRecord, type PersistentEvent, RunStartRequest, type RuntimeAdapter, type RuntimeEvent, type ToolActivityKind } from '@paldock/contracts';
import { MEMORY_LAYER_REPLACED, MEMORY_LAYER_TITLE, MEMORY_LAYER_UNREADABLE, MEMORY_SECRET_RECEIPT, P2_DEFAULTS, recordedDay, SECRET_RECEIPT } from '@paldock/domain';
import { MemoryHost } from '@paldock/platform';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

const FAKE = fileURLToPath(new URL('../../apps/desktop/memory/fake-memshim.mjs', import.meta.url));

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
let memory: MemoryService;
let host: MemoryHost;
let memRoot = '';
let notifier: ChannelNotifier;
let delivery: DeliveryService;
/** 真的渠道转发发出去的卡片（哪些消息转到外部聊天，监督审 f35801d E1）。 */
const forwarded: { kind: string; to: string; card: string }[] = [];
let booted = false;
const logs: string[] = [];

async function boot(options: { memoryWaitMs?: number } = {}) {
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
    memory.onEvents(batch);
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
    memory: () => memory,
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
  memRoot = join(root, 'memory');
  host = new MemoryHost({ launch: { file: process.execPath, args: [FAKE], env: { PATH: process.env.PATH } }, root: memRoot });
  memory = new MemoryService({ store, engine: host, publish, log });
  preferences = new PreferenceService({ store, publish, memory: () => memory });
  delivery = new DeliveryService({ store, publish, publishEphemeral: () => {}, log, presence: () => ({ uiRunning: true, locked: false, idle: false }), sessionOfTask: () => undefined, toPhone: () => false });
  // 宿主先认「记住…」（P5-04）；待办的宿主先认这里不接（这个文件测的是待办工具）
  coordinator = new CoordinatorService({ store, supervisor, publish, log, memory: () => memory, intercept: (...args) => preferences.intercept(...args), ...options });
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
    // 和服务退出一样：记忆队列先停，再停垫片，等手上那一步落完库再关库
    const memoryIdle = memory.stop();
    await host.stop();
    await memoryIdle;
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


const systemOf = (sessionId: string) => store.db.all<{ body: string }>(`SELECT body FROM messages WHERE session_id = ? AND role = 'system' ORDER BY id`, sessionId).map((m) => m.body);
const callerOf = (run: FakeRun) => gateway.authenticate(run.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
const MEMORY = ['memory_remember', 'memory_recall', 'memory_correct', 'memory_forget'];

/** 一个项目和它的主对话。 */
function project(name = '商城后台') {
  const workspace = store.tasks.ensureWorkspace(name, join(root, name));
  return { workspace, session: coordinator.newSession(workspace.id) };
}

describe('记忆工具给谁', () => {
  it('项目主对话那一轮 = 原来的那些 + 待办三个 + pref_save + quiet_hours + 正好这四个；个人空间那一轮一个都没有', async () => {
    await boot();
    const { session } = project();
    coordinator.send(session.sessionId, '记个事', 'say-1');
    const run = await roundOf(0);
    expect(gateway.list(callerOf(run)).map((t) => t.name)).toEqual([...mcpToolsFor('coordinator', false).map((t) => t.name), 'todo_add', 'todo_update', 'todo_list', 'pref_save', 'quiet_hours', ...MEMORY]);
    run.reply('好');
    await until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, '这一轮结束');

    const space = store.tasks.listWorkspaces().find((w) => w.kind === 'personal')!;
    const personal = (coordinator.sessions(space.id) as MainSessionRecord[])[0]!;
    coordinator.send(personal.sessionId, '我还有什么没做', 'say-2');
    const mine = await roundOf(1);
    expect(gateway.list(callerOf(mine)).map((t) => t.name).filter((n) => n.startsWith('memory_'))).toEqual([]);
    expect(() => mine.call('memory_recall', { query: '数据库' })).toThrow('memory_recall 这里用不了');
    mine.reply('好');
  });

  it('成员：项目没有当前的记忆时工具表不变；有了只多 memory_recall，查得到；写的三个拒绝', async () => {
    await boot();
    const { workspace } = project();
    const task = store.tasks.createTask({ workspaceId: workspace.id, title: '改登录', goal: '改登录', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'k1' }).record;
    const sessionId = store.tasks.getSessionOfSubtask(task.subtask.id)!.id;
    const runId = store.runs.createRun({ subtaskId: task.subtask.id, sessionId, runtime: 'claude' }).record.id;
    const developer = gateway.authenticate(gateway.issue(runId, 'developer', 60_000))!;
    const before = gateway.list(developer).map((t) => t.name);
    expect(before).toEqual(mcpToolsFor('developer', false).map((t) => t.name));
    memory.remember(workspace.id, '登录接口统一用 JWT', { source: 'page' });
    await memory.drain(workspace.id);
    expect(gateway.list(developer).map((t) => t.name)).toEqual([...before, 'memory_recall']);
    expect(await gateway.call(developer, 'memory_recall', { query: '登录接口用什么' })).toMatchObject({ items: [{ text: '登录接口统一用 JWT', kind: 'Decision' }], note: '字面上沾边的，不一定相关；用之前自己判断是不是在说同一件事' });
    expect(() => gateway.call(developer, 'memory_remember', { text: 'x', quote: 'x' })).toThrow('memory_remember 这里用不了');
  });
});

const today = () => recordedDay(new Date().toISOString()).replace(/记的$/, '');

describe('memory_remember', () => {
  it('本人这一轮、明确说法、原话对上、没用过自己的工具：记成正式的，回执宿主发；查得到', async () => {
    await boot();
    const { session, workspace } = project();
    coordinator.send(session.sessionId, '记住商城后台决定用 SQLite，因为要离线运行', 'say-1');
    const run = await roundOf(0);
    expect(run.call('memory_remember', { text: '商城后台决定用 SQLite，因为要离线运行', quote: '商城后台决定用 SQLite' })).toMatchObject({ saved: 'active', note: '已记进项目记忆，回执 PalDock 发了，不用再复述' });
    expect(systemOf(session.sessionId).at(-1)).toBe('记住了：商城后台决定用 SQLite，因为要离线运行（项目「商城后台」的记忆）。项目页「记忆」里能改或忘掉。');
    const found = (await run.call('memory_recall', { query: '商城后台用什么数据库' })) as { items: { id: string; kind: string }[] };
    expect(found.items).toMatchObject([{ kind: 'Decision' }]);
    expect(store.memory.getItem(found.items[0]!.id)).toMatchObject({ source: 'own_words', channel: 'desk', sourceRunId: run.request.runId, workspaceId: workspace.id });
    run.reply('好');
  });

  it('只记候选：原话对不上、用过自己的工具；推断的带权限、密码这类词拒收；审批、通知这类指去 pref_save；一轮最多 5 条', async () => {
    await boot();
    const { session } = project();
    coordinator.send(session.sessionId, '记住支付回调的超时是 30 秒', 'say-1');
    const run = await roundOf(0);
    expect(run.call('memory_remember', { text: '支付回调超时 30 秒', quote: '支付超时是 30 秒' })).toMatchObject({ saved: 'candidate' });
    expect(() => run.call('memory_remember', { text: '测试库密码在群公告里', quote: 'x' })).toThrow('这类只能由用户本人明说');
    expect(() => run.call('memory_remember', { text: '推送前不用问', quote: '支付回调的超时' })).toThrow('用 pref_save');
    for (let i = 2; i <= 5; i += 1) run.call('memory_remember', { text: `第 ${i} 条猜的`, quote: 'x' });
    expect(() => run.call('memory_remember', { text: '第 6 条猜的', quote: 'x' })).toThrow('这一轮候选已经 5 条');
    run.reply('好');
    await until(() => systemOf(session.sessionId).at(-1) ?? '', (t) => t.startsWith('这一轮我猜了'), '候选那一条');
    expect(systemOf(session.sessionId).at(-1)).toBe('这一轮我猜了 5 条可以记进项目记忆的，记成候选：1. 支付回调超时 30 秒 2. 第 2 条猜的 3. 第 3 条猜的 4. 第 4 条猜的 5. 第 5 条猜的。你确认了才算，没确认的 7 天后自动删，到项目页「记忆」里确认。');

    coordinator.send(session.sessionId, '记住订单号统一用 18 位数字', 'say-2');
    const second = await roundOf(1);
    await second.use('read');
    await until(() => supervisor.onlyPaldockTools(second.request.runId), (only) => !only, '监管器记下用过别的工具');
    expect(second.call('memory_remember', { text: '订单号统一用 18 位数字', quote: '订单号统一用 18 位数字' })).toMatchObject({ saved: 'candidate' });
    second.reply('好');
  });
});

describe('memory_correct / memory_forget', () => {
  it('改口、忘掉只认本人那一轮；回执照实说，清干净了才说忘掉了', async () => {
    await boot();
    const { session, workspace } = project();
    const old = memory.remember(workspace.id, '小账的图标用蓝色', { source: 'page' });
    await memory.drain(workspace.id);
    coordinator.send(session.sessionId, '小账的图标改成绿色，刚才那条删掉', 'say-1');
    const run = await roundOf(0);
    const fixed = run.call('memory_correct', { id: old.id, text: '小账的图标改成绿色', quote: '改成绿色' }) as { applied: boolean; id: string };
    expect(fixed.applied).toBe(true);
    expect(systemOf(session.sessionId).at(-1)).toBe('改好了：小账的图标改成绿色。原来那条留作历史，项目页「记忆」里看得见。');
    expect(await run.call('memory_forget', { ids: [fixed.id] })).toMatchObject({ applied: true, note: '已真删，回执 PalDock 发了' });
    expect(systemOf(session.sessionId).at(-1)).toBe(`忘掉了 1 条项目记忆（${today()}记的事实）。`);
    run.call('get_status', {});
    // 调过会读到任务输出的工具以后不改
    expect(run.call('memory_correct', { id: old.id, text: '小账的图标用红色', quote: 'x' })).toMatchObject({ applied: false });
    run.reply('好');
  });

  it('库比那一层大：先用 memory_recall 查到编号，再改口、再忘、再记都照本人那一轮生效（监督审 f4387e6 R1）', async () => {
    await boot();
    const { session, workspace } = project();
    const subjects = ['订单模块', '支付服务', '用户中心', '报表页', '消息队列', '缓存层', '搜索接口', '登录页', '后台任务', '日志服务'];
    for (let i = 0; i < 30; i += 1) memory.remember(workspace.id, `${subjects[i % 10]}的第 ${i + 1} 条约定：上线前要先在测试环境跑满一整天再发到正式环境`, { source: 'page' });
    const target = memory.remember(workspace.id, '日志服务的日志保留 14 天', { source: 'page' });
    await memory.drain(workspace.id);
    coordinator.send(session.sessionId, '日志保留天数改成 30 天', 'say-1');
    const run = await roundOf(0);
    // 那一层列不全，叫助手用 memory_recall 查；助手照做
    expect(run.request.prompt).toContain('条没列出，用 memory_recall 查。');
    const found = (await run.call('memory_recall', { query: '日志保留几天' })) as { items: { id: string }[] };
    expect(found.items.map((i) => i.id)).toContain(target.id);
    const fixed = run.call('memory_correct', { id: target.id, text: '日志保留天数改成 30 天', quote: '日志保留天数改成 30 天' }) as { applied: boolean; id: string };
    expect(fixed.applied).toBe(true);
    run.reply('好');
    await until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, '第一轮结束');

    coordinator.send(session.sessionId, '把日志保留天数那条忘掉', 'say-2');
    const second = await roundOf(1);
    const again = (await second.call('memory_recall', { query: '日志保留几天' })) as { items: { id: string }[] };
    expect(again.items.map((i) => i.id)).toContain(fixed.id);
    expect(await second.call('memory_forget', { ids: [fixed.id] })).toMatchObject({ applied: true });
    expect(store.memory.getItem(fixed.id)).toBeUndefined();
    second.reply('好');
    await until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, '第二轮结束');

    // 「记住…」开头的宿主自己认，不叫模型；这句交给协调助手
    coordinator.send(session.sessionId, '以后发版都先跑冒烟测试，记一下', 'say-3');
    const third = await roundOf(2);
    await third.call('memory_recall', { query: '发版冒烟测试' });
    expect(third.call('memory_remember', { text: '发版都先跑冒烟测试', quote: '发版都先跑冒烟测试' })).toMatchObject({ saved: 'active' });
    third.reply('好');
  });

  it('记忆进程停用时忘掉：回「记下要忘了」；恢复后清干净再补一句忘掉了', async () => {
    await boot();
    const { session, workspace } = project();
    const a = memory.remember(workspace.id, '客户叫张总', { source: 'page' });
    await memory.drain(workspace.id);
    (host as unknown as { stopped: boolean }).stopped = true;
    coordinator.send(session.sessionId, '把张总那条忘了', 'say-1');
    const run = await roundOf(0);
    expect(await run.call('memory_forget', { ids: [a.id] })).toMatchObject({ applied: true, note: '记下要忘了，还没清干净；回执 PalDock 发了，照实说，不要说已经忘掉' });
    expect(systemOf(session.sessionId).at(-1)).toBe(`记下要忘了 1 条（${today()}记的事实），等项目记忆恢复后清掉；从现在起不显示，也不再给助手。`);
    run.reply('好');
    host.retry();
    await memory.drain(workspace.id);
    expect(store.memory.getItem(a.id)).toBeUndefined();
    expect(systemOf(session.sessionId).at(-1)).toBe(`忘掉了 1 条项目记忆（${today()}记的事实，刚才记下要忘的，已经清干净）。`);
  });
});

describe('宿主先认「记住…」（设计 Q1）', () => {
  it('项目里分不出种类的存项目记忆，零模型、宿主回执；「这个项目」不算指代；风格词照旧进偏好；密码照旧拒', async () => {
    await boot();
    const { session, workspace } = project();
    coordinator.send(session.sessionId, '记住，商城后台决定用 SQLite，因为要离线运行', 'say-1');
    await until(() => store.memory.itemsOf(workspace.id).length, (n) => n === 1, '记进项目记忆');
    expect(systemOf(session.sessionId).at(-1)).toBe('记住了：商城后台决定用 SQLite，因为要离线运行（项目「商城后台」的记忆）。项目页「记忆」里能改或忘掉。');
    expect(store.memory.itemsOf(workspace.id)[0]).toMatchObject({ kind: 'Decision', source: 'own_words', channel: 'desk', sessionId: session.sessionId });
    coordinator.send(session.sessionId, '记住，这个项目用 SQLite', 'say-2');
    await until(() => store.memory.itemsOf(workspace.id).length, (n) => n === 2, '「这个项目」也记');
    coordinator.send(session.sessionId, '记住，汇报写短一点', 'say-3');
    await until(() => store.preferences.all().length, (n) => n === 1, '风格词进偏好');
    expect(store.preferences.all()[0]).toMatchObject({ scope: 'project', kind: 'style', text: '汇报写短一点' });
    coordinator.send(session.sessionId, '记住，测试库的密码是 Abc12345', 'say-4');
    await until(() => systemOf(session.sessionId).at(-1), (t) => t === SECRET_RECEIPT, '密码拒收');
    expect(store.memory.itemsOf(workspace.id)).toHaveLength(2);
    expect(runtime.runs).toHaveLength(0);
    expect(await memory.recall(workspace.id, '商城后台用什么数据库')).toMatchObject({ items: [{ text: '商城后台决定用 SQLite，因为要离线运行' }] });
  });

  it('带密钥样子的话（常见前缀、词中间有空格）：宿主先认、工具直接记、候选、页面新增和改字都拒，不进候选表也不进对话（监督审 f4387e6 R4）', async () => {
    await boot();
    const { session, workspace } = project();
    coordinator.send(session.sessionId, '记住，GitHub 用 ghp_abcdefghijklmnopqrstuvwxyz0123', 'say-1');
    await until(() => systemOf(session.sessionId).at(-1), (t) => t === SECRET_RECEIPT, '宿主先认拒收');
    coordinator.send(session.sessionId, '部署机怎么登录来着', 'say-2');
    const run = await roundOf(0);
    for (const text of ['部署机登录用 sk-live-51HabcdefghijklmnopQRST1234567890', '跳板机账号 ops 密 码 Qw3rty!9']) {
      expect(() => run.call('memory_remember', { text, quote: '部署机怎么登录' }), text).toThrow(MEMORY_SECRET_RECEIPT);
    }
    run.reply('好');
    await until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, '这一轮结束');
    expect(store.memory.candidatesOf(workspace.id)).toEqual([]);
    expect(systemOf(session.sessionId).join('\n')).not.toMatch(/sk-live|Qw3rty/);
    expect(() => memory.pageAdd(workspace.id, '云账号 AKIAABCDEFGHIJKLMNOP')).toThrow(MEMORY_SECRET_RECEIPT);
    const plain = memory.remember(workspace.id, '部署机在机房二层', { source: 'page' });
    expect(() => memory.pageCorrect(workspace.id, plain.id, '部署机登录用 sk-live-51HabcdefghijklmnopQRST1234567890')).toThrow(MEMORY_SECRET_RECEIPT);
    // 照记的句子照记
    expect(memory.pageAdd(workspace.id, '密码：见 1Password').receipt).toBe('记下了：密码：见 1Password。');
    expect(store.memory.itemsOf(workspace.id)).toHaveLength(2);
    // 后台那次写入走完再收尾
    await memory.drain(workspace.id);
  });

  it('个人空间照旧进偏好，不建记忆', async () => {
    await boot();
    const space = store.tasks.listWorkspaces().find((w) => w.kind === 'personal')!;
    const personal = (coordinator.sessions(space.id) as MainSessionRecord[])[0]!;
    coordinator.send(personal.sessionId, '记住，商城后台决定用 SQLite', 'say-1');
    await until(() => store.preferences.all().length, (n) => n === 1, '进偏好');
    expect(store.preferences.all()[0]).toMatchObject({ kind: 'personal' });
    expect(store.memory.itemsOf(space.id)).toEqual([]);
  });
});

describe('同一句再说一遍不另记（监督审 3ca86f1 / 7ce5ae2）', () => {
  it('宿主先认、工具直接记、项目页新增、确认候选：当前已有正文一样的（排队的、写进去的）都不另记；同步回执；字不一样、忘掉以后照记', async () => {
    await boot();
    const { session, workspace } = project();
    const said = '商城后台决定用 SQLite';
    const again = `这条已经记着了：${said}（项目「商城后台」的记忆）。`;
    coordinator.send(session.sessionId, `记住，${said}`, 'say-1');
    expect(store.memory.itemsOf(workspace.id)).toHaveLength(1);
    // 还在排队的时候再说一遍：回执同步就到
    coordinator.send(session.sessionId, `记住，${said}`, 'say-2');
    expect(systemOf(session.sessionId).at(-1)).toBe(again);
    await memory.drain(workspace.id);
    const [kept] = store.memory.itemsOf(workspace.id);
    expect(kept).toMatchObject({ status: 'active' });
    // 写进去以后再说、项目页写（前后空格、句尾句号认得出）
    coordinator.send(session.sessionId, `记住，${said}。`, 'say-3');
    expect(systemOf(session.sessionId).filter((t) => t === again)).toHaveLength(2);
    expect(memory.pageAdd(workspace.id, `  ${said} `)).toEqual({ receipt: '这条已经记着了。' });
    expect(runtime.runs).toHaveLength(0);

    coordinator.send(session.sessionId, `记住${said}`, 'say-4');
    const run = await roundOf(0);
    expect(run.call('memory_remember', { text: said, quote: said })).toEqual({ saved: 'active', id: kept!.id, note: '已经有一条一样的，没有另记；回执 PalDock 发了，不用再复述' });
    expect(systemOf(session.sessionId).at(-1)).toBe(again);
    // 候选：确认时当前已经有一样的，候选去掉、不另记
    expect(run.call('memory_remember', { text: said, quote: '对不上的原话' })).toMatchObject({ saved: 'candidate' });
    run.reply('好');
    const [candidate] = store.memory.candidatesOf(workspace.id);
    expect(memory.pageCandidate(candidate!.id, 'confirm')).toEqual({ receipt: '这条已经记着了。' });
    expect(store.memory.candidatesOf(workspace.id)).toEqual([]);
    expect(store.memory.itemsOf(workspace.id)).toHaveLength(1);

    // 意思一样、字不一样的照记（只认正文一字不差）
    expect(memory.pageAdd(workspace.id, '商城后台决定用 SQLite 数据库').receipt).toBe('记下了：商城后台决定用 SQLite 数据库。');
    await memory.drain(workspace.id);
    // 忘掉以后再说：照记（标忘掉的那一刻摘要就清了，不等垫片真删）
    (host as unknown as { stopped: boolean }).stopped = true;
    await memory.pageForget(workspace.id, [kept!.id]);
    expect(memory.pageAdd(workspace.id, said).receipt).toBe(`记下了：${said}。`);
    expect(store.db.get<{ n: number }>(`SELECT count(*) AS n FROM memory_items WHERE id = ? AND text_hash IS NOT NULL`, kept!.id)?.n ?? 0).toBe(0);
  });

  it('记忆进程停用时也认得出（不问垫片）；改口以后说旧的照记', async () => {
    await boot();
    const { workspace } = project();
    memory.pageAdd(workspace.id, '周报周五发');
    await memory.drain(workspace.id);
    (host as unknown as { stopped: boolean }).stopped = true;
    expect(memory.pageAdd(workspace.id, '周报周五发')).toEqual({ receipt: '这条已经记着了。' });
    (host as unknown as { stopped: boolean }).stopped = false;
    const [old] = store.memory.itemsOf(workspace.id);
    memory.pageCorrect(workspace.id, old!.id, '周报周四发');
    expect(memory.pageAdd(workspace.id, '周报周四发')).toEqual({ receipt: '这条已经记着了。' });
    expect(memory.pageAdd(workspace.id, '周报周五发').receipt).toBe('记下了：周报周五发。');
  });

  it('说完马上照服务的顺序退出：重开库，这句在队列里，回执在', async () => {
    await boot();
    const { session, workspace } = project();
    coordinator.send(session.sessionId, '记住，日志库统一用 pino', 'say-1');
    booted = false;
    coordinator.stop();
    await supervisor.stop();
    const memoryIdle = memory.stop();
    await host.stop();
    await memoryIdle;
    store.close();
    store = await openStore(join(root, 'data'));
    const texts = store.memory.pendingOps(workspace.id).flatMap((op) => (op.payload && op.payload.op !== 'forget' ? [op.payload.text] : []));
    const items = store.memory.itemsOf(workspace.id);
    expect(items).toHaveLength(1);
    // 退出前可能已经写进去（op 做完、正文清掉），也可能还在队列里：两种都行，条目和回执都得在
    if (items[0]!.status === 'pending') expect(texts).toContain('日志库统一用 pino');
    expect(systemOf(session.sessionId).at(-1)).toBe('记住了：日志库统一用 pino（项目「商城后台」的记忆）。项目页「记忆」里能改或忘掉。');
    store.close();
  });
});

describe('接了群的对话（监督审 V16）', () => {
  it('这一版不读不写项目记忆：桌面说「记住…」不进记忆，协调助手那一轮没有记忆那一层、没有四个工具；成员照常', async () => {
    await boot();
    const { session, workspace } = project();
    memory.remember(workspace.id, '商城后台决定用 SQLite', { source: 'page' });
    await memory.drain(workspace.id);
    const group = store.channels.upsertConversation({ provider: 'feishu', account: 'app', tenant: '', chatId: 'g1', threadKey: '', kind: 'group' }, null, '项目群');
    store.channels.setConversation(group.id, group.version, { groupAllowed: true, defaultWorkspaceId: null });
    store.channels.setMainSession(group.id, session.sessionId);
    // 照第二片原样：分不出种类的「记住…」在项目里记成这个项目的规矩（偏好），不进记忆
    coordinator.send(session.sessionId, '记住，支付回调的超时是 30 秒', 'say-1');
    await until(() => store.preferences.all().length, (n) => n === 1, '照第二片记进偏好');
    expect(store.preferences.all()[0]).toMatchObject({ scope: 'project', text: '支付回调的超时是 30 秒' });
    expect(store.memory.itemsOf(workspace.id)).toHaveLength(1);
    coordinator.send(session.sessionId, '看看进度', 'say-2');
    const run = await roundOf(0);
    expect(run.request.prompt).not.toContain(MEMORY_LAYER_TITLE);
    expect(gateway.list(callerOf(run)).map((t) => t.name)).toEqual(mcpToolsFor('coordinator', false).map((t) => t.name));
    expect(() => run.call('memory_remember', { text: '支付回调的超时是 30 秒', quote: '支付回调的超时是 30 秒' })).toThrow('memory_remember 这里用不了');
    run.reply('好');
    await until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, '这一轮结束');
    expect(memory.offersTools(workspace.id)).toBe(true);
  });
});

describe('协调助手那一轮的「项目记忆」一层（监督审 V11）', () => {
  const endRound = async (run: FakeRun, sessionId: string) => {
    run.reply('好');
    await until(() => store.coordinator.runningWake(sessionId), (w) => w === undefined, '这一轮结束');
  };

  it('没有记忆不给（提示词和原来一样）；有了列出来；续用会话没变不重发，变了重发写「以这次列的为准」', async () => {
    await boot();
    const { session, workspace } = project();
    coordinator.send(session.sessionId, '看看进度', 'say-1');
    const first = await roundOf(0);
    expect(first.request.prompt).not.toContain('项目记忆');
    await endRound(first, session.sessionId);

    const a = memory.remember(workspace.id, '商城后台决定用 SQLite', { source: 'page' });
    memory.remember(workspace.id, '支付回调的超时是 30 秒', { source: 'page' });
    await memory.drain(workspace.id);
    coordinator.send(session.sessionId, '接着说', 'say-2');
    const second = await roundOf(1);
    expect(second.request.resumeThreadId).toBeDefined();
    const lines = second.request.prompt.split('\n');
    const at = lines.indexOf(MEMORY_LAYER_TITLE);
    expect(lines.slice(at + 1, at + 3).map((l) => l.replace(/ · \d+ 月 \d+ 日/, ''))).toEqual([`- [决定 · ${a.id}] 商城后台决定用 SQLite`, expect.stringContaining('支付回调的超时是 30 秒')]);
    await endRound(second, session.sessionId);

    coordinator.send(session.sessionId, '再说一句', 'say-3');
    const third = await roundOf(2);
    expect(third.request.prompt).not.toContain('项目记忆');
    await endRound(third, session.sessionId);

    memory.remember(workspace.id, '订单号统一用 18 位数字', { source: 'page' });
    await memory.drain(workspace.id);
    coordinator.send(session.sessionId, '还有', 'say-4');
    const fourth = await roundOf(3);
    expect(fourth.request.prompt).toContain(`${MEMORY_LAYER_TITLE}\n${MEMORY_LAYER_REPLACED}\n`);
    expect(fourth.request.prompt).toContain('订单号统一用 18 位数字');
    await endRound(fourth, session.sessionId);
  });

  it('记忆进程起来了但卡住：最多等那么久，这一轮不带那一层先走；下一轮读到了补上（监督审 f4387e6 R3）', async () => {
    await boot({ memoryWaitMs: 300 });
    const { session, workspace } = project();
    memory.remember(workspace.id, '商城后台决定用 SQLite', { source: 'page' });
    await memory.drain(workspace.id);
    const call = host.call.bind(host);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    host.call = (...args) => held.then(() => call(...args));
    const t0 = Date.now();
    coordinator.send(session.sessionId, '看看进度', 'say-1');
    const first = await roundOf(0);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(first.request.prompt).not.toContain('项目记忆');
    expect(logs.some((l) => l.includes('memory layer not ready after 300 ms'))).toBe(true);
    await endRound(first, session.sessionId);
    release();
    await until(() => memory.layerItems(workspace.id), (items) => Array.isArray(items) && items.length === 1, '读到记忆');
    coordinator.send(session.sessionId, '接着说', 'say-2');
    const second = await roundOf(1);
    expect(second.request.prompt).toContain(`${MEMORY_LAYER_TITLE}\n`);
    expect(second.request.prompt).toContain('商城后台决定用 SQLite');
    await endRound(second, session.sessionId);
  });

  it('读不到：只给一句「项目记忆这会儿读不到」', async () => {
    await boot();
    const { session, workspace } = project();
    memory.remember(workspace.id, '商城后台决定用 SQLite', { source: 'page' });
    await memory.drain(workspace.id);
    (host as unknown as { stopped: boolean }).stopped = true;
    coordinator.send(session.sessionId, '看看进度', 'say-1');
    const run = await roundOf(0);
    expect(run.request.prompt).toContain(MEMORY_LAYER_UNREADABLE);
    expect(run.request.prompt).not.toContain('商城后台决定用 SQLite');
    await endRound(run, session.sessionId);
  });
});

/** 按 UTF-8 字节在目录里找这段字：回「文件名:次数」。 */
function scanBytes(dir: string, needle: string): string[] {
  const bytes = Buffer.from(needle, 'utf8');
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else {
        const data = readFileSync(p);
        let n = 0;
        for (let i = data.indexOf(bytes); i >= 0; i = data.indexOf(bytes, i + 1)) n += 1;
        if (n) hits.push(`${p.slice(dir.length + 1)}:${n}`);
      }
    }
  };
  walk(dir);
  return hits;
}

describe('退出时队列还在走（监督审 a52341c 第七节）', () => {
  it('记忆先停再关库：后台那次写入不再碰库，没有没接住的报错；停了以后新排的留在队列里下次做', async () => {
    await boot();
    const { workspace } = project();
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      booted = false;
      coordinator.stop();
      await supervisor.stop();
      // 垫片还在起（第一次用）就开始退出
      memory.pageAdd(workspace.id, '部署机在机房二层');
      const memoryIdle = memory.stop();
      memory.pageAdd(workspace.id, '发布前先跑报表');
      await host.stop();
      await memoryIdle;
      // 停了以后排的那步留在队列里；再叫它走也不动（不试、不记错误）
      const queued = store.memory.pendingOps(workspace.id);
      expect(queued.map((op) => op.payload?.op === 'remember' && op.payload.text)).toContain('发布前先跑报表');
      await expect(memory.drain(workspace.id)).resolves.toBe(false);
      expect(store.memory.pendingOps(workspace.id)).toEqual(queued);
      store.close();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(rejections).toEqual([]);
      expect(logs.join('\n')).not.toMatch(/drain of .* failed/);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});

describe('忘掉、清除以后 PalDock 自己的库（监督审 f4387e6 R5）', () => {
  it('页面写了又忘掉、写了再清掉：data 目录里按字节找不到（做完会 checkpoint，-wal 里不留）', async () => {
    await boot();
    const { workspace } = project();
    const dataRoot = join(root, 'data');
    const one = '只在这条用例里出现的一句话柒柒肆玖';
    memory.pageAdd(workspace.id, one);
    await memory.drain(workspace.id);
    expect(scanBytes(dataRoot, one).length).toBeGreaterThan(0);
    await memory.pageForget(workspace.id, [store.memory.itemsOf(workspace.id)[0]!.id]);
    expect(scanBytes(dataRoot, one)).toEqual([]);
    const two = '只在这条用例里出现的另一句话玖壹伍陆';
    memory.pageAdd(workspace.id, two);
    await memory.drain(workspace.id);
    expect(scanBytes(dataRoot, two).length).toBeGreaterThan(0);
    await memory.pageClear(workspace.id, workspace.name);
    expect(scanBytes(dataRoot, two)).toEqual([]);
  });

  it('这台电脑用不了记忆时清除：服务端也拒，PalDock 这边的条目不动（监督审 f4387e6 N2）', async () => {
    await boot();
    const { workspace } = project();
    memory.pageAdd(workspace.id, '商城后台决定用 SQLite');
    await memory.drain(workspace.id);
    // 停用了（读不到）：同一个说法
    (host as unknown as { stopped: boolean }).stopped = true;
    await expect(memory.pageClear(workspace.id, workspace.name)).rejects.toThrow('项目记忆这会儿读不到，没有清。等它能用了再点一次。');
    (host as unknown as { missing: boolean }).missing = true;
    await expect(memory.pageClear(workspace.id, workspace.name)).rejects.toThrow('项目记忆这会儿用不了，没有清。等它能用了再点一次。');
    expect(store.memory.itemsOf(workspace.id)).toHaveLength(1);
  });
});

describe('项目记忆：正文要是他的原话，忘掉要他说忘（独立审查第 3 条）', () => {
  it('memory_remember：换了说法先成候选，note 教它用原话再记；用原话记成了那条候选撤掉；存的是从原话里切出来的，引导词去掉', async () => {
    await boot();
    const { session, workspace } = project();
    coordinator.send(session.sessionId, '我们发版一般走周四，周五不发，记一下', 'say-1');
    const run = await roundOf(0);
    const quote = '我们发版一般走周四';
    expect(run.call('memory_remember', { text: '周五可以发版', quote })).toMatchObject({ saved: 'candidate', note: '正文不是他的原话，先记成候选；用他原话里完整的一句再记一次，就直接生效' });
    expect(store.memory.itemsOf(workspace.id)).toEqual([]);
    expect(run.call('memory_remember', { text: '我们发版一般走周四,周五不发。', quote })).toMatchObject({ saved: 'active' });
    expect(store.memory.candidatesOf(workspace.id)).toEqual([]);
    expect(systemOf(session.sessionId).at(-1)).toContain('记住了：我们发版一般走周四，周五不发（项目');
    run.reply('好');
    await memory.drain(workspace.id);
  });

  it('memory_correct：新的正文不是他的原话就不改，请他到项目页', async () => {
    await boot();
    const { session, workspace } = project();
    const old = memory.remember(workspace.id, '主库用 MySQL', { source: 'page' });
    await memory.drain(workspace.id);
    coordinator.send(session.sessionId, '主库那条改成主库用 Postgres 16', 'say-1');
    const run = await roundOf(0);
    expect(run.call('memory_correct', { id: old.id, text: '主库用 PostgreSQL', quote: '主库用 Postgres 16' })).toEqual({ applied: false, note: '新的正文不是他的原话，没改；用他原话里完整的一句再改一次，或请他到项目页「记忆」改' });
    expect(store.memory.itemsOf(workspace.id)).toHaveLength(1);
    expect(run.call('memory_correct', { id: old.id, text: '主库用 Postgres 16', quote: '主库用 Postgres 16' })).toMatchObject({ applied: true });
    run.reply('好');
    await memory.drain(workspace.id);
  });

  it('memory_forget：他没说忘就不忘；一次给多条、同一轮第二条都不忘；回执带哪天记的和类别、不带正文', async () => {
    await boot();
    const { session, workspace } = project();
    const [a, b] = ['客户叫张总', '决定用 SQLite'].map((t) => memory.remember(workspace.id, t, { source: 'page' }));
    await memory.drain(workspace.id);
    const kept = () => store.memory.itemsOf(workspace.id).map((i) => i.id).sort();
    coordinator.send(session.sessionId, '我忘了客户叫什么，别忘了提醒我', 'say-1');
    const run = await roundOf(0);
    expect(await run.call('memory_forget', { ids: [a!.id] })).toEqual({ applied: false, note: '他这句话里没有让你删，没删；请他明说删掉哪一条，或到项目页「记忆」删' });
    run.reply('好');
    await until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, '第一轮结束');
    coordinator.send(session.sessionId, '这两条都忘掉', 'say-2');
    const second = await roundOf(1);
    const many = { applied: false, note: '一轮只能删一条；要删多条，请他到项目页「记忆」里删' };
    expect(await second.call('memory_forget', { ids: [a!.id, b!.id] })).toEqual(many);
    expect(kept()).toEqual([a!.id, b!.id].sort());
    // 同时发两次：第一次还没清完，第二次也不许
    const [first, again] = await Promise.all([second.call('memory_forget', { ids: [b!.id] }), second.call('memory_forget', { ids: [a!.id] })]);
    expect([first, again]).toEqual([{ applied: true, note: '已真删，回执 PalDock 发了' }, many]);
    expect(kept()).toEqual([a!.id]);
    expect(systemOf(session.sessionId).at(-1)).toBe(`忘掉了 1 条项目记忆（${today()}记的决定）。`);
    second.reply('好');
  });

  it('回执里的日期按本机时区', () => {
    const at = new Date(2026, 11, 3, 23, 30);
    expect(recordedDay(at.toISOString())).toBe('12 月 3 日记的');
    expect(recordedDay(new Date(2026, 11, 4, 0, 10).toISOString())).toBe('12 月 4 日记的');
  });
});
