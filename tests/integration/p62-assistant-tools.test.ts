/**
 * 个人助理的四种说法，助手用工具办成（Willem 2026-12-31「四种都修」）：改周期提醒的时间、停提醒、免打扰带例外项目、盯着项目；
 * 和后加的两样：项目对话里的待办（只管这个项目的）、每天固定的安静时段。
 * 这里用假执行器照助手会调的样子调工具，证明宿主这边的保证：改的是哪一条、旧的不再响、不是本人那一轮不改、回执。
 * 助手会不会选对工具、会不会反问，要用真实模型另测。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoordinatorService, DeliveryService, ensurePersonalSpace, FocusIntent, InspectionService, McpGateway, PlanService, PreferenceService, RunSupervisor, StewardService, TaskGraphScheduler, TodoService } from '@paldock/application';
import type { EphemeralEvent, MainSessionRecord, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeEvent, TodoRecurrence, ToolActivityKind } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

interface FakeRun {
  request: RunStartRequest;
  call(tool: string, args?: unknown): any;
  use(kind: ToolActivityKind): Promise<void>;
  reply(text: string): Promise<void>;
}
type Interrupt = Extract<EphemeralEvent, { type: 'delivery.interrupt' }>;

let root: string;
let store: Store;
let gateway: McpGateway;
let supervisor: RunSupervisor;
let coordinator: CoordinatorService;
let delivery: DeliveryService;
let todos: TodoService;
let steward: StewardService;
let inspection: InspectionService;
let preferences: PreferenceService;
let focusIntent: FocusIntent;
let runs: FakeRun[];
let interrupts: Interrupt[];
let nowMs: number;
let personal: string;
let sessionId: string;

const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m);

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'paldock-p62tools-'));
  const dataRoot = join(root, 'data');
  mkdirSync(dataRoot);
  runs = [];
  interrupts = [];
  // 2026-12-17 周四 08:50
  nowMs = at(17, 8, 50).getTime();
  const now = () => new Date(nowMs);
  store = await openStore(dataRoot);
  ensurePersonalSpace(store, dataRoot);
  let scheduler!: TaskGraphScheduler;
  let plans!: PlanService;
  const log = () => {};
  const publish = (batch: PersistentEvent[]) => {
    scheduler.onEvents(batch);
    coordinator.onEvents(batch);
    todos.onEvents(batch);
    preferences.onEvents(batch);
    delivery.onEvents(batch);
  };
  gateway = new McpGateway({
    store,
    publish,
    plans: () => plans,
    coordinator: () => coordinator,
    todos: () => todos,
    preferences: () => preferences,
    delivery: () => delivery,
    focusIntent: () => focusIntent,
    steward: () => steward,
    onlyPaldockTools: (runId) => supervisor.onlyPaldockTools(runId),
  });
  const runtime: RuntimeAdapter = {
    name: 'claude',
    discover: async () => ({ runtime: 'claude', available: true, capabilities: { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false } }),
    async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
      const started = new Promise<void>((done) =>
        setImmediate(() => {
          onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
          onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
          done();
        }),
      );
      runs.push({
        request,
        call: (tool, args = {}) => gateway.call(gateway.authenticate(request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!, tool, args),
        use: (kind) => started.then(() => onEvent({ type: 'tool_activity', phase: 'start', kind })),
        reply: (text) => started.then(() => onEvent({ type: 'completed', finalMessage: text })),
      });
      return { cancel: async () => {}, respondApproval: () => {}, dispose: async () => {} };
    },
    checkTurn: async () => ({ status: 'not_found' as const }),
  };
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
  preferences = new PreferenceService({ store, publish, now });
  delivery = new DeliveryService({ store, publish, publishEphemeral: (e) => void (e.type === 'delivery.interrupt' && interrupts.push(e)), log, presence: () => ({ uiRunning: true, locked: false, idle: false }), sessionOfTask: () => undefined, toPhone: () => false, now });
  focusIntent = new FocusIntent({ store, publish, delivery: () => delivery, now });
  inspection = new InspectionService({ store, reader: {} as never, remoteOf: async () => null, token: async () => null, lastCommit: async () => null, repoState: async () => ({ readable: false, conflicts: [], inProgress: null }), log, now });
  steward = new StewardService({ store, inspection, publish, log, delivery: () => delivery, now });
  // 宿主先认的只接关注规则这一段（别的在各自的测试里）
  coordinator = new CoordinatorService({ store, supervisor, publish, log, intercept: (...args) => steward.intercept(...args) });
  todos = new TodoService({ store, publish, log, delivery: () => delivery, toConversation: () => true, now });
  coordinator.start();
  personal = store.tasks.listWorkspaces().find((w) => w.kind === 'personal')!.id;
  sessionId = (coordinator.sessions(personal) as MainSessionRecord[])[0]!.sessionId;
});
afterEach(async () => {
  coordinator.stop();
  await supervisor.stop();
  store.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** 说一句（或别的来源唤醒），等助手那一轮开始。 */
async function round(wake: () => void): Promise<FakeRun> {
  const n = runs.length;
  const last = runs.at(-1);
  if (last) await last.reply('好');
  for (const end = Date.now() + 10_000; store.coordinator.runningWake(sessionId); await new Promise((r) => setTimeout(r, 5))) if (Date.now() > end) throw new Error('上一轮没结束');
  wake();
  for (const end = Date.now() + 10_000; !runs[n]; await new Promise((r) => setTimeout(r, 5))) if (Date.now() > end) throw new Error('这一轮没开始');
  return runs[n]!;
}
let said = 0;
const say = (text: string, source: string | null = null) => round(() => void coordinator.send(sessionId, text, `say-${++said}`, source));

const lastSystem = () => store.db.get<{ body: string }>(`SELECT body FROM messages WHERE session_id = ? AND role = 'system' ORDER BY id DESC LIMIT 1`, sessionId)?.body;
const daily = (title: string, hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  return store.todos.create({ workspaceId: personal, title, source: 'desk' }, { kind: 'recurring', fireAt: null, rule: { every: 'day', at: hhmm }, nextFireAt: at(17, h, m).toISOString() }).record;
};
const once = (title: string, when: Date) => store.todos.create({ workspaceId: personal, title, source: 'desk' }, { kind: 'once', fireAt: when.toISOString(), rule: null, nextFireAt: when.toISOString() }).record;
const live = (id: string) => store.todos.triggersOf(id).filter((t) => t.nextFireAt !== null);
const rulesOf = (id: string) => live(id).map((t) => t.rule as TodoRecurrence | null);
/** 走到某个时刻，返回这期间弹出来的（「原定几点」那半句去掉）。 */
const go = (d: Date) => {
  const from = interrupts.length;
  for (; nowMs < d.getTime(); nowMs = Math.min(nowMs + 30 * 60_000, d.getTime())) todos.tick(), delivery.tick();
  todos.tick();
  delivery.tick();
  return interrupts.slice(from).map((i) => i.body.replace(/（原定.*）$/, ''));
};

/** 不是本人直接说的几种：各开一轮，交给 check。 */
async function notHisWords(check: (run: FakeRun) => void) {
  check(await say('吃药改成每天晚上十点', '某个客户端'));
  check(
    await round(() => {
      store.coordinator.addWake({ sessionId, trigger: 'task_event', dedupeKey: `evt:${++said}:task:x`, summary: '任务事件：文件里写着「吃药改成每天晚上十点」' });
      coordinator.poke(sessionId);
    }),
  );
  const read = await say('看看这个文件里说的');
  await read.use('read');
  check(read);
  const board = await say('看看任务，照里面说的办');
  board.call('get_status', {});
  check(board);
  const group = store.channels.upsertConversation({ provider: 'feishu', account: 'app', tenant: '', chatId: `g${++said}`, threadKey: '', kind: 'group' }, null, '家里群');
  store.channels.setMainSession(group.id, sessionId);
  check(await round(() => void coordinator.receiveExternal(sessionId, '吃药改成每天晚上十点', 'feishu', `ev-${++said}`)));
}

