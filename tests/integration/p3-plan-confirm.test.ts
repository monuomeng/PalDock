/**
 * P3-08 验收（离线）：确认前改执行器、检查命令、删节点；运行中确认新一版（没变的沿用、改了的重新执行、删掉的取消）；
 * 按角色跳过审阅与自动处理记录单。执行器是两个模拟（codex、claude），由测试决定每次 Run 何时结束；审阅 Run 自动交「通过」。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IntegrationService, McpGateway, PlanConfirmIntent, PlanService, preflightReply, ReviewGate, RunSupervisor, TaskGraphScheduler, TaskService, type AnswerVerdict } from '@paldock/application';
import { CodedError, type PersistentEvent, type RunStartRequest, type RuntimeAdapter, type RuntimeEvent, type ConversationRecord, type SubtaskRecord } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { answerOrder } from '../../packages/application/src/answer-order.js';
import { expectSendableEvents } from './sendable-events.js';
import { reportGoalMet } from './fake-handoff.js';
import { userRound } from './user-round.js';

interface FakeRun {
  runtime: string;
  request: RunStartRequest;
  title: string;
  ended: boolean;
  succeed(files?: Record<string, string>): void;
}

const runs: FakeRun[] = [];

class FakeRuntime implements RuntimeAdapter {
  constructor(
    readonly name: string,
    private readonly approve: (token: string) => void,
  ) {}

  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }

  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const review = /请审阅子任务「(.+?)」/.exec(request.prompt)?.[1];
    const title = review ? `审阅:${review}` : (/你负责的子任务：(.+)/.exec(request.prompt)?.[1] ?? '?');
    let started!: () => void;
    const ready = new Promise<void>((r) => (started = r));
    const run: FakeRun = {
      runtime: this.name,
      request,
      title,
      ended: false,
      succeed: (files = {}) => {
        if (run.ended) return;
        run.ended = true;
        for (const [path, content] of Object.entries(files)) writeFileSync(join(request.cwd, path), content);
        reportGoalMet(gateway, request);
        void ready.then(() => onEvent({ type: 'completed', finalMessage: `${title} 完成` }));
      },
    };
    runs.push(run);
    setImmediate(() => {
      onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
      onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
      started();
      if (review) {
        this.approve(request.mcpServer!.env.PALDOCK_MCP_TOKEN!);
        run.succeed();
      }
    });
    return {
      cancel: async () => {
        if (run.ended) return;
        run.ended = true;
        void ready.then(() => onEvent({ type: 'interrupted' }));
      },
      respondApproval: () => {},
      dispose: async () => {},
    };
  }

  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' }).trim();

let root: string;
let store: Store;
let supervisor: RunSupervisor;
let plans: PlanService;
let tasks: TaskService;
let gateway: McpGateway;
let workspaceId: string;
let proposerRunId: string;
const logs: string[] = [];

async function setup() {
  root = mkdtempSync(join(tmpdir(), 'paldock-p3-plan-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  mkdirSync(join(root, 'data'));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');

  store = await openStore(':memory:');
  let scheduler!: TaskGraphScheduler;
  let gate!: ReviewGate;
  const publish = (batch: PersistentEvent[]) => {
    scheduler.onEvents(batch);
    gate.onEvents(batch);
  };
  const log = (message: string) => logs.push(message);
  gateway = new McpGateway({ store, publish, plans: () => plans });
  const approve = (token: string) => void gateway.call(gateway.authenticate(token)!, 'submit_review', { decision: 'accept', requirementMet: true, reason: '看过了' });
  supervisor = new RunSupervisor({
    store,
    runtimes: { codex: new FakeRuntime('codex', approve), claude: new FakeRuntime('claude', approve) },
    mcp: { gateway, server: (token) => ({ name: 'paldock', command: 'node', args: [], env: { PALDOCK_MCP_TOKEN: token } }) },
    dataRoot: join(root, 'data'),
    publish,
    publishEphemeral: () => {},
    log,
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  // 没有集成分支的任务（这里的计划确认时不建）由它直接记成功
  gate = new ReviewGate({ store, supervisor, publish, log, integration: new IntegrationService({ store, supervisor, dataRoot: join(root, 'data'), publish, log }) });
  plans = new PlanService({ store, scheduler, supervisor, publish });
  tasks = new TaskService({ store, supervisor, scheduler, dataRoot: join(root, 'data'), publish });
  workspaceId = store.tasks.ensureWorkspace('repo', repo).id;
  const coord = store.tasks.createTask({ workspaceId, title: 'c', goal: 'g', role: 'coordinator', checkCommand: null, checkConfirmed: false, idempotencyKey: 'c' }).record;
  proposerRunId = store.runs.createRun({ subtaskId: coord.subtask.id, sessionId: coord.session.id, runtime: 'claude' }).record.id;
  userRound(store, proposerRunId);
}

afterEach(async () => {
  await supervisor?.stop();
  expect(logs.filter((l) => / failed/.test(l) && !/finished: failed/.test(l))).toEqual([]);
  expectSendableEvents(store);
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  logs.length = 0;
  runs.length = 0;
});

type NodeArg = { key: string; role?: string; goal?: string; dependsOn?: string[]; paths?: string[]; check?: { executable: string; args: string[] } };
const nodesOf = (list: NodeArg[]) => list.map((n) => ({ role: 'developer', title: n.key, goal: n.goal ?? `做 ${n.key}`, paths: n.paths ?? [], dependsOn: n.dependsOn ?? [], ...n }));
const propose = async (list: NodeArg[], taskId?: string) =>
  (await plans.propose(proposerRunId, { title: '记住我', goal: '加记住我', nodes: nodesOf(list), ...(taskId ? { taskId } : {}) })).plan;
const version = (planId: string) => store.plans.getPlan(planId)!.version;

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
const PASS = { executable: process.execPath, args: ['-e', 'process.exit(0)'] };

describe('P3 计划确认与自动处理记录', () => {
  it('确认前改执行器、检查命令、删节点；详情里显示实际执行器；确认后按改过的执行', async () => {
    await setup();
    const plan = await propose([{ key: 'a' }, { key: 'b' }, { key: 'c', dependsOn: ['a'] }]);
    let detail = tasks.getTask(plan.taskId).plan!;
    expect(detail.actions).toEqual({ confirm: true, reject: true, edit: true });
    // 开发助手默认用 claude（出厂设置）
    expect(detail.nodes.map((n) => [n.node.key, n.executor])).toEqual([
      ['a', 'claude'],
      ['b', 'claude'],
      ['c', 'claude'],
    ]);
    plans.editNode(plan.id, version(plan.id), { kind: 'executor', nodeKey: 'a', executor: 'codex' });
    plans.editNode(plan.id, version(plan.id), { kind: 'check', nodeKey: 'a', check: PASS });
    expect(() => plans.editNode(plan.id, version(plan.id), { kind: 'remove', nodeKey: 'a' })).toThrow(/c 依赖它/);
    plans.editNode(plan.id, version(plan.id), { kind: 'remove', nodeKey: 'b' });
    expect(() => plans.editNode(plan.id, 0, { kind: 'executor', nodeKey: 'a', executor: null })).toThrow(/已被修改/);
    detail = tasks.getTask(plan.taskId).plan!;
    expect(detail.nodes.map((n) => [n.node.key, n.executor, n.node.checkCommand])).toEqual([
      ['a', 'codex', PASS],
      ['c', 'claude', null],
    ]);

    await plans.confirm(plan.id, version(plan.id), '先做 a');
    expect(store.plans.getPlan(plan.id)).toMatchObject({ status: 'confirmed', decisionNote: '先做 a' });
    const a = await started('a');
    expect(a.runtime).toBe('codex');
    expect(() => plans.editNode(plan.id, version(plan.id), { kind: 'executor', nodeKey: 'a', executor: null })).toThrow(/已确认/);
    a.succeed({ 'a.txt': 'a' });
    await until(() => node(plan.taskId, 'a').status, (s) => s === 'succeeded', 'a 通过');
    // 改过的检查命令随计划确认，真的跑了
    expect(store.runs.getResult(store.runs.latestRun(node(plan.taskId, 'a').id)!.id)!.checkStatus).toBe('passed');
    expect((await started('c')).runtime).toBe('claude');
    // 详情里每个节点能看到它的各次 Run（工作 + 审阅）
    const view = tasks.getTask(plan.taskId).plan!.nodes.find((n) => n.node.key === 'a')!;
    expect(view.runs.map((r) => [r.run.purpose, r.run.status])).toEqual([
      ['work', 'succeeded'],
      ['review', 'succeeded'],
    ]);
  });

  it('运行中确认新一版：没变的沿用结论，改了的中断并重新执行，删掉的取消，新增的按依赖开始', async () => {
    await setup();
    const first = await propose([{ key: 'a' }, { key: 'b', dependsOn: ['a'] }, { key: 'x' }]);
    await plans.confirm(first.id, version(first.id));
    const taskId = first.taskId;
    (await started('a')).succeed({ 'a.txt': 'a' });
    await until(() => node(taskId, 'a').status, (s) => s === 'succeeded', 'a 通过');
    const oldB = await started('b');
    await started('x');
    const before = { b: node(taskId, 'b').id, x: node(taskId, 'x').id, a: node(taskId, 'a').id };

    // 第 2 版：b 换了目标，x 删掉，新增 c 依赖 b
    const second = await propose([{ key: 'a' }, { key: 'b', dependsOn: ['a'], goal: '换个做法' }, { key: 'c', dependsOn: ['b'] }], taskId);
    const detail = tasks.getTask(taskId).plan!;
    expect(detail).toMatchObject({ plan: { revision: 2, status: 'proposed' }, confirmedRevision: 1, actions: { confirm: true } });
    await plans.confirm(second.id, version(second.id), '按新的来');

    // 旧 b 和 x 的 Run 被中断、子任务取消
    await until(() => [store.tasks.getSubtask(before.b)!.status, store.tasks.getSubtask(before.x)!.status], (s) => s.every((x) => x === 'cancelled'), '旧节点取消');
    expect(oldB.ended).toBe(true);
    // a 沿用：同一个子任务、结论还在
    expect(node(taskId, 'a')).toMatchObject({ id: before.a, status: 'succeeded', planId: second.id });
    // 新 b 按新目标开始，c 等它
    const newB = await started('b', 2);
    expect(newB.request.prompt).toContain('换个做法');
    // 被替换的节点在新的 worktree 和分支里从头做，不落进旧子任务的
    expect(newB.request.cwd).not.toBe(oldB.request.cwd);
    expect(node(taskId, 'b').branch).toMatch(/-b-r2$/);
    expect(node(taskId, 'b').id).not.toBe(before.b);
    expect(node(taskId, 'c').status).toBe('waiting_dependency');
    expect(store.tasks.listSubtasks(taskId).map((s) => s.nodeKey).sort()).toEqual(['a', 'b', 'c']);
    newB.succeed({ 'b.txt': 'b' });
    (await started('c')).succeed({ 'c.txt': 'c' });
    await until(() => store.tasks.getTask(taskId)!.status, (s) => s === 'succeeded', '任务成功');
  });

  it('按角色跳过审阅：交付在范围内、检查通过就直接通过并记一条；审阅助手放行也记一条', async () => {
    await setup();
    const ws = store.tasks.getWorkspace(workspaceId)!;
    tasks.setAutoPolicy(ws.id, ws.version, { skipReviewRoles: ['docs'] });
    const plan = await propose([
      { key: 'doc', role: 'docs', paths: ['docs'] },
      { key: 'dev', role: 'developer' },
    ]);
    await plans.confirm(plan.id, version(plan.id));
    const doc = await started('doc');
    mkdirSync(join(doc.request.cwd, 'docs'), { recursive: true });
    doc.succeed({ 'docs/guide.md': '# 用法\n' });
    await until(() => node(plan.taskId, 'doc').status, (s) => s === 'succeeded', '文档通过');
    expect(runs.filter((r) => r.title === '审阅:doc')).toEqual([]);

    (await started('dev')).succeed({ 'dev.txt': 'x' });
    await until(() => node(plan.taskId, 'dev').status, (s) => s === 'succeeded', '开发通过');
    expect(runs.filter((r) => r.title === '审阅:dev')).toHaveLength(1);

    const decisions = store.autoDecisions.list(workspaceId, 10);
    expect(decisions.map((d) => [d.kind, d.subtaskId])).toEqual([
      ['review_passed', node(plan.taskId, 'dev').id],
      ['skip_review', node(plan.taskId, 'doc').id],
    ]);
    expect(decisions[1]!.reason).toContain('跳过「文档助手」的审阅');
    expect(decisions[0]!.reason).toBe('审阅助手通过：看过了');

    // 越界时不跳过：交给人
    const second = await propose([{ key: 'doc2', role: 'docs', paths: ['docs'] }]);
    await plans.confirm(second.id, version(second.id));
    (await started('doc2')).succeed({ 'outside.txt': 'x' });
    await until(() => node(second.taskId, 'doc2').gateStage, (s) => s === 'human', '交给人');
    expect(store.autoDecisions.list(workspaceId, 10)).toHaveLength(2);
  });

  it('按任务自动加助手（AU-22）：新项目只有协调和审阅；计划卡片列出会加上的；确认时加上并记来源任务；任务取消后留着', async () => {
    await setup();
    const enabled = () => store.projectSettings.roles(workspaceId).filter((r) => r.enabled).map((r) => r.role);
    expect(enabled()).toEqual(['reviewer']);
    expect(store.projectSettings.role(workspaceId, 'coordinator')).toMatchObject({ enabled: true, source: 'default' });
    const plan = await propose([{ key: 'a' }, { key: 'b', role: 'tester', dependsOn: ['a'] }, { key: 'c' }]);
    expect(tasks.getTask(plan.taskId).plan!.adds).toEqual([
      { role: 'developer', name: '开发助手', removedByYou: false },
      { role: 'tester', name: '测试助手', removedByYou: false },
    ]);
    // 提出时还没加
    expect(enabled()).toEqual(['reviewer']);
    await plans.confirm(plan.id, version(plan.id));
    expect(enabled()).toEqual(['developer', 'tester', 'reviewer']);
    expect(store.projectSettings.role(workspaceId, 'tester')).toMatchObject({ source: 'task', sourceTaskId: plan.taskId });
    expect(store.projectSettings.role(workspaceId, 'tester').sourceAt).not.toBeNull();
    expect(tasks.getTask(plan.taskId).plan!.adds).toEqual([]);
    await started('a');
    tasks.cancelTask(plan.taskId);
    expect(enabled()).toEqual(['developer', 'tester', 'reviewer']);
  });

  describe('简单计划自动确认（2026-11-26 已定）', () => {
    /** 换一个等待很短的 PlanService（setup 里的用默认 30 秒）。 */
    const quick = (delayMs: number, now?: () => number, integration?: IntegrationService) => {
      plans.stop();
      const scheduler = new TaskGraphScheduler({ store, supervisor, publish: () => {}, log: (m) => logs.push(m) });
      plans = new PlanService({ store, scheduler, supervisor, publish: (batch) => scheduler.onEvents(batch), log: (m) => logs.push(m), autoConfirmDelayMs: delayMs, ...(now ? { now } : {}), ...(integration ? { integration } : {}) });
      return plans;
    };
    const decisions = () => store.db.all<{ kind: string; plan_id: string }>(`SELECT kind, plan_id FROM auto_decisions WHERE kind LIKE 'plan_%' ORDER BY id`);
    afterEach(() => plans?.stop());

    it('新任务、1 个节点、不带检查命令：过一会儿自动确认并记一条；对话页的计划卡片里能看到', async () => {
      await setup();
      quick(50);
      const plan = await propose([{ key: 'a' }]);
      expect(plan.autoConfirmAt).not.toBeNull();
      const sessionId = store.runs.getRun(proposerRunId)!.sessionId!;
      expect(tasks.sessionPlans(sessionId).map((p) => [p.plan.id, p.plan.status, p.actions.confirm])).toEqual([[plan.id, 'proposed', true]]);
      await until(() => store.plans.getPlan(plan.id)!.status, (s) => s === 'confirmed', '自动确认');
      expect(store.plans.getPlan(plan.id)).toMatchObject({ decidedVia: null, autoConfirmAt: plan.autoConfirmAt });
      expect(decisions()).toEqual([{ kind: 'plan_auto_confirmed', plan_id: plan.id }]);
      await started('a');
      expect(tasks.sessionPlans(sessionId)[0]!.plan.status).toBe('confirmed');
    });

    it('你撤掉过的助手要加回来：计划写明、不自动确认，你点确认才加（AU-22）；第一次加的照常自动确认', async () => {
      await setup();
      quick(30);
      const setRole = (role: string, enabled: boolean) => store.projectSettings.setRole(workspaceId, role, store.projectSettings.role(workspaceId, role).version, { enabled });
      setRole('docs', true);
      setRole('docs', false);
      expect(store.projectSettings.role(workspaceId, 'docs')).toMatchObject({ enabled: false, source: 'manual' });
      const again = await propose([{ key: 'd', role: 'docs' }]);
      expect(again.autoConfirmAt).toBeNull();
      expect(tasks.getTask(again.taskId).plan!.adds).toEqual([{ role: 'docs', name: '文档助手', removedByYou: true }]);
      const first = await propose([{ key: 'a' }]);
      expect(first.autoConfirmAt).not.toBeNull();
      await until(() => store.plans.getPlan(first.id)!.status, (s) => s === 'confirmed', '第一次加开发助手，照常自动确认');
      expect(store.projectSettings.role(workspaceId, 'developer')).toMatchObject({ enabled: true, source: 'task', sourceTaskId: first.taskId });
      expect(store.plans.getPlan(again.id)!.status).toBe('proposed');
      await plans.confirm(again.id, version(again.id));
      expect(store.projectSettings.role(workspaceId, 'docs')).toMatchObject({ enabled: true, source: 'task', sourceTaskId: again.taskId });
    });

    it('两个节点、带检查命令、确认前加了检查命令、运行中提的新一版：都不自动确认', async () => {
      await setup();
      quick(30);
      const two = await propose([{ key: 'a' }, { key: 'b', dependsOn: ['a'] }]);
      const checked = await propose([{ key: 'c', check: PASS }]);
      const edited = await propose([{ key: 'e' }]);
      expect([two.autoConfirmAt, checked.autoConfirmAt]).toEqual([null, null]);
      expect(edited.autoConfirmAt).not.toBeNull();
      plans.editNode(edited.id, version(edited.id), { kind: 'check', nodeKey: 'e', check: PASS });
      expect(store.plans.getPlan(edited.id)!.autoConfirmAt).toBeNull();
      await new Promise((r) => setTimeout(r, 100));
      expect([two, checked, edited].map((p) => store.plans.getPlan(p.id)!.status)).toEqual(['proposed', 'proposed', 'proposed']);

      await plans.confirm(two.id, version(two.id));
      const revision = await propose([{ key: 'a' }], two.taskId);
      expect(revision.autoConfirmAt).toBeNull();
      expect(decisions()).toEqual([{ kind: 'plan_auto_withdrawn', plan_id: edited.id }]);
    });

    it('排定以后只换了执行器（还是简单计划）：取消排定、记一条，到点、重启后都不自动确认；你确认才开工', async () => {
      await setup();
      quick(100);
      const plan = await propose([{ key: 'a' }]);
      expect(plan.autoConfirmAt).not.toBeNull();
      plans.editNode(plan.id, version(plan.id), { kind: 'executor', nodeKey: 'a', executor: 'codex' });
      expect(store.plans.getPlan(plan.id)).toMatchObject({ status: 'proposed', autoConfirmAt: null });
      expect(decisions()).toEqual([{ kind: 'plan_auto_withdrawn', plan_id: plan.id }]);
      await new Promise((r) => setTimeout(r, 250));
      quick(0).start();
      await new Promise((r) => setTimeout(r, 100));
      expect(store.plans.getPlan(plan.id)!.status).toBe('proposed');
      await plans.confirm(plan.id, version(plan.id));
      expect(store.plans.getPlan(plan.id)!.status).toBe('confirmed');
      expect(decisions()).toHaveLength(1);
    });

    it('到点正在确认的那一会儿你改了计划：不确认，留着改过的这一版等你', async () => {
      await setup();
      let begun!: () => void;
      let release!: () => void;
      const confirming = new Promise<void>((r) => (begun = r));
      const held = new Promise<void>((r) => (release = r));
      const integration = { ensureBranch: () => (begun(), held) } as unknown as IntegrationService;
      quick(30, undefined, integration);
      const plan = await propose([{ key: 'a' }]);
      await confirming;
      plans.editNode(plan.id, version(plan.id), { kind: 'executor', nodeKey: 'a', executor: 'codex' });
      release();
      await new Promise((r) => setTimeout(r, 100));
      expect(store.plans.getPlan(plan.id)).toMatchObject({ status: 'proposed', autoConfirmAt: null });
      expect(store.plans.editedAt(plan.id)).not.toBeNull();
      expect(store.tasks.listSubtasks(plan.taskId)).toEqual([]);
      expect(decisions()).toEqual([{ kind: 'plan_auto_withdrawn', plan_id: plan.id }]);
    });

    it('没改成的（版本不对、没有这个节点、唯一的节点删不掉）：倒计时还在，到点照常自动确认', async () => {
      await setup();
      quick(300);
      const plan = await propose([{ key: 'a' }]);
      const v = version(plan.id);
      expect(() => plans.editNode(plan.id, v - 1, { kind: 'executor', nodeKey: 'a', executor: 'codex' })).toThrow(/已被修改/);
      expect(() => plans.editNode(plan.id, v, { kind: 'executor', nodeKey: 'x', executor: 'codex' })).toThrow();
      expect(() => plans.editNode(plan.id, v, { kind: 'remove', nodeKey: 'a' })).toThrow();
      expect(store.plans.getPlan(plan.id)).toMatchObject({ version: v, status: 'proposed', autoConfirmAt: plan.autoConfirmAt });
      await until(() => store.plans.getPlan(plan.id)!.status, (s) => s === 'confirmed', '照常自动确认');
      expect(decisions()).toEqual([{ kind: 'plan_auto_confirmed', plan_id: plan.id }]);
    });

    it('两步的计划删成一步：不会变成自动确认', async () => {
      await setup();
      quick(30);
      const plan = await propose([{ key: 'a' }, { key: 'b' }]);
      plans.editNode(plan.id, version(plan.id), { kind: 'remove', nodeKey: 'b' });
      await new Promise((r) => setTimeout(r, 100));
      expect(store.plans.getPlan(plan.id)).toMatchObject({ status: 'proposed', autoConfirmAt: null });
      expect(decisions()).toEqual([]);
    });

    describe('只认他本人在桌面上或单聊里说的话开的那一轮', () => {
      type Say = { source?: string; channel?: 'feishu' };
      const OWN: Say = {};
      const CLIENT: Say = { source: 'Outside' };
      /** 提计划那一轮换成由这几句话开的；这个对话接着单聊、群，或者都没接。 */
      const openedBy = (says: Say[], kind?: 'dm' | 'group') => {
        const sessionId = store.runs.getRun(proposerRunId)!.sessionId!;
        store.db.run(`DELETE FROM wakes WHERE run_id = ?`, proposerRunId);
        if (kind) store.channels.setMainSession(store.channels.upsertConversation({ provider: 'feishu', account: 'app', tenant: '', chatId: 'c1', threadKey: '', kind }, null, '会话').id, sessionId);
        for (const say of says) userRound(store, proposerRunId, say);
      };

      it.each<[string, Say[], ('dm' | 'group')?]>([
        ['桌面上说的', [OWN]],
        ['单聊里说的', [{ channel: 'feishu' }], 'dm'],
        ['桌面和单聊各说一句', [OWN, { channel: 'feishu' }], 'dm'],
      ])('%s：照常排', async (_who, says, kind) => {
        await setup();
        openedBy(says, kind);
        quick(60_000);
        expect((await propose([{ key: 'a' }])).autoConfirmAt).not.toBeNull();
      });

      it.each<[string, Say[], ('dm' | 'group')?]>([
        ['外部客户端说的', [CLIENT]],
        ['群里说的', [{ channel: 'feishu' }], 'group'],
        ['先是他的话，又并进外部客户端的', [OWN, CLIENT]],
        ['先是外部客户端的，又并进他的话', [CLIENT, OWN]],
        ['他在桌面上说的，又并进群里的', [OWN, { channel: 'feishu' }], 'group'],
        ['找不到是哪句话', []],
      ])('%s：不排，等他确认；重启、重新检查以后也不排', async (_who, says, kind) => {
        await setup();
        openedBy(says, kind);
        quick(0);
        const plan = await propose([{ key: 'a' }]);
        expect(plan.autoConfirmAt).toBeNull();
        quick(0).start();
        store.plans.setPreflight(plan.id, 'issues', []);
        await plans.resolvePreflight(plan.id, version(plan.id), 'recheck');
        expect(store.plans.preflight(plan.id)!.status).toBe('clear');
        await new Promise((r) => setTimeout(r, 100));
        expect(store.plans.getPlan(plan.id)).toMatchObject({ status: 'proposed', autoConfirmAt: null });
        expect(decisions()).toEqual([]);
        // 他点确认照常开工
        await plans.confirm(plan.id, version(plan.id));
        await started('a');
      });

      it('外部那一轮提过的任务：他确认过一版之前，他说话那一轮提的新一版也不排；确认过以后照常', async () => {
        await setup();
        openedBy([CLIENT]);
        quick(60_000);
        const first = await propose([{ key: 'a' }]);
        const sessionId = store.runs.getRun(proposerRunId)!.sessionId!;
        const own = store.runs.createRun({ subtaskId: store.runs.getRun(proposerRunId)!.subtaskId, sessionId, runtime: 'claude' }).record.id;
        userRound(store, own);
        const again = (await plans.propose(own, { title: '新一版', goal: 'g', taskId: first.taskId, nodes: [{ key: 'a', role: 'developer', title: 'a', goal: '写 a', paths: [], dependsOn: [] }] })).plan;
        expect(store.plans.getPlan(again.id)).toMatchObject({ status: 'proposed', autoConfirmAt: null });
        expect(store.plans.isUnconfirmedClientTask(first.taskId)).toBe(true);
        await plans.confirm(again.id, version(again.id));
        expect(store.plans.isUnconfirmedClientTask(first.taskId)).toBe(false);
        // 他另外说一句提的别的任务不受影响
        expect((await plans.propose(own, { title: '别的', goal: 'g', nodes: [{ key: 'b', role: 'developer', title: 'b', goal: '写 b', paths: [], dependsOn: [] }] })).plan.autoConfirmAt).not.toBeNull();
      });

      it('外部那一轮提的计划：他回「确认」「照常开工」都不开工，回一句说明；点卡片照常', async () => {
        await setup();
        openedBy([CLIENT]);
        quick(60_000);
        const plan = await propose([{ key: 'a' }]);
        const sessionId = store.runs.getRun(proposerRunId)!.sessionId!;
        const intent = new PlanConfirmIntent({ store, plans: () => plans, publish: () => {}, log: (m) => logs.push(m) });
        expect(intent.intercept(sessionId, '确认', null, 'desktop')).toMatchObject({ handled: true, note: expect.stringContaining('要点卡片确认') });
        store.plans.setPreflight(plan.id, 'issues', []);
        expect(intent.intercept(sessionId, '照常开工', null, 'desktop')).toMatchObject({ handled: true, note: expect.stringContaining('要点卡片确认') });
        await new Promise((r) => setTimeout(r, 50));
        expect(store.plans.getPlan(plan.id)!.status).toBe('proposed');
        expect(store.coordinator.recentMessages(sessionId, 5).filter((m) => m.body === '这份计划是助手看了外面来的资料以后提的，要在计划卡片上点确认。')).toHaveLength(2);
        expect(tasks.getTask(plan.taskId).plan!.fromHandOver).toBe(true);
        await plans.confirm(plan.id, version(plan.id), undefined, 'desktop', 'ignore');
        await started('a');
      });

      it('任务事件叫醒的那一轮：不排', async () => {
        await setup();
        openedBy([OWN]);
        const wake = store.coordinator.addWake({ sessionId: store.runs.getRun(proposerRunId)!.sessionId!, trigger: 'task_event', dedupeKey: 'evt:1:task:x', summary: '任务事件：做完了' })!.record;
        store.coordinator.setWake(wake.id, 'done', { runId: proposerRunId });
        quick(0);
        expect((await propose([{ key: 'a' }])).autoConfirmAt).toBeNull();
      });

      it('以前排好、还没到点的：到点、重启后都不确认，取消排定', async () => {
        await setup();
        quick(60_000);
        const plan = await propose([{ key: 'a' }]);
        expect(plan.autoConfirmAt).not.toBeNull();
        openedBy([CLIENT]);
        quick(60_000, () => Date.now() + 120_000).start();
        await until(() => store.plans.getPlan(plan.id)!.autoConfirmAt, (at) => at === null, '取消排定');
        expect(store.plans.getPlan(plan.id)!.status).toBe('proposed');
      });
    });

    it('升级前就改过、还排着的：到点不确认，取消排定', async () => {
      await setup();
      quick(60_000);
      const plan = await propose([{ key: 'a' }]);
      // 以前改计划不取消排定：直接改库里的，不经过 PlanService
      store.plans.editNode(plan.id, version(plan.id), { kind: 'executor', nodeKey: 'a', executor: 'codex' });
      expect(store.plans.getPlan(plan.id)!.autoConfirmAt).not.toBeNull();
      quick(60_000, () => Date.now() + 120_000).start();
      await until(() => store.plans.getPlan(plan.id)!.autoConfirmAt, (at) => at === null, '取消排定');
      expect(store.plans.getPlan(plan.id)!.status).toBe('proposed');
      expect(decisions()).toEqual([]);
    });

    it('不改任何文件的计划（只有调研节点）：不自动确认，卡片标出可以改成直接查；有一个会改文件的节点就照常（2026-12-04）', async () => {
      await setup();
      quick(30);
      const research = await propose([{ key: 'r', role: 'researcher' }]);
      expect(research.autoConfirmAt).toBeNull();
      expect(tasks.getTask(research.taskId).plan!.readOnlyPlan).toBe(true);
      const mixed = await propose([{ key: 'r', role: 'researcher' }, { key: 'a', dependsOn: ['r'] }]);
      expect(tasks.getTask(mixed.taskId).plan!.readOnlyPlan).toBe(false);
      await new Promise((r) => setTimeout(r, 100));
      expect(store.plans.getPlan(research.id)!.status).toBe('proposed');
      await plans.confirm(research.id, version(research.id));
      expect(tasks.getTask(research.taskId).plan!.readOnlyPlan).toBe(false);
    });

    it('2026-12-04 以前提的、还在等确认的计划里有审阅助手当执行者：提不出来了，老数据照常显示，确认时说清怎么办', async () => {
      await setup();
      await expect(propose([{ key: 'r', role: 'reviewer' }])).rejects.toThrow(/审阅由 PalDock 在交付后自动安排/);
      const draft = await propose([{ key: 'a' }]);
      // 老数据：直接写库，绕过提出时的校验
      const old = store.plans.propose({ workspaceId, title: '老计划', goal: '老计划', nodes: nodesOf([{ key: 'a' }, { key: 'r', role: 'reviewer', dependsOn: ['a'] }]), proposedByRunId: proposerRunId, taskId: draft.taskId }).record;
      expect(tasks.getTask(old.taskId).plan!.nodes.map((n) => n.node.role)).toEqual(['developer', 'reviewer']);
      await expect(plans.confirm(old.id, version(old.id))).rejects.toThrow('这份计划里有审阅助手当执行者的步骤，现在不支持，请让协调助手重新出一份');
      expect(store.plans.getPlan(old.id)!.status).toBe('proposed');
    });

    it('项目关掉「简单计划自动确认」后不自动确认', async () => {
      await setup();
      quick(30);
      const ws = store.tasks.getWorkspace(workspaceId)!;
      tasks.setAutoPolicy(ws.id, ws.version, { autoConfirmSimplePlans: false });
      expect(store.tasks.getWorkspace(workspaceId)!.autoPolicy).toEqual({ skipReviewRoles: [], autoConfirmSimplePlans: false });
      const plan = await propose([{ key: 'a' }]);
      expect(plan.autoConfirmAt).toBeNull();
      await new Promise((r) => setTimeout(r, 100));
      expect(store.plans.getPlan(plan.id)!.status).toBe('proposed');
    });

    it('撤回：计划留在待确认、记一条，之后不再自动确认；已确认的不能撤回', async () => {
      await setup();
      quick(200);
      const plan = await propose([{ key: 'a' }]);
      plans.withdrawAutoConfirm(plan.id, version(plan.id));
      expect(store.plans.getPlan(plan.id)).toMatchObject({ status: 'proposed', autoConfirmAt: null });
      await new Promise((r) => setTimeout(r, 300));
      expect(store.plans.getPlan(plan.id)!.status).toBe('proposed');
      expect(decisions()).toEqual([{ kind: 'plan_auto_withdrawn', plan_id: plan.id }]);
      expect(() => plans.withdrawAutoConfirm(plan.id, version(plan.id))).toThrow(/不能撤回/);

      // 手动确认仍然可以；确认后撤回被拒
      await plans.confirm(plan.id, version(plan.id));
      expect(() => plans.withdrawAutoConfirm(plan.id, version(plan.id))).toThrow(/不能撤回/);
    });

    it('重启后：排定了、还没到点的重新排上，过了点的马上确认', async () => {
      await setup();
      quick(60_000);
      const plan = await propose([{ key: 'a' }]);
      plans.stop();
      // 新的服务实例，时间已经过了排定的点
      quick(60_000, () => Date.now() + 120_000).start();
      await until(() => store.plans.getPlan(plan.id)!.status, (s) => s === 'confirmed', '重启后自动确认');
      expect(decisions()).toEqual([{ kind: 'plan_auto_confirmed', plan_id: plan.id }]);
    });
  });
});

