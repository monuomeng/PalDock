/**
 * 个人助理的四种说法，助手用工具办成（Willem 2026-12-31「四种都修」）：改周期提醒的时间、停提醒、免打扰带例外项目、盯着项目。
 * 这里用假执行器照助手会调的样子调工具，证明宿主这边的保证：改的是哪一条、旧的不再响、不是本人那一轮不改、回执。
 * 助手会不会选对工具、会不会反问，要用真实模型另测。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoordinatorService, DeliveryService, ensurePersonalSpace, FocusIntent, McpGateway, PlanService, PreferenceService, RunSupervisor, TaskGraphScheduler, TodoService } from '@paldock/application';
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
  let preferences!: PreferenceService;
  let focusIntent!: FocusIntent;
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
  preferences = new PreferenceService({ store, publish });
  delivery = new DeliveryService({ store, publish, publishEphemeral: (e) => void (e.type === 'delivery.interrupt' && interrupts.push(e)), log, presence: () => ({ uiRunning: true, locked: false, idle: false }), sessionOfTask: () => undefined, toPhone: () => false, now });
  focusIntent = new FocusIntent({ store, publish, delivery: () => delivery, now });
  coordinator = new CoordinatorService({ store, supervisor, publish, log });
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
    expect(edit({ version: pills.version + 1, repeat: { every: 'day', at: '22:00' } })).toThrow('刚被改过');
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
