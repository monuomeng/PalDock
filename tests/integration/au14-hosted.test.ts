/**
 * AU-14 托管常驻进程（离线，第 1 个提交）：助手调 start_service → 宿主记一条、过审批（Run 结束时不撤销）→ 批了由宿主经启动包装启动 →
 * 存活满一段时间且就绪检查通过才算达成；闸门等核实完再判，没达成按「未达成」交给你。
 * 命令都是本机 node 脚本（云端不碰真实执行器）；Windows 进程树、睡眠、退出对话框留到设备上验。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowForTask, realProcessOps, ChannelNotifier, HostedProcessService, IntegrationService, RemoteCommands, type InboundContext, WorktreeCleanupService, McpGateway, PlanService, ReviewGate, RunSupervisor, StopService, TaskGraphScheduler, TaskService, type McpCaller, type ProcessOps } from '@paldock/application';
import { listProcesses, readHostedChildPid, type ProcessList } from '@paldock/platform';
import type { Card, HostedPatch, HostedProcessRecord, HostedStatus, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeEvent, SubtaskRecord } from '@paldock/contracts';
import { canApproveRemotely, COMMAND_CLIPPED_TEXT, commandClippedForRemote, P2_DEFAULTS } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { expectSendableEvents } from './sendable-events.js';
import { reportGoalMet, withoutHandoff } from './fake-handoff.js';

/** 干活那一轮里助手做的事（拿到自己的 MCP 身份）；返回后这一轮按「达成」交接并结束。 */
/** 这一轮向宿主要一次权限（读文件之类），等到宿主的答复。 */
type Ask = (what: { kind: 'permissions' | 'command'; summary: string; readPaths?: string[]; command?: string }) => Promise<string>;
let onWork: (caller: McpCaller, request: RunStartRequest, ask: Ask) => void | Promise<void> = () => {};
const results: unknown[] = [];
/** 审阅那一轮等它放行才交结论（让任务在测试里先不结束）。 */
let reviewHold: Promise<void> = Promise.resolve();
const errors: string[] = [];

class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  constructor(private readonly reviewer: (token: string) => void) {}

  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }

  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const review = /请审阅子任务/.test(request.prompt);
    const decisions = new Map<string, (decision: string) => void>();
    const ask: Ask = (what) =>
      new Promise((resolve) => {
        const id = `perm_${decisions.size}`;
        decisions.set(id, resolve);
        onEvent({ type: 'approval_request', request: { ...what, nativeRequestId: id } });
      });
    setImmediate(async () => {
      onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
      onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
      const token = request.mcpServer!.env.PALDOCK_MCP_TOKEN!;
      if (review) {
        await reviewHold;
        this.reviewer(token);
      }
      else {
        prompts.push(request.prompt);
        resumed.push(request.resumeThreadId);
        try {
          await onWork(gateway.authenticate(token)!, request, ask);
        } catch (error) {
          errors.push((error as Error).message);
        }
        reportGoalMet(gateway, request);
      }
      onEvent({ type: 'completed', finalMessage: '完成' });
    });
    return { cancel: async () => {}, respondApproval: (id: string, decision: string) => decisions.get(id)?.(decision), dispose: async () => {} };
  }

  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

let root: string;
let repo: string;
let store: Store;
let supervisor: RunSupervisor;
let scheduler: TaskGraphScheduler;
let gate: ReviewGate;
let plans: PlanService;
let tasks: TaskService;
let hosted: HostedProcessService;
let stopper: StopService;
let gateway: McpGateway;
let workspaceId: string;
let proposerRunId: string;
const logs: string[] = [];
let generations = 0;
const prompts: string[] = [];
/** 每一轮工作 Run 续用的会话（叫醒成员时应续用发起长任务那一轮的）。 */
const resumed: (string | undefined)[] = [];
const events: PersistentEvent[] = [];
/** 收尾开始后不再把事件交给调度器和闸门（停进程时的事件不能再派出新的 Run）。 */
let closing = false;
/** 交给你时闸门写的原因。 */
const humanReason = (subtaskId: string) => events.flatMap((e) => (e.type === 'gate.decided' && e.aggregateId === subtaskId && e.payload.outcome === 'human' ? [e.payload] : [])).at(-1);

const LIMITS = { aliveMs: 1_000, readyTimeoutMs: 3_000, readyPollMs: 100, watchMs: 100, minuteMs: 600 };

