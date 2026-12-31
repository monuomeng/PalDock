/**
 * AU-13 开工会（离线）：确认计划后、派工前，每个有节点的角色只读问一轮；协调助手作答，要你拿主意的合成一张问题；
 * 你答完（或没有要问你的）才派工。执行器是模拟的：开工会那一轮按测试给的行为交问题、不交、失败或一直不结束，
 * 干活的那一轮由测试决定何时结束；审阅 Run 自动交「通过」。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CoordinatorService,
  IntegrationService,
  KickoffService,
  McpGateway,
  type McpCaller,
  PlanService,
  RecoveryService,
  ReviewGate,
  RunSupervisor,
  TaskGraphScheduler,
  TaskService,
} from '@paldock/application';
import type { MainSessionRecord, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeApprovalDecision, RuntimeEvent, SubtaskRecord } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { expectSendableEvents } from './sendable-events.js';
import { reportGoalMet } from './fake-handoff.js';

/** 开工会那一轮的行为：交这些问题（空列表 = 没有疑问）、不交就结束、失败、要一次权限、一直不结束。 */
type Behavior = { ask: string[] } | 'silent' | 'fail' | 'approval' | 'hang';

interface FakeRun {
  request: RunStartRequest;
  title: string;
  kickoff: boolean;
  ended: boolean;
  decisions: RuntimeApprovalDecision[];
  /** 开工会那一轮试着交交接时 PalDock 的回答。 */
  refused?: string;
  succeed(files?: Record<string, string>): void;
}

const runs: FakeRun[] = [];
/** 令牌在服务停掉之前就失效了的那几轮（任务/节点/用途）：用例结束时必须为空。 */
const lostTokens: string[] = [];
/** 按角色（提示里写的名字）定开工会那一轮怎么做；没写的按「没有疑问」。 */
let behavior: Record<string, Behavior> = {};

class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  /** 服务已停（用例收尾或重启）：之后才轮到的回调直接返回，不再拿已作废的令牌去调工具。 */
  closed = false;
  constructor(private readonly reviewer: (caller: McpCaller) => void) {}

  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }

  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const kickoff = request.prompt.includes('这是开工会');
    const review = /请审阅子任务「(.+?)」/.exec(request.prompt)?.[1];
    const role = /你（(.+?)）要做的节点/.exec(request.prompt)?.[1] ?? '';
    const title = kickoff ? `开工会:${role}` : review ? `审阅:${review}` : (/你负责的子任务：(.+)/.exec(request.prompt)?.[1] ?? '?');
    let started!: () => void;
    const ready = new Promise<void>((r) => (started = r));
    const run: FakeRun = {
      request,
      title,
      kickoff,
      ended: false,
      decisions: [],
      succeed: (files = {}) => {
        if (run.ended) return;
        run.ended = true;
        for (const [path, content] of Object.entries(files)) writeFileSync(join(request.cwd, path), content);
        if (!kickoff) reportGoalMet(gateway, request);
        void ready.then(() => onEvent({ type: 'completed', finalMessage: `${title} 完成` }));
      },
    };
    runs.push(run);
    // 续用会话时沿用原来的线程，不续用时按这次 Run 新开
    const thread = request.resumeThreadId ?? `thr_${request.runId}`;
    setImmediate(() => {
      if (this.closed) return;
      onEvent({ type: 'thread', threadId: thread });
      onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
      started();
      if (!review && !kickoff) return;
      const caller = gateway.authenticate(request.mcpServer!.env.PALDOCK_MCP_TOKEN!);
      if (!caller) return void lostTokens.push(describeRun(request.runId));
      if (review) {
        this.reviewer(caller);
        return run.succeed();
      }
      const what = behavior[role] ?? { ask: [] };
      if (what === 'hang') return;
      if (what === 'fail') {
        run.ended = true;
        return onEvent({ type: 'failed', message: '模拟：执行器出错' });
      }
      if (what === 'approval') {
        onEvent({ type: 'approval_request', request: { nativeRequestId: 'w1', kind: 'file_change', summary: '写 a.txt', paths: [join(request.cwd, 'a.txt')] } });
        return run.succeed();
      }
      if (what !== 'silent') {
        try {
          gateway.call(caller, 'kickoff_questions', { questions: what.ask });
        } catch {
          // 开工会已经停了（叫停）：执行器照样结束这一轮
        }
        try {
          gateway.call(caller, 'submit_result', { summary: '顺手做了', goalMet: true });
        } catch (error) {
          run.refused = (error as Error).message;
        }
      }
      run.succeed();
    });
    return {
      cancel: async () => {
        if (run.ended) return;
        run.ended = true;
        void ready.then(() => onEvent({ type: 'interrupted' }));
      },
      respondApproval: (_id: string, decision: RuntimeApprovalDecision) => void run.decisions.push(decision),
      dispose: async () => {},
    };
  }

  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