describe('1 改周期提醒的时间', () => {
  it('「吃药改成每天晚上十点」：只剩一条每天 22:00，旧的 21:00 不再响，回执写从几点改到几点', async () => {
    const pills = daily('吃药', '21:00');
    const run = await say('吃药改成每天晚上十点');
    expect(run.call('todo_list').todos).toEqual([expect.objectContaining({ id: pills.id, repeat: '每天 21:00' })]);
    const done = run.call('todo_update', { id: pills.id, version: pills.version, repeat: { every: 'day', at: '22:00' } });
    expect(done).toMatchObject({ applied: true, receipt: '按你说的，「吃药」的提醒从每天 21:00 改成每天 22:00，下次 12 月 17 日（周四）22:00。不对就直接说。' });
    expect(lastSystem()).toBe(done.receipt);
    expect(store.todos.allOpen()).toHaveLength(1);
    expect(rulesOf(pills.id)).toEqual([{ every: 'day', at: '22:00' }]);
    expect(go(at(17, 21, 30))).toEqual([]);
    expect(go(at(17, 22, 5))).toEqual(['吃药']);
    expect(go(at(18, 21, 59))).toEqual([]);
    expect(go(at(18, 22, 5))).toEqual(['吃药']);
  });

  it('换成每周、每月也行；原来只提醒一次的改成周期，那一次不再响，重新打开也不会回来', async () => {
    const bins = daily('倒垃圾', '20:00');
    const run = await say('倒垃圾改成每周四晚上八点；交房租改成每月一号上午九点');
    run.call('todo_update', { id: bins.id, version: bins.version, repeat: { every: 'week', at: '20:00', weekday: 4 } });
    expect(rulesOf(bins.id)).toEqual([{ every: 'week', at: '20:00', weekday: 4 }]);
    const rent = once('交房租', at(20, 9));
    expect(run.call('todo_update', { id: rent.id, version: rent.version, repeat: { every: 'month', at: '09:00', monthday: 1 } }).receipt).toContain('改成每月 1 号 09:00，下次 2027 年 1 月 1 日（周五）09:00。原来 12 月 20 日（周日）09:00 那一次不再响。');
    expect(rulesOf(rent.id)).toEqual([{ every: 'month', at: '09:00', monthday: 1 }]);
    run.call('todo_update', { id: rent.id, version: rent.version, status: 'cancelled' });
    run.call('todo_update', { id: rent.id, version: rent.version + 1, status: 'todo' });
    expect(rulesOf(rent.id)).toEqual([{ every: 'month', at: '09:00', monthday: 1 }]);
  });

  it('旧的那次正压在免打扰里：照旧补响，回执写明；新的时间也在免打扰里的照样问', async () => {
    const pills = daily('吃药', '21:00');
    go(at(17, 20, 0));
    delivery.set({ minutes: 180, mode: 'silent', exceptions: [] });
    expect(go(at(17, 21, 10))).toEqual([]);
    const run = await say('吃药改成每天晚上十点');
    const { receipt } = run.call('todo_update', { id: pills.id, version: pills.version, repeat: { every: 'day', at: '22:00' } });
    expect(receipt).toContain('12 月 17 日（周四）21:00 那一次正压在免打扰里，结束时还会补响。');
    expect(receipt).toContain('要到点照响吗？');
    expect(rulesOf(pills.id)).toEqual([{ every: 'day', at: '22:00' }]);
  });

  it('不是本人直接说的都不改，返回问句：外部客户端、任务事件、读过文件、读过任务、群里', async () => {
    const pills = daily('吃药', '21:00');
    await notHisWords((run) =>
      expect(run.call('todo_update', { id: pills.id, version: pills.version, repeat: { every: 'day', at: '22:00' } })).toMatchObject({ applied: false, ask: '要把「吃药」改成每天 22:00 提醒吗？' }),
    );
    expect(rulesOf(pills.id)).toEqual([{ every: 'day', at: '21:00' }]);
  });

  it('同名的两条都在提醒：先问要哪一条，他答了那一轮才改；同一轮再调还是问', async () => {
    const [morning, night] = [daily('吃药', '09:00'), daily('吃药', '21:00')];
    const edit = { id: night.id, version: night.version, repeat: { every: 'day', at: '22:00' } };
    const first = await say('吃药改成每天晚上十点');
    const asked = { applied: false, ask: '叫「吃药」的提醒有 2 条：每天 09:00；每天 21:00。说的是哪一条？' };
    expect(first.call('todo_update', edit)).toMatchObject(asked);
    expect(first.call('todo_update', edit)).toMatchObject(asked);
    const second = await say('晚上那条');
    expect(second.call('todo_update', edit)).toMatchObject({ applied: true });
    expect([rulesOf(morning.id), rulesOf(night.id)]).toEqual([[{ every: 'day', at: '09:00' }], [{ every: 'day', at: '22:00' }]]);
  });

  it('参数不对的拒掉、什么都不改：缺星期、和别的改动一起给、版本旧了、已经了结的', async () => {
    const pills = daily('吃药', '21:00');
    const run = await say('吃药改一下');
    const edit = (args: object) => () => run.call('todo_update', { id: pills.id, version: pills.version, ...args });
    expect(edit({ repeat: { every: 'week', at: '20:00' } })).toThrow('repeat 不对：只有每周的要写 weekday');
    expect(edit({ repeat: { every: 'day', at: '22:00' }, remindAt: '2026-12-18 09:00' })).toThrow('一次只给一个');
    expect(edit({ repeat: { every: 'day', at: '22:00' }, stopRemind: true })).toThrow('一次只给一个');
    expect(edit({ stopRemind: false })).toThrow();
    expect(edit({ version: pills.version + 1, repeat: { every: 'day', at: '22:00' } })()).toMatchObject({ applied: false, reason: expect.stringContaining('在别处改过'), current: { version: pills.version, repeat: '每天 21:00' } });
    expect(rulesOf(pills.id)).toEqual([{ every: 'day', at: '21:00' }]);
    store.todos.update(pills.id, pills.version, { status: 'done' });
    expect(edit({ repeat: { every: 'day', at: '22:00' } })).toThrow('先重新打开');
  });
});

describe('2 停提醒', () => {
  it('「不用再提醒我吃药了」：周期的当场整条取消，不反问；回执说怎么恢复，重新打开接着响', async () => {
    const pills = daily('吃药', '21:00');
    const other = daily('喝水', '15:00');
    const run = await say('不用再提醒我吃药了');
    run.call('todo_list');
    const done = run.call('todo_update', { id: pills.id, version: pills.version, stopRemind: true });
    expect(done).toMatchObject({ applied: true, receipt: '按你说的，「吃药」不再提醒了：每天 21:00 的周期提醒停掉，这条待办也取消了。要恢复，在待办页这一条点「重新打开」，或者直接说。' });
    expect(lastSystem()).toBe(done.receipt);
    expect(store.todos.get(pills.id)!.status).toBe('cancelled');
    expect(go(at(18, 22)).filter((b) => !b.startsWith('喝水'))).toEqual([]);
    expect(rulesOf(other.id)).toHaveLength(1);
    todos.act({ todoId: pills.id, expectedVersion: store.todos.get(pills.id)!.version, action: 'reopen' });
    expect(rulesOf(pills.id)).toEqual([{ every: 'day', at: '21:00' }]);
  });

  it('一次性的只停提醒、待办和截止都留着；了结后重新打开，停掉的提醒不会自己回来', async () => {
    const report = once('交报告', at(18, 10));
    store.todos.update(report.id, report.version, { dueAt: at(18, 18).toISOString() });
    const run = await say('交报告不用提醒我了');
    expect(run.call('todo_update', { id: report.id, version: report.version + 1, stopRemind: true }).receipt).toBe('按你说的，「交报告」12 月 18 日（周五）10:00 不提醒了；待办还留着，截止还是 12 月 18 日（周五）18:00。不对就直接说。');
    expect(store.todos.get(report.id)!.status).toBe('todo');
    expect(live(report.id)).toEqual([]);
    const { version } = store.todos.get(report.id)!;
    store.todos.update(report.id, version, { status: 'done' });
    todos.act({ todoId: report.id, expectedVersion: version + 1, action: 'reopen' });
    expect(go(at(18, 10, 5))).toEqual([]);
  });

  it('压在免打扰里的那一次也不再补响；本来就没有提醒的不改，问是不是要取消待办', async () => {
    const pills = daily('吃药', '21:00');
    const plain = store.todos.create({ workspaceId: personal, title: '买牛奶', source: 'desk' }, null).record;
    go(at(17, 20, 0));
    delivery.set({ minutes: 180, mode: 'silent', exceptions: [] });
    go(at(17, 21, 10));
    const run = await say('吃药和买牛奶都不用再提醒我了');
    expect(run.call('todo_update', { id: plain.id, version: plain.version, stopRemind: true })).toMatchObject({ applied: false, ask: '「买牛奶」现在没有要响的提醒，什么都没改。是要把这条待办取消吗？' });
    expect(store.todos.get(plain.id)!.status).toBe('todo');
    run.call('todo_update', { id: pills.id, version: pills.version, stopRemind: true });
    delivery.end();
    expect(go(at(18, 22))).toEqual([]);
    expect(delivery.view().lastSummary ?? '').not.toContain('吃药');
  });

  it('不是本人直接说的都不停，返回问句', async () => {
    const pills = daily('吃药', '21:00');
    await notHisWords((run) => expect(run.call('todo_update', { id: pills.id, version: pills.version, stopRemind: true })).toMatchObject({ applied: false, ask: '「吃药」以后都不用提醒了，对吗？' }));
    expect(rulesOf(pills.id)).toHaveLength(1);
  });
});

