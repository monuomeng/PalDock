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
import { DeliveryService, IntegrationService, McpGateway, MentionService, PlanService, ReviewGate, RunSupervisor, setCoordinatorEval, TaskGraphScheduler, TaskService, type McpCaller } from '@paldock/application';
import { mcpToolsFor } from '@paldock/contracts';
import type { EphemeralEvent, PersistentEvent, RunRecord, RunStartRequest, RuntimeAdapter, RuntimeEvent, SubtaskRecord } from '@paldock/contracts';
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

/** 每一轮怎么做：返回 'hold' 就一直跑着，等用例调 finish；返回文件就先写进这一轮的工作目录再结束；否则按达成交接后结束。 */
let onTurn: (turn: Turn) => 'hold' | Record<string, string> | void = () => {};
const turns: Turn[] = [];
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
      if (run.purpose === 'review') {
        gateway.call(caller, 'submit_review', { decision: 'accept', requirementMet: true, reason: '看过了' });
        return turn.finish();
      }
      let what: ReturnType<typeof onTurn>;
      try {
        what = onTurn(turn);
      } catch (error) {
        turnError ??= error;
        return turn.fail();
      }
      if (what === 'hold') return;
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
let proposerRunId: string;
let integration: IntegrationService | undefined;
let delivery: DeliveryService | undefined;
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
  store = await openStore(data);
  let scheduler: TaskGraphScheduler;
  const publish = (batch: PersistentEvent[]) => {
    if (closing) return;
    scheduler.onEvents(batch);
    gate.onEvents(batch);
    mentions.onEvents(batch);
    delivery?.onEvents(batch);
  };
  const log = () => {};
  gateway = new McpGateway({ store, publish, plans: () => plans, mentions: () => mentions });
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
  mentions = new MentionService({ store, supervisor, publish, poke: () => {}, log, requirementDiffs: (taskId) => diffs(taskId) });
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
  gate = new ReviewGate({ store, supervisor, publish, log, integration });
  plans = new PlanService({ store, scheduler, integration, supervisor, publish });
  const workspaceId = store.tasks.ensureWorkspace('repo', repo).id;
  store.coordinator.createMainSession(workspaceId, '默认会话');
  const coord = store.tasks.createTask({ workspaceId, title: 'c', goal: 'g', role: 'coordinator', checkCommand: null, checkConfirmed: false, idempotencyKey: 'c' }).record;
  proposerRunId = store.runs.createRun({ subtaskId: coord.subtask.id, sessionId: coord.session.id, runtime: 'claude' }).record.id;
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

async function runPlan(nodes: Node[]) {
  const workspaceId = store.tasks.listWorkspaces()[0]!.id;
  store.projectSettings.setRole(workspaceId, 'tester', store.projectSettings.role(workspaceId, 'tester').version, { isolation: 'readonly' });
  const goal = '统计上个月的订单';
  const { plan } = await plans.propose(proposerRunId, {
    title: '订单',
    goal,
    nodes: nodes.map((n) => ({ key: n.key, role: n.role, title: `步骤 ${n.key}`, goal: `${goal}（${n.key}）`, paths: [], dependsOn: n.dependsOn })),
  });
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
    expect(hostLines(taskId).some((x) => x.includes(`要求回到 v${v1.version} 的内容`))).toBe(true);
    a.finish();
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
