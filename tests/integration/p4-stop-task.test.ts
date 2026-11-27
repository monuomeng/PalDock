/**
 * 停止任务（P4-12，2026-11-27 Willem 定）：「结束这个任务」是最高优先级的控制操作。离线，模拟执行器，真实文件系统。
 * 验收：开发助手在等审批、协调助手正忙时，在原对话说「结束这个任务」，此后新增审批为 0；能核对哪些 Run 已停止、哪些审批已撤销。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalConversation, CoordinatorService, isStopIntent, McpGateway, PlanService, RunSupervisor, StopService, TaskGraphScheduler, TaskService, type GitOpsService } from '@paldock/application';
import type { MainSessionRecord, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeApprovalRequest, RuntimeEvent } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

interface FakeRun {
  request: RunStartRequest;
  ended: boolean;
  ask(request: Omit<RuntimeApprovalRequest, 'nativeRequestId'>): Promise<string>;
  succeed(text?: string): void;
  /** 流式输出一段（不结束这一轮）。 */
  speak(text: string): void;
}

class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  readonly runs: FakeRun[] = [];
  exitDelayMs = 0;
  /** 设了就让启动卡住，模拟执行器进程还在起。 */
  startGate: Promise<void> | undefined;
  starting = 0;
  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    this.starting++;
    await this.startGate;
    const decisions = new Map<string, (decision: string) => void>();
    const run: FakeRun = {
      request,
      ended: false,
      ask: (what) =>
        new Promise<string>((resolve) => {
          const id = `perm_${Math.random()}`;
          decisions.set(id, resolve);
          onEvent({ type: 'approval_request', request: { ...what, nativeRequestId: id } });
        }),
      succeed: (text = '好的') => {
        if (run.ended) return;
        run.ended = true;
        if (text) onEvent({ type: 'output_delta', text });
        begin();
        onEvent({ type: 'completed', finalMessage: text });
      },
      speak: (text) => {
        begin();
        onEvent({ type: 'output_delta', text });
      },
    };
    this.runs.push(run);
    // 真实执行器总是先报 thread / turn 再报完成：测试先调 succeed 时也先补上，不靠 setImmediate 的时序（macOS CI 上曾因此偶发失败）
    let begun = false;
    const begin = () => {
      if (begun) return;
      begun = true;
      onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
      onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
    };
    setImmediate(() => {
      begin();
    });
    return {
      respondApproval: (id: string, decision: string) => decisions.get(id)?.(decision),
      cancel: async () => {
        // 慢退出：执行器收到中断后过一会儿才真正结束（这期间还可能再来要审批）
        await new Promise((r) => setTimeout(r, this.exitDelayMs));
        if (run.ended) return;
        run.ended = true;
        onEvent({ type: 'interrupted' });
      },
      dispose: async () => {},
    };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

let root: string;
let outside: string;
let store: Store;
let runtime: FakeRuntime;
let supervisor: RunSupervisor;
let plans: PlanService;
let coordinator: CoordinatorService;
let conversation: ApprovalConversation;
let gateway: McpGateway;
let tasks: TaskService;
let stopper: StopService;
let workspaceId: string;
let main: MainSessionRecord;
const gitCalls: string[] = [];
const logs: string[] = [];