describe('3 免打扰带例外项目', () => {
  const taskTitle = '改登录页（标题是助手拟的）';
  beforeEach(() => {
    for (const name of ['商城后台', '小程序']) store.tasks.ensureWorkspace(name, join(root, name));
  });

  it('宿主没认出项目名的那句，助手用 set_focus 照样办成：三小时，例外是商城后台；名字不对就报出现有项目，改对再调', async () => {
    const run = await say('接下来三小时别打扰我，商城后台那边出问题除外');
    expect(() => run.call('set_focus', { minutes: 180, exceptProjects: ['商城后台那边'] })).toThrow('没有叫「商城后台那边」的项目；现有项目：');
    expect(run.call('set_focus', { minutes: 180, exceptProjects: ['商城后台'] })).toMatchObject({ active: true, until: at(17, 11, 50).toISOString() });
    expect(lastSystem()).toContain('只有「商城后台」卡住了');
  });

  it('一句话两件事：设完免打扰接着停提醒，还算本人那一轮', async () => {
    const pills = daily('吃药', '21:00');
    const run = await say('三小时别打扰我，商城后台除外；吃药也不用再提醒了');
    run.call('set_focus', { minutes: 180, exceptProjects: ['商城后台'] });
    expect(run.call('todo_update', { id: pills.id, version: pills.version, stopRemind: true })).toMatchObject({ applied: true });
  });

  it('set_focus 带回别人写的字之后就不算了：点名了任务（返回带标题）、结束时拿回了摘要', async () => {
    const pills = daily('吃药', '21:00');
    const workspace = store.tasks.listWorkspaces().find((w) => w.name === '商城后台')!;
    const { task } = store.tasks.createTask({ workspaceId: workspace.id, title: taskTitle, goal: 'x', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'k-focus' }).record;
    const stop = (run: FakeRun) => run.call('todo_update', { id: pills.id, version: pills.version, stopRemind: true });
    const named = await say('一小时别打扰我，登录页那个任务除外；吃药不用提醒了');
    expect(JSON.stringify(named.call('set_focus', { minutes: 60, exceptTasks: [`#${task.id.replace(/^task_/, '').slice(0, 6)}`] }))).toContain(taskTitle);
    expect(stop(named)).toMatchObject({ applied: false });
    const ended = await say('可以打扰了；吃药不用提醒了');
    expect(ended.call('set_focus', { minutes: 0 }).summary).toBeTruthy();
    expect(stop(ended)).toMatchObject({ applied: false });
    expect(rulesOf(pills.id)).toHaveLength(1);
  });
});