/** 这次 Run 是哪一轮：任务标题 / 节点 / 用途。 */
function describeRun(runId: string): string {
  const run = store.runs.getRun(runId);
  const subtask = run && store.tasks.getSubtask(run.subtaskId);
  return `${subtask ? store.tasks.getTask(subtask.taskId)?.title : '?'} / ${subtask?.nodeKey ?? '?'} / ${run?.purpose ?? '?'}`;
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' }).trim();

let root: string;
let store: Store;
let supervisor: RunSupervisor;
let scheduler: TaskGraphScheduler;
let gate: ReviewGate;
let plans: PlanService;
let tasks: TaskService;
let kickoffs: KickoffService;
let coordinator: CoordinatorService;
let gateway: McpGateway;
let runtime: FakeRuntime | undefined;
let workspaceId: string;
let main: MainSessionRecord;
let proposerRunId: string;
const logs: string[] = [];

async function setup(options: { roundTimeoutMs?: number; db?: string } = {}) {
  root ??= mkdtempSync(join(tmpdir(), 'paldock-au13-'));
  const repo = join(root, 'repo');
  if (!options.db) {
    mkdirSync(repo);
    mkdirSync(join(root, 'data'));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(repo, 'README.md'), '# demo\n');
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  }
  store = await openStore(options.db ?? join(root, 'data'));
  const publish = (batch: PersistentEvent[]) => {
    scheduler.onEvents(batch);
    gate.onEvents(batch);
    kickoffs.onEvents(batch);
  };
  const log = (message: string) => logs.push(message);
  gateway = new McpGateway({ store, publish, plans: () => plans, coordinator: () => coordinator, kickoff: () => kickoffs });
  const approve = (caller: McpCaller) => void gateway.call(caller, 'submit_review', { decision: 'accept', requirementMet: true, reason: '看过了' });
  // 重启时上一套服务已停：它的回调不再算
  if (runtime) runtime.closed = true;
  runtime = new FakeRuntime(approve);
  supervisor = new RunSupervisor({
    store,
    runtimes: { claude: runtime },
    mcp: { gateway, server: (token) => ({ name: 'paldock', command: 'node', args: [], env: { PALDOCK_MCP_TOKEN: token } }) },
    dataRoot: join(root, 'data'),
    publish,
    publishEphemeral: () => {},
    log,
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log, kickoff: () => kickoffs });
  gate = new ReviewGate({ store, supervisor, publish, log, integration: new IntegrationService({ store, supervisor, dataRoot: join(root, 'data'), publish, log }), kickoff: () => kickoffs });
  workspaceId = store.tasks.ensureWorkspace('repo', repo).id;
  main = store.coordinator.mainSessions(workspaceId)[0] ?? store.coordinator.createMainSession(workspaceId, '对话').record;
  coordinator = new CoordinatorService({ store, supervisor, publish, log, kickoff: () => kickoffs });
  kickoffs = new KickoffService({
    store,
    supervisor,
    scheduler,
    sessionOfTask: () => main.sessionId,
    poke: () => {},
    publish,
    log,
    ...(options.roundTimeoutMs ? { roundTimeoutMs: options.roundTimeoutMs } : {}),
  });
  plans = new PlanService({ store, scheduler, supervisor, kickoff: kickoffs, publish });
  tasks = new TaskService({ store, supervisor, scheduler, dataRoot: join(root, 'data'), publish });
  if (!options.db) {
    const coord = store.tasks.createTask({ workspaceId, title: 'c', goal: 'g', role: 'coordinator', checkCommand: null, checkConfirmed: false, idempotencyKey: 'c' }).record;
    proposerRunId = store.runs.createRun({ subtaskId: coord.subtask.id, sessionId: coord.session.id, runtime: 'claude' }).record.id;
  }
}

