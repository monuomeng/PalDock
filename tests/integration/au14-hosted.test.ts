/**
 * AU-14 托管常驻进程（离线，第 1 个提交）：助手调 start_service → 宿主记一条、过审批（Run 结束时不撤销）→ 批了由宿主经启动包装启动 →
 * 存活满一段时间且就绪检查通过才算达成；闸门等核实完再判，没达成按「未达成」交给你。
 * 命令都是本机 node 脚本（云端不碰真实执行器）；Windows 进程树、睡眠、退出对话框留到设备上验。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostedProcessService, IntegrationService, WorktreeCleanupService, McpGateway, PlanService, ReviewGate, RunSupervisor, TaskGraphScheduler, TaskService, type McpCaller } from '@paldock/application';
import type { HostedProcessRecord, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeEvent, SubtaskRecord } from '@paldock/contracts';
import { canApproveRemotely } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { reportGoalMet } from './fake-handoff.js';

/** 干活那一轮里助手做的事（拿到自己的 MCP 身份）；返回后这一轮按「达成」交接并结束。 */
let onWork: (caller: McpCaller, request: RunStartRequest) => void = () => {};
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
        try {
          onWork(gateway.authenticate(token)!, request);
        } catch (error) {
          errors.push((error as Error).message);
        }
        reportGoalMet(gateway, request);
      }
      onEvent({ type: 'completed', finalMessage: '完成' });
    });
    return { cancel: async () => {}, respondApproval: () => {}, dispose: async () => {} };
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
let gateway: McpGateway;
let workspaceId: string;
let proposerRunId: string;
const logs: string[] = [];
let generations = 0;
const prompts: string[] = [];
const events: PersistentEvent[] = [];
/** 收尾开始后不再把事件交给调度器和闸门（停进程时的事件不能再派出新的 Run）。 */
let closing = false;
/** 交给你时闸门写的原因。 */
const humanReason = (subtaskId: string) => events.flatMap((e) => (e.type === 'gate.decided' && e.aggregateId === subtaskId && e.payload.outcome === 'human' ? [e.payload] : [])).at(-1);

const LIMITS = { aliveMs: 1_000, readyTimeoutMs: 3_000, readyPollMs: 100, watchMs: 100 };

async function setup(limits: Partial<typeof LIMITS & { approvalTtlMs: number }> = {}) {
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
  };
  // 只收这一个用例的日志：上一个用例收尾后才到的不算到这里（Windows 上列进程慢，曾经串到下一个用例里）
  const generation = ++generations;
  const log = (message: string) => void (generation === generations && logs.push(message));
  hosted = new HostedProcessService({ store, publish, log, dataRoot: data, limits: { ...LIMITS, ...limits } });
  gateway = new McpGateway({ store, publish, plans: () => plans, hosted: () => hosted });
  const approve = (token: string) => void gateway.call(gateway.authenticate(token)!, 'submit_review', { decision: 'accept', requirementMet: true, reason: '看过了' });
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

afterEach(async () => {
  if (store) await quiet();
  closing = true;
  hosted?.stop();
  await supervisor?.stop();
  // 测试起的进程一律停掉（事件不再往下传）
  for (const p of store?.processes.active() ?? []) if (p.status === 'running' || p.status === 'starting') await hosted.stopProcess(p, 'user');
  const failed = logs.filter((l) => / failed/.test(l) && !/finished: failed/.test(l));
  // 先收尾再断言：一个用例没过不连累后面的（状态都复位）
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  closing = false;
  logs.length = 0;
  results.length = 0;
  errors.length = 0;
  prompts.length = 0;
  events.length = 0;
  onWork = () => {};
  reviewHold = Promise.resolve();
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
});