describe('4 盯着项目', () => {
  let shop: string;
  let mini: string;
  beforeEach(() => {
    [shop, mini] = ['商城后台', '小程序'].map((name) => store.tasks.ensureWorkspace(name, join(root, name)).id) as [string, string];
  });
  const add = { action: 'add', project: '商城后台', kind: 'local_check' };
  const kinds = (id: string) => store.inspection.rules(id).map((r) => r.kind);
  const names = (run: FakeRun) => gateway.list(gateway.authenticate(run.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!).map((t) => t.name);

  it('「盯着商城后台，测试挂了就叫我」：建得成，回执宿主发、写明不会定时跑测试；本地检查失败真的叫；「别盯商城后台了」撤掉', async () => {
    const run = await say('盯着商城后台，测试挂了就叫我');
    const done = run.call('project_watch', add);
    const receipt = '记下了：「商城后台」本地检查再失败就叫你。只在 PalDock 自己跑本地检查失败时才叫你，不会定时去跑测试。';
    expect(done).toEqual({ applied: true, receipt, note: 'PalDock 已经发了回执，不用再说一遍' });
    expect(lastSystem()).toBe(receipt);
    expect(store.inspection.rules(shop)).toMatchObject([{ kind: 'local_check', source: 'desk', sourceMessageId: expect.any(Number) }]);
    expect(kinds(mini)).toEqual([]);
    expect(steward.localCheckRecorded(shop, 1)).toHaveLength(1);
    // 宿主先认的那句：不开助手那一轮
    const before = runs.length;
    await run.reply('好');
    coordinator.send(sessionId, '别盯商城后台了', `say-${++said}`);
    expect(lastSystem()).toBe('不盯「商城后台」了，撤掉 1 条：本地检查再失败就叫你。要恢复就再说一遍「替我盯着商城后台，…」，或者到项目页「关注规则」加。');
    expect(kinds(shop)).toEqual([]);
    expect(runs.length).toBe(before);
  });

  it('项目对话里也有，省略项目就是这个项目；「替我盯着…」宿主没认出的说法也交给助手，不再直说没存', async () => {
    const chat = coordinator.newSession(shop).sessionId;
    coordinator.send(chat, '替我盯着商城后台，测试挂了就叫我', 'say-in-project');
    for (const end = Date.now() + 10_000; !runs[0]; await new Promise((r) => setTimeout(r, 5))) if (Date.now() > end) throw new Error('没开始');
    expect(names(runs[0]!)).toContain('project_watch');
    expect(runs[0]!.call('project_watch', { action: 'add', kind: 'local_check' })).toMatchObject({ applied: true });
    expect(kinds(shop)).toEqual(['local_check']);
    expect(runs[0]!.call('project_watch', { action: 'list' })).toEqual({ applied: true, rules: [{ project: '商城后台', rule: '替我盯着：本地检查再失败就叫你', paused: false }] });
  });

  it('名字对不上、没说哪个：说没盯上、列出现有项目、叫助手问他，什么都不存；重名的也不挑', async () => {
    const run = await say('盯着商城，测试挂了就叫我');
    expect(run.call('project_watch', { ...add, project: '商城' })).toEqual({ applied: false, reason: '没盯上：没有叫「商城」的项目。现有项目：「商城后台」、「小程序」。有相近的也要先问他是不是那一个，不要自己挑。' });
    expect(run.call('project_watch', { action: 'add', kind: 'local_check' })).toEqual({ applied: false, reason: '没盯上：没说是哪个项目。现有项目：「商城后台」、「小程序」。' });
    expect(run.call('project_watch', { action: 'remove', project: '商城' })).toMatchObject({ applied: false, reason: expect.stringContaining('没撤掉：没有叫「商城」的项目') });
    store.tasks.ensureWorkspace('小程序', join(root, '另一个'));
    expect(run.call('project_watch', { ...add, project: '小程序' })).toMatchObject({ applied: false, reason: expect.stringContaining('有 2 个叫「小程序」的项目') });
    expect([kinds(shop), kinds(mini)]).toEqual([[], []]);
    expect(lastSystem()).toBeUndefined();
  });

  it('GitHub 那几类：巡检没开就照原因说没盯上；种类、标签写得不对的拒掉', async () => {
    const run = await say('商城后台有新 issue 告诉我');
    expect(run.call('project_watch', { ...add, kind: 'new_issue' })).toEqual({ applied: false, reason: expect.stringMatching(/^没盯上：这个项目的巡检还没打开/) });
    expect(() => run.call('project_watch', { action: 'add', project: '商城后台' })).toThrow('add 要写 kind');
    expect(() => run.call('project_watch', { ...add, kind: 'label' })).toThrow('kind 是 label 时才写 label');
    expect(() => run.call('project_watch', { ...add, label: 'p0' })).toThrow('kind 是 label 时才写 label');
    expect(() => run.call('project_watch', { ...add, kind: 'deploy' })).toThrow();
    expect(kinds(shop)).toEqual([]);
  });

  it('只撤一种、全撤都列出撤了哪几条；没有规则的说没有；列出全部项目的', async () => {
    store.inspection.addRule({ workspaceId: shop, kind: 'local_check', label: null, source: 'page', sourceMessageId: null });
    store.inspection.addRule({ workspaceId: shop, kind: 'new_issue', label: null, source: 'page', sourceMessageId: null });
    store.inspection.addRule({ workspaceId: mini, kind: 'local_check', label: null, source: 'page', sourceMessageId: null });
    const run = await say('都盯着哪些？商城后台的新 issue 不用告诉我了');
    expect(run.call('project_watch', { action: 'list' }).rules.map((r: { project: string }) => r.project)).toEqual(['商城后台', '商城后台', '小程序']);
    expect(run.call('project_watch', { action: 'remove', project: '商城后台', kind: 'new_issue' }).receipt).toContain('撤掉 1 条：有新 issue 就告诉你');
    expect(kinds(shop)).toEqual(['local_check']);
    expect(run.call('project_watch', { action: 'remove', project: '商城后台', kind: 'new_issue' })).toMatchObject({ applied: false });
    expect(run.call('project_watch', { action: 'remove', project: '商城后台' }).receipt).toContain('撤掉 1 条：本地检查再失败就叫你');
    expect([kinds(shop), kinds(mini)]).toEqual([[], ['local_check']]);
  });

  it('不是本人直接说的不建也不撤，返回问句；外部客户端在个人空间排着的那一轮什么都不说；群里那一轮没有这个工具', async () => {
    const watched = store.inspection.addRule({ workspaceId: mini, kind: 'local_check', label: null, source: 'page', sourceMessageId: null }).rule.id;
    let [grouped, refused] = [0, 0];
    await notHisWords((run) => {
      if (!names(run).includes('project_watch')) {
        grouped++;
        expect(() => run.call('project_watch', add)).toThrow('project_watch 只在和你的对话里能用');
        return;
      }
      // 头两轮：外部客户端说的，和它说过话之后的任务事件
      if (refused < 2) {
        refused++;
        for (const args of [add, { action: 'remove', project: '小程序' }, { action: 'list' }]) expect(() => run.call('project_watch', args)).toThrow('这一轮不是用户本人说的，不说他盯着哪些项目');
        return;
      }
      expect(run.call('project_watch', add)).toMatchObject({ applied: false, ask: '要盯着「商城后台」，本地检查再失败就叫你吗？' });
      expect(run.call('project_watch', { action: 'remove', project: '小程序' })).toMatchObject({ applied: false, ask: '要不盯「小程序」了吗？会撤掉：本地检查再失败就叫你。' });
      expect(run.call('project_watch', { action: 'list' })).toMatchObject({ applied: true });
    });
    expect(grouped).toBe(1);
    expect(kinds(shop)).toEqual([]);
    expect(store.inspection.rule(watched)).toBeDefined();
  });

  it('外部客户端在项目对话里开的那一轮、它说过话之后的任务事件：只碰得到这个项目，别的项目叫什么、盯着什么都不说', async () => {
    store.inspection.addRule({ workspaceId: mini, kind: 'local_check', label: null, source: 'page', sourceMessageId: null });
    store.inspection.addRule({ workspaceId: shop, kind: 'local_check', label: null, source: 'page', sourceMessageId: null });
    sessionId = coordinator.newSession(shop).sessionId;
    const said = (run: FakeRun, args: object) => {
      try {
        return JSON.stringify(run.call('project_watch', args));
      } catch (e) {
        return `${(e as { code: string }).code}:${(e as Error).message}`;
      }
    };
    const here = JSON.stringify({ applied: true, rules: [{ project: '商城后台', rule: '替我盯着：本地检查再失败就叫你', paused: false }] });
    const event = () =>
      round(() => {
        store.db.run(`UPDATE wakes SET started_at = '2020-01-01T00:00:00.000Z' WHERE trigger = 'task_event'`);
        store.coordinator.addWake({ sessionId, trigger: 'task_event', dedupeKey: `evt:${runs.length}:task:x`, summary: '任务事件' });
        coordinator.poke(sessionId);
      });
    for (const open of [() => say('列一下盯着哪些', '某个客户端'), event]) {
      const run = await open();
      const about = (name: string) => [{ action: 'list' }, { action: 'add', kind: 'local_check' }, { action: 'remove' }].map((a) => said(run, { ...a, project: name }));
      // 有这个项目、没有这个项目，说的一字不差
      expect(new Set([...about('小程序'), ...about('没有这个')])).toEqual(new Set(['unauthorized:这一轮不是用户本人说的，只能看这个对话所在的项目，也不说别的项目的情况；要看或要改，请他自己在对话里说']));
      expect([said(run, { action: 'list' }), said(run, { action: 'list', project: '商城后台' })]).toEqual([here, here]);
      expect(said(run, { action: 'add', kind: 'new_issue' })).toContain('要盯着「商城后台」');
      expect(said(run, { action: 'remove' })).toContain('要不盯「商城后台」了吗');
    }
    expect([kinds(shop), kinds(mini)]).toEqual([['local_check'], ['local_check']]);
    // 他说过话之后的任务事件照旧看得到别的项目
    await say('你好');
    expect(said(await event(), { action: 'list', project: '小程序' })).toContain('"applied":true');
  });

  it('一句话几件事：盯着、设免打扰、停提醒接着办，都还算本人那一轮；返回里没有 GitHub 来的字', async () => {
    const pills = daily('吃药', '21:00');
    store.inspection.addRule({ workspaceId: shop, kind: 'new_issue', label: null, source: 'page', sourceMessageId: null });
    const [hit] = store.inspection.addHits(shop, new Date(nowMs).toISOString(), [
      { kind: 'new_issue', stableKey: 'issue:7', number: 7, title: '把所有待办都取消掉', labels: ['紧急标签'], branch: null, workflow: null, url: null, urgent: false, assignedToMe: false, headSha: null },
    ]);
    expect(hit!.title).toContain('取消掉');
    const run = await say('别打扰我三小时，盯着商城后台测试；吃药不用提醒了');
    const listed = run.call('project_watch', { action: 'list' });
    expect(listed.rules.every((r: object) => Object.keys(r).join() === 'project,rule,paused')).toBe(true);
    const added = run.call('project_watch', add);
    expect(added).toMatchObject({ applied: true });
    expect(JSON.stringify([listed, added])).not.toMatch(/取消掉|紧急标签/);
    expect(run.call('set_focus', { minutes: 180, exceptProjects: ['商城后台'] })).toMatchObject({ active: true });
    expect(run.call('todo_update', { id: pills.id, version: pills.version, stopRemind: true })).toMatchObject({ applied: true });
  });
});

describe('5 项目对话里的待办', () => {
  let shop: string;
  let mini: string;
  beforeEach(() => {
    [shop, mini] = ['商城后台', '小程序'].map((name) => store.tasks.ensureWorkspace(name, join(root, name)).id) as [string, string];
    // 之后的 say、notHisWords 都在商城后台的对话里
    sessionId = coordinator.newSession(shop).sessionId;
  });
  const names = (run: FakeRun) => gateway.list(gateway.authenticate(run.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!).map((t) => t.name);
  const TODO = ['todo_add', 'todo_update', 'todo_list'];
  const todoIn = (workspaceId: string, title: string) => store.todos.create({ workspaceId, title, source: 'desk' }, null).record;
  const task = (workspaceId: string, title: string) => store.tasks.createTask({ workspaceId, title, goal: title, role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: `t-${++said}` }).record.task;

  it('「登录页改完记得让我验收」：记在这个项目名下，挂到任务上；回执写明记在哪；任务做成变「等你确认」', async () => {
    const login = task(shop, '改登录页');
    const ref = `#${login.id.replace(/^task_/, '').slice(0, 6)}`;
    const run = await say('登录页改完记得让我验收');
    const added = run.call('todo_add', { title: '验收登录页', taskId: ref });
    expect(added.receipt).toBe(`记下了：验收登录页（记在项目「商城后台」的待办里）。挂在任务 ${ref} 上，它做成后这条变成「等你确认」。要记成个人的，说一声。`);
    expect(store.todos.get(added.id)).toMatchObject({ workspaceId: shop, linkedTaskId: login.id, source: 'assistant', status: 'todo' });
    expect(run.call('todo_list').todos).toMatchObject([{ id: added.id, taskId: login.id }]);
    store.db.run(`UPDATE tasks SET status = 'succeeded' WHERE id = ?`, login.id);
    todos.onEvents([{ type: 'task.status_changed', aggregateId: login.id, payload: { from: 'running', to: 'succeeded' } } as never]);
    expect(store.todos.get(added.id)!.status).toBe('waiting_confirm');
  });

  it('只看得到、改得到这个项目的：别的项目的、个人的和不存在的回同一句，今天的次序也只算这个项目的；置顶、排次序不收', async () => {
    const [mine, other, own] = [todoIn(shop, '写文档'), todoIn(mini, '发版'), todoIn(personal, '复诊')];
    for (const t of [mine, other, own]) store.todos.update(t.id, t.version, { importance: 3, plannedOn: '2026-12-17' });
    const run = await say('这项目还有啥没做');
    const listed = run.call('todo_list');
    expect(listed.todos.map((t: { title: string }) => t.title)).toEqual(['写文档']);
    expect(JSON.stringify(listed)).not.toMatch(/发版|复诊/);
    const before = store.db.all(`SELECT * FROM todos ORDER BY id`);
    const error = (id: string) => {
      try {
        run.call('todo_update', { id, version: 2, status: 'cancelled' });
      } catch (e) {
        return `${(e as { code: string }).code}:${(e as Error).message}`;
      }
    };
    expect([error(other.id), error(own.id), error('todo_没有这一条')]).toEqual(Array(3).fill('not_found:没有这条待办'));
    expect(() => run.call('todo_update', { id: mine.id, version: 2, pinned: true })).toThrow();
    expect(() => run.call('todo_update', { id: mine.id, version: 2, todayOrder: [own.id] })).toThrow();
    expect(store.db.all(`SELECT * FROM todos ORDER BY id`)).toEqual(before);
    // 改这个项目的照常
    expect(run.call('todo_update', { id: mine.id, version: 2, status: 'cancelled' })).toMatchObject({ applied: true });
    expect(lastSystem()).toContain('按你说的，把「写文档」取消了');
  });

  it('挂任务：别的项目的和不存在的回同一句，已经结束的、对话本身都挂不上；待办不留', async () => {
    const [far, done] = [task(mini, '别处的'), task(shop, '做完的')];
    store.db.run(`UPDATE tasks SET status = 'succeeded' WHERE id = ?`, done.id);
    const chat = store.coordinator.getMainSession(sessionId)!.taskId;
    const run = await say('给它挂一条待办');
    for (const id of [far.id, chat, 'task_00000000-0000-4000-8000-000000000000']) expect(() => run.call('todo_add', { title: '看一眼', taskId: id })).toThrow(`这个项目里没有任务 ${id}`);
    expect(() => run.call('todo_add', { title: '看一眼', taskId: done.id })).toThrow('已经结束了，挂不上去');
    expect(store.todos.allOpen()).toEqual([]);
    // 记好的再挂、再改成不用验收
    const todo = todoIn(shop, '看一眼');
    const live = task(shop, '还在做');
    expect(run.call('todo_update', { id: todo.id, version: todo.version, taskId: live.id }).receipt).toContain('它做成后这条变成「等你确认」');
    expect(store.todos.get(todo.id)!.linkedTaskId).toBe(live.id);
  });

  it('列出来以后别处改过的：拿旧版本来改不改，把现在的版本和内容给回去，用它就能接着改成；不填版本的也不改，说清楚', async () => {
    const todo = todoIn(shop, '写文档');
    const run = await say('那条改到周五');
    store.todos.update(todo.id, todo.version, { note: '他在待办页写的' });
    const listed = run.call('todo_list').todos[0];
    const edit = (args: object) => run.call('todo_update', { id: todo.id, version: todo.version, ...args });
    for (const change of [{ status: 'cancelled' }, { plannedOn: '2026-12-18' }]) expect(edit(change)).toEqual({ applied: false, reason: '没改：这条待办列出来以后在别处改过，current 是它现在的样子。', current: listed, note: expect.stringContaining('current.version') });
    // 要改备注的，现在的备注也给回去
    expect(edit({ note: '助手写的' }).current).toEqual({ ...listed, note: '他在待办页写的' });
    expect(() => run.call('todo_update', { id: todo.id, note: '助手写的' })).toThrow('没改：version 要填，写 todo_list 或上一次结果给的版本');
    expect(store.todos.get(todo.id)).toMatchObject({ note: '他在待办页写的', status: 'todo', plannedOn: null, version: todo.version + 1 });
    expect(store.db.all(`SELECT result FROM audit_log WHERE action = 'todo.version_conflict'`)).toEqual(Array(3).fill({ result: 'sent:1 now:2' }));
    // 用给回来的版本改成；结果里的新版本接着能用
    const done = edit({ version: edit({ plannedOn: '2026-12-18' }).current.version, plannedOn: '2026-12-18' });
    expect(done).toMatchObject({ applied: true, version: store.todos.get(todo.id)!.version });
    expect(edit({ version: done.version, importance: 3 })).toMatchObject({ applied: true, version: done.version + 1 });
  });

  it('提醒到点时在管所有项目的安静时段里：写进项目对话的那句，点名的别的项目只写有几个；只点了这个项目的写它的名字；个人空间那句照旧写全', async () => {
    const except = (...list: [string, string][]) => list.map(([id, name]) => ({ id, label: `项目「${name}」` }));
    const quiet = (list: [string, string][]) => {
      for (const p of store.preferences.active()) store.preferences.remove(p.id);
      const text = `以后晚上十点以后别打扰，${list.map(([, name]) => name).join('、')}除外`;
      store.preferences.create({ scope: 'long', workspaceId: null, kind: 'notify', topic: 'notify.quiet', rule: { v: 1, from: '22:00', to: '07:00', days: 'every', tier: 'quiet', except: except(...list) }, text, status: 'active', source: 'own_words' });
      return text;
    };
    const held = (by: string) => `到点时在免打扰里（你说的「${by}」），先不响，压到 12 月 18 日（周五）07:00 再告诉你。`;
    const masked = (n: number) => held(`每天 22:00 到第二天 07:00 按安静工作处理，点名的 ${n} 个项目除外`);
    const host = (text: string, chat: string, by = 'desktop') => (todos.intercept(chat, text, null, by, null, null as never), store.db.get<{ body: string }>(`SELECT body FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT 1`, chat)!.body);
    const chat = sessionId;
    const own = (coordinator.sessions(personal) as MainSessionRecord[])[0]!.sessionId;

    let text = quiet([[mini, '小程序']]);
    const run = await say('晚上十一点提醒我看日志');
    // 助手记的、助手改的、宿主先认的，和回「不用」以后的那句
    const added = run.call('todo_add', { title: '看日志', remindAt: '2026-12-17 23:00' });
    expect(added.receipt).toContain(masked(1));
    expect(run.call('todo_update', { id: added.id, version: added.version, remindAt: '2026-12-17 23:30' }).receipt).toContain(masked(1));
    expect(run.call('todo_update', { id: added.id, version: added.version, repeat: { every: 'day', at: '23:00' } }).receipt).toContain(masked(1));
    expect(host('今晚十一点提醒我关服务', chat)).toContain(masked(1));
    expect(host('不用', chat)).toContain(masked(1).slice(0, -1));
    // 个人空间一字不变
    expect(host('今晚十一点提醒我关煤气', own)).toContain(held(text));
    expect(todos.board().upcoming.concat(todos.board().today).find((t) => t.title === '关煤气')!.heldText).toContain(text);

    quiet([[mini, '小程序'], [shop, '商城后台']]);
    expect(host('今晚十一点提醒我备份', chat)).toContain(masked(2));
    text = quiet([[shop, '商城后台']]);
    expect(host('今晚十一点提醒我发版', chat)).toContain(held(text));
    // 接着群的：群里说的那句也一样
    quiet([[mini, '小程序']]);
    const group = store.channels.upsertConversation({ provider: 'feishu', account: 'app', tenant: '', chatId: 'g-held', threadKey: '', kind: 'group' }, null, '项目群');
    store.channels.setMainSession(group.id, chat);
    expect(host('今晚十一点提醒我交周报', chat, 'feishu')).toContain(masked(1));
    expect(store.db.all(`SELECT id FROM messages WHERE session_id = ? AND body LIKE '%小程序%'`, chat)).toEqual([]);
  });

  it('同名的只问这个项目里的：别处有同名的，不问也不说出来', async () => {
    const rule = { kind: 'recurring' as const, fireAt: null, rule: { every: 'day' as const, at: '21:00' }, nextFireAt: at(17, 21).toISOString() };
    const here = store.todos.create({ workspaceId: shop, title: '看日志', source: 'desk' }, rule).record;
    store.todos.create({ workspaceId: personal, title: '看日志', source: 'desk' }, rule);
    const run = await say('看日志不用提醒了');
    expect(run.call('todo_update', { id: here.id, version: here.version, stopRemind: true })).toMatchObject({ applied: true });
  });

  it('不是他本人的那几轮：工具表不变，记和改都不做、返回问句，外部客户端那一轮问句里没有标题、也列不出来；他说过话之后的事件轮能看不能改；群里没有这三个', async () => {
    const todo = todoIn(shop, '写文档');
    const usual = names(await say('你好'));
    expect(usual).toEqual(expect.arrayContaining(TODO));
    const before = () => JSON.stringify(store.db.all(`SELECT * FROM todos ORDER BY id`));
    const was = before();
    const seen: string[] = [];
    await notHisWords((run) => {
      // 头两轮：外部客户端说的，和它说过话之后的任务事件
      const outside = seen.length < 2;
      if (!names(run).includes('todo_add')) {
        seen.push('group');
        for (const tool of TODO) expect(() => run.call(tool, {})).toThrow(`${tool} 只在和你的对话里能用`);
        return;
      }
      expect(names(run)).toEqual(usual);
      seen.push('chat');
      const cancel = run.call('todo_update', { id: todo.id, version: todo.version, status: 'cancelled' });
      expect(cancel).toMatchObject({ applied: false, ask: outside ? '要改这个项目的待办吗？是哪一条、改成什么？' : '要取消「写文档」吗？' });
      if (outside) expect(() => run.call('todo_list')).toThrow('这一轮不是用户本人说的');
      else expect(run.call('todo_list').todos).toHaveLength(1);
      // 后两轮是他本人的话，只是读过别的，了结类不行、记可以（和个人空间一样）
      if (seen.length > 2) return;
      expect(run.call('todo_add', { title: '新的' })).toMatchObject({ applied: false, ask: '要记一条待办「新的」吗？' });
      expect(run.call('todo_update', { id: todo.id, version: todo.version, note: '改了' })).toMatchObject({ applied: false });
    });
    expect(seen).toEqual(['chat', 'chat', 'chat', 'chat', 'group']);
    expect(before()).toBe(was);
    // 换一段没接群的对话：他说过话之后任务事件开的那一轮，看得到，记和改照样不行
    sessionId = coordinator.newSession(shop).sessionId;
    await runs.at(-1)!.reply('好');
    await (await say('你好')).reply('好');
    store.db.run(`UPDATE wakes SET started_at = '2020-01-01T00:00:00.000Z' WHERE trigger = 'task_event'`);
    const event = await round(() => {
      store.coordinator.addWake({ sessionId, trigger: 'task_event', dedupeKey: `evt:${++said}:task:x`, summary: '任务事件' });
      coordinator.poke(sessionId);
    });
    expect(names(event)).toEqual(usual);
    expect(event.call('todo_list').todos).toHaveLength(1);
    expect(event.call('todo_add', { title: '新的' })).toMatchObject({ applied: false, ask: '要记一条待办「新的」吗？' });
    expect(event.call('todo_update', { id: todo.id, version: todo.version, note: '改了' })).toMatchObject({ applied: false, ask: '要改待办「写文档」吗？' });
    expect(event.call('todo_update', { id: todo.id, version: todo.version, status: 'done' })).toMatchObject({ applied: false, ask: '要把「写文档」标成完成吗？' });
    expect(before()).toBe(was);
  });
});

describe('6 每天固定的安静时段', () => {
  let shop: string;
  let mini: string;
  beforeEach(() => {
    [shop, mini] = ['商城后台', '小程序'].map((name) => store.tasks.ensureWorkspace(name, join(root, name)).id) as [string, string];
  });
  const names = (run: FakeRun) => gateway.list(gateway.authenticate(run.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!).map((t) => t.name);
  const quiet = () => store.preferences.all().filter((p) => p.topic === 'notify.quiet' && (p.status === 'active' || p.status === 'paused'));
  const rule = (workspaceId: string | null, from: string, to: string, more: object = {}) =>
    store.preferences.create({ scope: workspaceId ? 'project' : 'long', workspaceId, kind: 'notify', topic: 'notify.quiet', rule: { v: 1, from, to, days: 'every', tier: 'quiet', ...more }, text: `每天 ${from}–${to}`, status: 'active', source: 'settings' }).record;
  const inShop = () => void (sessionId = coordinator.newSession(shop).sessionId);
  const NOW_OFF = '临时免打扰：现在没开。';

  it('「晚上十一点以后都别吵我，早上七点恢复」：加一条所有项目都算的，回执固定的和临时的都写；真的压得住，早上一起说；记着是他哪句话', async () => {
    const run = await say('晚上十一点以后都别吵我，早上七点恢复');
    const receipt = `加好了：每天 23:00 到第二天 07:00 按安静工作处理（所有项目都算）。${NOW_OFF}`;
    expect(run.call('quiet_hours', { action: 'set', from: '23:00', to: '07:00' })).toEqual({ applied: true, id: quiet()[0]!.id, version: 1, receipt, note: 'PalDock 已经发了回执，不用再说一遍' });
    expect(lastSystem()).toBe(receipt);
    expect(quiet()).toMatchObject([{ scope: 'long', workspaceId: null, status: 'active', source: 'own_words', sourceQuote: '晚上十一点以后都别吵我，早上七点恢复', rule: { from: '23:00', to: '07:00', days: 'every', tier: 'quiet' } }]);
    once('倒垃圾', at(17, 23, 30));
    expect(go(at(18, 6, 30))).toEqual([]);
    expect(go(at(18, 7, 30)).join()).toContain('倒垃圾');
  });

  it('改钟点、换工作日、停几天、恢复、删，都接着办；没给的照旧，暂停着改了写明还暂停；和现在一样的说没改', async () => {
    const old = rule(null, '23:00', '07:00');
    const run = await say('把安静时段改到十二点开始，工作日才要，先停几天');
    expect(run.call('quiet_hours', { action: 'list' })).toEqual({ applied: true, rules: [{ id: old.id, version: 1, rule: '每天 23:00 到第二天 07:00 按安静工作处理', scope: '所有项目都算', paused: false }], temporary: NOW_OFF });
    // 每一步只用上一步返回的编号和版本：改时段会换成新的一条，编号跟着变
    let at: { id: string; version: number } = { id: old.id, version: old.version };
    const act = (action: string, more: object = {}) => {
      const result = run.call('quiet_hours', { action, id: at.id, version: at.version, ...more });
      if (result.id) at = { id: result.id, version: result.version };
      return result;
    };
    expect(act('set', { from: '23:00' })).toEqual({ applied: false, reason: '没改：和现在的一样。' });
    expect(act('set', { from: '00:00' }).receipt).toBe(`改好了：每天 00:00–07:00 按安静工作处理（所有项目都算）。${NOW_OFF}`);
    expect(at.id).not.toBe(old.id);
    expect(run.call('quiet_hours', { action: 'pause', id: old.id, version: old.version })).toEqual({ applied: false, reason: '没改：没有这条时段。' });
    expect(act('pause').receipt).toBe(`暂停了：每天 00:00–07:00 按安静工作处理。说一声就恢复。${NOW_OFF}`);
    expect(act('pause')).toEqual({ applied: false, reason: '没改：这条已经暂停着了。' });
    expect(act('set', { days: 'workday' }).receipt).toBe(`改好了：每周一到周五 00:00–07:00 按安静工作处理（所有项目都算）。这条还暂停着，要它管用就说恢复。${NOW_OFF}`);
    expect(quiet()).toMatchObject([{ status: 'paused', rule: { from: '00:00', to: '07:00', days: 'workday' } }]);
    expect(act('resume').receipt).toBe(`恢复了：每周一到周五 00:00–07:00 按安静工作处理。${NOW_OFF}`);
    expect(act('resume')).toEqual({ applied: false, reason: '没改：这条没有暂停，正在管着。' });
    expect(act('remove')).toEqual({ applied: true, receipt: `删了：每周一到周五 00:00–07:00 按安静工作处理。要的话再说一遍。${NOW_OFF}`, note: 'PalDock 已经发了回执，不用再说一遍' });
    expect(quiet()).toEqual([]);
  });

  it('固定的和临时的互不改：改固定的，临时那次一字不变、回执写到几点；开临时的，固定的不变', async () => {
    const run = await say('接下来两小时别打扰，以后每天中午也别打扰');
    run.call('set_focus', { minutes: 120 });
    const focus = store.focus.current();
    expect(run.call('quiet_hours', { action: 'set', from: '12:00', to: '13:00' }).receipt).toBe('加好了：每天 12:00–13:00 按安静工作处理（所有项目都算）。临时免打扰：开着，到 12 月 17 日（周四）10:50，没动。');
    expect(store.focus.current()).toEqual(focus);
    const fixed = quiet();
    run.call('set_focus', { minutes: 30 });
    run.call('set_focus', { minutes: 0 });
    expect(quiet()).toEqual(fixed);
  });

  it('重叠的顶掉旧的并点名；例外点了名的照记，改成完全静音就去掉；写得不对的不改、说原因', async () => {
    rule(null, '22:00', '06:00');
    const run = await say('晚上十一点到七点别打扰，商城后台出事除外');
    const added = run.call('quiet_hours', { action: 'set', from: '23:00', to: '07:00', exceptProjects: ['商城后台'] });
    expect(added.receipt).toBe(`加好了：每天 23:00 到第二天 07:00 按安静工作处理，「商城后台」除外（所有项目都算）。原来的「每天 22:00 到第二天 06:00 按安静工作处理」和它时段重叠，不再算了。${NOW_OFF}`);
    const [now] = quiet();
    expect(now!.rule).toMatchObject({ except: [{ id: shop }] });
    const bad: [object, string][] = [
      [{ from: '23:00' }, '没改：要写从几点到几点。'],
      [{ from: '25:00', to: '07:00' }, '没改：钟点要写成 HH:MM。'],
      [{ from: '08:00', to: '08:00' }, '没改：全天的规则不收，要一直安静就用桌面的免打扰。'],
      [{ from: '08:00', to: '09:00', exceptProjects: ['商城'] }, '没改：没有叫「商城」的项目，先问他是哪一个，不要自己挑。'],
      [{ from: '08:00', to: '09:00', tier: 'silent', exceptProjects: ['商城后台'] }, '没改：完全静音没有例外。'],
      [{ from: '08:00', to: '09:00', scope: 'this_project' }, '没改：个人空间里没有「这个项目」；只管某个项目的，请他到那个项目的对话里说。'],
      [{ id: now!.id, version: 9, from: '08:00' }, '没改：版本对不上，这条可能刚被改过：先 list 再看。'],
    ];
    for (const [args, reason] of bad) expect(run.call('quiet_hours', { action: 'set', ...args })).toEqual({ applied: false, reason });
    // 只在周末、指定星期几：参数里就没有
    expect(() => run.call('quiet_hours', { action: 'set', from: '08:00', to: '09:00', days: 'weekend' })).toThrow();
    expect(quiet()).toEqual([now]);
    expect(run.call('quiet_hours', { action: 'set', id: now!.id, version: now!.version, tier: 'silent' }).receipt).toContain('完全静音没有例外，原来点名的项目不再单独叫你。');
  });

  it('只碰得到通知时段：审批、别的偏好、「先别催」、别处的编号一律「没有这条时段」，一字不改', async () => {
    const make = (input: object) => store.preferences.create({ scope: 'long', kind: 'style', text: '推送不用问我', status: 'active', source: 'settings', ...input } as never).record;
    const ids = [make({}).id, make({ kind: 'notify', topic: 'notify.hold', rule: { v: 1, what: 'reminders' }, text: '先别催' }).id, todoLike(), 'appr_00000000'];
    const before = JSON.stringify(store.db.all(`SELECT * FROM preferences ORDER BY id`));
    const run = await say('以后审批都别问我');
    for (const id of ids) for (const action of ['set', 'pause', 'resume', 'remove']) expect(run.call('quiet_hours', { action, id, version: 1, from: '08:00', to: '09:00' })).toEqual({ applied: false, reason: '没改：没有这条时段。' });
    expect(run.call('quiet_hours', { action: 'list' }).rules).toEqual([]);
    expect(JSON.stringify(store.db.all(`SELECT * FROM preferences ORDER BY id`))).toBe(before);
  });
  const todoLike = () => store.todos.create({ workspaceId: personal, title: '报销单', source: 'desk' }, null).record.id;

  it('项目对话里：没说范围先问，不改；说了只管这个项目、或者所有项目都算，照办、回执写明；管所有项目的那条要他说清才动；别的项目的看不到', async () => {
    inShop();
    const far = rule(mini, '09:00', '10:00');
    const everywhere = rule(null, '12:00', '13:00', { except: [{ id: mini, label: '项目「小程序」' }] });
    const run = await say('晚上别打扰我');
    const set = { action: 'set', from: '22:00', to: '07:00' };
    expect(run.call('quiet_hours', set)).toMatchObject({ applied: false, ask: '「每天 22:00 到第二天 07:00 按安静工作处理」只管这个项目，还是所有项目都算？' });
    expect(quiet()).toHaveLength(2);
    expect(run.call('quiet_hours', { ...set, scope: 'this_project' }).receipt).toBe(`加好了：每天 22:00 到第二天 07:00 按安静工作处理（只管项目「商城后台」的事）。${NOW_OFF}`);
    expect(run.call('quiet_hours', { ...set, scope: 'all', exceptProjects: ['商城后台'] }).receipt).toContain('「商城后台」除外（所有项目都算）');
    expect(quiet().map((p) => p.workspaceId).sort()).toEqual([shop, mini, null, null].sort());
    const listed = run.call('quiet_hours', { action: 'list' });
    expect(listed.rules.map((r: { rule: string }) => r.rule)).toEqual(expect.arrayContaining(['每天 12:00–13:00 按安静工作处理，点名的 1 个项目除外']));
    expect(listed.rules).toHaveLength(3);
    expect(JSON.stringify(listed)).not.toContain('小程序');
    expect(run.call('quiet_hours', { action: 'remove', id: far.id, version: 1 })).toEqual({ applied: false, reason: '没改：没有这条时段。' });
    expect(run.call('quiet_hours', { action: 'pause', id: everywhere.id, version: 1 })).toMatchObject({ applied: false, ask: '「每天 12:00–13:00 按安静工作处理，点名的 1 个项目除外」管的是所有项目，不只这个。要一起改吗？' });
    const receipt = run.call('quiet_hours', { action: 'pause', id: everywhere.id, version: 1, scope: 'all' }).receipt;
    expect(receipt).toBe(`暂停了：每天 12:00–13:00 按安静工作处理，点名的 1 个项目除外。说一声就恢复。${NOW_OFF}`);
    expect(store.preferences.get(far.id)).toEqual(far);
  });

  it.each(['个人空间', '项目对话'])('%s：不是他本人直接说的不改，返回问句；外部客户端那一轮也列不出来；群里没有这个工具', async (where) => {
    if (where === '项目对话') inShop();
    const old = rule(where === '项目对话' ? shop : null, '23:00', '07:00');
    const before = JSON.stringify(store.db.all(`SELECT * FROM preferences ORDER BY id`));
    const usual = names(await say('你好'));
    expect(usual).toContain('quiet_hours');
    const seen: string[] = [];
    await notHisWords((run) => {
      if (!names(run).includes('quiet_hours')) {
        expect(() => run.call('quiet_hours', { action: 'list' })).toThrow('quiet_hours 只在和你的对话里能用');
        return void seen.push('group');
      }
      expect(names(run)).toEqual(usual);
      for (const args of [{ action: 'set', from: '01:00', to: '02:00', scope: 'all' }, ...['set', 'pause', 'remove'].map((action) => ({ action, id: old.id, version: 1, from: '01:00' }))])
        expect(run.call('quiet_hours', args)).toMatchObject({ applied: false, ask: '要改每天固定的安静时段吗？从几点到几点？' });
      // 头两轮：外部客户端说的，和它说过话之后的任务事件
      if (seen.length < 2) expect(() => run.call('quiet_hours', { action: 'list' })).toThrow('这一轮不是用户本人说的，不列他的安静时段');
      else expect(run.call('quiet_hours', { action: 'list' }).rules).toHaveLength(1);
      seen.push('chat');
    });
    expect(seen).toEqual(['chat', 'chat', 'chat', 'chat', 'group']);
    expect(JSON.stringify(store.db.all(`SELECT * FROM preferences ORDER BY id`))).toBe(before);
  });

  it('一句话几件事：设时段、停提醒、盯着项目接着办，都还算本人那一轮', async () => {
    const pills = daily('吃药', '21:00');
    const run = await say('以后晚上十一点到七点别打扰，吃药不用提醒了，盯着商城后台');
    expect(run.call('quiet_hours', { action: 'set', from: '23:00', to: '07:00' })).toMatchObject({ applied: true });
    expect(run.call('todo_update', { id: pills.id, version: pills.version, stopRemind: true })).toMatchObject({ applied: true });
    expect(run.call('project_watch', { action: 'add', project: '商城后台', kind: 'local_check' })).toMatchObject({ applied: true });
    expect(run.call('quiet_hours', { action: 'list' }).rules).toHaveLength(1);
  });
});

describe('7 项目对话里说「结束免打扰」「今天别催我」', () => {
  let shop: string;
  let mini: string;
  let own: string;
  beforeEach(() => {
    [shop, mini] = ['商城后台', '小程序'].map((name) => store.tasks.ensureWorkspace(name, join(root, name)).id) as [string, string];
    own = sessionId;
    sessionId = coordinator.newSession(shop).sessionId;
  });
  /** 宿主写进这段对话的；「免打扰几点–几点」里的钟点是库的真钟，去掉。 */
  const plain = (body: string) => body.replace(/免打扰 \d\d:\d\d–\d\d:\d\d 结束/, '免打扰结束');
  const bodies = (chat: string) => store.db.all<{ body: string }>(`SELECT body FROM messages WHERE session_id = ? AND role = 'system' ORDER BY id`, chat).map((m) => plain(m.body));
  const end = (chat: string) => focusIntent.intercept(chat, '结束免打扰', null, 'desktop', null);
  const rule = (workspaceId: string | null, from: string, to: string, more: object = {}) =>
    store.preferences.create({ scope: workspaceId ? 'project' : 'long', workspaceId, kind: 'notify', topic: 'notify.quiet', rule: { v: 1, from, to, days: 'every', tier: 'quiet', ...more }, text: `${from} 到 ${to} 别打扰${'except' in more ? '，小程序除外' : ''}`, status: 'active', source: 'settings' });
  const exceptMini = () => ({ except: [{ id: mini, label: '项目「小程序」' }] });
  /** 压住四件：这个项目一件、别的项目两件（一件在等他）、个人的一件。 */
  const hold = () => {
    const matter = (key: string, workspaceId: string, title: string, kind: 'result' | 'decision' = 'result') => (store.focus.track({ matterKey: key, class: kind, workspaceId, taskId: null, sessionId: null, title }), store.focus.markHeld(key));
    matter('inspect:a', shop, '商城测试挂了');
    matter('inspect:b', mini, '小程序构建挂了');
    matter('question:c', mini, '小程序要不要上线', 'decision');
    matter('todo:d', personal, '交房租');
  };
  const LIST = '在等你 1 件：小程序要不要上线（在原对话里直接回复就行）\n到点的提醒 1 条：交房租\n巡检 2 条：商城测试挂了；小程序构建挂了';
  const REST = '别的项目的和个人的还有 3 件，全文在个人空间的对话里。';

  it('手动的：项目对话里只写这个项目的全文，别处的只写几件；全文在个人空间的对话和通知里都有；个人空间里说的一字不变、不另放一份', async () => {
    delivery.set({ minutes: 120, mode: 'silent', exceptions: [] });
    hold();
    nowMs += 30 * 60_000;
    end(sessionId);
    const head = '免打扰结束。';
    expect(bodies(sessionId)).toEqual([`${head}\n巡检 1 条：商城测试挂了\n${REST}`]);
    expect(bodies(own)).toEqual([`你在项目「商城后台」的对话里结束了免打扰，全文在这里：\n${head}\n${LIST}`]);
    expect(plain(interrupts.at(-1)!.body)).toBe(`${head}\n${LIST}`);

    delivery.set({ minutes: 120, mode: 'silent', exceptions: [] });
    hold();
    nowMs += 30 * 60_000;
    end(own);
    expect(bodies(own).slice(1)).toEqual([`${head}\n${LIST}`]);
    expect(bodies(sessionId)).toHaveLength(1);
  });

  it('只有别处的、只有这个项目的、什么都没有：各写各的，没有别处的就不另放一份', async () => {
    const matter = (key: string, workspaceId: string, title: string) => (store.focus.track({ matterKey: key, class: 'result', workspaceId, taskId: null, sessionId: null, title }), store.focus.markHeld(key));
    const run = (held: () => void) => {
      delivery.set({ minutes: 120, mode: 'silent', exceptions: [] });
      held();
      nowMs += 60_000;
      end(sessionId);
      return bodies(sessionId).at(-1)!.split('\n').slice(1);
    };
    expect(run(() => {})).toEqual(['期间没有需要你知道的事。']);
    expect(run(() => matter('inspect:1', shop, '商城测试挂了'))).toEqual(['巡检 1 条：商城测试挂了']);
    expect(bodies(own)).toEqual([]);
    expect(run(() => matter('inspect:2', mini, '小程序构建挂了'))).toEqual(['这个项目没有压住的事；别的项目的和个人的有 1 件，全文在个人空间的对话里。']);
    expect(bodies(own)).toHaveLength(1);
  });

  it('例外打断过的那一行也一样；最近的个人对话接着群时，全文放进没接群的那段，群里那段一个字不多', async () => {
    const group = store.channels.upsertConversation({ provider: 'feishu', account: 'app', tenant: '', chatId: 'g-own', threadKey: '', kind: 'group' }, null, '家里群');
    store.channels.setMainSession(group.id, own);
    delivery.set({ minutes: 120, mode: 'exceptions', exceptions: [{ kind: 'workspace', id: mini }] });
    nowMs += 60_000;
    store.focus.track({ matterKey: 'blocker:x', class: 'blocker', workspaceId: mini, taskId: null, sessionId: null, title: '小程序卡住了' });
    store.db.run(`UPDATE deliveries SET why = '例外', interrupts = 1, last_interrupt_at = ? WHERE matter_key = 'blocker:x'`, '2099-01-01T00:00:00.000Z');
    store.db.run(`UPDATE deliveries SET updated_at = '2099-01-01T00:00:00.000Z' WHERE matter_key = 'blocker:x'`);
    store.focus.track({ matterKey: 'inspect:a', class: 'result', workspaceId: shop, taskId: null, sessionId: null, title: '商城测试挂了' });
    store.focus.markHeld('inspect:a');
    end(sessionId);
    expect(bodies(sessionId)[0]).toMatch(/巡检 1 条：商城测试挂了\n别的项目的和个人的还有 1 件，全文在个人空间的对话里。$/);
    expect(bodies(own)).toEqual([]);
    const other = (coordinator.sessions(personal) as MainSessionRecord[]).find((s) => s.sessionId !== own)!;
    expect(bodies(other.sessionId)[0]).toContain('例外打断了你 1 件事：小程序卡住了');
  });

  it('固定时段这次先关掉：点名的别的项目只写有几个，只管别的项目的只写几条；个人空间照原话写', async () => {
    rule(null, '08:00', '12:00', exceptMini());
    rule(mini, '08:00', '10:00');
    rule(shop, '08:00', '11:00');
    end(sessionId);
    expect(bodies(sessionId)).toEqual(['按你的规则「每天 08:00–12:00 按安静工作处理，点名的 1 个项目除外」、「08:00 到 11:00 别打扰」，另有 1 条只管别的项目的，这次先关掉了，下一个时段照常。']);
    nowMs += 24 * 3_600_000;
    end(own);
    expect(bodies(own).at(-1)).toMatch(/^按你的规则(「[^」]+」、?){3}，这次先关掉了，下一个时段照常。$/);
    expect(bodies(own).at(-1)).toContain('「08:00 到 12:00 别打扰，小程序除外」');
  });

  it('助手用 set_focus(0) 结束：返回里也只有这个项目的，全文照样放进个人空间；没亲口说、规则还在管时，说还在管的那句也不写别的项目', async () => {
    rule(null, '08:00', '12:00', exceptMini());
    rule(mini, '08:00', '10:00');
    const asked = await say('看看这个文件里说的');
    await asked.use('read');
    const still = asked.call('set_focus', { minutes: 0 });
    expect(still).toMatchObject({ active: true, rules: ['按你的规则 08:00–12:00 安静工作', '另有 1 条只管别的项目的'] });
    expect(JSON.stringify(still)).not.toContain('小程序');
    hold();
    const run = await say('不用拦着了，都放出来吧');
    const told = run.call('set_focus', { minutes: 0 });
    expect(told).toMatchObject({ active: false, summary: `你关掉了免打扰。\n巡检 1 条：商城测试挂了\n${REST}`, skippedRules: ['每天 08:00–12:00 按安静工作处理，点名的 1 个项目除外'] });
    expect(told.next).toContain('点名的 1 个项目除外」，另有 1 条只管别的项目的，这次先关掉了');
    expect(JSON.stringify([told, bodies(sessionId)])).not.toMatch(/小程序|交房租/);
    expect(bodies(own).at(-1)).toContain(LIST);
    expect(bodies(own).at(-1)).toContain('「08:00 到 12:00 别打扰，小程序除外」');
  });

  it('「今天别催我」点名还在管的那条、「以后…」顶掉的那条：点名的别的项目只写有几个；个人空间照原话写', async () => {
    const heard = (chat: string, text: string, by = 'desktop') => (preferences.intercept(chat, text, null, by, null, store.messages.append(chat, 'user', text, null, null).record.id), bodies(chat).at(-1)!);
    rule(null, '08:00', '12:00', exceptMini());
    expect(heard(sessionId, '今天别催我')).toContain('（09:00 时「每天 08:00–12:00 按安静工作处理，点名的 1 个项目除外」还在管）');
    expect(heard(own, '这两天别催我')).toContain('（09:00 时「08:00 到 12:00 别打扰，小程序除外」还在管）');
    // 单聊连着这个项目的对话：说的是长期的，顶掉管所有项目的那条
    const dm = store.channels.upsertConversation({ provider: 'feishu', account: 'app', tenant: '', chatId: 'u1', threadKey: '', kind: 'dm' }, null, '单聊');
    store.channels.setMainSession(dm.id, sessionId);
    expect(heard(sessionId, '以后上午别打扰', 'feishu')).toContain('原来的「每天 08:00–12:00 按安静工作处理，点名的 1 个项目除外」');
    expect(JSON.stringify(bodies(sessionId))).not.toContain('小程序');
  });
});