afterEach(async () => {
  // 先置收尾标记：用例自己起的每一轮都该在用例里等到结束；这之前令牌就失效的写明是哪一轮
  if (runtime) runtime.closed = true;
  runtime = undefined;
  const lost = lostTokens.splice(0);
  kickoffs?.stop();
  await supervisor?.stop();
  expect(lost, '令牌在用例结束前就失效的 Run').toEqual([]);
  expect(logs.filter((l) => / failed/.test(l) && !/finished: failed/.test(l))).toEqual([]);
  expectSendableEvents(store);
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  root = undefined as unknown as string;
  logs.length = 0;
  runs.length = 0;
  behavior = {};
});

type NodeArg = { key: string; role?: string; dependsOn?: string[]; goal?: string };
const nodesOf = (list: NodeArg[]) => list.map((n) => ({ role: 'developer', title: n.key, goal: n.goal ?? `做 ${n.key}`, paths: [], dependsOn: n.dependsOn ?? [], ...n }));
const propose = async (list: NodeArg[], taskId?: string) => (await plans.propose(proposerRunId, { title: '记住我', goal: '加记住我', nodes: nodesOf(list), ...(taskId ? { taskId } : {}) })).plan;
const confirm = async (list: NodeArg[], taskId?: string) => {
  const plan = await propose(list, taskId);
  await plans.confirm(plan.id, store.plans.getPlan(plan.id)!.version);
  return plan;
};
const TWO_ROLES: NodeArg[] = [{ key: 'dev' }, { key: 'test', role: 'tester', dependsOn: ['dev'] }];

