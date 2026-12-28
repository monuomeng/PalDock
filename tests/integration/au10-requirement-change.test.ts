/**
 * AU-10 改要求的宿主部分（评估开关后）：群里 @ 先记「待判定」，依赖它的步骤开工、判通过前等它判定完；
 * 被 @ 的成员用 record_requirement_change 登记，PalDock 按用户的原话追加一版要求；验收只认当前版本；
 * 做完的步骤回到待做、依赖它的验收作废；你可以替它判定、把判错的更正回来。开关关着时 @ 不记判定，没有这个工具。
 * 离线，模拟执行器（每一轮做什么由用例决定），真实 git 仓库。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeliveryService, IntegrationService, McpGateway, MentionService, PlanService, RecoveryService, RequirementReviewService, ReviewGate, RunSupervisor, setCoordinatorEval, TaskGraphScheduler, TaskService, type McpCaller } from '@paldock/application';
import { mcpToolsFor } from '@paldock/contracts';
import type { CheckCommand, EphemeralEvent, MainSessionRecord, PersistentEvent, RequirementVerdict, RunRecord, RunStartRequest, RuntimeAdapter, RuntimeEvent, SubtaskRecord } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { reportGoalMet } from './fake-handoff.js';

interface Turn {
  request: RunStartRequest;
  caller: McpCaller;
  purpose: RunRecord['purpose'];
  node: string | null;
  steered: string[];
  /** 这一轮结束（completed）；用例拿着它就是让这一轮一直跑着。 */
  finish(finalMessage?: string): void;
  fail(): void;
}

/** 每一轮怎么做：返回 'hold' 就一直跑着，等用例调 finish；返回文件就先写进这一轮的工作目录再结束；否则按达成交接后结束（审阅轮交 reviewDecision 的结论）。 */
let onTurn: (turn: Turn) => 'hold' | Record<string, string> | void = () => {};
const turns: Turn[] = [];
/** 重新核对前的检查命令换成这个（决定 86 用例：模拟检查命令起不来）；缺省用 IntegrationService.recheck。 */
let recheckHook: ((subtask: SubtaskRecord) => Promise<string | undefined>) | undefined;
/** 审阅这一轮交什么结论；缺省都通过。 */
let reviewDecision: (turn: Turn) => 'accept' | 'rework' = () => 'accept';
/** onTurn 里的断言失败了：这一轮按失败结束，until 立刻抛出它，不干等到超时。 */
let turnError: unknown;