async function setup(limits: Partial<typeof LIMITS & { approvalTtlMs: number; logWarnBytes: number; logKeepBytes: number }> = {}) {
  root = mkdtempSync(join(tmpdir(), 'paldock-au14-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  // 模拟的服务：按参数里的端口监听；启动即退出的；不监听端口、一直活着的
  writeFileSync(join(repo, 'server.js'), "require('node:http').createServer((q, s) => s.end('ok')).listen(Number(process.argv[2]), '127.0.0.1');\nconsole.log('listening');\n");
  writeFileSync(join(repo, 'crash.js'), "console.log('boom: 缺少配置');\nprocess.exit(3);\n");
  writeFileSync(join(repo, 'idle.js'), 'setInterval(() => {}, 1000);\n');
  // 一直往外打字的：每行带序号
  writeFileSync(join(repo, 'chatty.js'), "let n = 0;\nsetInterval(() => console.log('第 ' + ++n + ' 行'), 5);\n");
  // 模拟的长任务：等一会儿写结果文件，按参数的退出码退出
  writeFileSync(join(repo, 'job.js'), "setTimeout(() => { require('node:fs').writeFileSync('result.json', '{\"pass\":9}'); console.log('通过 9/10'); process.exit(Number(process.argv[2] ?? 0)); }, Number(process.argv[3] ?? 800));\n");
  // 跑着，直到测试放下 exit-now 这个文件才以退出码 7 退出（不靠计时：Windows 上核实要列进程，慢）
  writeFileSync(join(repo, 'late.js'), "console.log('跑了一会儿');\nsetInterval(() => require('node:fs').existsSync('exit-now') && process.exit(7), 100);\n");
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  const data = join(root, 'data');
  mkdirSync(data);
  store = await openStore(data);
  const publish = (batch: PersistentEvent[]) => {
    if (closing) return;
    events.push(...batch);
    scheduler.onEvents(batch);
    gate.onEvents(batch);
    hosted.onEvents(batch);
    stopper.onEvents(batch);
  };
  // 只收这一个用例的日志：上一个用例收尾后才到的不算到这里（Windows 上列进程慢，曾经串到下一个用例里）
  const generation = ++generations;
  const log = (message: string) => void (generation === generations && logs.push(message));
  hosted = new HostedProcessService({ store, publish, log, dataRoot: data, limits: { ...LIMITS, ...limits } });
  gateway = new McpGateway({ store, publish, plans: () => plans, hosted: () => hosted });
  // 叫停后审阅那一轮的身份已经作废：不再交结论
  const approve = (token: string) => {
    const caller = gateway.authenticate(token);
    if (caller) gateway.call(caller, 'submit_review', { decision: 'accept', requirementMet: true, reason: '看过了' });
  };
  supervisor = new RunSupervisor({
    store,
    runtimes: { claude: new FakeRuntime(approve) },
    mcp: { gateway, server: (token) => ({ name: 'paldock', command: 'node', args: [], env: { PALDOCK_MCP_TOKEN: token } }) },
    dataRoot: data,
    publish,
    publishEphemeral: () => {},
    log,
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  gate = new ReviewGate({ store, supervisor, publish, log, integration: new IntegrationService({ store, supervisor, dataRoot: data, publish, log }) });
  plans = new PlanService({ store, scheduler, supervisor, publish });
  tasks = new TaskService({ store, supervisor, scheduler, dataRoot: data, publish });
  workspaceId = store.tasks.ensureWorkspace('repo', repo).id;
  // 叫停回执发到项目的主会话（测试里的任务不是从对话里提出的）
  const main = store.coordinator.createMainSession(workspaceId, '默认会话').record;
  stopper = new StopService({ store, cancelTask: (id, by, sessionId) => tasks.cancelTask(id, by, sessionId), supervisor, sessionOfTask: () => main.sessionId, publish, log });
  const coord = store.tasks.createTask({ workspaceId, title: 'c', goal: 'g', role: 'coordinator', checkCommand: null, checkConfirmed: false, idempotencyKey: 'c' }).record;
  proposerRunId = store.runs.createRun({ subtaskId: coord.subtask.id, sessionId: coord.session.id, runtime: 'claude' }).record.id;
  hosted.start();
}

/** 收尾前等安静下来（最多 8 秒）：没有在跑的 Run，事件 300 毫秒内不再增加（审阅、合并这些后台步骤做完再关库）。 */
async function quiet(): Promise<void> {
  const deadline = Date.now() + 8_000;
  for (let seen = -1; Date.now() < deadline; ) {
    // 提计划的那次协调 Run 是测试直接建的，不算
    const active = store.db.get<{ n: number }>(`SELECT count(*) AS n FROM runs WHERE status IN ('starting', 'running', 'waiting_approval') AND id <> ?`, proposerRunId)!.n;
    if (active === 0 && seen === events.length) return;
    seen = active === 0 ? events.length : -1;
    await new Promise((r) => setTimeout(r, 300));
  }
}

// Windows 上第一次列进程要等 PowerShell 起来，忙的时候能到几十秒：在用例外面先列成一次，不算进第一个用例的等待里
beforeAll(async () => {
  for (let i = 0; i < 6 && !(await listProcesses(30_000)).ok; i++);
}, 200_000);

afterEach(async () => {
  const failed: string[] = [];
  try {
    if (store) await quiet();
    closing = true;
    // 测试起的进程一律停掉（事件不再往下传）
    await Promise.all([hosted?.shutdown(), supervisor?.stop()]);
    failed.push(...logs.filter((l) => / failed/.test(l) && !/finished: failed/.test(l)));
    expectSendableEvents(store);
  } finally {
    // 先复位再报错：一个用例没过、工作目录删不掉，都不连累后面的
    closing = false;
    for (const list of [logs, results, errors, prompts, resumed, events]) list.length = 0;
    onWork = () => {};
    reviewHold = Promise.resolve();
    store?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
  expect(failed).toEqual([]);
}, 60_000);

async function until<T>(read: () => T, ok: (value: T) => boolean, what: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}（当前 ${JSON.stringify(value)}；日志 ${logs.join(' / ')}；错误 ${errors.join(' / ')}）`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

const node = (script: string, ...args: string[]) => ({ executable: process.execPath, args: [script, ...args] });

/** 一个节点的计划，确认后开工；返回任务和那个节点。 */
async function runTask(goal = '启动网页并保持运行'): Promise<{ taskId: string; subtask: () => SubtaskRecord }> {
  const { plan } = await plans.propose(proposerRunId, { title: '网页', goal, nodes: [{ key: 'dev', role: 'developer', title: 'dev', goal, paths: [], dependsOn: [] }] });
  await plans.confirm(plan.id, store.plans.getPlan(plan.id)!.version);
  return { taskId: plan.taskId, subtask: () => store.tasks.listSubtasks(plan.taskId).find((s) => s.nodeKey === 'dev')! };
}

/** 这一轮调 start_service（结果记进 results）。 */
const startService = (args: Record<string, unknown>) => (caller: McpCaller) => void results.push(gateway.call(caller, 'start_service', args));
const processesOf = (taskId: string) => store.processes.ofTask(taskId);
const one = (taskId: string, status: string, index = 0) =>
  until(() => processesOf(taskId)[index], (p): p is HostedProcessRecord => p?.status === status, `进程 ${index} 到 ${status}`);
/** PalDock 写进主会话的话（含任务群里看得到的）。 */
const said = () => store.coordinator.mainSessions(workspaceId).flatMap((s) => store.coordinator.recentMessages(s.sessionId, 50).filter((m) => m.source === 'paldock'));
const approve = (p: HostedProcessRecord, scope: 'once' | 'task' = 'once') => tasks.decideApproval(p.approvalId!, store.runs.getApproval(p.approvalId!)!.version, 'allow_once', 'desktop', scope);

// 每次列进程在 Windows 上要起一次 PowerShell（一两秒），核实、停止都要列几次：时限放宽到 60 秒
describe('AU-14 托管常驻进程', { timeout: 60_000 }, () => {
  it('启动成功：审批不随 Run 结束撤销；批了由宿主启动、存活和端口核实后才算达成；闸门等核实完再判，任务完成后进程留着', async () => {
    await setup();
    const port = await freePort();
    onWork = startService({ name: '演示网页', command: node('server.js', String(port)), purpose: '让用户能打开网页', readyPort: port });
    const { taskId, subtask } = await runTask();
    const asking = await one(taskId, 'asking');
    expect(results[0]).toMatchObject({ status: 'asking' });
    // 每一轮的工作方式里写了要一直运行的交给 PalDock
    expect(prompts[0]).toContain('用 start_service 交给 PalDock 启动并持有');
    // 这一轮结束了，启动审批还在等；交付先不判
    await until(() => store.runs.getRun(asking.runId)?.status, (s) => s === 'succeeded', 'Run 结束');
    await until(() => store.runs.getResult(asking.runId), (r) => r !== undefined, '交付收好');
    const approval = store.runs.getApproval(asking.approvalId!)!;
    expect([approval.status, approval.kind, approval.grantOp, approval.riskLevel]).toEqual(['pending', 'command', 'start_process', 'medium']);
    expect(approval.change).toContain('一直留着的进程「演示网页」');
    expect([subtask().status, subtask().gateStage]).toEqual(['review', null]);

    approve(asking);
    const running = await one(taskId, 'running');
    expect([running.outcome, running.outcomeText]).toEqual(['met', '存活满 1 秒，就绪检查通过']);
    expect(running.pid).toBeGreaterThan(0);
    expect(running.processStartedAt).not.toBeNull();
    expect(running.childPid).toBeGreaterThan(0);
    // 批准的结果按核实记（AU-06 两层）
    expect(store.runs.getApproval(asking.approvalId!)!.outcome).toBe('succeeded');
    // 核实完闸门接着判：审阅通过、任务完成，进程还在运行
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
    expect(store.processes.get(running.id)!.status).toBe('running');
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(await res.text()).toBe('ok');
    // 第 4 个提交：核实达成后说一次「已启动并保持运行」，带在哪停；任务完成时点名还在运行的进程和在哪停
    const started = said().filter((m) => m.body.startsWith('常驻进程「演示网页」已启动并保持运行'));
    expect(started).toHaveLength(1);
    expect(started[0]!.body).toContain('/stop 演示网页');
    const named = await until(() => said().filter((m) => m.body.startsWith('任务「')), (list) => list.length === 1, '任务结束点名');
    expect(named[0]!.body).toMatch(/结束了，它启动的这些进程还在运行：\n- 「演示网页」（常驻进程，目录 .+）：要停：桌面项目页「常驻进程」里点「停止」，或在飞书 \/ Telegram 单聊里发「\/stop 演示网页」/);
    expect(named[0]!.taskId).toBe(taskId);
    // 任务详情带进程卡要的：日志大小、最近输出
    const card = tasks.getTask(taskId).processes!.find((p) => p.id === running.id)!;
    expect([card.status, card.taskTitle !== null, card.logBytes! > 0, card.recentOutput.length > 0]).toEqual(['running', true, true, true]);
  });

  it('你停一个进程（桌面和飞书 / Telegram 的 /stop）：按进程树核实后「已停止」；已经不在的停不了；重名不猜', async () => {
    await setup();
    const port = await freePort();
    onWork = startService({ name: '演示网页', command: node('server.js', String(port)), purpose: '让用户能打开网页', readyPort: port });
    const { taskId } = await runTask();
    approve(await one(taskId, 'asking'));
    const running = await one(taskId, 'running');
    const replies: { title: string; lines: string[] }[] = [];
    const commands = new RemoteCommands({ store, tasks, publish: () => {}, reply: (_c, card) => void replies.push(card as never), now: () => new Date(), limits: P2_DEFAULTS, hosted: () => hosted });
    const ctx = (kind: 'dm' | 'group') => ({ eventId: `e-${Math.random()}`, account: {}, conversation: { id: 'c1', kind, provider: 'feishu', defaultWorkspaceId: workspaceId } }) as unknown as InboundContext;
    // 群里不能停；不带名字列出在运行的；名字不对也列出来
    await commands.text(ctx('group'), '/stop 演示网页');
    await commands.text(ctx('dm'), '/stop');
    await commands.text(ctx('dm'), '/stop 不存在');
    expect(replies.map((r) => r.title)).toEqual(['群里不能做这个操作', '在运行的进程', '没有叫「不存在」的在运行']);
    expect(replies[1]!.lines.join('\n')).toContain('- 「演示网页」（常驻进程，项目 repo）');
    await commands.text(ctx('dm'), '/stop 「演示网页」');
    expect(replies.slice(3).map((r) => r.title)).toEqual(['正在停「演示网页」…', '已停止「演示网页」']);
    const stopped = store.processes.get(running.id)!;
    expect([stopped.status, stopped.stopReason, stopped.outcome]).toEqual(['stopped', 'user', 'met']);
    for (const pid of [running.pid!, running.childPid!]) expect(alive(pid)).toBe(false);
    // 已经停了的再停：桌面上说清楚，不抛到界面外
    await expect(hosted.stopByUser(running.id)).rejects.toThrow('「演示网页」已经不在运行了');
    await commands.text(ctx('dm'), '/stop 演示网页');
    expect(replies.at(-1)!.title).toBe('现在没有在运行的进程');
  });

  it('刚启动、身份还没记下时停它，头一次列进程又失败：真的停掉了才说「已停止」，端口不再答话', async () => {
    await setup();
    // 列进程一直失败：身份记不下；停的时候头一次还失败，之后好了
    let broken = Infinity;
    const failing: ProcessOps = { ...realProcessOps, list: async (ms) => (broken-- > 0 ? { ok: false, reason: 'timeout', detail: '模拟' } : realProcessOps.list(ms)) };
    (hosted as unknown as { ops: ProcessOps }).ops = failing;
    const port = await freePort();
    onWork = startService({ name: '演示网页', command: node('server.js', String(port)), purpose: '演示' });
    const { taskId } = await runTask();
    approve(await one(taskId, 'asking'));
    const started = await one(taskId, 'starting');
    await until(() => readHostedChildPid(started.logPath!), (pid) => pid !== undefined, '命令起来');
    expect(store.processes.get(started.id)!.processStartedAt).toBeNull();
    broken = 1;
    expect(await hosted.stopProcess(store.processes.get(started.id)!, 'user')).toBe(true);
    expect(store.processes.get(started.id)!.status).toBe('stopped');
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
    expect([alive(started.pid!), alive(readHostedChildPid(started.logPath!)!)]).toEqual([false, false]);
  });

  it('替换时旧的没能确认停掉：不起新的，旧的留在「停止中」；等批的时候你停过、没停成的也一样', async () => {
    await setup();
    const port = await freePort();
    const args = { name: '演示网页', command: node('server.js', String(port)), purpose: '演示', readyPort: port };
    onWork = startService(args);
    let release!: () => void;
    reviewHold = new Promise((r) => (release = r));
    const { taskId } = await runTask();
    approve(await one(taskId, 'asking'));
    const first = await one(taskId, 'running');
    const caller = gateway.authenticate(gateway.issue(store.runs.latestRun(first.subtaskId)!.id, 'developer', 60_000))!;
    gateway.call(caller, 'start_service', args);
    const second = await one(taskId, 'asking', 1);
    (hosted as unknown as { ops: ProcessOps }).ops = { ...realProcessOps, list: async () => ({ ok: false, reason: 'timeout', detail: '模拟' }) };
    // 等批的时候你点了停，没能确认
    expect((await hosted.stopByUser(first.id)).status).toBe('stopping');
    approve(second);
    const denied = await one(taskId, 'denied', 1);
    expect([denied.pid, denied.outcomeText]).toEqual([null, '旧的「演示网页」没能确认停掉，没有启动新的']);
    expect(store.processes.get(first.id)!.status).toBe('stopping');
    // 没确认停掉的还在，再启动同一条命令问的还是替换；这回列得出来，停掉旧的才起新的
    gateway.call(caller, 'start_service', args);
    const third = await one(taskId, 'asking', 2);
    expect(third.replaces).toBe(first.id);
    (hosted as unknown as { ops: ProcessOps }).ops = realProcessOps;
    approve(third);
    await one(taskId, 'running', 2);
    expect([store.processes.get(first.id)!.status, alive(first.pid!)]).toEqual(['stopped', false]);
    release();
  });

  it('常驻进程的日志到了上限（P6-04）：旧的删掉只留最近的，进程照跑、接着往里写；到几次都只说一次', async () => {
    await setup({ logWarnBytes: 4000, logKeepBytes: 1000 });
    onWork = startService({ name: '话多的', command: node('chatty.js'), purpose: '演示' });
    const { taskId } = await runTask();
    approve(await one(taskId, 'asking'));
    const running = await one(taskId, 'running');
    const text = () => readFileSync(running.logPath!, 'utf8');
    const first = () => Number(/^第 (\d+) 行$/m.exec(text())?.[1] ?? 0);
    const cut = await until(first, (n) => n > 200, '截过一次');
    expect(text()).toMatch(/^(第 \d+ 行\n)*\[PalDock 在 \S+ 删掉了更早的输出，只留最近 0 MB\]\n/);
    await until(first, (n) => n > cut + 200, '又截了一次');
    expect(statSync(running.logPath!).size).toBeLessThan(20_000);
    const told = said().filter((m) => m.body.includes('的输出日志已经'));
    expect(told).toHaveLength(1);
    expect(told[0]!.body).toMatch(/^常驻进程「话多的」.*PalDock 删掉了旧的，只留最近.*进程照常在跑/s);
    const now = store.processes.get(running.id)!;
    expect([now.status, now.outcome, now.logWarnedAt !== null]).toEqual(['running', 'met', true]);
    expect([running.pid!, running.childPid!].map(alive)).toEqual([true, true]);
  });

  it('常驻进程的日志删不掉旧的：照旧提醒一次、说清没删成，进程照跑；接着试', async () => {
    // 要留的字节数不对，读的那一步就抛错：和文件被占着走同一条路，各个系统上都一样
    await setup({ logWarnBytes: 1, logKeepBytes: -1 });
    onWork = startService({ name: '话多的', command: node('chatty.js'), purpose: '演示' });
    const { taskId } = await runTask();
    approve(await one(taskId, 'asking'));
    const running = await one(taskId, 'running');
    await until(() => store.processes.get(running.id)!.logWarnedAt, (v) => v !== null, '提醒');
    await new Promise((r) => setTimeout(r, 400));
    const told = said().filter((m) => m.body.includes('的输出日志已经'));
    expect(told.map((m) => m.body)).toEqual([expect.stringMatching(/没删成（可能被别的程序占着），会接着试/)]);
    expect(logs.filter((l) => l.startsWith('trim hosted log'))).toHaveLength(1);
    expect(store.processes.get(running.id)!.status).toBe('running');
    expect(readFileSync(running.logPath!, 'utf8')).toMatch(/^第 1 行\n/);
  });

  it('启动即退出：未达成，带退出码和最后几行输出；闸门按「未达成」交给你，不看助手自报的达成', async () => {
    await setup();
    onWork = startService({ name: '坏服务', command: node('crash.js'), purpose: '演示' });
    const { taskId, subtask } = await runTask();
    approve(await one(taskId, 'asking'));
    const exited = await one(taskId, 'exited');
    expect(exited.outcome).toBe('unmet');
    expect(exited.exitCode).toBe(3);
    expect(exited.outcomeText).toMatch(/启动后就退出了，退出码 3/);
    expect(exited.outcomeText).toContain('boom: 缺少配置');
    expect(store.runs.getApproval(exited.approvalId!)!.outcome).toBe('failed');
    const gated = await until(subtask, (s) => s.gateStage === 'human', '交给你');
    expect(humanReason(gated.id)).toMatchObject({ kind: 'unmet', reason: expect.stringMatching(/^PalDock 核实这一轮要它启动的进程没有达成：「坏服务」启动后就退出了，退出码 3/) });
  });

  it('在运行但就绪检查一直不通过：还在运行，但记未达成', async () => {
    await setup({ readyTimeoutMs: 800 });
    onWork = startService({ name: '不监听的服务', command: node('idle.js'), purpose: '演示', readyPort: await freePort() });
    const { taskId } = await runTask();
    approve(await one(taskId, 'asking'));
    const p = await until(() => processesOf(taskId)[0], (r) => r?.outcome === 'unmet', '记未达成');
    expect(p.status).toBe('running');
    expect(p.outcomeText).toMatch(/在运行，但就绪检查 1 秒内没有通过（本机端口 \d+ 能连上）/);
  });

  it('审批过期即拒绝：不启动，按「启动的审批过期了」记未达成，闸门不一直等', async () => {
    await setup();
    onWork = startService({ name: '演示网页', command: node('idle.js'), purpose: '演示' });
    const { taskId, subtask } = await runTask();
    const asking = await one(taskId, 'asking');
    const approval = store.runs.getApproval(asking.approvalId!)!;
    // 监管器到期时做的就是这个（expireApprovals）
    hosted.onEvents(store.runs.decideApproval(approval.id, approval.version, 'expired', 'policy').events);
    const denied = await one(taskId, 'denied');
    expect([denied.outcome, denied.outcomeText, denied.pid]).toEqual(['unmet', '启动的审批过期了', null]);
    const gated = await until(subtask, (s) => s.gateStage === 'human', '交给你');
    expect(humanReason(gated.id)).toMatchObject({ kind: 'unmet', reason: expect.stringContaining('「演示网页」启动的审批过期了') });
  });

  it('任务叫停：还在等的启动审批一并撤销，之后不能再批了启动', async () => {
    await setup();
    onWork = startService({ name: '演示网页', command: node('idle.js'), purpose: '演示' });
    const { taskId } = await runTask();
    const asking = await one(taskId, 'asking');
    await until(() => store.runs.getRun(asking.runId)?.status, (s) => s === 'succeeded', 'Run 结束');
    tasks.cancelTask(taskId);
    const denied = await one(taskId, 'denied');
    expect(denied.outcomeText).toBe('启动的审批被撤销了（任务叫停或取消）');
    expect(store.runs.getApproval(asking.approvalId!)!.status).toBe('cancelled');
    expect(() => approve(asking)).toThrow();
    expect(store.processes.get(asking.id)!.pid).toBeNull();
  });

  it('「本任务内同范围都允许」：同一条命令同一个目录再启动时直接启动，不再问', async () => {
    await setup();
    onWork = startService({ name: '坏服务', command: node('crash.js'), purpose: '演示' });
    const { taskId } = await runTask();
    approve(await one(taskId, 'asking'), 'task');
    await one(taskId, 'exited');
    const run = store.runs.latestRun(processesOf(taskId)[0]!.subtaskId)!;
    // 同一个任务里再调一次（同一条命令、同一个目录）：按例外直接启动
    const caller = gateway.authenticate(gateway.issue(run.id, 'developer', 60_000))!;
    expect(gateway.call(caller, 'start_service', { name: '坏服务', command: node('crash.js'), purpose: '再试一次' })).toMatchObject({ status: 'starting' });
    const second = await one(taskId, 'exited', 1);
    expect(second.approvalId).toBeNull();
    expect(store.audit.ofActor(`run:${run.id}`, 'approval.auto').map((e) => e.result)).toContain('allow:grant:start_process:exception');
  });

  it('同一命令同一目录重复启动：先问要不要替换，批了先停旧的再起新的；超过每个项目的上限直接拒绝', async () => {
    await setup();
    const port = await freePort();
    const args = { name: '演示网页', command: node('server.js', String(port)), purpose: '演示', readyPort: port };
    onWork = startService(args);
    // 任务先不结束（审阅等着）：在同一个任务里再启动
    let release!: () => void;
    reviewHold = new Promise((r) => (release = r));
    const { taskId } = await runTask();
    approve(await one(taskId, 'asking'));
    const first = await one(taskId, 'running');
    const run = store.runs.latestRun(first.subtaskId)!;
    const caller = gateway.authenticate(gateway.issue(run.id, 'developer', 60_000))!;
    gateway.call(caller, 'start_service', args);
    const again = await one(taskId, 'asking', 1);
    expect(again.replaces).toBe(first.id);
    expect(store.runs.getApproval(again.approvalId!)!.change).toMatch(/先停掉正在运行的同一条命令/);
    // 等着批的时候再调一次：不重复记
    expect(() => gateway.call(caller, 'start_service', args)).toThrow(/已经在等用户批准/);
    approve(again);
    await one(taskId, 'running', 1);
    expect([store.processes.get(first.id)!.status, store.processes.get(first.id)!.stopReason]).toEqual(['stopped', 'replaced']);

    // 上限 1：已有一个在运行，换一条命令再启动被拒
    store.projectSettings.set(workspaceId, store.projectSettings.get(workspaceId).version, {});
    store.db.run('UPDATE project_agent_settings SET hosted_limit = 1 WHERE workspace_id = ?', workspaceId);
    expect(store.processes.limitOf(workspaceId)).toBe(1);
    expect(() => gateway.call(caller, 'start_service', { name: '另一个', command: node('idle.js'), purpose: '演示' })).toThrow(/已经有 1 个托管进程（上限 1 个）/);
    release();
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
  });

  it('工作目录必须在这一轮的工作目录或项目里；审阅、开工会那一轮不能启动', async () => {
    await setup();
    onWork = (caller) => {
      expect(() => gateway.call(caller, 'start_service', { name: 'x', command: node('idle.js'), cwd: tmpdir(), purpose: '演示' })).toThrow(/工作目录必须在/);
    };
    const { taskId } = await runTask();
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
    expect(errors).toEqual([]);
    expect(processesOf(taskId)).toEqual([]);
    const reviewer = store.runs.createRun({ subtaskId: store.tasks.listSubtasks(taskId)[0]!.id, sessionId: store.tasks.createSession('reviewer').id, runtime: 'claude', purpose: 'review' }).record;
    expect(() => gateway.call(gateway.authenticate(gateway.issue(reviewer.id, 'reviewer', 60_000))!, 'start_service', { name: 'x', command: node('idle.js'), purpose: '演示' })).toThrow(/不能调用/);
  });

  it('PalDock 重启：启动审批还在，闸门不当成丢了；重启期间批了的，起来后照常启动、核实完闸门接着判', async () => {
    await setup();
    onWork = startService({ name: '演示网页', command: node('idle.js'), purpose: '演示' });
    const { taskId, subtask } = await runTask();
    const asking = await one(taskId, 'asking');
    await until(() => store.runs.getResult(asking.runId), (r) => r !== undefined, '交付收好');
    // 模拟重启：宿主服务停了，执行器的请求作废，启动审批留着；恢复程序重走闸门时不交给你
    hosted.stop();
    store.interruptActiveWork('服务重启');
    expect(store.runs.getApproval(asking.approvalId!)!.status).toBe('pending');
    expect(gate.redoGate(subtask().id)).toBe('gated');
    expect([subtask().status, subtask().gateStage]).toEqual(['review', null]);
    // 停着的时候批了（事件没人处理）：新的宿主服务起来后接着启动
    store.runs.decideApproval(asking.approvalId!, store.runs.getApproval(asking.approvalId!)!.version, 'approved', 'desktop');
    const publish = (batch: PersistentEvent[]) => {
      if (closing) return;
      events.push(...batch);
      gate.onEvents(batch);
      scheduler.onEvents(batch);
      hosted.onEvents(batch);
    };
    hosted = new HostedProcessService({ store, publish, log: (m) => logs.push(m), dataRoot: join(root, 'data'), limits: LIMITS });
    hosted.start();
    const running = await one(taskId, 'running');
    expect(running.outcome).toBe('met');
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
  });

  it('就绪检查也算范围：同命令同目录换一条检查命令，批过的「本任务内同范围」不放行，重新问', async () => {
    await setup();
    onWork = startService({ name: '坏服务', command: node('crash.js'), purpose: '演示', readyCommand: node('idle.js') });
    const { taskId } = await runTask();
    approve(await one(taskId, 'asking'), 'task');
    await one(taskId, 'exited');
    const run = store.runs.latestRun(processesOf(taskId)[0]!.subtaskId)!;
    const caller = gateway.authenticate(gateway.issue(run.id, 'developer', 60_000))!;
    expect(gateway.call(caller, 'start_service', { name: '坏服务', command: node('crash.js'), purpose: '演示', readyCommand: node('server.js', '1') })).toMatchObject({ status: 'asking' });
    expect(processesOf(taskId)[1]!.approvalId).not.toBeNull();
  });

  it('命令策略：改仓库状态的 git 命令当场拒绝并指向推送 / 合并卡片；碰敏感路径（含检查命令）的记高风险，只能在电脑上批', async () => {
    await setup();
    onWork = (caller) => {
      for (const command of [{ executable: 'git', args: ['push', 'origin', 'main'] }, node('idle.js')]) {
        const ready = command.executable === 'git' ? {} : { readyCommand: { executable: 'git', args: ['merge', 'feature'] } };
        expect(() => gateway.call(caller, 'start_service', { name: 'x', command, purpose: '演示', ...ready })).toThrow(/不能交给 PalDock 当进程启动：.*propose_push/);
      }
      startService({ name: '读密钥', command: node('idle.js'), purpose: '演示', readyCommand: node('idle.js', join(homedir(), '.ssh', 'id_rsa')) })(caller);
    };
    const { taskId } = await runTask();
    const asking = await one(taskId, 'asking');
    expect(errors).toEqual([]);
    const approval = store.runs.getApproval(asking.approvalId!)!;
    expect([approval.riskLevel, approval.sensitive]).toEqual(['high', 1]);
    expect(canApproveRemotely('L2', approval)).toBe(false);
    // 普通的启动审批：L1 能在外部批
    expect(canApproveRemotely('L1', { ...approval, riskLevel: 'medium', sensitive: 0 })).toBe(true);
  });

  it('远程变更（决定 85）：发布之类的启动审批记高风险、不带指纹，本任务里记过同范围的例外也不直接启动', async () => {
    await setup();
    const publish = { executable: 'npm', args: ['publish', '--access', 'public'] };
    onWork = startService({ name: '发布', command: publish, purpose: '演示' });
    const { taskId } = await runTask();
    const asking = await one(taskId, 'asking');
    const approval = store.runs.getApproval(asking.approvalId!)!;
    expect([approval.riskLevel, approval.fingerprint, approval.routedTo]).toEqual(['high', null, null]);
    expect(approval.askWhy).toContain('远程变更（发布包或镜像）');
    // 不带指纹：你点「本任务内同范围都允许」也记不成例外（这里不真的批，批了会真去跑 npm publish）
    expect(allowForTask(store, approval, 'you')).toBe(false);
    hosted.onEvents(store.runs.decideApproval(approval.id, approval.version, 'denied', 'desktop').events);
    await one(taskId, 'denied');
    // 就算有同指纹的例外（比如决定 85 之前批过），也照样问你
    store.grants.addException(taskId, { op: 'start_process', fingerprint: asking.fingerprint!, label: '旧例外', decidedBy: 'you' });
    const caller = gateway.authenticate(gateway.issue(asking.runId, 'developer', 60_000))!;
    expect(gateway.call(caller, 'start_service', { name: '发布', command: publish, purpose: '再试一次' })).toMatchObject({ status: 'asking' });
    expect(store.audit.ofActor(`run:${asking.runId}`, 'approval.auto').map((e) => e.result)).not.toContain('allow:grant:start_process:exception');
  });

  it('命令较长、渠道卡片上会被截短：飞书 / Telegram 只给「拒绝」，写明完整内容在电脑上；点旧的批准按钮也批不了；过期时间写本地时间（AU-14 审）', async () => {
    await setup();
    const long = 'x'.repeat(700);
    onWork = startService({ name: '长命令', command: node('idle.js', long), purpose: '演示' });
    const { taskId } = await runTask();
    const asking = await one(taskId, 'asking');
    const approval = store.runs.getApproval(asking.approvalId!)!;
    expect(commandClippedForRemote(approval)).toBe(true);
    const ws = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setRemoteApprovalLevel(ws.id, ws.version, 'L2');
    const dm = { provider: 'telegram' as const, account: 'bot', tenant: '', chatId: 'c1', threadKey: '', kind: 'dm' as const };
    const account = store.channels.upsertAccount(dm, 'u1', '我');
    if (account.status !== 'active') store.channels.setAccountStatus(account.id, account.version, 'active');
    const conversation = store.channels.upsertConversation(dm, account.id, '我');
    const sent: Card[] = [];
    new ChannelNotifier({
      store,
      publish: () => {},
      send: (_c, card) => sent.push(card),
      presence: () => ({ uiRunning: false, locked: false, idle: false }),
      attached: () => true,
      now: () => new Date(Date.now() + 5_000),
      limits: P2_DEFAULTS,
    }).escalate();
    const card = sent.find((c) => c.title === '电脑上有一个审批等你处理')!;
    expect(card.buttons.map((b) => b.label)).toEqual(['拒绝']);
    const text = card.lines.join('\n');
    expect(text).toContain(COMMAND_CLIPPED_TEXT);
    expect(text).toContain('…');
    // 过期时间：本地时间，写法和桌面一致；不再写 UTC 或 ISO
    expect(text).toContain(`过期时间：${new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(approval.expiresAt))}`);
    expect(text).not.toMatch(/UTC|\d{4}-\d{2}-\d{2}T/);

    // 旧卡片上的「批准本次」按钮（或别处拿到的批准令牌）：拒绝执行，审批还在等
    const replies: { title: string; lines: string[] }[] = [];
    const commands = new RemoteCommands({ store, tasks, publish: () => {}, reply: (_c, c) => void replies.push(c as never), now: () => new Date(), limits: P2_DEFAULTS, hosted: () => hosted });
    const token = store.channels.createAction({ conversationId: conversation.id, kind: 'approve', targetId: approval.id, targetVersion: approval.version, ttlMs: 60_000 }).token;
    const ctx = { eventId: 'e-approve', account: {}, conversation: { id: conversation.id, kind: 'dm', provider: 'telegram', defaultWorkspaceId: workspaceId } } as unknown as InboundContext;
    await commands.action(ctx, token);
    expect(replies.at(-1)).toMatchObject({ title: '没有完成', lines: [COMMAND_CLIPPED_TEXT] });
    expect(store.runs.getApproval(approval.id)!.status).toBe('pending');
    // 命令不长的照常能批
    expect(commandClippedForRemote({ ...approval, detail: 'node idle.js' })).toBe(false);
  });

  it('工作树清理：有托管进程在用的工作目录保留，写明原因', async () => {
    await setup();
    onWork = startService({ name: '演示网页', command: node('idle.js'), purpose: '演示' });
    const { taskId } = await runTask();
    approve(await one(taskId, 'asking'));
    const running = await until(() => processesOf(taskId)[0], (p) => p?.status === 'running', '在运行');
    // 任务结束了，工作目录照样保留
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
    const cleanup = new WorktreeCleanupService({ store, dataRoot: join(root, 'data'), publish: () => {}, log: () => {} });
    expect([...cleanup.keepMap(workspaceId)]).toContainEqual([store.tasks.getSubtask(running.subtaskId)!.worktreePath, '有 PalDock 托管的进程「演示网页」在用']);
    // 审批卡的影响里写了在独立工作目录里运行
    expect(store.runs.getApproval(running.approvalId!)!.impact).toMatch(/在这个任务的独立工作目录里运行/);
  });

  it('叫停任务（规则 2）：它启动的常驻进程一并停，按进程树核实后回执才说「已停止」并列出它', async () => {
    await setup();
    onWork = startService({ name: '演示网页', command: node('idle.js'), purpose: '演示' });
    // 任务先不结束（审阅等着），叫停的是还在进行的任务
    let release!: () => void;
    reviewHold = new Promise((r) => (release = r));
    const { taskId } = await runTask();
    approve(await one(taskId, 'asking'));
    const running = await one(taskId, 'running');
    stopper.stopTask(taskId, 'desktop');
    const stopped = await one(taskId, 'stopped');
    expect(stopped.stopReason).toBe('task_cancelled');
    for (const pid of [running.pid!, running.childPid!]) expect(alive(pid)).toBe(false);
    const receipt = await until(() => said().find((m) => m.body.startsWith('已停止「网页」')), (m) => m !== undefined, '叫停回执');
    expect(receipt!.body).toContain('它启动的常驻进程也都不在运行了');
    expect(receipt!.body).toContain('- 常驻进程「演示网页」：已停止，进程树核实退出');
    release();
  });

  it('进程自己退出（规则 3）：记退出码，不自动重启，在对话和任务群里提醒一次', async () => {
    await setup();
    onWork = startService({ name: '会退出的服务', command: node('late.js'), purpose: '演示' });
    const { taskId } = await runTask();
    approve(await one(taskId, 'asking'));
    const met = await until(() => processesOf(taskId)[0], (p) => p?.outcome === 'met', '核实达成');
    writeFileSync(join(met.cwd, 'exit-now'), '');
    const exited = await one(taskId, 'exited');
    expect([exited.exitCode, exited.outcome, exited.outcomeText, exited.stopReason]).toEqual([7, 'unmet', '自己退出了，退出码 7', null]);
    expect(exited.notifiedAt).not.toBeNull();
    const notes = said().filter((m) => m.body.includes('「会退出的服务」自己退出了'));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.taskId).toBe(taskId);
    expect(notes[0]!.body).toMatch(/退出码 7（任务「网页」启动的）。PalDock 不会自动重启它/);
    expect(notes[0]!.body).toContain('跑了一会儿');
    // 之后不再提醒、不重启
    await new Promise((r) => setTimeout(r, 500));
    expect(said().filter((m) => m.body.includes('自己退出了'))).toHaveLength(1);
    expect(processesOf(taskId)).toHaveLength(1);
  });

  it('任务完成后进程才自己退出：只改进程的结论并提醒一次，已经完成的任务不回头改', async () => {
    await setup();
    onWork = startService({ name: '演示网页', command: node('idle.js'), purpose: '演示' });
    const { taskId, subtask } = await runTask();
    approve(await one(taskId, 'asking'));
    const running = await one(taskId, 'running');
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
    const before = subtask();
    // 过了一阵进程被别的原因结束了（这里直接结束那条命令）
    process.kill(running.childPid!);
    const exited = await one(taskId, 'exited');
    expect([exited.outcome, exited.outcomeText]).toEqual(['unmet', expect.stringMatching(/^自己退出了，退出码/)]);
    await new Promise((r) => setTimeout(r, 500));
    expect(store.tasks.getTask(taskId)!.status).toBe('succeeded');
    expect([subtask().status, subtask().gateStage, subtask().version]).toEqual([before.status, before.gateStage, before.version]);
    expect(said().filter((m) => m.body.includes('「演示网页」自己退出了'))).toHaveLength(1);
  });

  it('退出 PalDock（规则 4）：先停掉并核实；下次启动列一次「上次退出时停掉了这些」，不自动拉起', async () => {
    await setup();
    onWork = startService({ name: '演示网页', command: node('idle.js'), purpose: '演示' });
    const { taskId } = await runTask();
    approve(await one(taskId, 'asking'));
    const running = await one(taskId, 'running');
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
    await hosted.shutdown();
    const stopped = store.processes.get(running.id)!;
    expect([stopped.status, stopped.stopReason]).toEqual(['stopped', 'quit']);
    for (const pid of [running.pid!, running.childPid!]) expect(alive(pid)).toBe(false);
    // 重新打开：列一次，不拉起；再开一次不再列
    for (let i = 0; i < 2; i++) {
      hosted = new HostedProcessService({ store, publish: (b) => events.push(...b), log: (m) => logs.push(m), dataRoot: join(root, 'data'), limits: LIMITS });
      hosted.start();
      await until(() => store.processes.get(running.id)!.reportedAt, (at) => at !== null, '列过');
      hosted.stop();
    }
    const reports = said().filter((m) => m.body.startsWith('上次退出 PalDock 时停掉了这些常驻进程'));
    expect(reports.map((m) => m.body)).toEqual(['上次退出 PalDock 时停掉了这些常驻进程，没有自动重新启动（要用时让助手再启动）：\n- 「演示网页」：已停止']);
    expect(store.processes.ofTask(taskId).map((p) => p.status)).toEqual(['stopped']);
  });
});

/** 长任务（第 3 个提交）：等待期间不占会话、不花额度；超时停掉记未达成；结束后叫醒成员一次，那一轮按宿主的结论判。 */
describe('AU-14 长任务', { timeout: 60_000 }, () => {
  /** 只有第一轮（发起的那一轮）调 start_job；叫醒后的那一轮只交接。 */
  const startJobOnce = (args: Record<string, unknown>) => {
    let done = false;
    return (caller: McpCaller) => {
      if (done) return;
      done = true;
      results.push(gateway.call(caller, 'start_job', args));
    };
  };
  const activeRuns = (taskId: string) =>
    store.db.get<{ n: number }>(`SELECT count(*) AS n FROM runs r JOIN subtasks s ON s.id = r.subtask_id WHERE s.task_id = ? AND r.status IN ('starting', 'running', 'waiting_approval')`, taskId)!.n;

  it('跑完、退出码 0、结果文件在：等待期间节点等长任务、没有在跑的执行；结束后叫醒同一个成员（续用会话）一次，任务完成', async () => {
    await setup();
    onWork = startJobOnce({ name: '回归测试', command: node('job.js', '0', '1500'), purpose: '跑一遍样例', maxMinutes: 30, resultFile: 'result.json' });
    const { taskId, subtask } = await runTask('跑回归测试并汇报通过率');
    const asking = await one(taskId, 'asking');
    expect(results[0]).toMatchObject({ status: 'asking', next: expect.stringContaining('这一轮到此结束') });
    const approval = store.runs.getApproval(asking.approvalId!)!;
    expect(approval.summary).toBe('启动长任务：回归测试（最长 30 分钟）');
    expect(approval.impact).toContain('不占会话、不花模型额度');
    expect(approval.impact).toContain('费用');
    // 发起的那一轮结束后节点转去等长任务，交付先不判
    await until(subtask, (s) => s.status === 'waiting_dependency', '等长任务');
    expect(subtask().statusReason).toBe('等长任务结束：「回归测试」');
    approve(asking);
    const running = await one(taskId, 'running');
    // 开始运行时说一次：最长多久、费用不在用量页里、在哪停
    expect(said().filter((m) => m.body.startsWith('长任务「回归测试」开始运行')).map((m) => m.body)).toEqual([expect.stringMatching(/最长 30 分钟.*不在用量页里.*\/stop 回归测试/s)]);
    // 等待期间：没有在跑的执行，执行器只被叫过一次（不占会话、不花额度）
    expect([activeRuns(taskId), prompts.length, subtask().status]).toEqual([0, 1, 'waiting_dependency']);
    const done = await one(taskId, 'exited');
    expect([done.outcome, done.exitCode, done.outcomeText]).toEqual(['met', 0, '跑完了，退出码 0，结果检查通过（跑完后文件 result.json 存在）']);
    // 叫醒一次：续用发起那一轮的会话，交给它结论、日志和结果文件
    await until(() => prompts.length, (n) => n === 2, '叫醒成员');
    expect(prompts[1]).toContain('你之前交给 PalDock 的长任务结束了');
    expect(prompts[1]).toContain('「回归测试」');
    expect(prompts[1]).toContain('完成。跑完了，退出码 0');
    expect(prompts[1]).toContain(`完整输出在 ${running.logPath}`);
    expect(resumed[1]).toBe(`thr_${running.runId}`);
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
    expect(store.processes.get(running.id)!.wokeAt).not.toBeNull();
    expect(prompts).toHaveLength(2);
  });

  it('发起的那一轮没交接就结束：一样转去等长任务，不当成「没交接」交给你；结束后照常叫醒', async () => {
    await setup();
    const start = startJobOnce({ name: '回归测试', command: node('job.js', '0', '300'), purpose: '跑一遍样例', maxMinutes: 30 });
    onWork = (caller, request) => {
      if (prompts.length === 1) withoutHandoff(request.runId);
      start(caller);
    };
    const { taskId, subtask } = await runTask('跑回归测试并汇报通过率');
    await until(subtask, (s) => s.status === 'waiting_dependency', '等长任务');
    expect([subtask().gateStage, subtask().statusReason]).toEqual([null, '等长任务结束：「回归测试」']);
    approve(await one(taskId, 'asking'));
    await one(taskId, 'exited');
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
    expect(prompts).toHaveLength(2);
  });

  it('长任务的日志不截（整份输出要交给成员看）：到了上限只提醒一次', async () => {
    await setup({ logWarnBytes: 1000, logKeepBytes: 100 });
    onWork = startJobOnce({ name: '回归测试', command: node('chatty.js'), purpose: '跑一遍样例', maxMinutes: 30 });
    const { taskId } = await runTask('跑回归测试并汇报通过率');
    approve(await one(taskId, 'asking'));
    const running = await one(taskId, 'running');
    await until(() => store.processes.get(running.id)!.logWarnedAt, (v) => v !== null, '日志提醒');
    await new Promise((r) => setTimeout(r, 400));
    const told = said().filter((m) => m.body.includes('的输出日志已经'));
    expect(told.map((m) => m.body)).toEqual([expect.stringContaining('PalDock 不会停它、也不截断日志')]);
    expect(readFileSync(running.logPath!, 'utf8')).toMatch(/^第 1 行\n第 2 行\n/);
    expect(store.processes.get(running.id)!.status).toBe('running');
  });

  it('叫醒那一轮：提示里直接带输出末尾；读这个长任务的日志文件由宿主放行，同目录别的文件、整个日志目录照常算敏感', async () => {
    await setup();
    const answers: string[] = [];
    const start = startJobOnce({ name: '回归测试', command: node('job.js', '0', '300'), purpose: '跑一遍样例', maxMinutes: 30 });
    onWork = async (caller, _request, ask) => {
      start(caller);
      if (prompts.length !== 2) return;
      const log = store.processes.ofSubtask(store.runs.getRun(caller.runId)!.subtaskId)[0]!.logPath!;
      const dir = join(log, '..');
      answers.push(await ask({ kind: 'permissions', summary: `读取（Read）：${log}`, readPaths: [log] }));
      answers.push(await ask({ kind: 'command', summary: 'tail', command: `tail -n 50 "${log}"` }));
      void ask({ kind: 'permissions', summary: `读取（Read）：${dir}`, readPaths: [dir] }).then((a) => answers.push(a));
      void ask({ kind: 'permissions', summary: '读取（Read）：别的日志', readPaths: [join(dir, 'other.log')] }).then((a) => answers.push(a));
    };
    const { taskId } = await runTask('跑回归测试并汇报通过率');
    approve(await one(taskId, 'asking'));
    await one(taskId, 'exited');
    await until(() => prompts.length, (n) => n === 2, '叫醒成员');
    expect(prompts[1]).toContain('输出末尾：\n    通过 9/10');
    await until(() => answers.length, (n) => n === 2, '两次读日志');
    expect(answers).toEqual(['allow_once', 'allow_once']);
    const asked = await until(() => store.db.all<{ sensitive: number }>(`SELECT sensitive FROM approvals WHERE summary LIKE '读取%'`), (rows) => rows.length === 2, '目录和别的文件要问你');
    expect(asked.map((r) => r.sensitive)).toEqual([1, 1]);
    expect(store.db.all<{ result: string }>(`SELECT result FROM audit_log WHERE result = 'allow:read_job_log'`)).toHaveLength(2);
    await tasks.cancelTask(taskId, 'desktop');
  });

  it('退出码不是 0：叫醒成员后按宿主的结论算未达成（成员自报达成也不算）', async () => {
    await setup();
    onWork = startJobOnce({ name: '回归测试', command: node('job.js', '2', '300'), purpose: '跑一遍样例', maxMinutes: 30 });
    const { taskId, subtask } = await runTask('跑回归测试并汇报通过率');
    approve(await one(taskId, 'asking'));
    const done = await one(taskId, 'exited');
    expect([done.outcome, done.exitCode]).toEqual(['unmet', 2]);
    expect(done.outcomeText).toMatch(/^退出码 2，没有跑完。最后几行输出：\n通过 9\/10/);
    const gated = await until(subtask, (s) => s.gateStage === 'human', '交给你');
    expect(humanReason(gated.id)).toMatchObject({ kind: 'unmet', reason: expect.stringContaining('「回归测试」退出码 2，没有跑完') });
  });

  it('超过最长运行时间：停掉、记未达成，叫醒成员后节点是「未达成」而不是卡住', async () => {
    await setup();
    onWork = startJobOnce({ name: '回归测试', command: node('idle.js'), purpose: '跑一遍样例', maxMinutes: 1 });
    const { taskId, subtask } = await runTask('跑回归测试并汇报通过率');
    approve(await one(taskId, 'asking'));
    const running = await one(taskId, 'running');
    const stopped = await one(taskId, 'stopped');
    expect([stopped.stopReason, stopped.outcome, stopped.outcomeText]).toEqual(['timeout', 'unmet', '超过最长运行时间 1 分钟，PalDock 停掉了它，没有跑完']);
    for (const pid of [running.pid!, running.childPid!]) expect(alive(pid)).toBe(false);
    const gated = await until(subtask, (s) => s.gateStage === 'human', '交给你');
    expect(humanReason(gated.id)).toMatchObject({ kind: 'unmet', reason: expect.stringContaining('超过最长运行时间') });
    expect(prompts[1]).toContain('没完成。超过最长运行时间');
  });

  it('运行中 PalDock 重启：接上输出、按身份核实还在跑，等到结束照常叫醒成员', async () => {
    await setup();
    onWork = startJobOnce({ name: '回归测试', command: node('job.js', '0', '2500'), purpose: '跑一遍样例', maxMinutes: 30, resultFile: 'result.json' });
    const { taskId } = await runTask('跑回归测试并汇报通过率');
    approve(await one(taskId, 'asking'));
    const running = await until(() => processesOf(taskId)[0], (p) => p?.status === 'running' && p.childStartedAt !== null, '在跑、身份记下');
    // 模拟 PalDock 异常退出：宿主服务直接没了（不停进程），再起一个新的
    hosted.stop();
    const publish = (batch: PersistentEvent[]) => {
      if (closing) return;
      events.push(...batch);
      gate.onEvents(batch);
      scheduler.onEvents(batch);
      hosted.onEvents(batch);
    };
    hosted = new HostedProcessService({ store, publish, log: (m) => logs.push(m), dataRoot: join(root, 'data'), limits: LIMITS });
    hosted.start();
    await new Promise((r) => setTimeout(r, 300));
    expect(store.processes.get(running.id)!.status).toBe('running');
    const done = await one(taskId, 'exited');
    expect(done.outcome).toBe('met');
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
  });

  it('叫停任务：在跑的长任务一并停，记未达成，不再叫醒成员', async () => {
    await setup();
    onWork = startJobOnce({ name: '回归测试', command: node('idle.js'), purpose: '跑一遍样例', maxMinutes: 30 });
    const { taskId } = await runTask('跑回归测试并汇报通过率');
    approve(await one(taskId, 'asking'));
    await one(taskId, 'running');
    stopper.stopTask(taskId, 'desktop');
    const stopped = await one(taskId, 'stopped');
    expect([stopped.stopReason, stopped.outcomeText]).toEqual(['task_cancelled', '任务叫停，一并停掉了，没有跑完']);
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'cancelled', '任务取消');
    await new Promise((r) => setTimeout(r, 300));
    expect(prompts).toHaveLength(1);
  });

  it('同一个长任务在跑时再启动直接拒；只有计划里的步骤能启动', async () => {
    await setup();
    let release!: () => void;
    reviewHold = new Promise((r) => (release = r));
    const args = { name: '回归测试', command: node('idle.js'), purpose: '跑一遍样例', maxMinutes: 30 };
    onWork = startJobOnce(args);
    const { taskId } = await runTask('跑回归测试并汇报通过率');
    approve(await one(taskId, 'asking'), 'task');
    const running = await one(taskId, 'running');
    const caller = gateway.authenticate(gateway.issue(store.runs.latestRun(running.subtaskId)!.id, 'developer', 60_000))!;
    expect(() => gateway.call(caller, 'start_job', args)).toThrow(/同一个长任务已经在跑/);
    release();
  });
});

/** 构造的进程表（规则 5）：PalDock 不在时进程怎么样了由表决定；补杀一律不应发生。 */
describe('AU-14 重启后按身份核实（构造的进程表）', { timeout: 60_000 }, () => {
  const WRAPPER = { pid: 4100, ppid: 1, name: 'node.exe', startedAt: '2026-12-03T10:00:00.000Z' };
  const CHILD = { pid: 4200, ppid: 4100, name: 'node.exe', startedAt: '2026-12-03T10:00:01.000Z' };

  /** 一条已经在运行的记录（PalDock 异常退出前的样子），可按需改成停止中。 */
  function seeded(status: HostedStatus = 'running', patch: HostedPatch = {}, kind: 'service' | 'job' = 'service'): HostedProcessRecord {
    const created = store.tasks.createTask({ workspaceId, title: '网页', goal: '启动网页', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: `k${Math.random()}` }).record;
    const run = store.runs.createRun({ subtaskId: created.subtask.id, sessionId: created.session.id, runtime: 'claude' }).record;
    const logPath = join(root, `${run.id}.log`);
    const record = store.processes.create({ kind, maxMinutes: kind === 'job' ? 600 : null, workspaceId, taskId: created.task.id, subtaskId: created.subtask.id, runId: run.id, role: 'developer', name: '演示网页', purpose: '演示', command: node('idle.js'), cwd: repo, readyCheck: null, fingerprint: 'fp', replaces: null }).record;
    // 长任务按启动时间算最长运行时间：记成刚启动，免得核实时先超时
    const launchedAt = kind === 'job' ? new Date().toISOString() : WRAPPER.startedAt;
    const identity = { pid: WRAPPER.pid, processStartedAt: WRAPPER.startedAt, childPid: CHILD.pid, childStartedAt: CHILD.startedAt, logPath, launchedAt };
    const started = store.processes.update(record.id, record.version, 'starting', identity).record;
    const ran = store.processes.update(started.id, started.version, 'running', { outcome: 'met', outcomeText: '存活满 10 秒' }).record;
    return status === 'running' ? ran : store.processes.update(ran.id, ran.version, status, patch).record;
  }

  /** 重启时补杀了几次（应当为 0）；收尾时停进程的补杀不算。 */
  let kills = 0;
  let table: ProcessList = { ok: true, processes: [] };
  const ops: ProcessOps = {
    list: async () => table,
    kill: async (pid) => {
      kills++;
      if (table.ok) table = { ok: true, processes: table.processes.filter((p) => p.pid !== pid) };
      return true;
    },
    exists: (pid) => table.ok && table.processes.some((p) => p.pid === pid),
  };

  /** 起一个新的宿主服务（重启），进程表按 list 给；返回核实完的记录。 */
  async function restart(record: HostedProcessRecord, list: ProcessList, bootTime = 0): Promise<HostedProcessRecord> {
    table = list;
    kills = 0;
    // 换掉前一个宿主服务（setup 起的那个用真实进程表，不能让它也来核实这些构造的记录）
    hosted.stop();
    hosted = new HostedProcessService({ store, publish: (b) => events.push(...b), log: (m) => logs.push(m), dataRoot: join(root, 'data'), ops, limits: LIMITS, bootTime: () => bootTime });
    hosted.start();
    await new Promise((r) => setTimeout(r, 300));
    hosted.stop();
    return store.processes.get(record.id)!;
  }

  it('包装和命令都在：仍在运行，不动它', async () => {
    await setup();
    const after = await restart(seeded(), { ok: true, processes: [WRAPPER, CHILD] });
    expect([after.status, after.wrapperGone, kills]).toEqual(['running', false, 0]);
  });

  it('包装不在、命令还在：仍在运行，记下包装不在了（之后退出记不到退出码）；不补杀', async () => {
    await setup();
    const after = await restart(seeded(), { ok: true, processes: [CHILD] });
    expect([after.status, after.wrapperGone, after.outcome, kills]).toEqual(['running', true, 'met', 0]);
  });

  it('都不在了：包装写了退出码的带上退出码；进程号被别的程序占了也算不在；各提醒一次', async () => {
    await setup();
    const withExit = seeded();
    writeFileSync(`${withExit.logPath!}.exit`, JSON.stringify({ code: 2, signal: null }));
    const exited = await restart(withExit, { ok: true, processes: [] });
    expect([exited.status, exited.exitCode, exited.outcomeText]).toEqual(['exited', 2, '自己退出了，退出码 2']);
    const reused = await restart(seeded(), { ok: true, processes: [{ ...WRAPPER, startedAt: '2026-12-03T11:00:00.000Z' }, { ...CHILD, startedAt: '2026-12-03T11:00:00.000Z' }] });
    expect([reused.status, reused.exitCode, reused.outcomeText]).toEqual(['exited', null, '已经不在了，退出码没记到（启动包装也不在了）']);
    expect(said().filter((m) => m.body.includes('「演示网页」'))).toHaveLength(2);
    expect(kills).toBe(0);
  });

  it('电脑重启过（进程在这次开机前启动、现在都不在了）：合并成一条说明，不逐个提醒「自己退出了」', async () => {
    await setup();
    const first = seeded();
    const second = seeded();
    await restart(first, { ok: true, processes: [] }, Date.parse('2026-12-03T11:00:00.000Z'));
    for (const p of [first, second].map((r) => store.processes.get(r.id)!)) {
      expect([p.status, p.outcomeText, p.notifiedAt !== null]).toEqual(['exited', '电脑重启或关机后不在了', true]);
    }
    expect(said().map((m) => m.body)).toEqual([
      '电脑重启或关机后，这些托管的进程不在了，PalDock 不会自动重新启动（要用时让助手再启动）：\n- 「演示网页」（任务「网页」启动的）\n- 「演示网页」（任务「网页」启动的）',
    ]);
  });

  it('长任务跑到一半电脑睡了 9 小时：睡着的不算运行时间，不停它；醒着满了最长运行时间才停', async () => {
    await setup();
    const job = seeded('running', {}, 'job');
    table = { ok: true, processes: [WRAPPER, CHILD] };
    hosted.stop();
    let awake = Date.now();
    hosted = new HostedProcessService({ store, publish: (b) => events.push(...b), log: (m) => logs.push(m), dataRoot: join(root, 'data'), ops, limits: LIMITS, bootTime: () => 0, awakeNow: () => awake });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      hosted.start();
      await new Promise((r) => setTimeout(r, 300));
      vi.setSystemTime(Date.now() + 9 * 3_600_000);
      await new Promise((r) => setTimeout(r, 300));
      expect(store.processes.get(job.id)!.status).toBe('running');
      awake += 601 * LIMITS.minuteMs;
      await until(() => store.processes.get(job.id)!, (p) => p.status === 'stopped', '到时限停掉');
      expect(store.processes.get(job.id)!.stopReason).toBe('timeout');
    } finally {
      vi.useRealTimers();
    }
    hosted.stop();
  });

  it('长任务只剩命令、包装没了：仍在跑；之后命令也不在了，记不到退出码，不算完成', async () => {
    await setup();
    const job = seeded('running', {}, 'job');
    const gone = await restart(job, { ok: true, processes: [CHILD] });
    expect([gone.status, gone.wrapperGone]).toEqual(['running', true]);
    const after = await restart(job, { ok: true, processes: [] });
    expect([after.status, after.outcome, after.outcomeText]).toEqual(['exited', 'unmet', '启动包装中途不在了，退出码没记到，不能算完成']);
    // 长任务不按「自己退出了」提醒（由调度器叫醒成员）
    expect(said()).toEqual([]);
  });

  it('列不出进程：什么都不改，下次再核实', async () => {
    await setup();
    const after = await restart(seeded(), { ok: false, reason: 'timeout', detail: '超时' });
    expect([after.status, after.wrapperGone, after.version]).toEqual(['running', false, 3]);
  });

  /** 停一条记录：进程表按 list 给，结束掉的从表里去掉。identity 是记下了哪些身份，pidFile 是包装写没写下命令的进程号、什么时候写的。 */
  async function stopSeeded(list: ProcessList, identity: { wrapper?: boolean; child?: boolean }, pidFile: string | null): Promise<HostedProcessRecord> {
    const { id, logPath } = seeded();
    store.db.run('UPDATE hosted_processes SET process_started_at = ?, child_pid = ?, child_started_at = ? WHERE id = ?', identity.wrapper ? WRAPPER.startedAt : null, identity.child ? CHILD.pid : null, identity.child ? CHILD.startedAt : null, id);
    if (pidFile) {
      writeFileSync(`${logPath!}.pid`, String(CHILD.pid));
      utimesSync(`${logPath!}.pid`, new Date(pidFile), new Date(pidFile));
    }
    hosted.stop();
    table = list;
    kills = 0;
    hosted = new HostedProcessService({ store, publish: (b) => events.push(...b), log: (m) => logs.push(m), dataRoot: join(root, 'data'), ops, limits: LIMITS, bootTime: () => 0 });
    await hosted.stopProcess(store.processes.get(id)!, 'user');
    return store.processes.get(id)!;
  }
  /** 包装写下命令的进程号的时间：命令起来之后几十毫秒。 */
  const WRITTEN = '2026-12-03T10:00:01.050Z';
  const listed = (...processes: Extract<ProcessList, { ok: true }>['processes']): ProcessList => ({ ok: true, processes });

  it('停：身份没记下，启动时间对得上的认得出是我们起的，结束掉、记「已停止」；包装不在了也找得到命令', async () => {
    await setup();
    const both = await stopSeeded(listed(WRAPPER, CHILD), {}, WRITTEN);
    expect([both.status, kills]).toEqual(['stopped', 2]);
    const childOnly = await stopSeeded(listed(CHILD), {}, WRITTEN);
    expect([childOnly.status, kills]).toEqual(['stopped', 1]);
    const childUnknown = await stopSeeded(listed(CHILD), { wrapper: true }, WRITTEN);
    expect([childUnknown.status, kills]).toEqual(['stopped', 1]);
  });

  it('停：进程号被别的程序占了、证明不了是我们起的：不结束它，留在「停止中」写明是哪个；它不在了，再停就是「已停止」', async () => {
    await setup();
    // 启动时间晚于包装写下进程号的那一刻：那时这个号是我们的，它是后来的
    const other = { ...CHILD, ppid: 1, name: 'other.exe', startedAt: '2026-12-03T12:00:00.000Z' };
    for (const list of [listed(other), listed({ ...other, startedAt: null }), listed({ ...other, pid: WRAPPER.pid })]) {
      const stuck = await stopSeeded(list, {}, WRITTEN);
      expect([stuck.status, kills]).toEqual(['stopping', 0]);
      expect(stuck.outcomeText).toMatch(/^没能确认停掉：.*other\.exe（PID \d+）认不准是不是 PalDock 启动的，没有动它/);
      table = listed();
      await hosted.stopByUser(stuck.id);
      expect([store.processes.get(stuck.id)!.status, kills]).toEqual(['stopped', 0]);
    }
  });

  it('停：列不出进程、命令的进程号没记下：都不说「已停止」，一个也不结束', async () => {
    await setup();
    const blind = await stopSeeded({ ok: false, reason: 'timeout', detail: '超时' }, {}, WRITTEN);
    expect([blind.status, kills]).toEqual(['stopping', 0]);
    expect(blind.outcomeText).toContain('列进程超时');
    const nothing = await stopSeeded(listed(), {}, null);
    expect([nothing.status, nothing.outcomeText]).toEqual(['stopping', '没能确认停掉：采集不完整：命令的进程号没记下，不知道它还在不在']);
    // 包装写了退出码：命令已经结束，不用再找
    const { id, logPath } = seeded();
    store.db.run('UPDATE hosted_processes SET process_started_at = NULL, child_pid = NULL, child_started_at = NULL WHERE id = ?', id);
    writeFileSync(`${logPath!}.exit`, JSON.stringify({ code: 0, signal: null }));
    await hosted.stopProcess(store.processes.get(id)!, 'user');
    expect(store.processes.get(id)!.status).toBe('stopped');
  });

  it('卡在「停止中」、认不准还在不在的：定时核实也不记「已停止」；电脑重启过就一定不在了', async () => {
    await setup();
    const stuck = await stopSeeded(listed(), {}, null);
    expect((await restart(stuck, listed())).status).toBe('stopping');
    const other = await stopSeeded(listed({ ...CHILD, ppid: 1, startedAt: '2026-12-03T12:00:00.000Z' }), {}, WRITTEN);
    expect((await restart(other, table)).status).toBe('stopping');
    expect((await restart(other, table, Date.parse('2026-12-03T11:00:00.000Z'))).status).toBe('stopped');
    expect(kills).toBe(0);
  });

  it('卡在「停止中」（上次没能确认停掉）：核实到都不在了记「已停止」；还在的留着，不补杀', async () => {
    await setup();
    const patch = { stopReason: 'user', endedAt: '2026-12-03T10:05:00.000Z', outcomeText: '没能确认停掉：node.exe（PID 4200）还在运行' };
    const gone = await restart(seeded('stopping', patch), { ok: true, processes: [] });
    expect([gone.status, gone.outcomeText]).toEqual(['stopped', '之后核实已经停掉了']);
    const still = await restart(seeded('stopping', patch), { ok: true, processes: [CHILD] });
    expect([still.status, still.outcomeText, kills]).toEqual(['stopping', patch.outcomeText, 0]);
  });
});

/** 进程还在不在（进程号在、能收信号）。 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
