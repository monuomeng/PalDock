/**
 * 停止补强（P4-21，2026-11-27 Willem 定）。离线，模拟执行器，真实文件系统和数据库文件（重启要重新打开）。
 * 原则：停止意图只证明「不能再续做」；执行器和它的进程确实退出了，才证明「已经停完」。
 * 验收：开发助手在等审批、测试助手在排队时叫停 → 旧审批失效，测试从不启动，迟到的回报不推进也不唤醒协调助手，
 * 退出前说「正在停止」、确认退出后才说「已停止」并逐项列出；叫停后、进程退出前重启，开发不被续做，查不实的如实说「待核实」。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoordinatorService, McpGateway, PlanService, RecoveryService, ReviewGate, RunSupervisor, setEvalGroups, StopService, TaskGraphScheduler, TaskService, type ProcessOps } from '@paldock/application';
import type { MainSessionRecord, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeApprovalRequest, RuntimeEvent } from '@paldock/contracts';
import { approvalRef, taskRef } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { reportGoalMet } from './fake-handoff.js';

interface FakeRun {
  request: RunStartRequest;
  ended: boolean;
  /** 进程树已经退出（dispose 完成）。 */
  exited: boolean;
  /** 模拟执行器根进程的 PID（构造的进程表里按它列出，P4-21 补强）。 */
  pid: number;
  ask(request: Omit<RuntimeApprovalRequest, 'nativeRequestId'>): Promise<string>;
  succeed(text?: string): void;
}

class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  readonly runs: FakeRun[] = [];
  /** 收到中断后过多久才结束这一轮。 */
  exitDelayMs = 0;
  /** 为真时进程树退不掉（dispose 永远不返回），模拟残留进程。 */
  hangOnDispose = false;
  /** 为真时和真实执行器一样：这一轮结束后等 beforeExit 返回，就自己结束进程树。 */
  exitsItself = false;
  private nextPid = 40_000;
  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const decisions = new Map<string, (decision: string) => void>();
    let begun = false;
    const begin = () => {
      if (begun) return;
      begun = true;
      onEvent({ type: 'thread', threadId: request.resumeThreadId ?? `thr_${request.runId}` });
      onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
    };
    const pid = this.nextPid++;
    const run: FakeRun = {
      request,
      ended: false,
      exited: false,
      pid,
      ask: (what) =>
        new Promise<string>((resolve) => {
          const id = `perm_${Math.random()}`;
          decisions.set(id, resolve);
          onEvent({ type: 'approval_request', request: { ...what, nativeRequestId: id } });
        }),
      succeed: (text = '好的') => {
        if (run.ended) return;
        run.ended = true;
        begin();
        reportGoalMet(live?.gateway, request);
        onEvent({ type: 'completed', finalMessage: text });
        if (this.exitsItself) void request.beforeExit?.().finally(() => (run.exited = true));
      },
    };
    this.runs.push(run);
    setImmediate(begin);
    return {
      pid,
      respondApproval: (id: string, decision: string) => decisions.get(id)?.(decision),
      cancel: async () => {
        await new Promise((r) => setTimeout(r, this.exitDelayMs));
        if (run.ended) return;
        run.ended = true;
        onEvent({ type: 'interrupted' });
      },
      dispose: () => {
        if (this.hangOnDispose) return new Promise<void>(() => {});
        run.exited = true;
        return Promise.resolve();
      },
    };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

interface Service {
  store: Store;
  supervisor: RunSupervisor;
  plans: PlanService;
  tasks: TaskService;
  coordinator: CoordinatorService;
  stopper: StopService;
  gateway: McpGateway;
}

let root: string;
let dataRoot: string;
let runtime: FakeRuntime;
let live: Service | undefined;
let workspaceId: string;
let main: MainSessionRecord;
const logs: string[] = [];

function prepare() {
  root = mkdtempSync(join(tmpdir(), 'paldock-p4-stop-'));
  const repo = join(root, 'repo');
  dataRoot = join(root, 'data');
  for (const d of [repo, dataRoot]) mkdirSync(d);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  runtime = new FakeRuntime();
  return repo;
}