async function setup(options: { hostFallbackMs?: number } = {}) {
  root = mkdtempSync(join(tmpdir(), 'paldock-askconv-'));
  const repo = join(root, 'repo');
  outside = join(root, 'assets');
  const dataRoot = join(root, 'data');
  for (const d of [repo, outside, dataRoot]) mkdirSync(d);
  // 项目外原来就有的两张参考图（不是这一轮生成的）
  writeFileSync(join(outside, 'login-before.png'), 'a');
  writeFileSync(join(outside, 'login-after.png'), 'b');
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  store = await openStore(':memory:');
  runtime = new FakeRuntime();
  let scheduler!: TaskGraphScheduler;
  const publish = (events: PersistentEvent[]) => {
    scheduler.onEvents(events);
    coordinator.onEvents(events);
    conversation.onEvents(events);
    stopper.onEvents(events);
  };
  const log = (m: string) => logs.push(m);
  // Git 卡片的执行由一个计数的替身代替（只看是否执行、执行几次）
  const gitOps = {
    decide: async (opId: string, version: number, decision: string, hunkIds: string[] = []) => {
      gitCalls.push(`${opId}:${decision}${hunkIds.length > 0 ? `:${hunkIds.join(',')}` : ''}`);
      const { record, events } = store.git.finishOp(opId, version, decision === 'confirm' ? 'done' : 'cancelled', decision === 'confirm' ? '已推送' : '已取消');
      publish(events);
      return record;
    },
  } as unknown as GitOpsService;
  gateway = new McpGateway({ store, publish, plans: () => plans, coordinator: () => coordinator, approvals: () => conversation, gitOps: () => gitOps, stop: () => stopper });
  supervisor = new RunSupervisor({
    store,
    runtimes: { claude: runtime },
    mcp: { gateway, server: (token) => ({ name: 'paldock', command: 'node', args: [], env: { PALDOCK_MCP_TOKEN: token } }) },
    dataRoot,
    publish,
    publishEphemeral: () => {},
    log,
    // 检查点间隔调短：用来复现「回复中途停顿被拆成两条」
    limits: { outputCheckpointMs: 20 },
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  plans = new PlanService({ store, scheduler, publish });
  coordinator = new CoordinatorService({ store, supervisor, publish, log, questionContext: (s, m) => conversation.openQuestionContext(s, m), intercept: (s, t, source) => stopper.intercept(s, t, source) });
  tasks = new TaskService({ store, supervisor, scheduler, dataRoot, publish });
  stopper = new StopService({ store, cancelTask: (id) => tasks.cancelTask(id), supervisor, sessionOfTask: (id) => coordinator.sessionOfTask(id), publish, log });
  conversation = new ApprovalConversation({
    store,
    publish,
    log,
    supervisor,
    gitOps: () => gitOps,
    poke: (s) => coordinator.poke(s),
    limits: { askDebounceMs: 50, hostFallbackMs: options.hostFallbackMs ?? 60_000 },
  });
  workspaceId = store.tasks.ensureWorkspace('repo', repo).id;
  main = store.coordinator.createMainSession(workspaceId, '主会话').record;
}

afterEach(async () => {
  conversation?.stop();
  coordinator?.stop();
  await supervisor?.stop();
  plans?.stop();
  store?.close();
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  root = '';
  logs.length = 0;
  gitCalls.length = 0;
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

/** 协调助手这一轮：拿它的令牌调工具。 */
function tools(run: FakeRun) {
  const caller = gateway.authenticate(run.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
  return {
    call: (tool: string, args: unknown) => gateway.call(caller, tool, args),
    async: (tool: string, args: unknown) => Promise.resolve(gateway.call(caller, tool, args)),
  };
}

const isCoordinatorRun = (r: FakeRun) => store.runs.getRun(r.request.runId)?.subtaskId === main.subtaskId;
/** 第 n 个（从 1 起）协调助手的 Run。 */
const coordinatorTurn = (n: number) => until(() => runtime.runs.filter(isCoordinatorRun)[n - 1], (r) => r !== undefined, `协调助手第 ${n} 轮`);
const nodeRun = () => until(() => runtime.runs.find((r) => !isCoordinatorRun(r)), (r) => r !== undefined, '节点开始');

/** 你在桌面对话里说话；返回消息编号。 */
function say(text: string): number {
  coordinator.send(main.sessionId, text, `k-${Math.random()}`);
  return store.db.get<{ id: number }>(`SELECT id FROM messages WHERE session_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1`, main.sessionId)!.id;
}


/** 协调助手提出一个开发节点的计划，你确认；返回开发助手的 Run 和任务编号。 */
async function startDeveloper(turnNo: number, title = '开发贪吃蛇'): Promise<{ dev: FakeRun; taskId: string }> {
  const before = runtime.runs.filter((r) => !isCoordinatorRun(r)).length;
  say(title);
  const turn = await coordinatorTurn(turnNo);
  const { planId, taskId } = tools(turn).call('propose_plan', { title, goal: 'g', nodes: [{ key: 'd', role: 'developer', title, goal: '写代码' }] }) as { planId: string; taskId: string };
  turn.succeed('计划已提出');
  await plans.confirm(planId, store.plans.getPlan(planId)!.version);
  const dev = await until(() => runtime.runs.filter((r) => !isCoordinatorRun(r))[before], (r) => r !== undefined, '开发助手开始');
  return { dev, taskId };
}

/** 安装依赖：不在自动放行范围内，要你批。 */
const install = (run: FakeRun) => run.ask({ kind: 'command', summary: '运行：npm install left-pad', command: 'npm install left-pad', cwd: run.request.cwd });
const approvals = () => store.db.all<{ id: string; status: string }>(`SELECT id, status FROM approvals ORDER BY requested_at, rowid`);
const hostSays = () => store.db.all<{ body: string }>(`SELECT body FROM messages WHERE session_id = ? AND role = 'system' ORDER BY id`, main.sessionId).map((m) => m.body);
const taskStatus = (taskId: string) => store.tasks.getTask(taskId)!.status;

describe('识别「结束这个任务」', () => {
  it.each([
    ['结束这个任务', true],
    ['干个活怎么这么费劲，结束这个任务吧', true],
    ['停止任务', true],
    ['别做了', true],
    ['取消掉这个清理吧。', true],
    ['stop', true],
    ['取消任务的按钮在哪', false],
    ['先不要停止任务', false],
    ['能不能结束这个任务？', false],
    ['结束后告诉我结果', false],
    ['帮我写个结束页面', false],
  ])('%s → %s', (text, expected) => {
    expect(isStopIntent(text)).toBe(expected);
  });
});

describe('协调助手的回复（2026-11-27 实测问题）', () => {
  it('回复中途停顿超过检查点间隔，仍然只存成一条消息（外部渠道也就只发一张卡片）', async () => {
    await setup();
    say('先别做了，这个任务不用安排');
    const turn = await coordinatorTurn(1);
    turn.speak('已结束这项任务，未安排');
    await new Promise((r) => setTimeout(r, 80));
    turn.speak('开发、安装依赖或运行测试。');
    turn.succeed('');
    await until(() => store.coordinator.runningWake(main.sessionId), (w) => w === undefined, '这一轮结束');
    const said = store.db.all<{ body: string; speaker: string | null }>(`SELECT body, speaker FROM messages WHERE session_id = ? AND role = 'assistant'`, main.sessionId);
    expect(said).toEqual([{ body: '已结束这项任务，未安排开发、安装依赖或运行测试。', speaker: 'coordinator' }]);
  });
});

describe('停止任务', () => {
  it('开发助手在等审批、协调助手正忙时说「结束这个任务」：宿主直接取消，撤销待批，之后新增审批为 0，晚到的批准不让任务复活', async () => {
    await setup();
    runtime.exitDelayMs = 150;
    const { dev, taskId } = await startDeveloper(1);
    const answer = install(dev);
    await until(approvals, (a) => a.filter((x) => x.status === 'pending').length === 1, '一条待审批');
    const [pendingApproval] = approvals();
    // 协调助手正忙：被审批唤醒的那一轮还没结束
    const busy = await coordinatorTurn(2);
    expect(busy.ended).toBe(false);

    say('干个活怎么这么费劲，结束这个任务吧');
    // 宿主当场处理：待批撤销、执行器收到 cancel，对话里先说「正在停止」
    expect(store.runs.getApproval(pendingApproval!.id)!.status).toBe('cancelled');
    expect(await answer).toBe('cancel');
    expect(hostSays().at(-1)).toMatch(/正在停止「开发贪吃蛇」：已拦住新的派单和审批，撤销了 1 条待批，正在中断 1 个执行/);
    // 进程还活着：任务详情里这个节点显示「正在停止」，等的是 PalDock
    expect(tasks.getTask(taskId).plan!.timeline!.states[0]).toMatchObject({ waitingOn: 'PalDock', next: '正在停止：等执行器退出' });
    // 执行器退出前又来要审批：不记审批，直接回 cancel
    expect(await install(dev)).toBe('cancel');
    // 晚到的批准：审批已作废
    expect(() => tasks.decideApproval(pendingApproval!.id, store.runs.getApproval(pendingApproval!.id)!.version, 'allow_once')).toThrow();
    await until(() => taskStatus(taskId), (s) => s === 'cancelled', '任务取消');
    await until(hostSays, (m) => m.at(-1)?.startsWith('已停止「开发贪吃蛇」') ?? false, '已停止');
    // 这句话没有再唤醒协调助手；忙着的那一轮结束后也不会因为它再跑
    busy.succeed('好的');
    await new Promise((r) => setTimeout(r, 100));
    const stopWake = store.db.get<{ status: string; note: string | null }>(`SELECT status, note FROM wakes WHERE summary LIKE '%结束这个任务%'`)!;
    expect(stopWake.status).toBe('done');
    expect(approvals()).toHaveLength(1);
    // 能核对：Run 已停止、审批已撤销
    const run = store.runs.getRun(dev.request.runId)!;
    expect(run.status).toBe('cancelled');
    expect(store.db.all(`SELECT result FROM audit_log WHERE action = 'approval.auto' AND result = 'deny:cancelled'`)).toHaveLength(1);
    // 任务详情的团队动态里也能核对（P4-16）
    const entries = tasks.getTask(taskId).plan!.timeline!.entries;
    expect(entries.find((e) => e.kind === 'decision' && e.ref === pendingApproval!.id)).toMatchObject({ from: 'PalDock', text: expect.stringContaining('撤销了') });
    expect(entries.filter((e) => e.kind === 'stop').map((e) => e.text)).toEqual(expect.arrayContaining([expect.stringMatching(/^任务已叫停，拒绝了新的请求/), expect.stringMatching(/^已停止这次执行/)]));
  });

  it('执行器还在启动时叫停：起来后立即中断、不再干活，任务取消，团队动态记下叫停时点', async () => {
    await setup();
    say('开发贪吃蛇');
    const turn = await coordinatorTurn(1);
    const { planId, taskId } = tools(turn).call('propose_plan', { title: '开发贪吃蛇', goal: 'g', nodes: [{ key: 'd', role: 'developer', title: '开发贪吃蛇', goal: '写代码' }] }) as { planId: string; taskId: string };
    turn.succeed('计划已提出');
    let release!: () => void;
    runtime.startGate = new Promise((r) => (release = r));
    const before = runtime.starting;
    await plans.confirm(planId, store.plans.getPlan(planId)!.version);
    await until(() => runtime.starting, (n) => n > before, '开始启动执行器');
    say('结束这个任务');
    expect(hostSays().at(-1)).toMatch(/正在停止「开发贪吃蛇」/);
    release();
    await until(() => taskStatus(taskId), (st) => st === 'cancelled', '任务取消');
    await until(hostSays, (m) => m.at(-1)?.startsWith('已停止「开发贪吃蛇」') ?? false, '已停止');
    // 开发助手的执行器起来就被中断，没机会再要审批
    expect(runtime.runs.filter((r) => !isCoordinatorRun(r)).every((r) => r.ended)).toBe(true);
    const entries = tasks.getTask(taskId).plan!.timeline!.entries;
    expect(entries.filter((e) => e.kind === 'stop').map((e) => e.text)).toEqual(expect.arrayContaining(['叫停：执行器还在启动，不再启动它', expect.stringMatching(/^已停止这次执行/)]));
    expect(approvals()).toHaveLength(0);
  });

  it('对话里有两个在跑的任务：只问一句结束哪个，回编号后结束那一个', async () => {
    await setup();
    const first = await startDeveloper(1, '开发贪吃蛇');
    const second = await startDeveloper(2, '打包贪吃蛇');
    say('结束任务');
    expect(hostSays().at(-1)).toMatch(/你要结束哪个任务？[\s\S]*1\. .*\n2\. /);
    expect([taskStatus(first.taskId), taskStatus(second.taskId)]).toEqual(['running', 'running']);
    const lines = hostSays().at(-1)!.split('\n');
    const pick = lines.findIndex((l) => l.includes('打包贪吃蛇'));
    say(String(pick));
    await until(() => taskStatus(second.taskId), (s) => s === 'cancelled', '第二个任务取消');
    expect(taskStatus(first.taskId)).toBe('running');
    expect(second.dev.ended).toBe(true);
    expect(first.dev.ended).toBe(false);
    // 两句话都没有唤醒协调助手
    expect(runtime.runs.filter(isCoordinatorRun)).toHaveLength(2);
  });

  it('协调助手的 cancel_task 落到同一个宿主取消；别的话照常交给协调助手', async () => {
    await setup();
    const { dev, taskId } = await startDeveloper(1);
    say('进度怎么样了？');
    const turn = await coordinatorTurn(2);
    const result = tools(turn).call('cancel_task', { task: taskId }) as { status: string };
    turn.succeed('已停止');
    expect(['stopped', 'stopping']).toContain(result.status);
    await until(() => taskStatus(taskId), (s) => s === 'cancelled', '任务取消');
    expect(dev.ended).toBe(true);
    expect(() => tools(turn).call('cancel_task', { task: taskId })).toThrow();
  });

  it('外部 MCP 客户端的消息只能停这个对话自己提出的任务：别的会话的任务停不了，cancel_task 也不行；桌面本人照常能停', async () => {
    await setup();
    // 另一个会话提出并开始的任务
    const other = store.coordinator.createMainSession(workspaceId, '另一个会话').record;
    const otherRun = store.runs.createRun({ subtaskId: other.subtaskId, sessionId: other.sessionId, runtime: 'claude' }).record.id;
    const caller = gateway.authenticate(gateway.issue(otherRun, 'coordinator', 60_000))!;
    const { planId, taskId } = gateway.call(caller, 'propose_plan', { title: '别人的任务', goal: 'g', nodes: [{ key: 'd', role: 'developer', title: '别人的任务', goal: '写代码' }] }) as { planId: string; taskId: string };
    await plans.confirm(planId, store.plans.getPlan(planId)!.version);
    const dev = await until(() => runtime.runs.find((r) => !isCoordinatorRun(r)), (r) => r !== undefined, '开发助手开始');

    // 主会话里，外部客户端说「结束这个任务」：宿主不处理（这个对话没提出过任务），交给协调助手
    coordinator.send(main.sessionId, '结束这个任务', 'k-mcp-1', 'Claude Desktop');
    const turn = await coordinatorTurn(1);
    expect(() => tools(turn).call('cancel_task', { task: taskId })).toThrow(/外部客户端「Claude Desktop」/);
    turn.succeed('这个任务不是这个对话提出的，停不了。');
    expect(taskStatus(taskId)).toBe('running');
    expect(dev.ended).toBe(false);

    // 桌面本人在同一个对话里说：退到整个项目，照常停
    say('结束这个任务');
    await until(() => taskStatus(taskId), (st) => st === 'cancelled', '任务取消');
  });
});