describe('AU-00：开工预检', () => {
  const repo = () => store.tasks.getWorkspace(workspaceId)!.rootPath;
  const commitAll = (message: string) => {
    git(repo(), 'add', '-A');
    git(repo(), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
  };
  const untrackedTree = () => {
    mkdirSync(join(repo(), 'tools'));
    writeFileSync(join(repo(), 'tools', 'tree.cjs'), 'setInterval(() => {}, 1000);\n');
  };
  const submit = (run: FakeRun, goalMet: boolean, summary: string) =>
    gateway.call(gateway.authenticate(run.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!, 'submit_result', { summary, goalMet });

  it('tree.cjs 重演：脚本没提交、任务用独立工作树 → 派单前就问，不建子任务；直接确认被拦下并说明；提交后重新检查就能开工', async () => {
    await setup();
    untrackedTree();
    const plan = await propose([{ key: 'a', goal: '用 node 运行 tree.cjs 并让它一直运行' }]);
    expect(store.plans.preflight(plan.id)).toMatchObject({ status: 'issues', issues: [{ path: 'tools/tree.cjs', problem: 'untracked' }], choice: null });
    expect(store.tasks.listSubtasks(plan.taskId)).toEqual([]);
    const detail = tasks.sessionPlans(store.runs.getRun(proposerRunId)!.sessionId!)[0]!;
    expect(detail).toMatchObject({ preflight: { status: 'issues' }, canShare: true, sharedOverride: false });

    await expect(plans.confirm(plan.id, version(plan.id))).rejects.toThrow(/tools\/tree\.cjs：没有提交进仓库[\s\S]*重新检查/);
    expect(store.tasks.listSubtasks(plan.taskId)).toEqual([]);

    commitAll('加 tree.cjs');
    expect(await plans.resolvePreflight(plan.id, version(plan.id), 'recheck')).toMatchObject({ status: 'clear', issues: [] });
    await plans.confirm(plan.id, version(plan.id));
    const run = await started('a');
    expect(realpathSync(run.request.cwd)).not.toBe(realpathSync(repo()));
    expect(existsSync(join(run.request.cwd, 'tools', 'tree.cjs'))).toBe(true);
    run.succeed();
  });

  it('开工预检没过时改了计划，重新检查通过：简单计划也不再排定自动确认，等你确认；没改过的照常排定', async () => {
    await setup();
    untrackedTree();
    const [edited, plain] = [await propose([{ key: 'a', goal: '用 node 运行 tree.cjs' }]), await propose([{ key: 'b', goal: '用 node 运行 tree.cjs' }])];
    expect([edited.autoConfirmAt, plain.autoConfirmAt]).toEqual([null, null]);
    plans.editNode(edited.id, version(edited.id), { kind: 'executor', nodeKey: 'a', executor: 'codex' });
    commitAll('加 tree.cjs');
    for (const plan of [edited, plain]) expect(await plans.resolvePreflight(plan.id, version(plan.id), 'recheck')).toMatchObject({ status: 'clear' });
    expect(store.plans.getPlan(edited.id)!.autoConfirmAt).toBeNull();
    expect(store.plans.getPlan(plain.id)!.autoConfirmAt).not.toBeNull();
    expect(store.db.all(`SELECT kind FROM auto_decisions WHERE kind LIKE 'plan_%'`)).toEqual([]);
  });

  it('只写目录名、中文路径也查得出：项目里真有 tools 目录；文档/需求.md 没提交', async () => {
    await setup();
    untrackedTree();
    mkdirSync(join(repo(), '文档'));
    writeFileSync(join(repo(), '文档', '需求.md'), '# 需求\n');
    const plan = await propose([{ key: 'a', goal: '运行 tools 目录里的 tree 脚本，按 文档/需求.md 实现' }]);
    expect(store.plans.preflight(plan.id)!.issues).toEqual([
      { path: 'tools/tree.cjs', problem: 'untracked' },
      { path: '文档/需求.md', problem: 'untracked' },
    ]);
  });

  it('跟踪了但有没提交的改动也问；被忽略的问，能重建的产物（node_modules）不问；没提到的不管；都在项目目录里干活时不查', async () => {
    await setup();
    writeFileSync(join(repo(), '.gitignore'), 'node_modules/\nprivate/\n');
    commitAll('忽略规则');
    writeFileSync(join(repo(), 'README.md'), '# 改过\n');
    mkdirSync(join(repo(), 'node_modules', 'left-pad'), { recursive: true });
    writeFileSync(join(repo(), 'node_modules', 'left-pad', 'index.js'), '\n');
    mkdirSync(join(repo(), 'private'));
    writeFileSync(join(repo(), 'private', 'key.txt'), 'k\n');
    writeFileSync(join(repo(), 'other.txt'), '没人提到\n');
    const goal = '按 README.md 改；依赖在 node_modules/left-pad，密钥在 private/key.txt';
    const plan = await propose([{ key: 'a', goal, paths: ['src'] }]);
    expect(store.plans.preflight(plan.id)!.issues).toEqual([
      { path: 'README.md', problem: 'uncommitted' },
      { path: 'private', problem: 'ignored' },
    ]);
    plans.reject(plan.id, version(plan.id));

    const ws = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setWorkspaceMode(workspaceId, ws.version, 'current');
    const shared = await propose([{ key: 'b', goal }]);
    expect(store.plans.preflight(shared.id)).toMatchObject({ status: 'skipped', issues: [] });
  });

  it('不需要这些文件，照常开工：记下谁在哪一端选的再确认；开发如实说没做到 → 未达成，任务不算完成', async () => {
    await setup();
    untrackedTree();
    const plan = await propose([{ key: 'a', goal: '用 node 运行 tools/tree.cjs' }]);
    await plans.resolvePreflight(plan.id, version(plan.id), 'ignore', 'feishu');
    expect(store.plans.preflight(plan.id)).toMatchObject({ status: 'issues', choice: 'ignore', chosenVia: 'feishu' });
    expect(store.plans.getPlan(plan.id)).toMatchObject({ status: 'confirmed', decidedVia: 'feishu' });
    // 选过一次就不能再选
    await expect(plans.resolvePreflight(plan.id, version(plan.id), 'shared')).rejects.toThrow(/已处理|没有要你选/);

    const run = await started('a');
    expect(existsSync(join(run.request.cwd, 'tools', 'tree.cjs'))).toBe(false);
    submit(run, false, '工作树里没有 tools/tree.cjs，进程起不来');
    run.succeed();
    await until(() => node(plan.taskId, 'a'), (s) => s.gateStage === 'human', '交给你');
    expect(node(plan.taskId, 'a').outcome).toBe('unmet');
    expect(store.tasks.getTask(plan.taskId)!.status).not.toBe('succeeded');
  });

  it('这个任务改用共享当前分支：只改这个任务，在项目目录里干活、不建 worktree；同项目里别的任务照样用独立 worktree；开工后不能再改', async () => {
    await setup();
    untrackedTree();
    const plan = await propose([{ key: 'a', goal: '用 node 运行 tools/tree.cjs' }]);
    await plans.resolvePreflight(plan.id, version(plan.id), 'shared');
    expect(store.tasks.getTask(plan.taskId)!.workspaceMode).toBe('current');
    expect(store.tasks.getWorkspace(workspaceId)!.workspaceMode).toBe('worktree');
    const run = await started('a');
    expect(realpathSync(run.request.cwd)).toBe(realpathSync(repo()));
    expect(store.grants.ofRun(run.request.runId)?.workspaceMode).toBe('current');
    const detail = tasks.sessionPlans(store.runs.getRun(proposerRunId)!.sessionId!).find((p) => p.plan.id === plan.id)!;
    expect(detail).toMatchObject({ sharedOverride: true, canShare: false, preflight: { choice: 'shared' } });

    // 同一个项目里没选的任务：独立 worktree
    const other = await propose([{ key: 'o', goal: '改 docs' }]);
    expect(store.plans.preflight(other.id)!.status).toBe('clear');
    await plans.confirm(other.id, version(other.id));
    const otherRun = await started('o');
    expect(realpathSync(otherRun.request.cwd)).not.toBe(realpathSync(repo()));
    expect(store.tasks.getTask(other.taskId)!.workspaceMode).toBeNull();

    // 运行中的任务提新一版又碰到没提交的文件：不能再改它的工作区方式
    writeFileSync(join(repo(), 'notes.md'), '没提交\n');
    const revision = await propose([{ key: 'o', goal: '改 docs，参考 notes.md' }], other.taskId);
    expect(store.plans.preflight(revision.id)!.status).toBe('issues');
    await expect(plans.resolvePreflight(revision.id, version(revision.id), 'shared')).rejects.toThrow(/已经开工/);
    run.succeed();
    otherRun.succeed();
  });

  it('选择和确认一起记下：确认不成时不留选择；选的时候写的意见交给协调助手；查到一半服务停了，重启后重新查', async () => {
    await setup();
    untrackedTree();
    const plan = await propose([{ key: 'a', goal: '用 node 运行 tools/tree.cjs' }]);
    // 确认不成（原来用「角色没启用」造，AU-22 以后确认时会自动加上角色，改成确认这一步写库失败）：选择不留，角色也没加上
    const failing = vi.spyOn(store.plans, 'confirm').mockImplementationOnce(() => {
      throw new CodedError('conflict', '模拟确认失败');
    });
    await expect(plans.resolvePreflight(plan.id, version(plan.id), 'ignore')).rejects.toThrow(/模拟确认失败/);
    failing.mockRestore();
    expect(store.plans.preflight(plan.id)).toMatchObject({ status: 'issues', choice: null });
    expect(store.projectSettings.role(workspaceId, 'developer')).toMatchObject({ enabled: false, source: 'default' });
    await plans.resolvePreflight(plan.id, version(plan.id), 'ignore', 'desktop', '  脚本不用管  ');
    expect(store.plans.getPlan(plan.id)).toMatchObject({ status: 'confirmed', decisionNote: '脚本不用管' });
    (await started('a')).succeed();

    // 查到一半服务停了：预检停在「查着」，重启后重新查完
    const stale = await propose([{ key: 'b', goal: '运行 tools/tree.cjs' }]);
    store.plans.setPreflight(stale.id, 'pending', []);
    plans.start();
    await until(() => store.plans.preflight(stale.id)!.status, (s) => s === 'issues', '重启后重新查');
  });

  it('文字回答卡片上的选项：「照常开工」确认、「放弃」退回；没有在等你选的预检时照常交给协调助手', async () => {
    await setup();
    untrackedTree();
    const sessionId = store.runs.getRun(proposerRunId)!.sessionId!;
    const intent = new PlanConfirmIntent({ store, plans: () => plans, publish: () => {}, log: (m) => logs.push(m) });
    const first = await propose([{ key: 'a', goal: '运行 tools/tree.cjs' }]);
    expect(intent.intercept(sessionId, '放弃', null, 'desktop')).toMatchObject({ handled: true });
    expect(store.plans.getPlan(first.id)!.status).toBe('rejected');

    const second = await propose([{ key: 'a', goal: '运行 tools/tree.cjs' }], first.taskId);
    expect(intent.intercept(sessionId, '照常开工。', null, 'desktop')).toMatchObject({ handled: true });
    await until(() => store.plans.getPlan(second.id)!.status, (s) => s === 'confirmed', '文字照常开工');
    expect(store.plans.preflight(second.id)).toMatchObject({ choice: 'ignore', chosenVia: 'desktop' });
    expect(intent.intercept(sessionId, '照常开工', null, 'desktop')).toEqual({ handled: false });
    expect(preflightReply('不需要这些文件，照常开工')).toBe('ignore');
    expect(preflightReply('改用共享当前分支')).toBe('shared');
    expect(preflightReply('我提交了，重新检查')).toBe('recheck');
    expect(preflightReply('照常开工，但先改 README')).toBeUndefined();
    (await started('a')).succeed();
  });

  it('手机来的「可以」：早于计划、分不清先后的不确认，说清楚；引用了别的卡片的交给协调助手；说得清在后面的才确认', async () => {
    await setup();
    const sessionId = store.runs.getRun(proposerRunId)!.sessionId!;
    const intent = new PlanConfirmIntent({ store, plans: () => plans, publish: () => {}, log: (m) => logs.push(m) });
    const plan = await propose([{ key: 'a', goal: '写 a.txt' }]);
    const said = new Date(Date.parse(plan.createdAt) - 60_000);
    const last = () => store.db.get<{ body: string }>(`SELECT body FROM messages ORDER BY id DESC LIMIT 1`)!.body;
    const say = (verdict: AnswerVerdict) => intent.intercept(sessionId, '可以', null, 'desktop', said, () => verdict);
    expect(say('before')).toMatchObject({ handled: true });
    expect(last()).toContain('没当作对它的回答');
    expect(say('unsure')).toMatchObject({ handled: true });
    expect(last()).toContain('请再说一次或点卡片上的按钮');
    expect(say('other')).toEqual({ handled: false });
    expect(store.plans.getPlan(plan.id)!.status).toBe('proposed');
    expect(say('after')).toMatchObject({ handled: true });
    await until(() => store.plans.getPlan(plan.id)!.status, (s) => s === 'confirmed', '说得清在后面');
    (await started('a')).succeed();
  });

  /** 独立审查 2026-12-27 P6-3：以前只和「提出计划」的时刻比，确认的却是现在这一版。 */
  describe('计划后来又改过：手机上打字不能开工，只认新卡片的按钮', () => {
    const SECOND = 1_000;
    const shown: string[] = [];
    let sessionId: string;
    let intent: PlanConfirmIntent;
    const setupIntent = async () => {
      await setup();
      shown.length = 0;
      store.tasks.setRemoteApprovalLevel(workspaceId, store.tasks.getWorkspace(workspaceId)!.version, 'L2');
      sessionId = store.runs.getRun(proposerRunId)!.sessionId!;
      intent = new PlanConfirmIntent({ store, plans: () => plans, publish: () => {}, log: (m) => logs.push(m), showCurrent: (id) => shown.push(id) > 0 });
    };
    /** 一分钟以前提的计划。 */
    const proposedBefore = async (goal = '写 a.txt') => {
      const { id } = await propose([{ key: 'a', goal }]);
      store.db.run('UPDATE plans SET created_at = ? WHERE id = ?', new Date(Date.now() - 60 * SECOND).toISOString(), id);
      return store.plans.getPlan(id)!;
    };
    const edit = (planId: string) => plans.editNode(planId, version(planId), { kind: 'executor', nodeKey: 'a', executor: 'codex' });
    /** 手机上说的一句：ago 秒以前发的，引用了 / 编号在这份计划的卡片后面。 */
    const say = (text: string, ago: number, how: { planId?: string; provider?: 'feishu' | 'telegram' } = {}) => {
      const sentAt = new Date(Date.now() - ago * SECOND);
      const { planId, provider = 'feishu' } = how;
      const cards = { channels: { subjectOfMessage: () => (planId ? `plan:${planId}` : undefined) }, outbox: { messageRef: () => (planId ? '50' : undefined) } };
      const order = answerOrder(cards as never, { conversation: { id: 'c', provider } as ConversationRecord, sentAt: sentAt.toISOString(), ...(provider === 'telegram' ? { messageId: '51' } : planId ? { replyTo: '50' } : {}) });
      return intent.intercept(sessionId, text, null, provider, sentAt, order);
    };
    const last = () => store.db.get<{ body: string }>(`SELECT body FROM messages ORDER BY id DESC LIMIT 1`)?.body ?? '';
    const replies = () => store.db.get<{ n: number }>(`SELECT count(*) AS n FROM messages`)!.n;
    const untouched = async (planId: string) => {
      await new Promise((r) => setImmediate(r));
      expect(store.plans.getPlan(planId)!.status).toBe('proposed');
      expect(runs).toEqual([]);
    };

    it.each([
      ['只有时间', false, 'feishu'],
      ['引用了旧卡片', true, 'feishu'],
      ['编号在旧卡片后面', true, 'telegram'],
    ] as const)('「可以」（%s）：改之前、刚改完、改完很久发的都不开始，回一句、换上现在这一版的卡片；按现在的版本号确认才开工', async (_what, card, provider) => {
      await setupIntent();
      const plan = await proposedBefore();
      edit(plan.id);
      const before = replies();
      const viaButton = { handled: true, note: '宿主：计划改过，手机上要点新卡片确认' };
      expect(say('可以', 10, { provider, ...(card ? { planId: plan.id } : {}) })).toEqual(viaButton);
      expect(replies()).toBe(before + 1);
      expect(last()).toMatch(/的计划在你说「可以」以后又改过，没有当成对现在这一版的回答，什么都没开始。正在把计划卡片换成现在这一版，看过以后点新卡片上的按钮。$/);
      expect(shown).toEqual([plan.id]);
      await untouched(plan.id);
      // 改完很久才发的也一样：那张卡片可能一直没换成
      for (const ago of [0, -10, -3_600]) {
        expect(say('可以', ago, { provider, ...(card ? { planId: plan.id } : {}) })).toEqual(viaButton);
        expect(last()).toContain('分不清你说「可以」时看的是哪一版');
        await untouched(plan.id);
      }
      // 旧按钮带的是改之前的版本号
      await expect(plans.confirm(plan.id, plan.version, undefined, provider)).rejects.toThrow();
      await untouched(plan.id);
      await plans.confirm(plan.id, version(plan.id), undefined, provider);
      const run = await started('a');
      expect(run.runtime).toBe('codex');
      run.succeed();
    });

    it('没有手机卡片可看的：请他到电脑上看；正好有别的问题在等也不交给别处', async () => {
      await setupIntent();
      const plan = await proposedBefore();
      edit(plan.id);
      intent = new PlanConfirmIntent({ store, plans: () => plans, publish: () => {}, log: (m) => logs.push(m) });
      vi.spyOn(store.questions, 'openOf').mockReturnValue({ id: 'q', createdAt: new Date(Date.now() - 30 * SECOND).toISOString() } as never);
      expect(say('可以', 10)).toMatchObject({ handled: true });
      expect(last()).toContain('请到电脑上看过现在这一版，再点计划卡片');
      await untouched(plan.id);
    });

    it('按项目的远程审批等级手机上确认不了的：不叫他点卡片，说只能在电脑上确认', async () => {
      await setupIntent();
      const plan = await proposedBefore();
      edit(plan.id);
      store.tasks.setRemoteApprovalLevel(workspaceId, store.tasks.getWorkspace(workspaceId)!.version, 'L0');
      expect(say('可以', -10)).toMatchObject({ handled: true });
      expect(last()).toMatch(/什么都没开始。「.+」的计划按项目的远程审批等级只能在电脑上确认。$/);
      await untouched(plan.id);
    });

    it('手机来的、没带先后依据的：改过的计划说什么都不动，各回一句', async () => {
      await setupIntent();
      untrackedTree();
      const plan = await proposedBefore('运行 tools/tree.cjs');
      edit(plan.id);
      const now = version(plan.id);
      for (const text of ['可以', '照常开工', '重新检查', '放弃']) {
        const before = replies();
        expect(intent.intercept(sessionId, text, null, 'feishu'), text).toMatchObject({ handled: true });
        expect(replies(), text).toBe(before + 1);
        expect(last(), text).toContain('什么都没开始');
        await untouched(plan.id);
        expect(version(plan.id), text).toBe(now);
      }
    });

    it('在电脑上打的「可以」：改过也照常确认', async () => {
      await setupIntent();
      const plan = await proposedBefore();
      edit(plan.id);
      expect(intent.intercept(sessionId, '可以', null, 'desktop')).toEqual({ handled: true, note: '宿主：文字确认计划' });
      await until(() => store.plans.getPlan(plan.id)!.status, (s) => s === 'confirmed', '电脑上说的');
      (await started('a')).succeed();
    });

    it('只是排定、撤回自动确认：内容没改，之前发的照样算', async () => {
      await setupIntent();
      const plan = await proposedBefore();
      store.plans.setAutoConfirm(plan.id, version(plan.id), new Date(Date.now() + 3_600 * SECOND).toISOString());
      store.plans.setAutoConfirm(plan.id, version(plan.id), null);
      expect(say('可以', 10)).toMatchObject({ note: '宿主：文字确认计划' });
      await until(() => store.plans.getPlan(plan.id)!.status, (s) => s === 'confirmed', '确认');
      (await started('a')).succeed();
    });

    it('核对完、确认做到一半时又改了：确认落空，什么都不开始', async () => {
      await setupIntent();
      untrackedTree();
      const plan = await proposedBefore('运行 tools/tree.cjs');
      commitAll('提交 tree');
      // 确认前要重新预检（读 git），这时候改
      expect(say('可以', 10)).toMatchObject({ note: '宿主：文字确认计划' });
      edit(plan.id);
      await until(last, (body) => /没能确认/.test(body), '确认落空');
      await untouched(plan.id);
    });

    it('回答开工预检的四种说法一样：改之前发的不算，也不当成放弃', async () => {
      await setupIntent();
      untrackedTree();
      const plan = await proposedBefore('运行 tools/tree.cjs');
      edit(plan.id);
      const preflight = store.plans.preflight(plan.id);
      for (const text of ['照常开工', '改用共享当前分支', '重新检查', '放弃']) {
        expect(say(text, 10, { planId: plan.id }), text).toMatchObject({ handled: true, note: expect.stringMatching(/要点新卡片确认|不算回答/) });
        await untouched(plan.id);
      }
      // 改完以后才说的：会开工的两种照样不算，放弃算
      for (const text of ['照常开工', '改用共享当前分支']) {
        expect(say(text, -10, { planId: plan.id }), text).toMatchObject({ note: '宿主：计划改过，手机上要点新卡片确认' });
        await untouched(plan.id);
      }
      expect(store.plans.preflight(plan.id)).toEqual(preflight);
      expect(say('放弃', -10, { planId: plan.id })).toMatchObject({ note: '宿主：开工预检后放弃计划' });
      expect(store.plans.getPlan(plan.id)!.status).toBe('rejected');
    });

    it('卡片发出以后又重新查过：「照常开工」是对上一次结果说的，不算', async () => {
      await setupIntent();
      untrackedTree();
      const plan = await proposedBefore('运行 tools/tree.cjs');
      store.db.run('UPDATE plans SET escalated_at = ? WHERE id = ?', new Date(Date.now() - 50 * SECOND).toISOString(), plan.id);
      for (const ago of [10, -10]) {
        expect(say('照常开工', ago, { planId: plan.id })).toMatchObject({ note: '宿主：计划改过，手机上要点新卡片确认' });
        await untouched(plan.id);
      }
      await plans.resolvePreflight(plan.id, version(plan.id), 'ignore', 'feishu');
      (await started('a')).succeed();
    });
  });
});