async function until<T>(read: () => T, ok: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}（当前 ${JSON.stringify(value)}；日志 ${logs.join(' / ')}）`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const node = (taskId: string, key: string): SubtaskRecord => store.tasks.listSubtasks(taskId).find((s) => s.nodeKey === key)!;
const started = (title: string, count = 1) => until(() => runs.filter((r) => r.title === title)[count - 1], (r) => r !== undefined, `${title} 第 ${count} 次`).then((r) => r!);
const kickoffOf = (taskId: string) => store.kickoffs.latestOfTask(taskId)!;
const statusOf = (taskId: string, status: string) => until(() => kickoffOf(taskId)?.status, (s) => s === status, `开工会 ${status}`);
let rounds = 0;
/** 主对话里的协调助手调用 answer_kickoff：缺省是任务事件开的那一轮；client 是外部客户端的话开的。 */
function coordinatorCall(tool: 'answer_kickoff', args: unknown, client?: string) {
  const run = store.runs.createRun({ subtaskId: main.subtaskId, sessionId: main.sessionId, runtime: 'claude' }).record;
  const wake = store.coordinator.addWake({ sessionId: main.sessionId, trigger: client ? 'user_message' : 'task_event', dedupeKey: `kickoff-round:${++rounds}`, summary: '开工会' })!.record;
  if (client) store.coordinator.setWakeMessage(wake.id, store.messages.append(main.sessionId, 'user', '开工会', null, null, client).record.id);
  store.coordinator.setWake(wake.id, 'running', { runId: run.id });
  try {
    return answerIn(run.id, tool, args);
  } finally {
    store.coordinator.setWake(wake.id, 'done');
  }
}
function answerIn(runId: string, tool: 'answer_kickoff', args: unknown) {
  return gateway.call(gateway.authenticate(gateway.issue(runId, 'coordinator', 60_000))!, tool, args) as { status: string; question?: string };
}
/** 改项目设置（带当前版本）。 */
const settings = (patch: Parameters<Store['projectSettings']['set']>[2]) => store.projectSettings.set(workspaceId, store.projectSettings.get(workspaceId).version, patch);
/** 测试里成员那一轮的超时。 */
const ROUND_MS = 2000;
const BRIEF = { what: '加记住我', how: '改登录表单', result: '勾选后 30 天免登录', acceptance: '勾选、重开浏览器仍登录' };

describe('AU-13 开工会', () => {
  it('开发提问 → 协调助手答 → 开工：节点开会时不动、不占尝试次数；开工用同一个会话，回答和开工说明发给成员', async () => {
    await setup();
    behavior = { 开发助手: { ask: ['记住几天？'] } };
    const plan = await confirm(TWO_ROLES);
    const taskId = plan.taskId;
    const devKickoff = await started('开工会:开发助手');
    await started('开工会:测试助手');
    // 宿主按只读起这一轮；节点状态不因开会变化，Run 记成开工会、尝试次数为负
    expect(devKickoff.request.readOnly).toBe(true);
    await statusOf(taskId, 'answering');
    expect(node(taskId, 'dev').status).toBe('queued');
    const kickoffRun = store.runs.getRun(devKickoff.request.runId)!;
    expect([kickoffRun.purpose, kickoffRun.attempt]).toEqual(['kickoff', -1]);
    expect(store.runs.latestRun(node(taskId, 'dev').id)).toBeUndefined();
    expect(runs.some((r) => r.title === 'dev')).toBe(false);
    // 开工会那一轮的交接、请示不收
    expect(devKickoff.refused).toMatch(/开工会那一轮/);
    expect(store.runs.getHandoff(devKickoff.request.runId)).toBeUndefined();

    const kickoff = kickoffOf(taskId);
    const [q] = store.kickoffs.questions(kickoff.id);
    expect(store.kickoffs.members(kickoff.id).map((m) => [m.role, m.status])).toEqual([
      ['developer', 'asked'],
      ['tester', 'clear'],
    ]);
    // 作答的唤醒只有一行，开始时展开全文
    const wake = store.coordinator.nextPendingWake(main.sessionId)!;
    expect(wake.summary).toMatch(/^【进度.*】开工会 kick_/);
    expect(kickoffs.wakeDetail(wake.summary)).toContain(`${q!.id}. 开发助手：记住几天？`);

    const reply = { kickoffId: kickoff.id, brief: BRIEF, answers: [{ questionId: q!.id, answer: '30 天' }] };
    // 外部客户端的话开的那一轮不能替他答
    expect(() => coordinatorCall('answer_kickoff', reply, 'Outside')).toThrow(/不能替他答开工会的问题.*notify_user/);
    expect(store.kickoffs.get(kickoff.id)!.status).toBe('answering');
    // 那以后他还没说过话：任务事件那一轮也不行
    expect(() => coordinatorCall('answer_kickoff', reply)).toThrow(/不能替他答开工会的问题/);
    store.db.run(`DELETE FROM wakes WHERE message_id IN (SELECT id FROM messages WHERE source = 'Outside')`);
    store.db.run(`DELETE FROM messages WHERE source = 'Outside'`);

    expect(coordinatorCall('answer_kickoff', reply).status).toBe('started');
    const dev = await started('dev');
    // 续用开工会那一轮的原生会话；回答和开工说明都在任务包里
    expect(dev.request.resumeThreadId).toBe(`thr_${devKickoff.request.runId}`);
    expect(dev.request.prompt).toContain('问：记住几天？\n  答（协调助手）：30 天');
    expect(dev.request.prompt).toContain('开工说明（协调助手写的，只作参考');
    expect(store.runs.getRun(dev.request.runId)!.attempt).toBe(1);
    // 运行快照里记下授权的变化：开工会那一轮没有授权快照，干活那一轮有
    expect(store.launches.get(devKickoff.request.runId)!.segments.find((s) => s.kind === 'grant')!.note).toMatch(/没有授权快照/);
    expect(store.grants.ofRun(dev.request.runId)).toBeDefined();
    dev.succeed({ 'dev.txt': 'x' });
    const tester = await started('test');
    // 测试的任务包：验收依据在前（按它判），开工说明在后
    expect(tester.request.prompt.indexOf('验收依据')).toBeLessThan(tester.request.prompt.indexOf('开工说明'));
    expect(tester.request.prompt).not.toContain('记住几天');
  });

  it('协调助手那一轮结束了还没作答：不卡住，按原计划开工并写明', async () => {
    await setup();
    behavior = { 开发助手: { ask: ['记住几天？'] } };
    const plan = await confirm(TWO_ROLES);
    await statusOf(plan.taskId, 'answering');
    const wake = store.coordinator.nextPendingWake(main.sessionId)!;
    kickoffs.onEvents([...store.coordinator.setWake(wake.id, 'running').events, ...store.coordinator.setWake(wake.id, 'done').events]);
    await statusOf(plan.taskId, 'started');
    expect(kickoffOf(plan.taskId).note).toMatch(/协调助手这一轮没有作答，按原计划开工/);
    const dev = await started('dev');
    expect(dev.request.prompt).toContain('问：记住几天？\n  答：没有作答');
  });

  it('涉及你的取舍 → 一张编号问题问你 → 你答完才开工；回答记成要求的新一版，审阅看得到；同一张再答算已结束', async () => {
    await setup();
    behavior = { 开发助手: { ask: ['记住几天？', 'cookie 还是本地存储？', '过期了提示吗？'] } };
    const plan = await confirm([{ key: 'dev' }, { key: 'doc', role: 'docs' }]);
    await statusOf(plan.taskId, 'answering');
    const kickoff = kickoffOf(plan.taskId);
    const [days, where, expire] = store.kickoffs.questions(kickoff.id);
    // 协调助手给的顺序和问题编号不一致：那张问题按问题编号排，和桌面开工会卡同一套编号
    const result = coordinatorCall('answer_kickoff', {
      kickoffId: kickoff.id,
      brief: BRIEF,
      answers: [
        { questionId: expire!.id, askUser: true },
        { questionId: days!.id, askUser: true, answer: '建议 30 天', later: true },
        { questionId: where!.id, answer: 'cookie' },
      ],
    });
    expect(result.status).toBe('waiting_user');
    const waiting = kickoffOf(plan.taskId);
    expect(waiting.noticeId).not.toBeNull();
    const notice = store.coordinator.getNotice(waiting.noticeId!)!;
    expect(notice.body).toContain('1. 记住几天？（开发助手问的）\n   协调助手的建议：建议 30 天\n2. 过期了提示吗？（开发助手问的）');
    expect(notice.askNativeId).toBe(`kickoff:${kickoff.id}`);
    // 等你时不派工，也不替你答
    await new Promise((r) => setTimeout(r, 50));
    expect(runs.some((r) => r.title === 'dev')).toBe(false);

    expect(coordinator.replyToQuestion(notice.id, '7 天就行', null, 'k1').status).toBe('delivered');
    expect(kickoffOf(plan.taskId).status).toBe('started');
    const requirement = store.requirements.current(plan.taskId)!;
    expect(requirement).toMatchObject({ kind: 'kickoff', version: 2 });
    expect(requirement.body).toContain('你的回答：\n7 天就行');
    expect(store.kickoffs.questions(kickoff.id).map((q) => [q.answer, q.answeredBy, q.later])).toEqual([
      ['7 天就行', 'user', true],
      ['cookie', 'coordinator', false],
      ['7 天就行', 'user', false],
    ]);
    // 问题已答：另一处再答一次是「已结束」，不会再开工一次
    expect(coordinator.replyToQuestion(notice.id, '还是 30 天', 'feishu', 'k2').status).toBe('closed');
    const dev = await started('dev');
    expect(dev.request.prompt).toContain('答（用户）：7 天就行');
    const doc = await started('doc');
    // 文档助手没问这条，但你的回答所有成员都收到
    expect(doc.request.prompt).toContain('答（用户）：7 天就行');
    dev.succeed({ 'dev.txt': 'x' });
    const review = await started('审阅:dev');
    expect(review.request.prompt).toContain('7 天就行');
    // 等这一轮审阅交完：它在下一拍才交，用例先结束的话会拖到下一个用例里才跑（macOS CI f9915f6、77fb064）
    await until(() => node(plan.taskId, 'dev').status, (s) => s === 'succeeded', 'dev 审阅过了');
    expect(review.request.prompt.indexOf('验收依据')).toBeLessThan(review.request.prompt.indexOf('开工说明'));
  });

  it('简单计划、单人模式、关掉「开工前先开会」都不开会，直接派', async () => {
    await setup();
    const simple = await confirm([{ key: 'one' }]);
    (await started('one')).succeed({ 'one.txt': '1' });
    // 等审阅那一轮做完：它在下一拍才用令牌交审阅
    await until(() => node(simple.taskId, 'one').status, (s) => s === 'succeeded', '简单计划审阅过了');
    expect(store.kickoffs.latestOfTask(simple.taskId)).toBeUndefined();

    settings({ kickoff: false });
    const off = await confirm(TWO_ROLES);
    await started('dev');
    expect(store.kickoffs.latestOfTask(off.taskId)).toBeUndefined();
    expect(runs.some((r) => r.kickoff)).toBe(false);

    // 单人模式不拆计划；即使有计划（切模式前提的）确认时也不开会
    settings({ kickoff: true });
    const pending = await propose(TWO_ROLES);
    settings({ mode: 'solo' });
    await plans.confirm(pending.id, store.plans.getPlan(pending.id)!.version);
    expect(store.kickoffs.latestOfTask(pending.taskId)).toBeUndefined();
  });

  it('成员没交 / 失败 / 超时：不卡住开工，开工会上写明谁没问上；开会那一轮要的权限一律拒绝', async () => {
    // 超时要比 Windows CI 上一轮从建 Run 到结束的时间长（300 毫秒时失败、调审批的那几轮也被记成超时，0eb215d）
    await setup({ roundTimeoutMs: ROUND_MS });
    behavior = { 开发助手: 'silent', 测试助手: 'fail', 文档助手: 'hang', 调研助手: 'approval' };
    const plan = await confirm([{ key: 'dev' }, { key: 'test', role: 'tester' }, { key: 'doc', role: 'docs' }, { key: 'res', role: 'researcher' }]);
    await statusOf(plan.taskId, 'started');
    const kickoff = kickoffOf(plan.taskId);
    expect(store.kickoffs.members(kickoff.id).map((m) => [m.role, m.status])).toEqual([
      ['developer', 'silent'],
      ['tester', 'failed'],
      ['docs', 'timeout'],
      ['researcher', 'silent'],
    ]);
    expect(kickoff.note).toMatch(/测试助手没问上（Claude Code 这一轮没做完：它报错了）/);
    expect(kickoff.note).toMatch(/文档助手没问上（.*没交问题，已停掉这一轮）/);
    // 成功结束但没调工具的：按没有疑问处理，但和「没有疑问」分开写明（执行器可能把问题写在了回复里）
    expect(kickoff.note).toMatch(/开发助手没交问题就结束了（按没有疑问处理）/);
    expect(kickoff.note).toMatch(/调研助手没交问题就结束了/);
    const researcher = runs.find((r) => r.title === '开工会:调研助手')!;
    expect(researcher.decisions).toEqual(['deny']);
    expect(store.runs.runDetails(node(plan.taskId, 'res').id, { messages: false }).flatMap((d) => d.approvals)).toEqual([]);
    // 超时被停掉的那一轮不动节点：照样开工
    for (const key of ['dev', 'test', 'doc', 'res']) await started(key);
    expect(node(plan.taskId, 'doc').status).toBe('running');
  });

  it('超时从这一轮的 Run 建出来起算：同一角色在别的任务上占着位子时，排队的时间不算', async () => {
    await setup({ roundTimeoutMs: ROUND_MS });
    // 开发助手只有一个位子；先关掉开会，让它在另一个任务上干着活占着
    store.db.raw.exec(`UPDATE agent_profiles SET max_concurrency = 1 WHERE role = 'developer'`);
    settings({ kickoff: false });
    const busy = await confirm([{ key: 'busy' }]);
    const working = await started('busy');
    settings({ kickoff: true });
    behavior = { 开发助手: { ask: ['记住几天？'] } };
    // 一步的计划算简单计划不开会：带上测试那一步
    const plan = await confirm(TWO_ROLES);
    const member = () => store.kickoffs.members(kickoffOf(plan.taskId).id).find((m) => m.role === 'developer')!;
    // 排了超过超时的时间，还没起 Run：不算超时
    await new Promise((r) => setTimeout(r, ROUND_MS + 500));
    expect(member()).toMatchObject({ status: 'running', runId: null });
    expect(runs.some((r) => r.title === '开工会:开发助手')).toBe(false);
    // 位子空出来后这一轮才开始，照常交问题
    working.succeed();
    await until(() => member().status, (s) => s === 'asked', '开发交了问题');
    expect(busy.taskId).not.toBe(plan.taskId);
    // 占位子那个任务的审阅也等它交完
    await until(() => node(busy.taskId, 'busy').status, (s) => s === 'succeeded', 'busy 审阅过了');
  });

  it('重启时停在等协调助手作答：作答的唤醒还在就等它，结束了（消息没来得及处理）就按原计划开工并写明', async () => {
    await setup();
    behavior = { 开发助手: { ask: ['记住几天？'] } };
    const plan = await confirm(TWO_ROLES);
    await statusOf(plan.taskId, 'answering');
    const id = kickoffOf(plan.taskId).id;
    const restart = async () => {
      kickoffs.stop();
      await supervisor.stop();
      const report = store.interruptActiveWork('服务重启');
      const db = join(root, 'data');
      store.close();
      runs.length = 0;
      await setup({ db });
      await new RecoveryService({ store, supervisor, scheduler, gate, kickoff: kickoffs, publish: (e) => kickoffs.onEvents(e), log: (m) => logs.push(m) }).recover(report);
    };
    // 唤醒还在排队：重启后接着等协调助手作答，节点不派
    await restart();
    await new Promise((r) => setTimeout(r, 50));
    expect(kickoffOf(plan.taskId).status).toBe('answering');
    expect(node(plan.taskId, 'dev').status).toBe('queued');
    // 唤醒结束了，但开工会还没收到（停服前没来得及处理）：重启后按原计划开工，写明协调助手没作答
    const wake = store.coordinator.wakeByKey(`kickoff:${id}`)!;
    store.coordinator.setWake(wake.id, 'running');
    store.coordinator.setWake(wake.id, 'done');
    await restart();
    await statusOf(plan.taskId, 'started');
    expect(kickoffOf(plan.taskId).note).toMatch(/协调助手这一轮没有作答，按原计划开工/);
    await started('dev');
  });

  it('开会时叫停：开工会停掉、节点取消，不派工', async () => {
    await setup();
    behavior = { 开发助手: 'hang' };
    const plan = await confirm(TWO_ROLES);
    await started('开工会:开发助手');
    tasks.cancelTask(plan.taskId);
    await until(() => store.tasks.getTask(plan.taskId)!.status, (s) => s === 'cancelled', '任务取消');
    await statusOf(plan.taskId, 'stopped');
    expect(store.tasks.listSubtasks(plan.taskId).map((s) => s.status)).toEqual(['cancelled', 'cancelled']);
    await new Promise((r) => setTimeout(r, 50));
    expect(runs.filter((r) => !r.kickoff)).toEqual([]);
    // 叫停后不能再出新一版计划（plan_id 唯一，同一版也不会再开一次）
    await expect(propose(TWO_ROLES, plan.taskId)).rejects.toThrow(/已经叫停/);
  });

  it('运行中的新一版计划只给新加或改了的节点开会，已在跑的不受影响', async () => {
    await setup();
    const first = await confirm([{ key: 'a' }, { key: 'b', role: 'tester' }]);
    const taskId = first.taskId;
    await statusOf(taskId, 'started');
    const a = await started('a');
    await started('b');
    const before = store.kickoffs.latestOfTask(taskId)!.id;
    // 第 2 版：a、b 不变，新加 c（文档）
    behavior = { 文档助手: { ask: ['写在哪？'] } };
    await confirm([{ key: 'a' }, { key: 'b', role: 'tester' }, { key: 'c', role: 'docs' }], taskId);
    await statusOf(taskId, 'answering');
    const second = kickoffOf(taskId);
    expect(second.id).not.toBe(before);
    expect(second.held).toEqual([node(taskId, 'c').id]);
    expect(store.kickoffs.members(second.id).map((m) => m.role)).toEqual(['docs']);
    expect(a.ended).toBe(false);
    expect(node(taskId, 'c').status).toBe('queued');
  });

  it('重启后开工会接着走：交过问题的不再问，没交的重新问一轮；挂着的节点回到排队、不派', async () => {
    await setup();
    behavior = { 开发助手: { ask: ['记住几天？'] }, 测试助手: 'hang' };
    const plan = await confirm(TWO_ROLES);
    await until(() => store.kickoffs.members(kickoffOf(plan.taskId).id).find((m) => m.role === 'developer')!.status, (s) => s === 'asked', '开发交了问题');
    await started('开工会:测试助手');
    // 模拟重启：执行器停掉，存储层把没结束的 Run 中断
    kickoffs.stop();
    await supervisor.stop();
    const report = store.interruptActiveWork('服务重启');
    const db = join(root, 'data');
    store.close();
    runs.length = 0;
    behavior = { 测试助手: { ask: [] } };
    await setup({ db });
    const recovery = new RecoveryService({ store, supervisor, scheduler, gate, kickoff: kickoffs, publish: (e) => kickoffs.onEvents(e), log: (m) => logs.push(m) });
    await recovery.recover(report);
    expect(recovery.report().map((i) => [i.kind, i.outcome])).toContainEqual(['kickoff', '开工会接着开']);
    await statusOf(plan.taskId, 'answering');
    // 开发没再被问，测试重新问了一轮
    expect(runs.filter((r) => r.kickoff).map((r) => r.title)).toEqual(['开工会:测试助手']);
    expect(store.kickoffs.questions(kickoffOf(plan.taskId).id)).toHaveLength(1);
    expect(node(plan.taskId, 'dev').status).toBe('queued');
    expect(runs.some((r) => r.title === 'dev')).toBe(false);
  });
});