/**
 * 构造的进程表（P4-21 补强）：每个模拟执行器是一个根进程，dispose 之后从表里消失；补杀不起作用（模拟「杀不掉」由 hangOnDispose 体现）。
 * alive 给定时按它决定（重启后核实用）：true 表示叫停时的进程都还在，false 表示都不在了。
 */
const STARTED = '2026-11-30T00:00:00.000Z';
/** 列一次进程要多久（Windows 上起一次 PowerShell 要一两秒）。 */
let listMs = 0;
/** 接下来几次列进程各要多久，用完了按 listMs。 */
const listDelays: number[] = [];
const fakeProcesses = (alive?: boolean): ProcessOps => ({
  list: async () => (await new Promise((r) => setTimeout(r, listDelays.shift() ?? listMs)), { ok: true, processes: runtime.runs.filter((r) => alive ?? !r.exited).map((r) => ({ pid: r.pid, ppid: 1, name: 'claude.exe', startedAt: STARTED })) }),
  kill: async () => false,
  exists: (pid) => runtime.runs.some((r) => r.pid === pid && (alive ?? !r.exited)),
});

/** 按本地服务的启动顺序装配；restart 为真时先跑存储层的中断，再跑恢复程序（叫停时追踪到的进程是否还在由 alive 决定）。 */
async function boot(options: { restart?: { alive: boolean } } = {}): Promise<Service> {
  const store = await openStore(dataRoot);
  const report = options.restart ? store.interruptActiveWork('服务重启') : undefined;
  let scheduler!: TaskGraphScheduler;
  let coordinator!: CoordinatorService;
  let stopper!: StopService;
  let gate!: ReviewGate;
  let plans!: PlanService;
  const publish = (events: PersistentEvent[]) => {
    scheduler.onEvents(events);
    gate.onEvents(events);
    coordinator.onEvents(events);
    stopper.onEvents(events);
  };
  const log = (m: string) => logs.push(m);
  const gateway = new McpGateway({ store, publish, plans: () => plans, coordinator: () => coordinator, stop: () => stopper });
  const supervisor = new RunSupervisor({
    store,
    runtimes: { claude: runtime },
    mcp: { gateway, server: (token) => ({ name: 'paldock', command: 'node', args: [], env: { PALDOCK_MCP_TOKEN: token } }) },
    dataRoot,
    publish,
    publishEphemeral: () => {},
    log,
    limits: { exitWaitMs: 200, stopWatchdogMs: 2_000, exitPollMs: 20, exitKillWaitMs: 50, exitSnapshotMs: 500 },
    processes: fakeProcesses(),
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  gate = new ReviewGate({ store, supervisor, publish, log });
  plans = new PlanService({ store, scheduler, supervisor, publish });
  coordinator = new CoordinatorService({ store, supervisor, publish, log, intercept: (s, t, source, by) => stopper.intercept(s, t, source, by) });
  const tasks = new TaskService({ store, supervisor, scheduler, dataRoot, publish });
  stopper = new StopService({ store, cancelTask: (id, by, sessionId) => tasks.cancelTask(id, by, sessionId), supervisor, sessionOfTask: (id) => coordinator.sessionOfTask(id), publish, log });
  if (report) {
    const recovery = new RecoveryService({ store, supervisor, scheduler, gate, coordinator, stops: stopper, processes: fakeProcesses(options.restart.alive), publish, log });
    await recovery.recover(report);
  } else {
    coordinator.start();
  }
  live = { store, supervisor, plans, tasks, coordinator, stopper, gateway };
  return live;
}

/** 模拟进程被杀：停掉执行器与定时器、关库，不跑正常退出时的「全部中断」。 */
async function kill(service: Service): Promise<void> {
  service.coordinator.stop();
  await service.supervisor.stop();
  service.store.close();
  live = undefined;
}

afterEach(async () => {
  if (live) {
    live.coordinator.stop();
    await live.supervisor.stop();
    live.store.close();
    live = undefined;
  }
  logs.length = 0;
  runtime.hangOnDispose = false;
  listMs = 0;
  listDelays.length = 0;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

async function until<T>(read: () => T, ok: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}（当前 ${JSON.stringify(value)}；日志 ${logs.join(' / ')}）`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const s = () => live!;
const isCoordinatorRun = (r: FakeRun) => s().store.runs.getRun(r.request.runId)?.subtaskId === main.subtaskId;
const nodeRuns = () => runtime.runs.filter((r) => !isCoordinatorRun(r));
const say = (text: string) => s().coordinator.send(main.sessionId, text, `k-${Math.random()}`);
const hostSays = () => s().store.db.all<{ body: string }>(`SELECT body FROM messages WHERE session_id = ? AND role = 'system' ORDER BY id`, main.sessionId).map((m) => m.body);
const approvals = () => s().store.db.all<{ id: string; status: string }>(`SELECT id, status FROM approvals ORDER BY requested_at, rowid`);
const subtaskOf = (taskId: string, key: string) => s().store.tasks.listSubtasks(taskId).find((x) => x.nodeKey === key)!;
const pendingWakes = () => s().store.db.all<{ id: number }>(`SELECT id FROM wakes WHERE session_id = ? AND status = 'pending'`, main.sessionId).length;
const install = (run: FakeRun) => run.ask({ kind: 'command', summary: '运行：npm install left-pad', command: 'npm install left-pad', cwd: run.request.cwd });
const tools = (run: FakeRun) => {
  const caller = s().gateway.authenticate(run.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
  return (tool: string, args: unknown) => s().gateway.call(caller, tool, args);
};

/** 计划：开发 → 测试（测试依赖开发）。返回开发助手的 Run 和任务编号；开发已经要了一条审批在等你。 */
async function devWaitingTesterQueued(): Promise<{ dev: FakeRun; taskId: string; approvalId: string; answer: Promise<string>; coordinatorTurn: FakeRun }> {
  say('开发并测试贪吃蛇');
  const turn = await until(() => runtime.runs.find(isCoordinatorRun), (r) => r !== undefined, '协调助手开始');
  const { planId, taskId } = await tools(turn)('propose_plan', {
    title: '贪吃蛇',
    goal: 'g',
    nodes: [
      { key: 'd', role: 'developer', title: '开发', goal: '写代码' },
      { key: 't', role: 'tester', title: '测试', goal: '跑测试', dependsOn: ['d'] },
    ],
  }) as { planId: string; taskId: string };
  turn.succeed('计划已提出');
  await s().plans.confirm(planId, s().store.plans.getPlan(planId)!.version);
  const dev = await until(() => nodeRuns()[0], (r) => r !== undefined, '开发助手开始');
  const answer = install(dev);
  await until(approvals, (a) => a.some((x) => x.status === 'pending'), '开发在等审批');
  expect(subtaskOf(taskId, 't').status).toBe('waiting_dependency');
  return { dev, taskId, approvalId: approvals().find((a) => a.status === 'pending')!.id, answer, coordinatorTurn: turn };
}

describe('停止意图持久化（P4-21）', () => {
  it('开发在等审批、测试在排队时叫停：旧审批失效，测试从不启动，迟到的交付不推进也不唤醒协调助手；确认退出后才说「已停止」并逐项列出', async () => {
    const repo = prepare();
    await boot();
    workspaceId = s().store.tasks.ensureWorkspace('repo', repo).id;
    main = s().store.coordinator.createMainSession(workspaceId, '主会话').record;
    runtime.exitDelayMs = 150;
    const { dev, taskId, approvalId, answer } = await devWaitingTesterQueued();
    const wakesBefore = s().store.db.get<{ n: number }>(`SELECT count(*) AS n FROM wakes`)!.n;

    say('结束这个任务');
    // 停止意图先落库，写明来源
    expect(s().store.tasks.getTask(taskId)).toMatchObject({ stopRequestedAt: expect.any(String), stopRequestedBy: 'desktop' });
    expect(s().store.runs.getApproval(approvalId)!.status).toBe('cancelled');
    expect(await answer).toBe('cancel');
    // 测试节点当场取消，从头到尾不启动
    expect(subtaskOf(taskId, 't').status).toBe('cancelled');
    expect(hostSays().at(-1)).toMatch(/^正在停止「贪吃蛇」：已拦住新的派单和审批，撤销了 1 条待批，正在中断 1 个执行/);

    // 进程退出前：开发又要审批 → 直接回 cancel，不记审批；交了结果（迟到的回报）
    expect(await install(dev)).toBe('cancel');
    tools(dev)('submit_result', { summary: '写完了', goalMet: true });
    // 停止中协调助手还在跑的那一轮：不能再给这个任务提新版计划
    const coordinatorRun = s().store.runs.createRun({ subtaskId: main.subtaskId, sessionId: main.sessionId, runtime: 'claude' }).record.id;
    const coordinator = s().gateway.authenticate(s().gateway.issue(coordinatorRun, 'coordinator', 60_000))!;
    const revision = { taskId, title: '贪吃蛇', goal: 'g', nodes: [{ key: 'd2', role: 'developer', title: '再开发', goal: 'x' }] };
    expect(() => s().gateway.call(coordinator, 'propose_plan', revision)).toThrow(/已经叫停/);

    await until(() => s().store.tasks.getTask(taskId)!.status, (st) => st === 'cancelled', '任务取消');
    await until(hostSays, (m) => m.at(-1)?.startsWith('已停止「贪吃蛇」') ?? false, '确认退出后才说已停止');
    const summary = hostSays().at(-1)!;
    // 只说核实到了哪里：已追踪的进程数（P4-21 补强）
    expect(summary).toMatch(/^已停止「贪吃蛇」：已追踪的 1 个进程均已退出。/);
    expect(summary).toMatch(/开发助手「开发」（Claude）：已中断，已追踪的 1 个进程均已退出/);
    expect(summary).toMatch(/测试助手「测试」：还没开始，已取消，不会再启动/);
    // 短编号和简短描述，不是 appr_… 全编号
    expect(summary).toContain(`撤销了审批 ${approvalRef(approvalId)}：运行：npm install left-pad`);
    expect(summary).not.toContain(approvalId);
    expect(dev.exited).toBe(true);
    expect(s().store.runs.getRun(dev.request.runId)!.exitState).toBe('exited');

    // 迟到的回报：开发节点记为取消，调度不放行测试，测试助手从没起过；没有新唤醒协调助手
    await new Promise((r) => setTimeout(r, 100));
    expect(subtaskOf(taskId, 'd').status).toBe('cancelled');
    expect(s().store.tasks.listSubtasks(taskId).map((x) => x.status)).toEqual(['cancelled', 'cancelled']);
    expect(nodeRuns()).toHaveLength(1);
    expect(approvals()).toHaveLength(1);
    expect(pendingWakes()).toBe(0);
    expect(s().store.db.get<{ n: number }>(`SELECT count(*) AS n FROM wakes WHERE trigger = 'task_event'`)!.n).toBe(
      s().store.db.get<{ n: number }>(`SELECT count(*) AS n FROM wakes WHERE trigger = 'task_event' AND id <= ?`, wakesBefore)!.n,
    );
  });

  describe('叫停撤销审批后执行器马上自己做完，第一份快照还没拍完（Windows 上列一次进程要一两秒）', () => {
    const exitOf = (dev: FakeRun) => s().store.runs.getRun(dev.request.runId)!;
    const settled = (dev: FakeRun) => until(() => exitOf(dev).exitState, (e) => e === 'exited' || e === 'unverified', '核实退出');
    /** 开发助手在等审批、根进程记下了，然后叫停；返回时审批已撤，执行器还没做完。 */
    async function stopWaiting(): Promise<FakeRun> {
      const repo = prepare();
      await boot();
      workspaceId = s().store.tasks.ensureWorkspace('repo', repo).id;
      main = s().store.coordinator.createMainSession(workspaceId, '主会话').record;
      const { dev, answer } = await devWaitingTesterQueued();
      await until(() => exitOf(dev).rootStartedAt, (t) => t !== null, '记下根进程');
      listDelays.push(200);
      say('结束这个任务');
      expect(await answer).toBe('cancel');
      return dev;
    }

    it('等快照拍完再结束它，说得清「已停止」', async () => {
      const dev = await stopWaiting();
      dev.succeed('没获批，先停在这里');
      await settled(dev);
      expect(exitOf(dev)).toMatchObject({ exitState: 'exited', exitNote: null });
      await until(hostSays, (m) => m.at(-1)?.startsWith('已停止「贪吃蛇」') ?? false, '说已停止');
    });

    it('执行器自己结束进程树的，也等快照拍完', async () => {
      const dev = await stopWaiting();
      runtime.exitsItself = true;
      dev.succeed('没获批，先停在这里');
      await settled(dev);
      expect(exitOf(dev)).toMatchObject({ exitState: 'exited', exitNote: null });
    });

    it('这时候退出 PalDock，也等快照拍完', async () => {
      const dev = await stopWaiting();
      runtime.exitsItself = true;
      listMs = 100;
      dev.succeed('没获批，先停在这里');
      await s().supervisor.stop();
      expect(exitOf(dev)).toMatchObject({ exitState: 'exited', exitNote: null });
    });

    it('快照存不进库，照样结束执行器', async () => {
      const dev = await stopWaiting();
      const { runs } = s().store;
      runs.setExitTree = () => {
        throw new Error('存不进');
      };
      dev.succeed('没获批，先停在这里');
      await until(() => dev.exited, Boolean, '执行器结束');
      expect(exitOf(dev).exitState).not.toBe('exited');
    });
  });

  it('进程树退不掉：不说「已停止」，如实说「停止已请求，退出状态待核实」', async () => {
    const repo = prepare();
    await boot();
    workspaceId = s().store.tasks.ensureWorkspace('repo', repo).id;
    main = s().store.coordinator.createMainSession(workspaceId, '主会话').record;
    const { dev, taskId } = await devWaitingTesterQueued();
    runtime.hangOnDispose = true;
    say('结束这个任务');
    await until(hostSays, (m) => m.at(-1)?.includes('退出状态待核实') ?? false, '待核实');
    expect(hostSays().at(-1)).toMatch(/^「贪吃蛇」停止已请求，不会再续做；有 1 个执行的退出状态待核实/);
    expect(hostSays().some((m) => m.startsWith('已停止'))).toBe(false);
    // 补杀了也还在：列出它，保持待核实
    expect(s().store.runs.getRun(dev.request.runId)).toMatchObject({ exitState: 'unverified', exitNote: expect.stringMatching(/又结束了 2 次，claude\.exe（PID \d+）还在运行/) });
    expect(s().store.tasks.getTask(taskId)!.status).toBe('cancelled');
  });

  it('叫停后、进程退出前重启：开发不被续做，测试不启动；进程还在时说「退出状态待核实」，不补说「已停止」', async () => {
    const repo = prepare();
    await boot();
    workspaceId = s().store.tasks.ensureWorkspace('repo', repo).id;
    main = s().store.coordinator.createMainSession(workspaceId, '主会话').record;
    runtime.exitDelayMs = 60_000; // 执行器迟迟不退出
    const { dev, taskId } = await devWaitingTesterQueued();
    say('结束这个任务');
    expect(hostSays().at(-1)).toMatch(/^正在停止「贪吃蛇」/);
    // 快照已落库再重启（快照落库前就重启的时机见 p4-stop-tree.test.ts）
    await until(() => s().store.runs.getExitTree(dev.request.runId), (t) => t !== null, '进程快照落库');
    // 被杀的那一刻，协调助手正在处理这个任务的一件事
    const wake = s().store.coordinator.addWake({ sessionId: main.sessionId, trigger: 'task_event', dedupeKey: `evt:99999:task:${taskId}`, summary: '开发在等审批' })!.record;
    s().store.coordinator.setWake(wake.id, 'running');
    const before = runtime.runs.length;
    await kill(s());

    await boot({ restart: { alive: true } });
    // 任务已经叫停：那件事不再重新处理，协调助手也不会为它再开一轮
    expect(s().store.coordinator.listWakes(main.sessionId, 5).find((w) => w.id === wake.id)).toMatchObject({ status: 'dropped' });
    expect(pendingWakes()).toBe(0);
    // 不续做：没有新的执行，开发和测试都取消，任务取消
    await new Promise((r) => setTimeout(r, 100));
    expect(runtime.runs.length).toBe(before);
    expect(s().store.tasks.listSubtasks(taskId).map((x) => x.status)).toEqual(['cancelled', 'cancelled']);
    expect(s().store.tasks.getTask(taskId)!.status).toBe('cancelled');
    expect(s().store.runs.getRun(dev.request.runId)).toMatchObject({ status: 'cancelled', exitState: 'unverified', exitNote: expect.stringMatching(/claude\.exe（PID \d+）还在运行/) });
    const said = hostSays().at(-1)!;
    expect(said).toMatch(/^PalDock 重启过。「贪吃蛇」重启前已经叫停，没有续做。/);
    expect(said).toContain('退出状态待核实');
    expect(hostSays().some((m) => m.startsWith('已停止'))).toBe(false);
    // 任务例外随叫停失效；再重启一次不重复收拾
    const count = hostSays().length;
    await kill(s());
    await boot({ restart: { alive: true } });
    expect(hostSays()).toHaveLength(count);
  });

  it('他那句话还在处理时叫停了它建的任务、接着被强杀：任务不复活，那句话也不再处理，在对话里说一声；再重启不重说', async () => {
    const repo = prepare();
    await boot();
    workspaceId = s().store.tasks.ensureWorkspace('repo', repo).id;
    main = s().store.coordinator.createMainSession(workspaceId, '主会话').record;
    say('开发贪吃蛇');
    const turn = await until(() => runtime.runs.find(isCoordinatorRun), (r) => r !== undefined, '协调助手开始');
    const { taskId } = await tools(turn!)('propose_plan', { title: '贪吃蛇', goal: 'g', nodes: [{ key: 'd', role: 'developer', title: '开发', goal: '写代码' }] }) as { taskId: string };
    say('结束这个任务');
    await until(() => s().store.tasks.getTask(taskId)!.status, (st) => st === 'cancelled', '任务取消');
    await kill(s());
    await boot({ restart: { alive: false } });
    const said = () => hostSays().filter((m) => m.includes('没有再处理'));
    await until(() => said().length, (n) => n === 1, '说一声');
    expect(said()).toEqual(['PalDock 重启过。你叫停了「贪吃蛇」，那句话没有再处理，需要的话再说一次。']);
    expect(pendingWakes()).toBe(0);
    expect(s().store.db.get(`SELECT actor, target FROM audit_log WHERE action = 'wake.dropped_stopped'`)).toEqual({ actor: 'host', target: main.sessionId });
    await kill(s());
    await boot({ restart: { alive: false } });
    await new Promise((r) => setTimeout(r, 100));
    expect(said()).toHaveLength(1);
    expect(runtime.runs).toHaveLength(1);
    expect(s().store.tasks.getTask(taskId)!.status).toBe('cancelled');
  });

  it('连着说的几句合成一轮（lean_rounds）、它建的任务叫停了、接着被强杀：前几句也不再处理，叫停后一轮都不多开', async () => {
    setEvalGroups(['lean_rounds']);
    try {
      const repo = prepare();
      await boot();
      workspaceId = s().store.tasks.ensureWorkspace('repo', repo).id;
      main = s().store.coordinator.createMainSession(workspaceId, '主会话').record;
      say('在吗');
      const first = await until(() => runtime.runs[0], (r) => r !== undefined, '第一轮');
      say('开发贪吃蛇');
      say('用方向键');
      first!.succeed('在');
      const turn = await until(() => runtime.runs[1], (r) => r !== undefined, '合成的那一轮');
      expect(turn!.request.prompt).toContain('1. 开发贪吃蛇\n2. 用方向键');
      const { taskId } = await tools(turn!)('propose_plan', { title: '贪吃蛇', goal: 'g', nodes: [{ key: 'd', role: 'developer', title: '开发', goal: '写代码' }] }) as { taskId: string };
      say('结束这个任务');
      await until(() => s().store.tasks.getTask(taskId)!.status, (st) => st === 'cancelled', '任务取消');
      await kill(s());
      await boot({ restart: { alive: false } });
      await until(() => hostSays().filter((m) => m.includes('没有再处理')), (m) => m.length === 1, '说一声');
      expect(hostSays().at(-1)).toContain('那几句话（一起处理的 2 句）没有再处理');
      expect(pendingWakes()).toBe(0);
      await new Promise((r) => setTimeout(r, 100));
      expect(runtime.runs).toHaveLength(2);
    } finally {
      setEvalGroups([]);
    }
  });

  for (const [what, act] of [
    ['那句话还建了别的没叫停的任务', async (turn: FakeRun, taskId: string) => {
      await tools(turn)('propose_plan', { title: '记分牌', goal: 'g', nodes: [{ key: 'd', role: 'developer', title: '开发', goal: '写代码' }] });
      s().stopper.stopTask(taskId, 'desktop');
    }],
    ['任务是协调助手自己停的', async (turn: FakeRun, taskId: string) => void (await tools(turn)('cancel_task', { task: taskId }))],
    ['任务没有叫停', async () => {}],
  ] as const)
    it(`${what}，接着被强杀：那句话照旧重新处理`, async () => {
      const repo = prepare();
      await boot();
      workspaceId = s().store.tasks.ensureWorkspace('repo', repo).id;
      main = s().store.coordinator.createMainSession(workspaceId, '主会话').record;
      say('开发贪吃蛇');
      const turn = await until(() => runtime.runs.find(isCoordinatorRun), (r) => r !== undefined, '协调助手开始');
      const { taskId } = await tools(turn!)('propose_plan', { title: '贪吃蛇', goal: 'g', nodes: [{ key: 'd', role: 'developer', title: '开发', goal: '写代码' }] }) as { taskId: string };
      await act(turn!, taskId);
      await kill(s());
      await boot({ restart: { alive: false } });
      await until(() => runtime.runs.length, (n) => n === 2, '那句话重新处理');
      expect(runtime.runs[1]!.request.prompt).toMatch(/用户说：\n开发贪吃蛇/);
      expect(hostSays().filter((m) => m.includes('没有再处理'))).toEqual([]);
    });

  it('执行器不响应中断：看门狗到点收尾，进程树结束后才说「已停止」；没有在跑的任务叫停只说一次', async () => {
    const repo = prepare();
    await boot();
    workspaceId = s().store.tasks.ensureWorkspace('repo', repo).id;
    main = s().store.coordinator.createMainSession(workspaceId, '主会话').record;
    runtime.exitDelayMs = 60_000; // 中断不响应
    const { dev, taskId } = await devWaitingTesterQueued();
    say('结束这个任务');
    await until(hostSays, (m) => m.at(-1)?.startsWith('已停止「贪吃蛇」') ?? false, '看门狗收尾后已停止');
    expect(dev.exited).toBe(true);
    expect(s().store.runs.getRun(dev.request.runId)).toMatchObject({ status: 'cancelled', exitState: 'exited' });
    expect(s().store.tasks.getTask(taskId)!.status).toBe('cancelled');

    // 计划还没确认的任务：叫停当场结束，收尾清单只发一次
    say('再做个打包');
    const turn = await until(() => runtime.runs.filter(isCoordinatorRun)[1], (r) => r !== undefined, '协调助手第二轮');
    const draft = await tools(turn)('propose_plan', { title: '打包', goal: 'g', nodes: [{ key: 'p', role: 'developer', title: '打包', goal: '打包' }] }) as { taskId: string };
    turn.succeed('计划已提出');
    await until(() => s().store.coordinator.runningWake(main.sessionId), (w) => w === undefined, '协调助手这一轮结束');
    say(`结束这个任务 #${taskRef(draft.taskId)}`);
    await until(() => s().store.tasks.getTask(draft.taskId)!.status, (st) => st === 'cancelled', '草稿任务取消');
    expect(hostSays().filter((m) => m.startsWith('已停止「打包」'))).toHaveLength(1);
  });

  it('重启后进程已不在：记「已退出」，说「已停止」', async () => {
    const repo = prepare();
    await boot();
    workspaceId = s().store.tasks.ensureWorkspace('repo', repo).id;
    main = s().store.coordinator.createMainSession(workspaceId, '主会话').record;
    runtime.exitDelayMs = 60_000;
    const { dev, taskId } = await devWaitingTesterQueued();
    say('结束这个任务');
    await until(() => s().store.runs.getExitTree(dev.request.runId), (t) => t !== null, '进程快照落库');
    await kill(s());
    await boot({ restart: { alive: false } });
    expect(s().store.runs.getRun(dev.request.runId)).toMatchObject({ exitState: 'exited', exitTracked: 1 });
    expect(s().store.tasks.getTask(taskId)!.status).toBe('cancelled');
    expect(hostSays().at(-1)).toMatch(/已停止「贪吃蛇」：已追踪的 1 个进程均已退出/);
  });
});