class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  async discover() {
    return { runtime: this.name, available: true, capabilities: { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false } };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const run = store.runs.getRun(request.runId)!;
    const steered: string[] = [];
    let done = false;
    const end = (event: RuntimeEvent) => {
      if (done) return;
      done = true;
      onEvent(event);
    };
    setImmediate(() => {
      onEvent({ type: 'thread', threadId: request.resumeThreadId ?? `thr_${request.runId}` });
      onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
      const caller = gateway.authenticate(request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
      const subtask = store.tasks.getSubtask(run.subtaskId);
      const turn: Turn = {
        request,
        caller,
        purpose: run.purpose,
        node: subtask?.nodeKey ?? null,
        steered,
        finish: (finalMessage = '完成') => {
          if (run.purpose === 'work') reportGoalMet(gateway, request);
          end({ type: 'completed', finalMessage });
        },
        fail: () => end({ type: 'failed', message: 'boom' }),
      };
      turns.push(turn);
      let what: ReturnType<typeof onTurn>;
      try {
        what = onTurn(turn);
      } catch (error) {
        turnError ??= error;
        return turn.fail();
      }
      if (what === 'hold') return;
      if (run.purpose === 'review') {
        const decision = reviewDecision(turn);
        gateway.call(caller, 'submit_review', decision === 'accept' ? { decision, requirementMet: true, reason: '看过了' } : { decision, requirementMet: false, reason: '按现在的要求没做到' });
        return turn.finish();
      }
      for (const [path, content] of Object.entries(what ?? {})) writeFileSync(join(request.cwd, path), content);
      turn.finish(run.purpose === 'reply' ? '答复了' : '完成');
    });
    return {
      cancel: async () => end({ type: 'interrupted' }),
      respondApproval: () => {},
      dispose: async () => {},
      steer: async (_id: string, text: string) => {
        steered.push(text);
        return 'handed' as const;
      },
    };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

let root: string;
let store: Store;
let supervisor: RunSupervisor;
let gateway: McpGateway;
let gate: ReviewGate;
let plans: PlanService;
let mentions: MentionService;
let scheduler: TaskGraphScheduler;
let recovery: RecoveryService;
let proposerRunId: string;
let main: MainSessionRecord;
let integration: IntegrationService | undefined;
let delivery: DeliveryService | undefined;
let review: RequirementReviewService;
/** 这一次启动的事件分发（用例里另建的 TaskService 也走它）。 */
let publishAll: (batch: PersistentEvent[]) => void;
let interrupts: Extract<EphemeralEvent, { type: 'delivery.interrupt' }>[] = [];
let closing = false;

async function setup(evalOn = true) {
  root = mkdtempSync(join(tmpdir(), 'paldock-au10-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  // 换行不随机器的全局设置变（Windows 上 core.autocrlf=true 会把重建的工作目录检出成 CRLF）；工作目录共用这份配置
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  const data = join(root, 'data');
  mkdirSync(data);
  setCoordinatorEval(evalOn);
  await boot(data);
  const workspaceId = store.tasks.ensureWorkspace('repo', repo).id;
  main = store.coordinator.createMainSession(workspaceId, '默认会话').record;
  const coord = store.tasks.createTask({ workspaceId, title: 'c', goal: 'g', role: 'coordinator', checkCommand: null, checkConfirmed: false, idempotencyKey: 'c' }).record;
  proposerRunId = store.runs.createRun({ subtaskId: coord.subtask.id, sessionId: coord.session.id, runtime: 'claude' }).record.id;
}

/** 打开数据目录、搭好各个服务（setup 和模拟重启共用）。 */
async function boot(data: string) {
  store = await openStore(data);
  const publish = (batch: PersistentEvent[]) => {
    if (closing) return;
    scheduler.onEvents(batch);
    gate.onEvents(batch);
    mentions.onEvents(batch);
    delivery?.onEvents(batch);
    review.onEvents(batch);
  };
  publishAll = publish;
  const log = () => {};
  gateway = new McpGateway({ store, publish, plans: () => plans, mentions: () => mentions, requirementReview: () => review });
  supervisor = new RunSupervisor({
    store,
    runtimes: { claude: new FakeRuntime() },
    mcp: { gateway, server: (token) => ({ name: 'paldock', command: 'node', args: [], env: { PALDOCK_MCP_TOKEN: token } }) },
    dataRoot: data,
    publish,
    publishEphemeral: () => {},
    log,
    onSteerStatus: (runId, id, status) => mentions.onSteerStatus(runId, id, status),
    startNotes: (run) => mentions.startNotes(run),
    onReplyFinished: (runId, text) => mentions.onReplyFinished(runId, text),
    onRunReleased: (subtaskId) => mentions.onRunReleased(subtaskId),
  });
  mentions = new MentionService({ store, supervisor, publish, poke: () => {}, log, requirementDiffs: (taskId) => diffs(taskId), requirementReview: () => review });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  interrupts = [];
  delivery = new DeliveryService({
    store,
    publish,
    publishEphemeral: (e) => e.type === 'delivery.interrupt' && interrupts.push(e),
    log,
    presence: () => ({ uiRunning: true, locked: false, idle: false }),
    sessionOfTask: () => undefined,
    toPhone: () => false,
  });
  integration = new IntegrationService({ store, supervisor, dataRoot: data, publish, log });
  gate = new ReviewGate({
    store,
    supervisor,
    publish,
    log,
    integration,
    recheck: (subtask) => (recheckHook ?? ((x) => integration!.recheck(x)))(subtask),
    noteReview: (subtask, step, reason) => review.note(subtask, step, reason),
  });
  review = new RequirementReviewService({ store, publish, gate: () => gate, poke: () => {}, log });
  plans = new PlanService({ store, scheduler, integration, supervisor, publish });
  recovery = new RecoveryService({ store, supervisor, scheduler, gate, integration, publish, log });
}

/** 模拟服务重启：旧的服务退出（库里的状态不收拾，和崩溃一样），同一个数据目录重新打开，按启动时的顺序收拾中间状态、恢复、核对 @。 */
async function restart() {
  closing = true;
  await Promise.all(mentions.diffsPending);
  await supervisor.stop();
  await integration?.idle();
  delivery?.stop();
  store.close();
  closing = false;
  await boot(join(root, 'data'));
  const report = store.interruptActiveWork('服务重启');
  supervisor.start();
  await recovery.recover(report);
  await mentions.recoverSending();
}

afterEach(async () => {
  setCoordinatorEval(false);
  closing = true;
  await Promise.all(mentions?.diffsPending ?? []);
  diffs = async () => '';
  await supervisor?.stop();
  await integration?.idle();
  delivery?.stop();
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  closing = false;
  turns.length = 0;
  onTurn = () => {};
  reviewDecision = () => 'accept';
  recheckHook = undefined;
  // 后面没再调 until 的用例：onTurn 里的断言失败也要算这条没过
  const error = turnError;
  turnError = undefined;
  if (error) throw error;
});

async function until<T>(read: () => T, ok: (value: T) => boolean, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (turnError) throw turnError;
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}（当前 ${JSON.stringify(value)}）`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** 只读的两种角色交付直接通过，不走审阅和合并；developer 是写入角色，走审阅、合进任务集成分支。 */
type Node = { key: string; role: 'researcher' | 'tester' | 'developer'; dependsOn: string[] };
const A: Node = { key: 'a', role: 'researcher', dependsOn: [] };
const B: Node = { key: 'b', role: 'tester', dependsOn: ['a'] };

async function runPlan(nodes: Node[], checks: Record<string, CheckCommand> = {}) {
  const workspaceId = store.tasks.listWorkspaces()[0]!.id;
  store.projectSettings.setRole(workspaceId, 'tester', store.projectSettings.role(workspaceId, 'tester').version, { isolation: 'readonly' });
  const goal = '统计上个月的订单';
  const { plan } = await plans.propose(proposerRunId, {
    title: '订单',
    goal,
    nodes: nodes.map((n) => ({ key: n.key, role: n.role, title: `步骤 ${n.key}`, goal: `${goal}（${n.key}）`, paths: [], dependsOn: n.dependsOn })),
  });
  for (const [nodeKey, check] of Object.entries(checks)) plans.editNode(plan.id, store.plans.getPlan(plan.id)!.version, { kind: 'check', nodeKey, check });
  await plans.confirm(plan.id, store.plans.getPlan(plan.id)!.version);
  const taskId = plan.taskId;
  const node = (key: string) => (): SubtaskRecord => store.tasks.listSubtasks(taskId).find((s) => s.nodeKey === key)!;
  const memberOf = (key: string) => store.members.steps(taskId).find((s) => s.nodeKey === key)!.memberId!;
  return { taskId, node, memberOf };
}

let seq = 0;
const say = (taskId: string, memberId: string, text: string) => mentions.mention({ taskId, memberId, text, idempotencyKey: `k-${++seq}` });
const mention = (id: string) => store.mentions.get(id)!;
const turnOf = (node: string, purpose: RunRecord['purpose'], n = 0) => turns.filter((t) => t.node === node && t.purpose === purpose)[n];
const hostLines = (taskId: string) => store.messages.ofTask(taskId).filter((m) => m.role === 'system').map((m) => m.body);

/** 决定 86：待复核的步骤（按计划顺序）、协调助手在主对话里交结论、复核唤醒、时间线。 */
const markedKeys = (taskId: string) => review.marks(taskId).map((m) => m.subtask.nodeKey);
const coordinatorRun = () => store.runs.createRun({ subtaskId: main.subtaskId, sessionId: main.sessionId, runtime: 'claude' }).record.id;
const judgeStep = (ref: string, verdict: RequirementVerdict, reason: string) => review.judge(coordinatorRun(), { ref, verdict, reason });
const reviewWakes = (taskId: string) =>
  store.db.all<{ id: number; key: string; summary: string }>(`SELECT id, dedupe_key AS key, summary FROM wakes WHERE dedupe_key LIKE ? ORDER BY id`, `requirement-review:${taskId}:%`);
const notesOf = (taskId: string, step?: string) => review.notes(taskId).filter((n) => !step || n.step === step);

/** 改要求登记时的三类差异（真实 git 的算法在 p3-git-ops 里测）：这里只看写不写进任务群、什么时候写。缺省什么都不写。 */
let diffs: (taskId: string) => Promise<string> = async () => '';

describe('AU-10 改要求（评估开关开着）', { timeout: 30_000 }, () => {
  it('@ 先记待判定；这一轮正常结束、没登记改要求的记为追问，判通过放行下游，任务完成', async () => {
    await setup();
    onTurn = (t) => (t.node === 'a' && t.purpose === 'work' ? 'hold' : undefined);
    const { taskId, node, memberOf } = await runPlan([A, B]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const m = say(taskId, memberOf('a'), '顺便问一下，数据从哪个库取？');
    expect(m.judgement).toBe('pending');
    await until(() => mention(m.id).status, (s) => s === 'delivered', '送达');
    expect(a.steered[0]).toContain('record_requirement_change');
    a.finish();
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
    expect(mention(m.id)).toMatchObject({ judgement: 'question', judgedBy: 'host', judgedAt: expect.any(String) });
    expect(store.requirements.list(taskId).map((r) => r.kind)).toEqual(['original']);
    expect(node('b')().status).toBe('succeeded');
  });

  it('判定不了（送达未知）：它自己的验收和依赖它的下游都等着；你点「只是问问」后放行', async () => {
    await setup();
    onTurn = (t) => (t.node === 'a' && t.purpose === 'work' ? 'hold' : undefined);
    const { taskId, node, memberOf } = await runPlan([A, B]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const m = say(taskId, memberOf('a'), '这里的口径要按自然月');
    await until(() => mention(m.id).status, (s) => s === 'delivered', '送达');
    store.mentions.update(m.id, { status: 'unknown', reason: '模拟没拿到回执' });
    a.finish();
    await until(() => gate.isHeld(node('a')().id), Boolean, 'a 的验收等判定');
    expect(node('a')().status).toBe('review');
    expect(node('b')().status).toBe('waiting_dependency');
    expect(turnOf('b', 'work')).toBeUndefined();
    expect(mention(m.id).judgement).toBe('pending');
    mentions.judge(m.id, 'question');
    expect(mention(m.id)).toMatchObject({ judgement: 'question', judgedBy: 'user' });
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
  });

  it('在跑的这一轮登记改要求：按原话追加一版（带上一版内容），宿主回执一句；它自己这一轮的结论照样算；下游按新版本开工和验收', async () => {
    await setup();
    let registered: unknown;
    onTurn = (t) => (t.node === 'a' && t.purpose === 'work' ? 'hold' : undefined);
    const { taskId, node, memberOf } = await runPlan([A, B]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const v1 = store.requirements.current(taskId)!;
    const m = say(taskId, memberOf('a'), '只统计已付款的订单');
    await until(() => mention(m.id).status, (s) => s === 'delivered', '送达');
    registered = gateway.call(a.caller, 'record_requirement_change', {});
    expect(registered).toMatchObject({ version: v1.version + 1, mentionId: m.id });
    const v2 = store.requirements.current(taskId)!;
    expect(v2).toMatchObject({ kind: 'change', version: v1.version + 1, sourceMessageIds: [...v1.sourceMessageIds, m.messageId] });
    expect(v2.body.startsWith(v1.body)).toBe(true);
    expect(v2.body).toContain('只统计已付款的订单');
    expect(mention(m.id)).toMatchObject({ judgement: 'change', judgedBy: 'assistant', adoptedRunId: a.request.runId });
    expect(hostLines(taskId).some((b) => b.includes(`要求记成 v${v2.version}`))).toBe(true);
    // 一条 @ 只登记一次
    expect(() => gateway.call(a.caller, 'record_requirement_change', {})).toThrow(/没有等判定的 @/);
    a.finish();
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
    const b = turnOf('b', 'work')!;
    expect(b.request.prompt).toContain(`v${v2.version}`);
    expect(store.launches.get(b.request.runId)?.requirementVersion).toBe(v2.version);
  });

  // Codex 2026-12-14 审 b2b38bf P1：连续两条 @ 时两个工具都默认取最早一条，追问被登记成了要求、真正的改动没登记
  it('连续两条 @：交给成员的每条带编号；多于一条时答复、登记都要用 mentionId 指明，各对各；答复不改判定；指别的轮的、不存在的、处理过的都报错', async () => {
    await setup();
    const C: Node = { key: 'c', role: 'researcher', dependsOn: [] };
    onTurn = (t) => (t.purpose === 'work' && (t.node === 'a' || t.node === 'c') ? 'hold' : undefined);
    const { taskId, memberOf } = await runPlan([A, B, C]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const c = await until(() => turnOf('c', 'work'), Boolean, 'c 开工');
    const v1 = store.requirements.current(taskId)!;
    const m1 = say(taskId, memberOf('a'), '为什么改桌面端？');
    const m2 = say(taskId, memberOf('a'), '只修 Telegram。');
    const other = say(taskId, memberOf('c'), '这一步也只看 Telegram');
    for (const m of [m1, m2, other]) await until(() => mention(m.id).status, (st) => st === 'delivered', `${m.body} 送达`);
    // 编号钉住：交给成员的那句话里每条带着自己的编号
    expect(a.steered[0]).toContain(`用户在任务群里 @你 说（编号 ${m1.id}，答复或登记时用 mentionId 指明）：\n为什么改桌面端？`);
    expect(a.steered[1]).toContain(`用户在任务群里 @你 说（编号 ${m2.id}，答复或登记时用 mentionId 指明）：\n只修 Telegram。`);
    // 不指明：报错并列出两条的编号和开头几个字，不默认取最早一条
    for (const [tool, args] of [['reply_in_group', { text: '因为…' }], ['record_requirement_change', {}]] as const) {
      const listed = new RegExp(`有 2 条 @ 可以对应：${m1.id}「为什么改桌面端？」、${m2.id}「只修 Telegram。」。请用 mentionId 指明是哪一条，再调用 ${tool}`);
      expect(() => gateway.call(a.caller, tool, args)).toThrow(listed);
    }
    expect(mention(m1.id)).toMatchObject({ judgement: 'pending', replyMessageId: null });
    // 答复 m1：只记答复，判定照旧等着（同一句话可能先回一句再登记）
    expect(gateway.call(a.caller, 'reply_in_group', { text: '桌面端没改，只是顺手看了一下', mentionId: m1.id })).toMatchObject({ mentionId: m1.id });
    expect(mention(m1.id)).toMatchObject({ judgement: 'pending', replyMessageId: expect.any(Number) });
    expect(() => gateway.call(a.caller, 'reply_in_group', { text: '再答一次', mentionId: m1.id })).toThrow(/已经答过了/);
    // 登记 m2：新一版只多出 m2 的原话
    expect(gateway.call(a.caller, 'record_requirement_change', { mentionId: m2.id })).toMatchObject({ version: v1.version + 1, mentionId: m2.id });
    const v2 = store.requirements.current(taskId)!;
    expect(v2.body).toContain('只修 Telegram。');
    expect(v2.body).not.toContain('为什么改桌面端');
    expect(v2.sourceMessageIds).toEqual([...v1.sourceMessageIds, m2.messageId]);
    expect(mention(m2.id)).toMatchObject({ judgement: 'change', judgedBy: 'assistant' });
    expect(() => gateway.call(a.caller, 'record_requirement_change', { mentionId: m2.id })).toThrow(/已经判定过了/);
    // 指别的轮（c 那一轮的）、不存在的：报错，什么都不动
    for (const id of [other.id, 'men_nope']) {
      expect(() => gateway.call(a.caller, 'record_requirement_change', { mentionId: id })).toThrow(new RegExp(`${id} 不是这一轮交给你、已经送达的 @`));
      expect(() => gateway.call(a.caller, 'reply_in_group', { text: 'x', mentionId: id })).toThrow(/不是这一轮交给你/);
    }
    expect(mention(other.id)).toMatchObject({ judgement: 'pending', replyMessageId: null });
    // 只剩一条能对应时照旧可以不给：m2 还没答，答复落到 m2
    expect(gateway.call(a.caller, 'reply_in_group', { text: '好，只修 Telegram' })).toMatchObject({ mentionId: m2.id });
    // 这一轮正常结束：没登记的 m1 由宿主记为追问
    a.finish();
    await until(() => mention(m1.id).judgement, (j) => j === 'question', 'm1 记为追问');
    expect(mention(m1.id).judgedBy).toBe('host');
    expect(store.requirements.list(taskId).filter((r) => r.kind === 'change')).toHaveLength(1);
    c.finish();
  });

  it('登记改要求后，宿主把那一刻工作区的三类差异写进任务群（排在回执之后）；算失败只记日志、不挡登记', async () => {
    await setup();
    const asked: string[] = [];
    diffs = async (taskId) => (asked.push(taskId), '登记改要求时，项目目录里还没提交的改动分三类（只看这个任务）：…');
    onTurn = (t) => (t.node === 'a' && t.purpose === 'work' ? 'hold' : undefined);
    const { taskId, memberOf } = await runPlan([A, B]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const m = say(taskId, memberOf('a'), '只统计已付款的订单');
    await until(() => mention(m.id).status, (s) => s === 'delivered', '送达');
    gateway.call(a.caller, 'record_requirement_change', {});
    await Promise.all(mentions.diffsPending);
    expect(asked).toEqual([taskId]);
    const lines = hostLines(taskId);
    const receipt = lines.findIndex((b) => b.includes('要求记成 v'));
    expect(receipt).toBeGreaterThanOrEqual(0);
    expect(lines.findIndex((b) => b.startsWith('登记改要求时，项目目录里还没提交的改动分三类'))).toBeGreaterThan(receipt);
    // 第二条 @，这次算差异失败：登记照样成功，任务群里不多写
    diffs = async () => {
      throw new Error('git 跑不动');
    };
    const m2 = say(taskId, memberOf('a'), '再加上退款的');
    await until(() => mention(m2.id).status, (s) => s === 'delivered', '第二条送达');
    expect(gateway.call(a.caller, 'record_requirement_change', {})).toMatchObject({ mentionId: m2.id });
    await Promise.all(mentions.diffsPending);
    expect(hostLines(taskId).filter((b) => b.startsWith('登记改要求时'))).toHaveLength(1);
    a.finish();
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
  });

  it('只认当前版本：这一步自己的要求在这一轮跑着时被改了、这一轮没看到（你替它判为改要求）：它的通过不算，交给你，原因写明版本', async () => {
    await setup();
    onTurn = (t) => (t.node === 'b' && t.purpose === 'work' && !turnOf('b', 'work', 1) ? 'hold' : undefined);
    const { taskId, node, memberOf } = await runPlan([A, B]);
    const b = await until(() => turnOf('b', 'work'), Boolean, 'b 开工');
    const v1 = store.requirements.current(taskId)!.version;
    const m = say(taskId, memberOf('b'), '核对时按周统计');
    await until(() => mention(m.id).status, (s) => s === 'delivered', '送达');
    // 它这一轮没登记；你替它判为改要求
    mentions.judge(m.id, 'change');
    const v2 = store.requirements.current(taskId)!.version;
    expect(v2).toBe(v1 + 1);
    b.finish();
    await until(() => node('b')().gateStage, (g) => g === 'human', 'b 交给你');
    expect(node('b')().status).toBe('review');
    const decided = store.db.get<{ payload: string }>(`SELECT payload FROM events WHERE aggregate_id = ? AND type = 'gate.decided' ORDER BY seq DESC LIMIT 1`, node('b')().id)!;
    expect(JSON.parse(decided.payload).reason).toContain(`按要求 v${v1} 做的，之后要求改成了 v${v2}`);
    expect(turnOf('b', 'work', 1)).toBeUndefined();
  });

  it('上游和下游都做完了（任务还没结束）：上游回到待做，下游的验收作废回到等依赖，重做完再验', async () => {
    await setup();
    const C: Node = { key: 'c', role: 'researcher', dependsOn: [] };
    onTurn = (t) => (t.node === 'c' && t.purpose === 'work' ? 'hold' : undefined);
    const { taskId, node, memberOf } = await runPlan([A, B, C]);
    const c = await until(() => turnOf('c', 'work'), Boolean, 'c 开工');
    await until(() => node('b')().status, (s) => s === 'succeeded', 'a、b 做完');
    onTurn = (t) => {
      if (t.node === 'a' && t.purpose === 'reply') gateway.call(t.caller, 'record_requirement_change', {});
    };
    const m = say(taskId, memberOf('a'), '再加上退款单');
    await until(() => mention(m.id).judgement, (j) => j === 'change', '登记了改要求');
    const reason = await until(() => node('b')().statusReason, (r) => r !== null && r.includes('验收作废'), 'b 作废');
    expect(reason).toMatch(/^按 v\d+ 做的验收作废：要求改成了 v\d+$/);
    await until(() => turnOf('b', 'work', 1), Boolean, 'a 重做完 b 再验');
    c.finish();
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
    expect(hostLines(taskId).some((x) => x.includes('「步骤 b」按 v'))).toBe(true);
  });

  it('你说「只是问问」更正一条判为改要求的：追加一版回到改之前的内容，历史不改', async () => {
    await setup();
    onTurn = (t) => (t.node === 'a' && t.purpose === 'work' ? 'hold' : undefined);
    const { taskId, memberOf } = await runPlan([A, B]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const v1 = store.requirements.current(taskId)!;
    const m = say(taskId, memberOf('a'), '只统计华东区');
    await until(() => mention(m.id).status, (s) => s === 'delivered', '送达');
    gateway.call(a.caller, 'record_requirement_change', {});
    mentions.judge(m.id, 'question');
    const list = store.requirements.list(taskId);
    expect(list.map((r) => r.kind)).toEqual(['original', 'change', 'correction']);
    expect(list[2]).toMatchObject({ body: v1.body, sourceMessageIds: v1.sourceMessageIds });
    expect(mention(m.id)).toMatchObject({ judgement: 'question', judgedBy: 'user' });
    expect(hostLines(taskId).some((x) => x.includes(`撤掉了 @调研助手 的「只统计华东区」（v${list[1]!.version} 加的这一句），现在的要求是 v${list[2]!.version}：v${v1.version} 的内容。`))).toBe(true);
    a.finish();
  });

  // Codex 2026-12-14 审 b2b38bf P1：更正中间一条时以前回到它之前那一版，后面登记的改动一起没了
  it('更正中间一条：只撤那一条，后面仍有效的改动保留（按原来的先后），历史不改；回执说清撤了哪句、现在是 v 几；再判回改要求、再更正也对得上', async () => {
    await setup();
    onTurn = (t) => (t.node === 'a' && t.purpose === 'work' ? 'hold' : undefined);
    const { taskId, memberOf } = await runPlan([A, B]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const v1 = store.requirements.current(taskId)!;
    const m1 = say(taskId, memberOf('a'), '为什么改桌面端？');
    const m2 = say(taskId, memberOf('a'), '只修 Telegram');
    for (const m of [m1, m2]) await until(() => mention(m.id).status, (st) => st === 'delivered', '送达');
    gateway.call(a.caller, 'record_requirement_change', { mentionId: m1.id });
    gateway.call(a.caller, 'record_requirement_change', { mentionId: m2.id });
    const [, v2, v3] = store.requirements.list(taskId);
    const added = (r: { body: string }, prev: { body: string }) => r.body.slice(prev.body.length + 2);
    const m1Part = added(v2!, v1);
    const m2Part = added(v3!, v2!);
    expect(m2Part).toContain('只修 Telegram');
    const history = store.requirements.list(taskId).map((r) => ({ ...r }));

    mentions.judge(m1.id, 'question');
    const v4 = store.requirements.current(taskId)!;
    expect(v4).toMatchObject({ kind: 'correction', version: v3!.version + 1, body: `${v1.body}\n\n${m2Part}`, sourceMessageIds: [...v1.sourceMessageIds, m2.messageId] });
    expect(v4.body).not.toContain('为什么改桌面端');
    expect(store.requirements.list(taskId).slice(0, 3)).toEqual(history);
    expect(hostLines(taskId).at(-1)).toBe(
      `已按你说的「只是问问」更正：撤掉了 @调研助手 的「为什么改桌面端？」（v${v2!.version} 加的这一句），现在的要求是 v${v4.version}：v${v1.version} 的内容，加上仍然有效的 1 条调整（v${v3!.version} 加的）。之前各轮按 v${v2!.version} 做的照旧记着；已经回到待做的步骤不自动撤回，要停的话直接说。`,
    );
    // 再更正剩下的那条（现在是最后一条）：和以前一样回到原话
    mentions.judge(m2.id, 'question');
    expect(store.requirements.current(taskId)).toMatchObject({ kind: 'correction', body: v1.body, sourceMessageIds: v1.sourceMessageIds });
    // 两条都判回改要求（各追加一版），再更正 m1：只剩 m2 最后一次登记的那段
    mentions.judge(m1.id, 'change');
    mentions.judge(m2.id, 'change');
    expect(store.requirements.current(taskId)!.body).toBe(`${v1.body}\n\n${m1Part}\n\n${m2Part}`);
    mentions.judge(m1.id, 'question');
    expect(store.requirements.current(taskId)).toMatchObject({ kind: 'correction', body: `${v1.body}\n\n${m2Part}`, sourceMessageIds: [...v1.sourceMessageIds, m2.messageId] });
    expect(store.requirements.list(taskId).map((r) => r.kind)).toEqual(['original', 'change', 'change', 'correction', 'correction', 'change', 'change', 'correction']);
    a.finish();
  });

  // 监督线程审 ec90f16：重发的两行 @ 消息相同、只有新发的那行带判定；以前按消息取第一行（旧的那行，判定已清空），这条改动被当成失效
  it('重发过的 @ 登记的改动：更正别的一条时照旧保留；再更正它自己只撤它', async () => {
    await setup();
    onTurn = (t) => (t.node === 'a' && t.purpose === 'work' ? 'hold' : undefined);
    const { taskId, memberOf } = await runPlan([A, B]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const v1 = store.requirements.current(taskId)!;
    const x = say(taskId, memberOf('a'), '导出成 CSV');
    await until(() => mention(x.id).status, (st) => st === 'delivered', '送达');
    store.mentions.update(x.id, { status: 'unknown' });
    const y = mentions.resend(x.id, 'r1');
    await until(() => mention(y.id).status, (st) => st === 'delivered', '重发的送达');
    expect(y.messageId).toBe(x.messageId);
    gateway.call(a.caller, 'record_requirement_change', { mentionId: y.id });
    const v2 = store.requirements.current(taskId)!;
    const m2 = say(taskId, memberOf('a'), '只修 Telegram');
    await until(() => mention(m2.id).status, (st) => st === 'delivered', '送达');
    gateway.call(a.caller, 'record_requirement_change', { mentionId: m2.id });
    mentions.judge(m2.id, 'question');
    const v4 = store.requirements.current(taskId)!;
    expect(v4).toMatchObject({ kind: 'correction', body: v2.body, sourceMessageIds: [...v1.sourceMessageIds, y.messageId] });
    expect(v4.sourceMessageIds).toHaveLength(v1.sourceMessageIds.length + 1);
    expect(hostLines(taskId).at(-1)).toContain(`现在的要求是 v${v4.version}：v${v1.version} 的内容，加上仍然有效的 1 条调整（v${v2.version} 加的）。`);
    // 再更正重发的那条自己：只撤它，回到原话
    mentions.judge(y.id, 'question');
    expect(store.requirements.current(taskId)).toMatchObject({ kind: 'correction', body: v1.body, sourceMessageIds: v1.sourceMessageIds });
    expect(hostLines(taskId).at(-1)).toContain(`撤掉了 @调研助手 的「导出成 CSV」（v${v2.version} 加的这一句），现在的要求是 v${v4.version + 1}：v${v1.version} 的内容。`);
    a.finish();
  });

  it('更正时有一版改动既取不出原文、又找不到对应的 @：不悄悄丢，回执里写明没带上、见哪一版；「仍然有效的 N 条」只数接上去的', async () => {
    await setup();
    onTurn = (t) => (t.node === 'a' && t.purpose === 'work' ? 'hold' : undefined);
    const { taskId, memberOf } = await runPlan([A, B]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const v1 = store.requirements.current(taskId)!;
    const m1 = say(taskId, memberOf('a'), '只统计华东区');
    await until(() => mention(m1.id).status, (st) => st === 'delivered', '送达');
    gateway.call(a.caller, 'record_requirement_change', {});
    // 直接改库造一版：不是在上一版后面接的、最后那条消息也没有对应的 @
    const orphan = store.requirements.add({ taskId, kind: 'change', source: 'message', body: '另起炉灶的一版', sourceMessageIds: [...v1.sourceMessageIds, 987_654] });
    const m2 = say(taskId, memberOf('a'), '只修 Telegram');
    await until(() => mention(m2.id).status, (st) => st === 'delivered', '送达');
    gateway.call(a.caller, 'record_requirement_change', {});
    const v4 = store.requirements.current(taskId)!;
    mentions.judge(m1.id, 'question');
    const now = store.requirements.current(taskId)!;
    expect(now).toMatchObject({ kind: 'correction', body: `${v1.body}\n\n${v4.body.slice(orphan.body.length + 2)}`, sourceMessageIds: [...v1.sourceMessageIds, m2.messageId] });
    expect(hostLines(taskId).at(-1)).toContain(`现在的要求是 v${now.version}：v${v1.version} 的内容，加上仍然有效的 1 条调整（v${v4.version} 加的）；有 1 条取不出原文，没有带上，见 v${orphan.version}。`);
    a.finish();
  });

  // 监督线程要原样告诉 Willem 的：更正不重开、不作废已经通过的步骤；更正和改要求用同一个范围算「没看过」（监督线程 2026-12-14 定）。
  // 决定 86：按被撤那一版验收通过的步骤标「要求已变化，待复核」，协调助手判完之前任务不算完成
  it('更正之后：按被撤那一版做完、已经通过的步骤不重做，标待复核、任务不算完成，协调助手判仍有效后完成；和被撤那一步无关的步骤（开工时版本比那次改动还早）更正之后才交，直接通过、不标', async () => {
    await setup();
    const C: Node = { key: 'c', role: 'researcher', dependsOn: [] };
    onTurn = (t) => (t.purpose === 'work' && (t.node === 'c' || (t.node === 'a' && !turnOf('a', 'work', 1))) ? 'hold' : undefined);
    const { taskId, node, memberOf } = await runPlan([A, B, C]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const c = await until(() => turnOf('c', 'work'), Boolean, 'c 开工');
    const m = say(taskId, memberOf('a'), '只统计华东区');
    await until(() => mention(m.id).status, (st) => st === 'delivered', '送达');
    gateway.call(a.caller, 'record_requirement_change', {});
    const v2 = store.requirements.current(taskId)!.version;
    a.finish();
    await until(() => node('b')().status, (st) => st === 'succeeded', 'b 按 v2 做完、通过');
    expect(store.launches.get(turnOf('b', 'work')!.request.runId)?.requirementVersion).toBe(v2);
    mentions.judge(m.id, 'question');
    const v3 = store.requirements.current(taskId)!.version;
    expect(v3).toBe(v2 + 1);
    await new Promise((r) => setTimeout(r, 300));
    expect([node('a')().status, node('b')().status]).toEqual(['succeeded', 'succeeded']);
    expect([turnOf('a', 'work', 1), turnOf('b', 'work', 1)]).toEqual([undefined, undefined]);
    expect(markedKeys(taskId)).toEqual(['a', 'b']);
    expect(hostLines(taskId).at(-1)).toContain('「步骤 a」、「步骤 b」是按旧要求验收的，标成「要求已变化，待复核」');
    // c 开工时是 v1（比 a 的改动还早），改动和更正它都没看过；但被撤的是 a 的、a 不是 c 的上游：直接通过，不标
    c.finish();
    await until(() => node('c')().status, (st) => st === 'succeeded', 'c 通过');
    expect(node('c')().gateStage).not.toBe('human');
    expect(markedKeys(taskId)).toEqual(['a', 'b']);
    await new Promise((r) => setTimeout(r, 200));
    expect(store.tasks.getTask(taskId)?.status).toBe('running');
    for (const key of ['a', 'b']) judgeStep(node(key)().id, 'still_valid', `只统计华东区那句撤了，「步骤 ${key}」本来就按全国统计`);
    await until(() => store.tasks.getTask(taskId)?.status, (st) => st === 'succeeded', '任务完成');
  });

  it('更正上游的改动时下游正在跑：这一轮照常通过、不交给你（替换以前交给你的做法），通过后标待复核、唤醒协调助手一次；判仍有效后任务完成', async () => {
    await setup();
    onTurn = (t) => (t.purpose === 'work' && ((t.node === 'a' && !turnOf('a', 'work', 1)) || t.node === 'b') ? 'hold' : undefined);
    const { taskId, node, memberOf } = await runPlan([A, B]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const m = say(taskId, memberOf('a'), '只统计华东区');
    await until(() => mention(m.id).status, (st) => st === 'delivered', '送达');
    gateway.call(a.caller, 'record_requirement_change', {});
    const v2 = store.requirements.current(taskId)!.version;
    a.finish();
    const b = await until(() => turnOf('b', 'work'), Boolean, 'b 按 v2 开工');
    expect(store.launches.get(b.request.runId)?.requirementVersion).toBe(v2);
    mentions.judge(m.id, 'question');
    // 更正时 a 已经通过、b 还没交：只标 a
    expect(markedKeys(taskId)).toEqual(['a']);
    b.finish();
    await until(() => node('b')().status, (st) => st === 'succeeded', 'b 照常通过');
    expect(node('b')().gateStage).not.toBe('human');
    expect(turnOf('b', 'work', 1)).toBeUndefined();
    expect(markedKeys(taskId)).toEqual(['a', 'b']);
    await until(() => reviewWakes(taskId).map((w) => w.key), (keys) => keys.includes(`requirement-review:${taskId}:v${v2 + 1}:${node('b')().id}`), 'b 的复核唤醒');
    expect(notesOf(taskId, 'marked').map((n) => n.reason)).toContain(`这一轮是按 v${v2} 开工的，之后要求更正过，通过后待复核`);
    judgeStep(node('a')().id, 'still_valid', '仍有效');
    judgeStep(node('b')().id, 'still_valid', '仍有效');
    await until(() => store.tasks.getTask(taskId)?.status, (st) => st === 'succeeded', '任务完成');
  });

  it('等你判定的 @（这一轮失败）进待我处理和任务的「等你」，提醒一次；判了就消失；开关关着时不出现', async () => {
    await setup();
    onTurn = (t) => (t.node === 'a' && t.purpose === 'work' ? 'hold' : undefined);
    const { taskId, node, memberOf } = await runPlan([A, B]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const m = say(taskId, memberOf('a'), '口径改成按自然周');
    await until(() => mention(m.id).status, (s) => s === 'delivered', '送达');
    // 还在跑：不算等你
    expect(store.attention.list({ judging: true }).some((i) => i.kind === 'judgement')).toBe(false);
    a.fail();
    const items = await until(() => store.attention.list({ judging: true }).filter((i) => i.kind === 'judgement'), (x) => x.length === 1, '进待我处理');
    expect(items[0]).toMatchObject({ itemId: m.id, taskId, subtaskId: node('a')().id });
    // 任务详情：它自己和依赖它的下游都标着等这句判定
    const view = new TaskService({ store, supervisor, dataRoot: join(root, 'data'), publish: () => {} } as ConstructorParameters<typeof TaskService>[0]);
    const judgingIn = () => Object.fromEntries(view.getTask(taskId).plan!.nodes.map((n) => [n.node.key, n.judging?.mentionId]));
    expect(judgingIn()).toEqual({ a: m.id, b: m.id });
    const reminded = interrupts.filter((e) => e.matterKey === `judge:${m.id}`);
    expect(reminded).toHaveLength(1);
    expect(reminded[0]!.body).toMatch(/等你判定 @.+ 的那句是问问还是改要求/);
    // 同一条再变（比如原因改了）不再提醒
    store.mentions.update(m.id, { reason: '模拟' });
    delivery!.onEvents(store.events.since(0, 10_000).filter((e) => e.type === 'mention.changed' && e.aggregateId === m.id));
    expect(interrupts.filter((e) => e.matterKey === `judge:${m.id}`)).toHaveLength(1);
    // 开关关着时不出现（数据不动）
    setCoordinatorEval(false);
    expect(store.attention.list().some((i) => i.kind === 'judgement')).toBe(false);
    setCoordinatorEval(true);
    mentions.judge(m.id, 'question');
    expect(store.attention.list({ judging: true }).some((i) => i.kind === 'judgement')).toBe(false);
    expect(judgingIn()).toEqual({ a: undefined, b: undefined });
    expect(store.focus.delivery(`judge:${m.id}`)?.resolvedAt).toEqual(expect.any(String));
  });

  it('你替它判为改要求（它这一轮失败了）：一样追加一版；「不发了」的不再挡下游', async () => {
    await setup();
    onTurn = (t) => (t.node === 'a' && t.purpose === 'work' ? 'hold' : undefined);
    const { taskId, memberOf } = await runPlan([A, B]);
    await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const m = say(taskId, memberOf('a'), '要导出成 CSV');
    await until(() => mention(m.id).status, (s) => s === 'delivered', '送达');
    // 原话超过上限的不登记，说上限（不悄悄截）
    const long = say(taskId, memberOf('a'), '长'.repeat(4001));
    await until(() => mention(long.id).status, (s) => s === 'delivered', '送达');
    expect(() => mentions.judge(long.id, 'change')).toThrow(/超过 4000 字/);
    expect(mention(long.id).judgement).toBe('pending');
    mentions.judge(long.id, 'question');
    mentions.judge(m.id, 'change');
    expect(mention(m.id)).toMatchObject({ judgement: 'change', judgedBy: 'user' });
    expect(store.requirements.current(taskId)!.body).toContain('要导出成 CSV');
    // 「不发了」：送达未知的放弃后不再等判定
    const n = say(taskId, memberOf('a'), '再问一句');
    await until(() => mention(n.id).status, (s) => s === 'delivered', '送达');
    store.mentions.update(n.id, { status: 'unknown' });
    mentions.drop(n.id);
    expect(mention(n.id)).toMatchObject({ status: 'undelivered', judgement: null });
    turnOf('a', 'work')!.finish();
  });
});

describe('AU-10 写入角色做完后被改要求（真实 git 仓库）', { timeout: 60_000 }, () => {
  const D: Node = { key: 'a', role: 'developer', dependsOn: [] };
  const T: Node = { key: 'b', role: 'tester', dependsOn: ['a'] };
  const C: Node = { key: 'c', role: 'researcher', dependsOn: [] };
  const integrationFile = (taskId: string, path: string) => {
    const task = store.tasks.getTask(taskId)!;
    return git(task.integrationWorktree ?? join(root, 'repo'), 'show', `${task.integrationBranch}:${path}`);
  };

  const WAYS = { kept: '在原工作目录', dir: '工作目录被清理了就检出原分支重建，', branch: '工作目录和分支都被清理了就从集成分支重建，' } as const;
  for (const cleaned of ['kept', 'dir', 'branch'] as const) {
    it(`开发做完、合进集成分支后被 @ 改要求：回到待做，${WAYS[cleaned]}续做、再提交，第二次合并成功；下游验收作废后重验通过`, async () => {
      await setup();
      onTurn = (t) => {
        if (t.node === 'c' && t.purpose === 'work') return 'hold';
        if (t.node === 'a' && t.purpose === 'work' && !turnOf('a', 'work', 1)) return { 'report.txt': '按月统计\n' };
        return undefined;
      };
      const { taskId, node, memberOf } = await runPlan([D, T, C]);
      const c = await until(() => turnOf('c', 'work'), Boolean, 'c 开工');
      await until(() => node('b')().status, (s) => s === 'succeeded', 'a 合并、b 验过');
      expect(integrationFile(taskId, 'report.txt')).toBe('按月统计');
      const first = turnOf('a', 'work')!;
      if (cleaned !== 'kept') {
        git(join(root, 'repo'), 'worktree', 'remove', '--force', first.request.cwd);
        expect(existsSync(first.request.cwd)).toBe(false);
      }
      if (cleaned === 'branch') git(join(root, 'repo'), 'branch', '-D', node('a')().branch!);
      onTurn = (t) => {
        if (t.node === 'a' && t.purpose === 'reply') gateway.call(t.caller, 'record_requirement_change', {});
        if (t.node === 'a' && t.purpose === 'work') {
          // 之前的改动保留，在它上面接着改
          expect(readFileSync(join(t.request.cwd, 'report.txt'), 'utf8')).toBe('按月统计\n');
          return { 'report.txt': '按月统计\n另按周统计\n' };
        }
        return undefined;
      };
      const m = say(taskId, memberOf('a'), '另外按周也出一份');
      await until(() => mention(m.id).judgement, (j) => j === 'change', '登记了改要求');
      expect(hostLines(taskId).some((x) => x.includes('之前的改动保留，在它上面按新要求接着改'))).toBe(true);
      const redo = await until(() => turnOf('a', 'work', 1), Boolean, 'a 重做');
      expect(redo.request.cwd).toBe(first.request.cwd);
      await until(() => node('a')().status, (s) => s === 'succeeded', 'a 第二次合并');
      expect(integrationFile(taskId, 'report.txt')).toBe('按月统计\n另按周统计');
      await until(() => turnOf('b', 'work', 1), Boolean, 'b 重验');
      await until(() => node('b')().status, (s) => s === 'succeeded', 'b 重验通过');
      c.finish();
      await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
    });
  }

  // 决定 86（监督线程审 fe0232b 第 2 条）：重新核对的临时 worktree 上次没删掉，先清掉再建
  it('重新核对的检查命令：工作目录清理了就在验收过的提交上建临时 worktree 跑；上次的残留先清掉', async () => {
    await setup();
    onTurn = (t) => (t.node === 'a' && t.purpose === 'work' ? { 'report.txt': '按月统计\n' } : undefined);
    const check: CheckCommand = { executable: process.execPath, args: ['-e', "process.exit(require('fs').existsSync('report.txt') ? 0 : 1)"] };
    const { taskId, node } = await runPlan([D], { a: check });
    await until(() => store.tasks.getTask(taskId)?.status, (st) => st === 'succeeded', '任务完成');
    git(join(root, 'repo'), 'worktree', 'remove', '--force', turnOf('a', 'work')!.request.cwd);
    // 用户自己的工作树这时不在（移动硬盘没插着）：清残留不能把它的登记一起清掉（监督核对 2026-12-27）
    git(join(root, 'repo'), 'worktree', 'add', '-q', '-b', 'mine', join(root, 'usb'));
    rmSync(join(root, 'usb'), { recursive: true });
    const leftover = join(root, 'data', 'merges', `recheck-${node('a')().id}`);
    mkdirSync(leftover, { recursive: true });
    writeFileSync(join(leftover, 'junk'), 'x');
    expect(await integration!.recheck(node('a')())).toBeUndefined();
    expect(existsSync(leftover)).toBe(false);
    expect(git(join(root, 'repo'), 'worktree', 'list')).toContain('[mine]');
    // 上次建到一半断了：目录没了，登记还在而且锁着，注销不掉；照样换上新的，不每次都卡在这里
    git(join(root, 'repo'), 'worktree', 'add', '-q', '--detach', leftover);
    git(join(root, 'repo'), 'worktree', 'lock', leftover);
    rmSync(leftover, { recursive: true });
    expect(await integration!.recheck(node('a')())).toBeUndefined();
    expect(git(join(root, 'repo'), 'worktree', 'list')).toContain('[mine]');
    expect(git(join(root, 'repo'), 'worktree', 'list')).not.toContain('recheck-');
  });

  const WHEN = { before: '开发还没重做完测试就交了', after: '开发重做完（重新通过）之后测试才交' } as const;
  for (const when of ['before', 'after'] as const) {
  it(`测试正在核对时开发被 @ 改要求重开，${WHEN[when]}：测试这一轮的结论作废（不算通过、不交给你），开发第二次合并后测试再来一轮`, async () => {
    await setup();
    onTurn = (t) => {
      if (t.node === 'b' && t.purpose === 'work' && !turnOf('b', 'work', 1)) return 'hold';
      if (t.node === 'a' && t.purpose === 'work' && !turnOf('a', 'work', 1)) return { 'report.txt': '按月统计\n' };
      return undefined;
    };
    const { taskId, node, memberOf } = await runPlan([D, T]);
    const b = await until(() => turnOf('b', 'work'), Boolean, 'a 合并、b 开工');
    onTurn = (t) => {
      if (t.node === 'a' && t.purpose === 'reply') gateway.call(t.caller, 'record_requirement_change', {});
      if (t.node === 'a' && t.purpose === 'work') return { 'report.txt': '按月统计\n另按周统计\n' };
      return undefined;
    };
    const m = say(taskId, memberOf('a'), '另外按周也出一份');
    await until(() => mention(m.id).judgement, (j) => j === 'change', '登记了改要求');
    await until(() => turnOf('a', 'work', 1), Boolean, 'a 重做');
    if (when === 'after') await until(() => node('a')().status, (s) => s === 'succeeded', 'a 第二次合并');
    b.finish();
    // 作废后上游已通过的会马上再来一轮，说明行很快就被盖掉：看状态变化的事件
    const voided = () => store.db.all<{ payload: string }>(`SELECT payload FROM events WHERE aggregate_id = ? AND type = 'subtask.status_changed' ORDER BY seq`, node('b')().id).map((e) => JSON.parse(e.payload) as { to: string; reason?: string });
    const reason = (await until(() => voided().find((e) => e.to === 'waiting_dependency' && e.reason?.includes('结论作废')), Boolean, 'b 这一轮作废'))!.reason!;
    expect(reason).toContain('「步骤 a」');
    expect(node('b')().gateStage).not.toBe('human');
    await until(() => node('a')().status, (s) => s === 'succeeded', 'a 第二次合并');
    await until(() => turnOf('b', 'work', 1), Boolean, 'b 再来一轮');
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
    expect(integrationFile(taskId, 'report.txt')).toBe('按月统计\n另按周统计');
  });
  }
});

describe('AU-10 评估开关关着', { timeout: 30_000 }, () => {
  it('@ 不记判定，下游照旧放行；专业助手没有 record_requirement_change', async () => {
    await setup(false);
    expect(mcpToolsFor('developer', false).map((t) => t.name)).not.toContain('record_requirement_change');
    expect(mcpToolsFor('developer', true).map((t) => t.name)).toContain('record_requirement_change');
    onTurn = (t) => (t.node === 'a' && t.purpose === 'work' ? 'hold' : undefined);
    const { taskId, memberOf } = await runPlan([A, B]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const m = say(taskId, memberOf('a'), '只统计已付款的订单');
    expect(m.judgement).toBeNull();
    await until(() => mention(m.id).status, (s) => s === 'delivered', '送达');
    expect(a.steered[0]).toContain('不要因为这句话自己改这一步的要求');
    expect(() => gateway.call(a.caller, 'record_requirement_change', {})).toThrow(/没有工具 record_requirement_change/);
    a.finish();
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
    expect(mention(m.id).judgement).toBeNull();
  });
});

// Codex 2026-12-14 审 b2b38bf 建议的五个场景（监督线程采纳）：离线、模拟执行器，把几件事串在一起看最后的要求和每条判定
describe('AU-10 场景（评估开关开着）', { timeout: 60_000 }, () => {
  const C: Node = { key: 'c', role: 'researcher', dependsOn: [] };
  const holdFirst = (...keys: string[]) => (t: Turn) => (t.purpose === 'work' && t.node !== null && keys.includes(t.node) && !turnOf(t.node, 'work', 1) ? 'hold' : undefined);
  const delivered = async (...ms: { id: string }[]) => {
    for (const m of ms) await until(() => mention(m.id).status, (st) => st === 'delivered', `${m.id} 送达`);
  };

  it('1 连续五条 @，混着追问、改要求、更正：最后的要求只含仍有效的改动，每条的判定对得上', async () => {
    await setup();
    onTurn = holdFirst('a');
    const { taskId, node, memberOf } = await runPlan([A, B]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const v1 = store.requirements.current(taskId)!;
    const [q1, c1, c2, q2, c3] = ['数据从哪个库取？', '只统计已付款的订单', '再加上退款单', '退款单包括部分退款吗？', '金额保留两位小数'].map((t) => say(taskId, memberOf('a'), t));
    await delivered(q1!, c1!, c2!, q2!, c3!);
    for (const m of [c1!, c2!, c3!]) gateway.call(a.caller, 'record_requirement_change', { mentionId: m.id });
    for (const m of [q1!, q2!]) gateway.call(a.caller, 'reply_in_group', { text: `答：${m.body}`, mentionId: m.id });
    // 你说 c2 只是问问
    mentions.judge(c2!.id, 'question');
    a.finish();
    // 现状：a 这一轮开工时是 v1，登记过的改动它都看过，但更正是之后才有的一版（不算它看过）：它的通过不算，交给你
    await until(() => node('a')().gateStage, (g) => g === 'human', 'a 交给你');
    expect([q1, c1, c2, q2, c3].map((m) => [mention(m!.id).judgement, mention(m!.id).judgedBy])).toEqual([
      ['question', 'host'],
      ['change', 'assistant'],
      ['question', 'user'],
      ['question', 'host'],
      ['change', 'assistant'],
    ]);
    const final = store.requirements.current(taskId)!;
    expect(final.kind).toBe('correction');
    expect(final.sourceMessageIds).toEqual([...v1.sourceMessageIds, c1!.messageId, c3!.messageId]);
    for (const words of ['只统计已付款的订单', '金额保留两位小数']) expect(final.body).toContain(words);
    for (const words of ['再加上退款单', '数据从哪个库取', '部分退款']) expect(final.body).not.toContain(words);
    expect(final.body.indexOf('只统计已付款的订单')).toBeLessThan(final.body.indexOf('金额保留两位小数'));
    const decided = store.db.get<{ payload: string }>(`SELECT payload FROM events WHERE aggregate_id = ? AND type = 'gate.decided' ORDER BY seq DESC LIMIT 1`, node('a')().id)!;
    expect(JSON.parse(decided.payload).reason).toContain(`按要求 v${v1.version} 做的，之后要求改成了 v${final.version}`);
  });

  it('2 两个成员各收到不同的调整：各自登记各自的，回执和要求里各写各的步骤；谁也不因为对方的调整重做或被交给你', async () => {
    await setup();
    onTurn = holdFirst('a', 'c');
    const { taskId, node, memberOf } = await runPlan([A, B, C]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const c = await until(() => turnOf('c', 'work'), Boolean, 'c 开工');
    const ma = say(taskId, memberOf('a'), '只统计华东区');
    const mc = say(taskId, memberOf('c'), '只看线上渠道');
    await delivered(ma, mc);
    // 一轮只看得到自己的 @：各自不用 mentionId
    gateway.call(a.caller, 'record_requirement_change', {});
    gateway.call(c.caller, 'record_requirement_change', {});
    const [, va, vc] = store.requirements.list(taskId);
    expect(va!.body).toContain('（「步骤 a」这一步）改的要求：\n只统计华东区');
    expect(vc!.body).toContain('（「步骤 c」这一步）改的要求：\n只看线上渠道');
    expect(hostLines(taskId).filter((x) => x.startsWith('已把「步骤 a」的要求记成') || x.startsWith('已把「步骤 c」的要求记成'))).toHaveLength(2);
    // 现状：要求是整个任务的一份，两段都在，各自标着是哪一步的
    expect(store.requirements.current(taskId, node('a')().id)!.version).toBe(vc!.version);
    a.finish();
    c.finish();
    await until(() => store.tasks.getTask(taskId)?.status, (st) => st === 'succeeded', '任务完成');
    // 谁都没被对方的调整重开、也没交给你
    expect([turnOf('a', 'work', 1), turnOf('c', 'work', 1)]).toEqual([undefined, undefined]);
    expect([node('a')().gateStage, node('c')().gateStage]).not.toContain('human');
  });

  it('3 改历史要求时保留后面的决定：两个成员先后登记，更正前一个，新一版只撤它、保留后一个成员的改动；之后 c 交付直接通过，a 交付交给你', async () => {
    await setup();
    onTurn = holdFirst('a', 'c');
    const { taskId, node, memberOf } = await runPlan([A, B, C]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const c = await until(() => turnOf('c', 'work'), Boolean, 'c 开工');
    const v1 = store.requirements.current(taskId)!;
    const ma = say(taskId, memberOf('a'), '只统计华东区');
    await delivered(ma);
    gateway.call(a.caller, 'record_requirement_change', {});
    const mc = say(taskId, memberOf('c'), '只看线上渠道');
    await delivered(mc);
    gateway.call(c.caller, 'record_requirement_change', {});
    const [, va, vc] = store.requirements.list(taskId);
    mentions.judge(ma.id, 'question');
    const now = store.requirements.current(taskId)!;
    expect(now).toMatchObject({ kind: 'correction', version: vc!.version + 1, body: `${v1.body}\n\n${vc!.body.slice(va!.body.length + 2)}`, sourceMessageIds: [...v1.sourceMessageIds, mc.messageId] });
    expect(mention(mc.id).judgement).toBe('change');
    // 接着做完（监督线程 2026-12-14 定：更正和改要求用同一个范围）：c 自己登记的改动还在、被撤的是 a 的，c 交付直接通过；
    // a 开工时是 v1，被撤的正是它自己这一步的：交给你，原因写两个版本号
    c.finish();
    await until(() => node('c')().status, (st) => st === 'succeeded', 'c 通过');
    expect(node('c')().gateStage).not.toBe('human');
    a.finish();
    await until(() => node('a')().gateStage, (g) => g === 'human', 'a 交给你');
    const decided = store.db.get<{ payload: string }>(`SELECT payload FROM events WHERE aggregate_id = ? AND type = 'gate.decided' ORDER BY seq DESC LIMIT 1`, node('a')().id)!;
    expect(JSON.parse(decided.payload).reason).toContain(`按要求 v${v1.version} 做的，之后要求改成了 v${now.version}`);
  });

  it('4 成员正在跑时调整范围，然后重启服务：待判定、已登记的版本、送达状态都接得上', async () => {
    await setup();
    onTurn = holdFirst('a');
    const { taskId, node, memberOf } = await runPlan([A, B]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const asked = say(taskId, memberOf('a'), '数据从哪个库取？');
    const changed = say(taskId, memberOf('a'), '只统计华东区');
    await delivered(asked, changed);
    gateway.call(a.caller, 'record_requirement_change', { mentionId: changed.id });
    const v2 = store.requirements.current(taskId)!;
    const before = [asked, changed].map((m) => ({ ...mention(m.id) }));
    await restart();
    // 库里记的都在：送达、判定、版本
    expect([asked, changed].map((m) => mention(m.id))).toEqual(before);
    expect(mention(asked.id)).toMatchObject({ status: 'delivered', judgement: 'pending' });
    expect(mention(changed.id)).toMatchObject({ status: 'delivered', judgement: 'change' });
    expect(store.requirements.current(taskId)).toEqual(v2);
    // 重启打断了那一轮，追问没人判（它这一轮不是正常结束）：它自己的验收和下游都等着，你判了才放行
    const redo = await until(() => turnOf('a', 'work', 1), Boolean, '恢复后 a 再来一轮');
    expect(store.launches.get(redo.request.runId)?.requirementVersion).toBe(v2.version);
    await until(() => gate.isHeld(node('a')().id), Boolean, 'a 的验收等判定');
    expect(turnOf('b', 'work')).toBeUndefined();
    mentions.judge(asked.id, 'question');
    await until(() => store.tasks.getTask(taskId)?.status, (st) => st === 'succeeded', '任务完成');
    expect(store.launches.get(turnOf('b', 'work')!.request.runId)?.requirementVersion).toBe(v2.version);
  });

  it('5 协调助手重新规划之后，用户在群里直接下的要求还在：新一版计划确认后要求版本不回退，新节点按它开工', async () => {
    await setup();
    onTurn = holdFirst('a');
    const { taskId, node, memberOf } = await runPlan([A, B]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const m = say(taskId, memberOf('a'), '只统计华东区');
    await delivered(m);
    gateway.call(a.caller, 'record_requirement_change', {});
    const v2 = store.requirements.current(taskId)!;
    // 协调助手给这个任务提新一版计划：a 不变、b 改目标、加 d
    const goal = '统计上个月的订单';
    const nodes = [
      { key: 'a', role: 'researcher' as const, title: '步骤 a', goal: `${goal}（a）`, paths: [], dependsOn: [] },
      { key: 'b', role: 'tester' as const, title: '步骤 b', goal: `${goal}（b，核对两遍）`, paths: [], dependsOn: ['a'] },
      { key: 'd', role: 'researcher' as const, title: '步骤 d', goal: `${goal}（d）`, paths: [], dependsOn: ['a'] },
    ];
    const { plan } = await plans.propose(proposerRunId, { taskId, title: '订单', goal, nodes });
    await plans.confirm(plan.id, store.plans.getPlan(plan.id)!.version);
    expect(store.requirements.current(taskId)).toEqual(v2);
    expect(mention(m.id).judgement).toBe('change');
    a.finish();
    await until(() => store.tasks.getTask(taskId)?.status, (st) => st === 'succeeded', '任务完成');
    for (const key of ['b', 'd']) {
      const run = turns.filter((t) => t.purpose === 'work' && store.runs.getRun(t.request.runId)?.subtaskId === node(key)().id)[0]!;
      expect(store.launches.get(run.request.runId)?.requirementVersion).toBe(v2.version);
      // 验收依据只给测试和审阅看（调研的 d 不带这一段）
      if (key === 'b') expect(run.request.prompt).toContain(`验收依据（用户的原话，v${v2.version}）：`);
      if (key === 'b') expect(run.request.prompt).toContain('只统计华东区');
    }
  });
});

// 决定 86（监督线程 2026-12-14 定，全部在评估开关后面）：更正以后，按旧要求验收通过的步骤标「要求已变化，待复核」，协调助手逐步给结论
describe('决定 86 更正后已通过的步骤怎么复核（评估开关开着）', { timeout: 60_000 }, () => {
  const chain = (...keys: string[]): Node[] => keys.map((key, i) => ({ key, role: 'researcher', dependsOn: i === 0 ? [] : [keys[i - 1]!] }));
  /** 和别的步骤无关、一直跑着的一步：让任务在复核期间不结束；用例最后调 z.finish()。 */
  const Z: Node = { key: 'z', role: 'researcher', dependsOn: [] };
  /** 步骤 a 的成员登记了一句改要求（v2），这些步骤都按 v2 通过以后（z 还在跑），你把那句更正成「只是问问」（v3）：这些步骤都待复核。 */
  async function correctedAfterPass(nodes: Node[] = [A, B], checks: Record<string, CheckCommand> = {}) {
    onTurn = (t) => (t.purpose === 'work' && (t.node === 'z' || (t.node === 'a' && !turnOf('a', 'work', 1))) ? 'hold' : undefined);
    const plan = await runPlan([...nodes, Z], checks);
    const z = await until(() => turnOf('z', 'work'), Boolean, 'z 开工');
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const m = say(plan.taskId, plan.memberOf('a'), '只统计华东区');
    await until(() => mention(m.id).status, (st) => st === 'delivered', '送达');
    gateway.call(a.caller, 'record_requirement_change', {});
    a.finish();
    await until(() => nodes.map((n) => plan.node(n.key)().status), (all) => all.every((st) => st === 'succeeded'), '都按 v2 通过');
    mentions.judge(m.id, 'question');
    onTurn = () => {};
    return { ...plan, m, z, current: store.requirements.current(plan.taskId)!.version };
  }
  const id = (node: () => SubtaskRecord) => node().id;
  const doneWake = (wakeId: number) => store.coordinator.setWake(wakeId, 'done').record;
  const openCards = () => store.userActions.openOfSession(main.sessionId);
  /** 你在主对话里回了卡片：卡片记成回了，返回那一轮协调助手的唤醒（带这条消息）。 */
  const answerCard = (text: string) => {
    const card = openCards()[0]!;
    const message = store.messages.append(main.sessionId, 'user', text).record;
    store.userActions.close(card.id, card.version, 'answered', text, message.id);
    const wake = store.coordinator.addWake({ sessionId: main.sessionId, trigger: 'user_message', dedupeKey: `msg:${message.id}`, summary: text })!.record;
    store.coordinator.setWakeMessage(wake.id, message.id);
    return doneWake(wake.id);
  };

  it('更正后两步待复核：回执说清楚，唤醒协调助手一次（摘要列出步骤编号和三种结论），任务不算完成；仍有效的理由原样进时间线、记在两列上，同一步不能再判', async () => {
    await setup();
    const { taskId, node, current, z } = await correctedAfterPass();
    expect(markedKeys(taskId)).toEqual(['a', 'b']);
    expect(hostLines(taskId).at(-1)).toContain('协调助手会判要不要按现在的要求重新核对；判完之前任务不算完成。');
    const wakes = reviewWakes(taskId);
    expect(wakes.map((w) => w.key)).toEqual([`requirement-review:${taskId}:v${current}`]);
    expect(wakes[0]!.summary).toContain(`步骤编号 ${id(node('a'))}`);
    expect(wakes[0]!.summary).toMatch(/still_valid.+reverify.+unsure/s);
    expect(notesOf(taskId, 'marked').map((n) => [n.subtaskId, n.by, n.version])).toEqual([
      [id(node('a')), 'host', current],
      [id(node('b')), 'host', current],
    ]);
    expect(store.events.since(0, 10_000).filter((e) => e.type === 'requirement.reviewed')).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 200));
    expect(store.tasks.getTask(taskId)?.status).toBe('running');
    // 桌面：步骤上写待复核、能点「重新核对」；关键节点里有标记
    const view = new TaskService({ store, supervisor, dataRoot: join(root, 'data'), publish: () => {} } as ConstructorParameters<typeof TaskService>[0]);
    const reviewIn = () => Object.fromEntries(view.getTask(taskId).plan!.nodes.map((n) => [n.node.key, n.requirementReview]));
    expect(reviewIn()).toMatchObject({ a: { marked: true, canRecheck: true }, b: { marked: true, canRecheck: true }, z: undefined });
    expect(reviewIn().a?.text).toContain(`→ v${current}），待复核`);

    const why = '撤掉的只是「只统计华东区」，步骤 a 本来就按全国统计，结果不受影响';
    expect(judgeStep(id(node('a')), 'still_valid', why).next).toContain('仍有效');
    expect(notesOf(taskId, 'still_valid')).toEqual([expect.objectContaining({ subtaskId: id(node('a')), by: 'coordinator', version: current, reason: why })]);
    expect(store.tasks.requirementCheck(id(node('a')))).toEqual({ version: current, verdict: 'still_valid' });
    expect(markedKeys(taskId)).toEqual(['b']);
    expect(reviewIn().a).toEqual({ marked: false, canRecheck: true, text: `要求改过，协调助手判旧验收在 v${current} 下仍有效` });
    const keyed = view.getTask(taskId).keyNodes!.filter((k) => k.nodeKey === 'a' && k.text.includes('要求'));
    expect(keyed.map((k) => [k.text, k.who.name, k.why])).toEqual([
      ['第 1 步：要求已变化，待复核（要求 v' + current + '）', 'PalDock', expect.stringContaining('待复核')],
      ['第 1 步：判旧验收仍有效（要求 v' + current + '）', expect.any(String), why],
    ]);
    expect(() => judgeStep(id(node('a')), 'reverify', '再看看')).toThrow(/没有待复核的标记/);
    // 不是协调助手主对话里的 Run 不能判
    expect(() => review.judge(proposerRunId, { ref: id(node('b')), verdict: 'still_valid', reason: 'x' })).toThrow(/只有协调助手/);
    judgeStep(id(node('b')), 'still_valid', '同上');
    z.finish();
    await until(() => store.tasks.getTask(taskId)?.status, (st) => st === 'succeeded', '任务完成');
    expect([turnOf('a', 'work', 1), turnOf('b', 'work', 1), turnOf('a', 'review')]).toEqual([undefined, undefined, undefined]);
  });

  it('要重新核对：先跑检查命令，再由审阅助手重审同一次交付（不重做）；通过后记「重新核对通过」；你在桌面上也能推翻「仍有效」再核对', async () => {
    await setup();
    const pass: CheckCommand = { executable: process.execPath, args: ['-e', 'process.exit(0)'] };
    const { taskId, node, current, z } = await correctedAfterPass([A, B], { a: pass });
    expect(judgeStep(id(node('a')), 'reverify', '华东区那句撤了，口径可能变了').next).toContain('开始按');
    await until(() => turnOf('a', 'review'), Boolean, 'a 重审');
    await until(() => notesOf(taskId, 'reverified').length, (n) => n === 1, 'a 重新核对通过');
    expect(node('a')().status).toBe('succeeded');
    expect(turnOf('a', 'work', 1)).toBeUndefined();
    expect(store.tasks.requirementCheck(id(node('a')))).toEqual({ version: current, verdict: 'reverify' });
    expect(notesOf(taskId).filter((n) => n.subtaskId === id(node('a'))).map((n) => [n.step, n.by])).toEqual([
      ['marked', 'host'],
      ['reverify', 'coordinator'],
      ['reverified', 'host'],
    ]);
    // b 判仍有效，你又点了「重新核对」：不受自动上限，记成你点的
    judgeStep(id(node('b')), 'still_valid', '只是汇总');
    expect(review.canRecheck(node('b')())).toBe(true);
    expect(review.canRecheck(node('a')())).toBe(false);
    await review.recheck(id(node('b')), node('b')().version);
    await until(() => notesOf(taskId, 'reverified').length, (n) => n === 2, 'b 重新核对通过');
    expect(notesOf(taskId, 'reverify').at(-1)).toMatchObject({ subtaskId: id(node('b')), by: 'user' });
    z.finish();
    await until(() => store.tasks.getTask(taskId)?.status, (st) => st === 'succeeded', '任务完成');
  });

  it('重新核对没过（审阅退回）：不回滚、不自动返工，交给你；下游照常；你看过点通过记成你通过的', async () => {
    await setup();
    const { taskId, node } = await correctedAfterPass();
    reviewDecision = () => 'rework';
    judgeStep(id(node('a')), 'reverify', '要按现在的要求再看');
    await until(() => node('a')().gateStage, (g) => g === 'human', 'a 交给你');
    expect(node('a')()).toMatchObject({ status: 'review', statusReason: expect.stringContaining('按现在的要求重新核对') });
    expect(notesOf(taskId, 'failed')[0]?.reason).toContain('不回滚、不自动返工，交给你决定；下游照常继续');
    expect(turnOf('a', 'work', 1)).toBeUndefined();
    expect(node('b')().status).toBe('succeeded');
    expect(store.tasks.getTask(taskId)?.status).toBe('running');
  });

  it('重新核对时检查命令没过：不起审阅，直接交给你', async () => {
    await setup();
    // 工作目录里有 FAIL 文件时检查失败：第一次交付时没有，更正以后在这一步干活的目录里放一个
    const check: CheckCommand = { executable: process.execPath, args: ['-e', "process.exit(require('fs').existsSync('FAIL') ? 1 : 0)"] };
    const { taskId, node } = await correctedAfterPass([A, B], { a: check });
    writeFileSync(join(turnOf('a', 'work')!.request.cwd, 'FAIL'), '');
    judgeStep(id(node('a')), 'reverify', '再跑一遍检查');
    await until(() => node('a')().gateStage, (g) => g === 'human', 'a 交给你');
    expect(notesOf(taskId, 'failed')[0]?.reason).toContain('检查命令没通过');
    expect(turnOf('a', 'review')).toBeUndefined();
  });

  it('拿不准：交给你（节点决定卡片），原因带两个版本号；这一轮结束还没给结论的也交给你，不再唤醒', async () => {
    await setup();
    const { taskId, node, current } = await correctedAfterPass();
    const used = review.marks(taskId)[0]!.used;
    judgeStep(id(node('a')), 'unsure', '看不出口径变没变');
    expect(node('a')()).toMatchObject({ status: 'review', gateStage: 'human' });
    expect(notesOf(taskId, 'to_user')[0]?.reason).toContain(`要求改过（v${used} → v${current}），协调助手拿不准旧验收还算不算数：看不出口径变没变`);
    expect(store.tasks.requirementCheck(id(node('a'))).verdict).toBe('unsure');
    // b 没给结论，这一轮就结束了
    review.roundEnded(doneWake(reviewWakes(taskId)[0]!.id));
    expect(node('b')()).toMatchObject({ status: 'review', gateStage: 'human' });
    expect(notesOf(taskId, 'to_user').at(-1)?.reason).toContain('协调助手这一轮没对这一步给结论');
    expect(reviewWakes(taskId)).toHaveLength(1);
    expect(markedKeys(taskId)).toEqual([]);
  });

  it('一次更正超过 3 步要核对：前 3 步自动核对，其余合成一张卡片（后来的并进去、旧的作废）；你回了以后的结论记成你定的；没说到的再问一次，问过两次交给你', async () => {
    await setup();
    const nodes = chain('a', 'b', 'c', 'd', 'e');
    const { taskId, node } = await correctedAfterPass(nodes);
    expect(markedKeys(taskId)).toEqual(['a', 'b', 'c', 'd', 'e']);
    for (const key of ['a', 'b', 'c']) judgeStep(id(node(key)), 'reverify', `核对 ${key}`);
    expect(judgeStep(id(node('d')), 'reverify', 'd 的口径可能变了').next).toContain('并进了给用户的卡片');
    expect(openCards()).toHaveLength(1);
    judgeStep(id(node('e')), 'reverify', 'e 也要看');
    const [card] = openCards();
    expect(openCards()).toHaveLength(1);
    expect(card).toMatchObject({ source: 'coordinator', steps: ['「步骤 d」：d 的口径可能变了', '「步骤 e」：e 也要看'] });
    expect(turnOf('d', 'review')).toBeUndefined();
    await until(() => notesOf(taskId, 'reverified').length, (n) => n === 3, '前 3 步核对通过');
    expect(markedKeys(taskId)).toEqual(['d', 'e']);
    // 上游在重新核对时下游的重审照常算，不回到待做重做
    expect(nodes.map((n) => turnOf(n.key, 'work', 1))).toEqual(nodes.map(() => undefined));

    // 你回了，只说到 d：协调助手交的 d 的结论记成你定的；e 这一轮结束还没判，再问一次
    const first = answerCard('d 算数');
    judgeStep(id(node('d')), 'still_valid', '用户说 d 算数');
    expect(notesOf(taskId, 'still_valid').at(-1)).toMatchObject({ subtaskId: id(node('d')), by: 'user', reason: '你在卡片上回：「d 算数」。用户说 d 算数' });
    review.roundEnded(first);
    expect(openCards()).toEqual([expect.objectContaining({ steps: ['「步骤 e」：上次回复里没说到这一步'] })]);
    expect(node('e')().status).toBe('succeeded');
    // 第二次还没说到：交给你
    review.roundEnded(answerCard('先这样'));
    expect(node('e')()).toMatchObject({ status: 'review', gateStage: 'human' });
    expect(openCards()).toEqual([]);
    expect(markedKeys(taskId)).toEqual([]);
  });

  // 监督线程审 fe0232b 第 1 条：上游只有「此刻正在复核」才不让下游的结论作废
  it('上游交给你后你放弃了：下游重新核对审过也不算通过（上游已经失败）', async () => {
    await setup();
    const { taskId, node } = await correctedAfterPass();
    judgeStep(id(node('a')), 'unsure', '拿不准');
    const view = new TaskService({ store, supervisor, dataRoot: join(root, 'data'), publish: publishAll } as ConstructorParameters<typeof TaskService>[0]);
    view.recover(id(node('a')), node('a')().version, 'abandon');
    expect(node('a')().status).toBe('failed');
    expect(gate.reverifying(id(node('a')))).toBe(false);
    judgeStep(id(node('b')), 'reverify', '再看看');
    await until(() => turnOf('b', 'review'), Boolean, 'b 重审');
    await until(() => node('b')().status, (st) => st !== 'review', 'b 审完');
    expect(node('b')().status).not.toBe('succeeded');
    expect(notesOf(taskId, 'reverified')).toEqual([]);
  });

  it('上游重新核对通过后又被改要求回到待做：下游这时审过的结论照旧作废（6c6b618 那条不被绕过）', async () => {
    await setup();
    const { taskId, node, memberOf } = await correctedAfterPass();
    judgeStep(id(node('a')), 'reverify', '先核对 a');
    await until(() => notesOf(taskId, 'reverified').length, (n) => n === 1, 'a 重新核对通过');
    expect(gate.reverifying(id(node('a')))).toBe(false);
    // b 的重审先停着；a 被登记一条改要求、回到待做，新一轮停着
    onTurn = (t) => {
      if (t.node === 'b' && t.purpose === 'review') return 'hold';
      if (t.node === 'a' && t.purpose === 'reply') gateway.call(t.caller, 'record_requirement_change', {});
      if (t.node === 'a' && t.purpose === 'work') return 'hold';
      return undefined;
    };
    judgeStep(id(node('b')), 'reverify', '再看看 b');
    const review = await until(() => turnOf('b', 'review'), Boolean, 'b 重审开始');
    const m = say(taskId, memberOf('a'), '另外按周也出一份');
    await until(() => mention(m.id).judgement, (j) => j === 'change', '登记了改要求');
    await until(() => node('a')().status, (st) => st !== 'succeeded', 'a 回到待做');
    gateway.call(review.caller, 'submit_review', { decision: 'accept', requirementMet: true, reason: '看过了' });
    review.finish();
    await new Promise((r) => setTimeout(r, 300));
    expect(node('b')().status).not.toBe('succeeded');
    expect(notesOf(taskId, 'reverified').map((n) => n.subtaskId)).toEqual([id(node('a'))]);
  });

  // 监督线程审 fe0232b 第 2 条
  it('重新核对时检查命令没能跑起来（抛错）：交给你，不停在审阅中', async () => {
    await setup();
    const { taskId, node } = await correctedAfterPass();
    recheckHook = async () => {
      throw new Error('worktree add failed');
    };
    judgeStep(id(node('a')), 'reverify', '再跑一遍');
    await until(() => node('a')().gateStage, (g) => g === 'human', 'a 交给你');
    expect(notesOf(taskId, 'failed')[0]?.reason).toContain('检查没能跑起来：worktree add failed');
    expect(turnOf('a', 'review')).toBeUndefined();
  });

  // 监督线程审 fe0232b 第 3 条
  it('超出上限的卡片你选了不做：之后协调助手交的结论按它自己的记，照样受 3 步上限', async () => {
    await setup();
    const { taskId, node } = await correctedAfterPass(chain('a', 'b', 'c', 'd'));
    for (const key of ['a', 'b', 'c']) judgeStep(id(node(key)), 'reverify', `核对 ${key}`);
    judgeStep(id(node('d')), 'reverify', 'd 也要看');
    const card = openCards()[0]!;
    store.userActions.close(card.id, card.version, 'declined', '先不管', null);
    expect(judgeStep(id(node('d')), 'reverify', '还是要看').next).toContain('并进了给用户的卡片');
    expect(notesOf(taskId, 'over_cap').at(-1)).toMatchObject({ subtaskId: id(node('d')), by: 'coordinator', reason: '还是要看' });
    expect(turnOf('d', 'review')).toBeUndefined();
    judgeStep(id(node('d')), 'still_valid', '算了');
    expect(notesOf(taskId, 'still_valid').at(-1)).toMatchObject({ by: 'coordinator', reason: '算了' });
  });

  it('任务已经结束才更正：只标记、写回执，不唤醒、不复核，任务状态不变', async () => {
    await setup();
    onTurn = (t) => (t.node === 'a' && t.purpose === 'work' ? 'hold' : undefined);
    const { taskId, node, memberOf } = await runPlan([A, B]);
    const a = await until(() => turnOf('a', 'work'), Boolean, 'a 开工');
    const m = say(taskId, memberOf('a'), '只统计华东区');
    await until(() => mention(m.id).status, (st) => st === 'delivered', '送达');
    gateway.call(a.caller, 'record_requirement_change', {});
    a.finish();
    await until(() => store.tasks.getTask(taskId)?.status, (st) => st === 'succeeded', '任务完成');
    mentions.judge(m.id, 'question');
    expect(markedKeys(taskId)).toEqual(['a', 'b']);
    expect(hostLines(taskId).at(-1)).toContain('任务已经结束，不复核');
    expect(reviewWakes(taskId)).toEqual([]);
    expect(notesOf(taskId, 'marked')).toHaveLength(2);
    expect(store.tasks.getTask(taskId)?.status).toBe('succeeded');
    expect(node('a')().status).toBe('succeeded');
  });

  it('重启：待复核的标记和唤醒还在，任务仍不算完成；重新核对的审阅中途重启，重审同一次交付后记「重新核对通过」', async () => {
    await setup();
    const { taskId, node } = await correctedAfterPass();
    await restart();
    expect(markedKeys(taskId)).toEqual(['a', 'b']);
    expect(reviewWakes(taskId)).toHaveLength(1);
    expect(store.tasks.getTask(taskId)?.status).toBe('running');
    onTurn = (t) => (t.node === 'a' && t.purpose === 'review' && !turnOf('a', 'review', 1) ? 'hold' : undefined);
    judgeStep(id(node('a')), 'reverify', '再看看');
    await until(() => turnOf('a', 'review'), Boolean, 'a 重审开始');
    await restart();
    await until(() => turnOf('a', 'review', 1), Boolean, 'a 重启后重审');
    await until(() => notesOf(taskId, 'reverified').length, (n) => n === 1, 'a 重新核对通过');
    expect(turnOf('a', 'work', 1)).toBeUndefined();
    expect(markedKeys(taskId)).toEqual(['b']);
  });
});

describe('决定 86 评估开关关着', { timeout: 30_000 }, () => {
  it('协调助手没有 review_requirement_change，判不了；没有标记；新加的两列一直是空的', async () => {
    await setup(false);
    expect(mcpToolsFor('coordinator', false).map((t) => t.name)).not.toContain('review_requirement_change');
    expect(mcpToolsFor('coordinator', true).map((t) => t.name)).toContain('review_requirement_change');
    const { taskId, node } = await runPlan([A, B]);
    await until(() => store.tasks.getTask(taskId)?.status, (st) => st === 'succeeded', '任务完成');
    expect(review.marks(taskId)).toEqual([]);
    expect(review.notes(taskId)).toEqual([]);
    expect(review.canRecheck(node('a')())).toBe(false);
    const view = new TaskService({ store, supervisor, dataRoot: join(root, 'data'), publish: () => {} } as ConstructorParameters<typeof TaskService>[0]);
    expect(view.getTask(taskId).plan!.nodes.every((n) => n.requirementReview === undefined)).toBe(true);
    expect(() => judgeStep(node('a')().id, 'still_valid', 'x')).toThrow(/没有这个工具/);
    await expect(review.recheck(node('a')().id, node('a')().version)).rejects.toThrow(/还没开放/);
    const columns = store.db.all<{ v: number | null; verdict: string | null }>(`SELECT requirement_checked_version AS v, requirement_check_verdict AS verdict FROM subtasks`);
    expect(columns.length).toBeGreaterThan(0);
    expect(columns.every((c) => c.v === null && c.verdict === null)).toBe(true);
  });
});
