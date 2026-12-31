/**
 * P3-05 验收（离线）：计划节点交付后的验收闸门与审阅助手。
 * 模拟执行器由测试控制：工作 Run 写哪些文件、何时结束；审阅 Run 经 MCP 网关调用 submit_review 交结论。
 * 覆盖：通过放行下游、退回后回到原会话重做再通过、自动退回满轮数交给人、越出交付范围、检查命令失败与人工覆盖。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { IntegrationService, McpGateway, PlanService, ReviewGate, RunSupervisor, TaskGraphScheduler, TaskService } from '@paldock/application';
import type { CheckCommand, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeApprovalRequest, RuntimeEvent, SubtaskRecord } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { expectSendableEvents } from './sendable-events.js';
import { reportGoalMet, withoutHandoff } from './fake-handoff.js';
import { GOAL_MISSING } from '@paldock/domain';

interface FakeRun {
  request: RunStartRequest;
  /** 工作 Run 是节点标题，审阅 Run 是「审阅:标题」。 */
  title: string;
  ended: boolean;
  succeed(files?: Record<string, string>): void;
  /** 代执行器发一个审批请求，返回宿主或你的决定。 */
  ask(request: Omit<RuntimeApprovalRequest, 'nativeRequestId'>): Promise<string>;
}

class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  readonly runs: FakeRun[] = [];

  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }

  /** thread / turn 事件晚到（macOS CI 慢时出现过）：用来回归「完成先于 thread 到达」。 */
  lateThread = false;

  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const reviewed = /请审阅子任务「(.+?)」/.exec(request.prompt)?.[1];
    const title = reviewed ? `审阅:${reviewed}` : (/你负责的子任务：(.+)/.exec(request.prompt)?.[1] ?? /子任务的目标：\n(.+)/.exec(request.prompt)?.[1] ?? '?');
    const decisions = new Map<string, (decision: string) => void>();
    const run: FakeRun = {
      request,
      title,
      ended: false,
      ask: (what) =>
        new Promise<string>((resolve) => {
          const id = `perm_${Math.random()}`;
          decisions.set(id, resolve);
          onEvent({ type: 'approval_request', request: { ...what, nativeRequestId: id } });
        }),
      succeed: (files = {}) => {
        if (run.ended) return;
        run.ended = true;
        for (const [path, content] of Object.entries(files)) {
          mkdirSync(dirname(join(request.cwd, path)), { recursive: true });
          writeFileSync(join(request.cwd, path), content);
        }
        begin();
        reportGoalMet(gateway, request, `${title} 完成`);
        onEvent({ type: 'completed', finalMessage: `${title} 完成` });
      },
    };
    this.runs.push(run);
    // 真实执行器总是先报 thread / turn 再报完成：测试先调 succeed 时也先补上，不靠 setImmediate 的时序（macOS CI 上曾因此偶发失败）
    let begun = false;
    const begin = () => {
      if (begun) return;
      begun = true;
      onEvent({ type: 'thread', threadId: request.resumeThreadId ?? `thr_${request.runId}` });
      onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
    };
    // lateThread：模拟慢机器上 thread 事件晚到（测试在它之前就让 Run 完成）
    if (this.lateThread) setTimeout(begin, 80);
    else setImmediate(begin);
    return {
      cancel: async () => {
        if (run.ended) return;
        run.ended = true;
        onEvent({ type: 'interrupted' });
      },
      respondApproval: (id: string, decision: string) => decisions.get(id)?.(decision),
      dispose: async () => {},
    };
  }

  async checkTurn() {
    return { status: 'not_found' as const };
  }

  latest(title: string): FakeRun {
    const run = this.runs.findLast((r) => r.title === title);
    if (!run) throw new Error(`没有 ${title} 的 Run（已有：${this.runs.map((r) => r.title).join('、')}）`);
    return run;
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' });
const PASS: CheckCommand = { executable: process.execPath, args: ['-e', 'process.exit(0)'] };
const FAIL: CheckCommand = { executable: process.execPath, args: ['-e', 'process.exit(3)'] };
/** 工作目录里有 src/fixed 才过；没过时输出一行断言失败（退回说明里要带上它）。 */
const FIXED: CheckCommand = { executable: process.execPath, args: ['-e', "const ok = require('fs').existsSync('src/fixed'); console.log(ok ? '全部通过' : '断言失败：期望 3，实际 2'); process.exit(ok ? 0 : 1)"] };

let root: string;
let repo: string;
let store: Store;
let runtime: FakeRuntime;
let supervisor: RunSupervisor;
let tasks: TaskService;
let plans: PlanService;
let gateway: McpGateway;
let workspaceId: string;
const events: PersistentEvent[] = [];
const logs: string[] = [];

async function setup(maxAutoReworks = 2) {
  root = mkdtempSync(join(tmpdir(), 'paldock-p3-gate-'));
  repo = join(root, 'repo');
  const dataRoot = join(root, 'data');
  mkdirSync(repo);
  mkdirSync(dataRoot);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');

  store = await openStore(':memory:');
  runtime = new FakeRuntime();
  let scheduler!: TaskGraphScheduler;
  let gate!: ReviewGate;
  const publish = (batch: PersistentEvent[]) => {
    events.push(...batch);
    scheduler.onEvents(batch);
    gate.onEvents(batch);
  };
  const log = (message: string) => logs.push(message);
  gateway = new McpGateway({ store, publish, plans: () => plans });
  supervisor = new RunSupervisor({
    store,
    runtimes: { claude: runtime },
    // 令牌放在注入的 MCP 服务器环境里，测试拿它以审阅助手的身份调用网关
    mcp: { gateway, server: (token) => ({ name: 'paldock', command: 'node', args: [], env: { PALDOCK_MCP_TOKEN: token } }) },
    dataRoot,
    publish,
    publishEphemeral: () => {},
    log,
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  // 没有集成分支的任务（这里的计划确认时不建）由它直接记成功
  gate = new ReviewGate({ store, supervisor, publish, log, integration: new IntegrationService({ store, supervisor, dataRoot: join(root, 'data'), publish, log }), limits: { maxAutoReworks }, dataRoot });
  plans = new PlanService({ store, scheduler, publish });
  tasks = new TaskService({ store, supervisor, scheduler, dataRoot, publish });
  workspaceId = store.tasks.ensureWorkspace('repo', repo).id;
}

afterEach(async () => {
  expect(logs.filter((l) => /failed/.test(l) && !/finished: failed/.test(l))).toEqual([]);
  await supervisor?.stop();
  expectSendableEvents(store);
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  logs.length = 0;
  events.length = 0;
});

/** 协调助手提出并由用户确认：dev（开发，交付范围 src，带检查命令）→ docs（文档，依赖 dev）。 */
async function confirmPlan(check: CheckCommand = PASS): Promise<string> {
  const coord = store.tasks.createTask({ workspaceId, title: '协调', goal: 'g', role: 'coordinator', checkCommand: null, checkConfirmed: false, idempotencyKey: `c-${Math.random()}` }).record;
  const run = store.runs.createRun({ subtaskId: coord.subtask.id, sessionId: coord.session.id, runtime: 'claude' }).record;
  const caller = gateway.authenticate(gateway.issue(run.id, 'coordinator', 60_000))!;
  const { taskId, planId } = await gateway.call(caller, 'propose_plan', {
    title: '加记住我',
    goal: '给登录页加「记住我」',
    nodes: [
      { key: 'dev', role: 'developer', title: '实现', goal: '实现记住我', paths: ['src'], check },
      { key: 'docs', role: 'docs', title: '写文档', goal: '写使用说明', dependsOn: ['dev'] },
    ],
  }) as { taskId: string; planId: string };
  // 计划卡片上列出了检查命令，确认计划就是确认它
  expect(store.plans.nodes(planId)[0]!.checkCommand).toEqual(check);
  await plans.confirm(planId, store.plans.getPlan(planId)!.version);
  return taskId;
}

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
/** 这个聚合最近一条某类事件的载荷。 */
const lastPayload = (type: string, aggregateId: string): unknown =>
  JSON.parse(store.db.get<{ payload: string }>('SELECT payload FROM events WHERE type = ? AND aggregate_id = ? ORDER BY seq DESC LIMIT 1', type, aggregateId)!.payload);
const runCount = (title: string) => runtime.runs.filter((r) => r.title === title).length;
const waitRun = (title: string, count = 1) => until(() => runCount(title), (n) => n >= count, `${title} 第 ${count} 次开始`);
const gateEvents = (subtaskId: string) =>
  events.filter((e) => e.type === 'gate.decided' && e.aggregateId === subtaskId).map((e) => (e.type === 'gate.decided' ? `${e.payload.stage}:${e.payload.outcome}` : ''));

/** 以审阅助手的身份交结论（令牌来自这次审阅 Run 注入的 MCP 服务器）。 */
function submitReview(run: FakeRun, decision: 'accept' | 'rework', reason?: string) {
  const caller = gateway.authenticate(run.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
  expect(caller.role).toBe('reviewer');
  return gateway.call(caller, 'submit_review', { decision, requirementMet: decision === 'accept', reason: reason ?? '对照原话做到了' }) as { commitSha: string };
}

describe('P3 验收闸门与审阅', () => {
  it('交付在范围内、检查通过 → 独立会话里审阅 → 通过后放行下游；结论绑定提交', async () => {
    await setup();
    const taskId = await confirmPlan();
    await waitRun('实现');
    const work = runtime.latest('实现');
    work.succeed({ 'src/remember.ts': 'export const remember = true;\n' });

    await waitRun('审阅:实现');
    const review = runtime.latest('审阅:实现');
    const dev = node(taskId, 'dev');
    expect(dev).toMatchObject({ status: 'review', gateStage: 'review' });
    // 审阅用独立会话：不是开发助手的会话，不沿用它的原生 thread；只读的审阅助手，提示里带被审的提交
    const workRun = store.runs.latestRun(dev.id)!;
    const reviewRun = store.runs.getRun(review.request.runId)!;
    expect(reviewRun).toMatchObject({ purpose: 'review', subtaskId: dev.id });
    expect(reviewRun.sessionId).not.toBe(workRun.sessionId);
    expect(review.request.resumeThreadId).toBeUndefined();
    // 角色会话：审阅在审阅助手自己的会话池里，始终不接在开发会话上
    const roleOf = (id: string | null) => store.db.get<{ role: string }>('SELECT role FROM role_sessions WHERE id = ?', id)?.role;
    expect([roleOf(workRun.roleSessionId), roleOf(reviewRun.roleSessionId)]).toEqual(['developer', 'reviewer']);
    const result = store.runs.getResult(workRun.id)!;
    expect(result).toMatchObject({ checkStatus: 'passed', outOfScope: [] });
    expect(result.commitSha).toBe(git(repo, 'rev-parse', dev.branch!).trim());
    expect(review.request.prompt).toContain(result.commitSha!);
    // 工作 Run 不能交审阅结论，审阅 Run 不能交工作交接
    const devCaller = gateway.authenticate(work.request.mcpServer!.env.PALDOCK_MCP_TOKEN!);
    expect(devCaller).toBeUndefined(); // 工作 Run 结束时令牌已作废
    const reviewer = gateway.authenticate(review.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
    expect(gateway.call(reviewer, 'get_task', {})).toMatchObject({ review: { commitSha: result.commitSha, handoff: '实现 完成' } });
    expect(() => gateway.call(reviewer, 'submit_result', { summary: 'x', goalMet: true })).toThrow(/submit_review/);
    // 人工覆盖在审阅中不可用
    await expect(tasks.decideReview(dev.id, node(taskId, 'dev').version, 'accept')).rejects.toThrow(/正在审/);

    expect(submitReview(review, 'accept').commitSha).toBe(result.commitSha);
    expect(() => submitReview(review, 'accept')).toThrow(/已经交过/);
    review.succeed();
    await until(() => node(taskId, 'dev').status, (s) => s === 'succeeded', 'dev 通过');
    expect(store.runs.reviewsOfRun(workRun.id)).toEqual([expect.objectContaining({ decision: 'accept', reviewerRunId: review.request.runId, commitSha: result.commitSha, decidedBy: 'reviewer' })]);
    expect(gateEvents(dev.id)).toEqual(['check:passed', 'review:passed', 'merge:passed']);
    // 下游放行
    await waitRun('写文档');
    expect(node(taskId, 'docs').status).toBe('running');
    // 详情里看得到闸门
    const view = tasks.getTask(taskId).plan!.nodes[0]!;
    expect(view.gate).toMatchObject({ result: { commitSha: result.commitSha }, reviews: [{ decision: 'accept' }] });
  });

  for (const late of [false, true])
  it(`审阅退回 → 回到开发助手同一个会话按意见重做 → 再审通过${late ? '（thread 事件晚到：慢机器上的时序）' : ''}`, async () => {
    await setup();
    runtime.lateThread = late;
    const taskId = await confirmPlan();
    await waitRun('实现');
    const first = runtime.latest('实现');
    first.succeed({ 'src/a.ts': 'a\n' });
    await waitRun('审阅:实现');
    const review1 = runtime.latest('审阅:实现');
    submitReview(review1, 'rework', '缺少过期时间的处理');
    review1.succeed();

    await until(() => runtime.runs.filter((r) => r.title !== '审阅:实现' && r.request.prompt.includes('审阅助手退回')).length, (n) => n === 1, '重做开始');
    const redo = runtime.runs.at(-1)!;
    const dev = node(taskId, 'dev');
    expect(dev).toMatchObject({ status: 'running', reworkCount: 1, gateStage: null });
    expect(redo.request.prompt).toContain('缺少过期时间的处理');
    // 同一个会话：沿用第一次工作 Run 的原生 thread
    expect(redo.request.resumeThreadId).toBe(`thr_${first.request.runId}`);
    expect(store.runs.getRun(redo.request.runId)!.sessionId).toBe(store.tasks.getSessionOfSubtask(dev.id)!.id);

    redo.succeed({ 'src/a.ts': 'a\nexpires\n' });
    await waitRun('审阅:实现', 2);
    const review2 = runtime.latest('审阅:实现');
    // 每轮审阅一条新的审阅记录；原生会话沿用审阅助手的角色会话（不是开发助手的）
    expect(store.runs.getRun(review2.request.runId)!.sessionId).not.toBe(store.runs.getRun(review1.request.runId)!.sessionId);
    expect(review2.request.resumeThreadId).toBe(`thr_${review1.request.runId}`);
    expect(review2.request.resumeThreadId).not.toBe(redo.request.resumeThreadId);
    submitReview(review2, 'accept');
    review2.succeed();
    await until(() => node(taskId, 'dev').status, (s) => s === 'succeeded', 'dev 通过');
    expect(gateEvents(dev.id)).toEqual(['check:passed', 'review:rework', 'check:passed', 'review:passed', 'merge:passed']);
    expect(store.runs.autoReworkCount(dev.id)).toBe(1);
  });

  it('自动退回满轮数后交给人；人可以继续退回或直接通过', async () => {
    await setup(1);
    const taskId = await confirmPlan();
    await waitRun('实现');
    runtime.latest('实现').succeed({ 'src/a.ts': '1\n' });
    for (let round = 1; round <= 2; round++) {
      await waitRun('审阅:实现', round);
      const review = runtime.latest('审阅:实现');
      submitReview(review, 'rework', `第 ${round} 次退回`);
      review.succeed();
      if (round === 1) {
        await until(() => node(taskId, 'dev').status, (s) => s === 'running', '重做');
        // 子任务先进「执行中」，重做的 Run 稍后才起：等它真的起来再结束它（Windows 上慢，at(-1) 可能还是刚结束的审阅）
        const redo = await until(() => runtime.runs.find((r) => r.title !== '审阅:实现' && r.request.prompt.includes('审阅助手退回')), (r) => r !== undefined, '重做开始');
        redo!.succeed({ 'src/a.ts': '2\n' });
      }
    }
    await until(() => node(taskId, 'dev').gateStage, (s) => s === 'human', '交给人');
    const dev = node(taskId, 'dev');
    expect(dev).toMatchObject({ status: 'review', statusReason: '自动退回已经 1 次，这次审阅仍退回：第 2 次退回。第 1 轮：审阅退回：第 1 次退回；第 2 轮：审阅退回：第 2 次退回' });
    expect(tasks.getTask(taskId).plan!.nodes[0]!.actions).toMatchObject({ review: true });
    expect(store.attention.list()).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'review', taskId })]));
    // 待我处理的卡片（AU-18 稿 v2-a）：带上这一步的标题、助手名和能做的决定（和任务群同一套规则）
    const card = tasks.attentionCards(store.attention.list()).find((i) => i.taskId === taskId)!;
    expect(card).toMatchObject({ subtaskId: dev.id, stuck: true, step: { title: '实现', subtask: { id: dev.id }, actions: { review: true, abandon: true } } });
    expect(card.step!.roleName).not.toBe('developer');
    await tasks.decideReview(dev.id, dev.version, 'accept', '我看过了');
    await until(() => node(taskId, 'dev').status, (s) => s === 'succeeded', '人工通过');
    await waitRun('写文档');
  });

  it('2026-12-02 第 2 组实测：这一轮被 PalDock 拒绝（受保护路径）又什么都没交，不送审阅、不重做，直接交给人并写明被拒的原因和可选做法', async () => {
    await setup();
    const taskId = await confirmPlan();
    await waitRun('实现');
    const work = runtime.latest('实现');
    // 宿主拒绝写受保护的位置时记的审计（run-supervisor 的受保护路径分支）
    store.audit.append(`run:${work.request.runId}`, 'approval.auto', 'node tools/tree.cjs ⟶ 命令要动受保护的位置 D:\\r\\tools\\tree.cjs（在 D:\\r 里）', 'deny:protected_path');
    withoutHandoff(work.request.runId);
    work.succeed();
    await until(() => node(taskId, 'dev').gateStage, (s) => s === 'human', '交给人');
    const dev = node(taskId, 'dev');
    expect(dev.statusReason).toContain('这一步被 PalDock 拒绝了，没有产出：命令要动受保护的位置 D:\\r\\tools\\tree.cjs（在 D:\\r 里）');
    expect(dev.statusReason).toContain('可以把需要的文件提交进仓库后让它重试');
    expect(runCount('审阅:实现')).toBe(0);
    expect(gateEvents(dev.id)).toEqual(['check:human']);
    expect(store.attention.list()).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'review', taskId })]));
    // 团队动态里看得到被拒的那一步（以前只看到「没有文件改动」的交付）
    const entries = tasks.getTask(taskId).plan!.timeline!.entries;
    expect(entries.find((e) => e.kind === 'auto' && e.text.startsWith('拒绝了：要动同仓库'))?.text).toContain('tree.cjs');
  });

  it('2026-12-02 飞书复测：开发助手如实报告脚本缺失、进程没起来（goalMet=false），节点不算完成、不送审，交给人；任务不会记成成功', async () => {
    await setup();
    const taskId = await confirmPlan();
    await waitRun('实现');
    const work = runtime.latest('实现');
    gateway.call(gateway.authenticate(work.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!, 'submit_result', {
      summary: '在工作树根目录运行 node tools/tree.cjs：MODULE_NOT_FOUND，退出码 1，没有存活进程',
      goalMet: false,
    });
    work.succeed();
    await until(() => node(taskId, 'dev').gateStage, (s) => s === 'human', '交给人');
    const dev = node(taskId, 'dev');
    expect(dev.statusReason).toBe('开发助手说这一步的目标没有达成：在工作树根目录运行 node tools/tree.cjs：MODULE_NOT_FOUND，退出码 1，没有存活进程');
    expect(runCount('审阅:实现')).toBe(0);
    expect(tasks.getTask(taskId).task.status).not.toBe('succeeded');
  });

  it('2026-12-02：审阅意见说要权限 / 配置 / 你来定时，不重做，交给人', async () => {
    await setup();
    const taskId = await confirmPlan();
    await waitRun('实现');
    runtime.latest('实现').succeed({ 'src/a.ts': 'a\n' });
    await waitRun('审阅:实现');
    const review = runtime.latest('审阅:实现');
    submitReview(review, 'rework', '需先通过正常权限/工作目录配置流程解决写入受限，不得绕过拒绝');
    review.succeed();
    await until(() => node(taskId, 'dev').gateStage, (s) => s === 'human', '交给人');
    expect(node(taskId, 'dev').statusReason).toContain('审阅助手说这一步要你来定');
    expect(runtime.runs.filter((r) => r.request.prompt.includes('审阅助手退回'))).toHaveLength(0);
  });

  it('越出交付范围：不送审阅，交给人并标出文件；人工通过后放行', async () => {
    await setup();
    const taskId = await confirmPlan();
    await waitRun('实现');
    runtime.latest('实现').succeed({ 'src/a.ts': 'a\n', 'package.json': '{}\n' });
    await until(() => node(taskId, 'dev').gateStage, (s) => s === 'human', '交给人');
    const dev = node(taskId, 'dev');
    expect(dev.statusReason).toBe('越出交付范围：package.json');
    expect(store.runs.getResult(store.runs.latestRun(dev.id)!.id)!.outOfScope).toEqual(['package.json']);
    expect(runCount('审阅:实现')).toBe(0);
    expect(gateEvents(dev.id)).toEqual(['check:human']);
    expect(node(taskId, 'docs').status).toBe('waiting_dependency');

    await tasks.decideReview(dev.id, dev.version, 'accept');
    await until(() => node(taskId, 'dev').status, (s) => s === 'succeeded', '人工通过');
    await waitRun('写文档');
  });

  it('检查命令超时、没能运行：照旧交给人，不自动退回；人写理由退回，回到原会话重做', async () => {
    await setup();
    const taskId = await confirmPlan({ executable: join(root, '不存在的程序'), args: [] });
    await waitRun('实现');
    const first = runtime.latest('实现');
    first.succeed({ 'src/a.ts': 'a\n' });
    await until(() => node(taskId, 'dev').gateStage, (s) => s === 'human', '交给人');
    const dev = node(taskId, 'dev');
    expect(dev.statusReason).toBe('检查命令没能运行');
    expect(runCount('审阅:实现')).toBe(0);
    expect(store.runs.autoReworkCount(dev.id)).toBe(0);

    await tasks.decideReview(dev.id, dev.version, 'rework', '先把测试修好');
    await until(() => runtime.runs.length, (n) => n === 2, '重做开始');
    const redo = runtime.runs.at(-1)!;
    expect(redo.request.prompt).toContain('先把测试修好');
    expect(redo.request.resumeThreadId).toBe(`thr_${first.request.runId}`);
    expect(node(taskId, 'dev')).toMatchObject({ status: 'running', reworkCount: 1 });
  });
});

describe('4.7 第 1 条：检查没过先自动退回，和审阅退回合计最多 2 次', () => {
  /** 第 n 次做「实现」的 Run（重做的说明里带子任务目标，标题是目标）。 */
  const devRun = (n: number) => until(() => runtime.runs.filter((r) => r.title === '实现' || r.title === '实现记住我')[n - 1], (r) => r !== undefined, `实现第 ${n} 次`).then((r) => r!);

  it('检查没过：不送审，同一会话收到带检查命令、退出码和输出末尾的退回说明；下一轮过了照常送审；记一条 PalDock 的退回和自动处理记录', async () => {
    await setup();
    const taskId = await confirmPlan(FIXED);
    const first = await devRun(1);
    first.succeed({ 'src/a.ts': 'a\n' });
    const second = await devRun(2);
    expect(runCount('审阅:实现')).toBe(0);
    expect(second.request.resumeThreadId).toBe(`thr_${first.request.runId}`);
    expect(second.request.prompt).toContain('检查命令，没有通过（退出码 1）');
    expect(second.request.prompt).toContain('断言失败：期望 3，实际 2');
    expect(second.request.prompt).toContain('先修好让检查通过，再交接；交接时如实写 goalMet');
    const dev = node(taskId, 'dev');
    // 退回时写的状态原因（下一轮一起来就换成执行中了，从事件里看）
    expect(events.find((e) => e.type === 'subtask.status_changed' && e.aggregateId === dev.id && e.payload.to === 'queued')?.payload).toMatchObject({ reason: '检查没过（退出码 1），已自动退回给开发助手，第 1 次（最多 2 次）' });
    expect(gateEvents(dev.id)).toEqual(['check:rework']);
    expect(store.runs.reviewsOfRun(first.request.runId)).toEqual([expect.objectContaining({ decision: 'rework', decidedBy: 'host', note: '检查没过（退出码 1）' })]);
    expect(store.autoDecisions.list(workspaceId, 10).map((d) => [d.kind, d.reason])).toContainEqual(['review_rework', '检查没过（退出码 1），自动退回']);

    second.succeed({ 'src/fixed': '1\n' });
    await waitRun('审阅:实现');
    expect(gateEvents(dev.id)).toEqual(['check:rework', 'check:passed']);
  });

  it('检查没过两次、第三次还没过：交给你，原因列出三轮', async () => {
    await setup();
    const taskId = await confirmPlan(FIXED);
    for (let n = 1; n <= 3; n++) (await devRun(n)).succeed({ 'src/a.ts': `${n}\n` });
    await until(() => node(taskId, 'dev').gateStage, (s) => s === 'human', '交给人');
    expect(node(taskId, 'dev').statusReason).toBe('自动退回已经 2 次，这次检查仍没过。第 1 轮：检查没过（退出码 1）；第 2 轮：检查没过（退出码 1）；第 3 轮：检查没过（退出码 1）');
    expect(runCount('审阅:实现')).toBe(0);
  });

  it('混合：检查退回 1 次 + 审阅退回 1 次，再被审阅退回：交给你；你点「继续」那次不计数', async () => {
    await setup();
    const taskId = await confirmPlan(FIXED);
    (await devRun(1)).succeed({ 'src/a.ts': '1\n' });
    (await devRun(2)).succeed({ 'src/fixed': '1\n' });
    await waitRun('审阅:实现');
    const review1 = runtime.latest('审阅:实现');
    submitReview(review1, 'rework', '断言写反了');
    review1.succeed();
    (await devRun(3)).succeed({ 'src/a.ts': '3\n' });
    await waitRun('审阅:实现', 2);
    const review2 = runtime.latest('审阅:实现');
    submitReview(review2, 'rework', '还是不对');
    review2.succeed();
    await until(() => node(taskId, 'dev').gateStage, (s) => s === 'human', '交给人');
    const dev = node(taskId, 'dev');
    expect(dev.statusReason).toBe('自动退回已经 2 次，这次审阅仍退回：还是不对。第 1 轮：检查没过（退出码 1）；第 2 轮：审阅退回：断言写反了；第 3 轮：审阅退回：还是不对');
    // 你点「继续」：不计数（自动的还是 3 次）
    await tasks.decideReview(dev.id, dev.version, 'rework', '我再说一句');
    expect(store.runs.autoReworkCount(dev.id)).toBe(3);
  });
});

describe('AU-00：完成判定', () => {
  it('开发助手什么都没报（没用 submit_result 说目标达成没有）：不送审，交给人', async () => {
    await setup();
    const taskId = await confirmPlan();
    await waitRun('实现');
    const work = runtime.latest('实现');
    withoutHandoff(work.request.runId);
    work.succeed({ 'src/a.ts': 'a\n' });
    await until(() => node(taskId, 'dev').gateStage, (s) => s === 'human', '交给人');
    expect(node(taskId, 'dev').statusReason).toBe(GOAL_MISSING);
    expect(runCount('审阅:实现')).toBe(0);
    // 任务列表看得出在等你：卡住 1 个
    expect(store.tasks.listTasks(10).find((t) => t.task.id === taskId)).toMatchObject({ waitingUnmet: 0, waitingStuck: 1, activeAgent: '开发助手' });
    expect(tasks.getTask(taskId).task.status).not.toBe('succeeded');
  });

  it('审阅必须对照原话交 requirementMet：说没做到不能 accept；计划不是由你的消息触发时，提示里写明按任务目标验收', async () => {
    await setup();
    const taskId = await confirmPlan();
    expect(store.requirements.current(taskId)).toMatchObject({ version: 1, source: 'none', body: '给登录页加「记住我」' });
    await waitRun('实现');
    runtime.latest('实现').succeed({ 'src/a.ts': 'a\n' });
    await waitRun('审阅:实现');
    const review = runtime.latest('审阅:实现');
    expect(review.request.prompt).toContain('验收依据：没有找到用户的原话，按任务目标验收：\n给登录页加「记住我」');
    const caller = gateway.authenticate(review.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
    expect(() => gateway.call(caller, 'submit_review', { decision: 'accept', reason: '看过了' })).toThrow();
    expect(() => gateway.call(caller, 'submit_review', { decision: 'accept', requirementMet: false, reason: '没做到' })).toThrow(/没做到时不能 accept/);
    submitReview(review, 'accept');
    review.succeed();
    await until(() => node(taskId, 'dev').status, (s) => s === 'succeeded', '通过');
  });

  it('桌面新建任务：你填的目标就是原话（来源「建任务时填写」）', async () => {
    await setup();
    const detail = await tasks.createTask({ rootPath: repo, goal: '加一个 hello 文件', idempotencyKey: 'au00-form' });
    expect(store.requirements.current(detail.task.id)).toMatchObject({ version: 1, kind: 'original', source: 'task_form', body: '加一个 hello 文件' });
    await waitRun('?');
    runtime.latest('?').succeed();
    await until(() => store.tasks.getSubtask(detail.subtask.id)!.status, (s) => s === 'review', '待验收');
  });

  it('三种结局：开发如实说没做到 → 「未达成」，下游不开工；你接受后节点成功但仍标未达成，任务完成后列表里不算「已完成」', async () => {
    await setup();
    const taskId = await confirmPlan();
    await waitRun('实现');
    const work = runtime.latest('实现');
    gateway.call(gateway.authenticate(work.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!, 'submit_result', { summary: '脚本不在仓库里', goalMet: false });
    work.succeed();
    await until(() => node(taskId, 'dev').gateStage, (s) => s === 'human', '交给人');
    expect(node(taskId, 'dev')).toMatchObject({ status: 'review', outcome: 'unmet' });
    expect(events.find((e) => e.type === 'gate.decided' && e.payload.outcome === 'human')?.payload).toMatchObject({ kind: 'unmet' });
    expect(node(taskId, 'docs').status).toBe('waiting_dependency');
    expect(tasks.getTask(taskId).plan!.nodes[0]!.actions).toMatchObject({ review: true, abandon: true });
    expect(store.tasks.listTasks(10).find((t) => t.task.id === taskId)).toMatchObject({ waitingUnmet: 1, waitingStuck: 0 });

    const dev = node(taskId, 'dev');
    await tasks.decideReview(dev.id, dev.version, 'accept', '先这样');
    await until(() => node(taskId, 'dev').status, (s) => s === 'succeeded', '你接受');
    expect(node(taskId, 'dev').outcome).toBe('unmet');
    await waitRun('写文档');
    runtime.latest('写文档').succeed({ 'docs.md': 'd\n' });
    await waitRun('审阅:写文档');
    submitReview(runtime.latest('审阅:写文档'), 'accept');
    runtime.latest('审阅:写文档').succeed();
    await until(() => store.tasks.getTask(taskId)!.status, (s) => s === 'succeeded', '任务结束');
    expect(store.tasks.listTasks(10).find((t) => t.task.id === taskId)).toMatchObject({ unmetClosed: 1, waitingUnmet: 0, waitingStuck: 0, activeAgent: null });
  });

  it('放弃未达成的节点：按失败处理，下游阻塞，任务不算完成；检查没过的节点是「卡住」，你让它重做后结局清空', async () => {
    await setup();
    const taskId = await confirmPlan();
    await waitRun('实现');
    const work = runtime.latest('实现');
    gateway.call(gateway.authenticate(work.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!, 'submit_result', { summary: '做不到', goalMet: false });
    work.succeed();
    await until(() => node(taskId, 'dev').gateStage, (s) => s === 'human', '交给人');
    tasks.recover(node(taskId, 'dev').id, node(taskId, 'dev').version, 'abandon');
    expect(node(taskId, 'dev')).toMatchObject({ status: 'failed', outcome: 'unmet', statusReason: '未达成，你放弃了这一步' });
    // 决定来源（3.8）：放弃这一步的状态事件记下是你
    expect(lastPayload('subtask.status_changed', node(taskId, 'dev').id)).toMatchObject({ to: 'failed', by: 'user' });
    await until(() => node(taskId, 'docs').status, (s) => s === 'blocked', '下游阻塞');
    expect(store.tasks.getTask(taskId)!.status).not.toBe('succeeded');

    await setup();
    // 检查命令没能运行（检查没过会先自动退回，4.7 第 1 条）
    const second = await confirmPlan({ executable: join(root, '不存在的程序'), args: [] });
    await waitRun('实现');
    runtime.latest('实现').succeed({ 'src/a.ts': 'a\n' });
    await until(() => node(second, 'dev').gateStage, (s) => s === 'human', '检查没能运行');
    expect(node(second, 'dev').outcome).toBe('stuck');
    await tasks.decideReview(node(second, 'dev').id, node(second, 'dev').version, 'rework', '修好测试');
    expect(node(second, 'dev').outcome).toBeNull();
    // 你点的「继续」记成你的决定，事件里也带
    const reworked = store.runs.reviewsOfRun(store.db.get<{ runId: string }>('SELECT run_id AS runId FROM run_reviews ORDER BY rowid DESC LIMIT 1')!.runId).at(-1);
    expect(reworked).toMatchObject({ decision: 'rework', reviewerRunId: null, decidedBy: 'user' });
    expect(lastPayload('review.decided', reworked!.id)).toEqual({ decision: 'rework', decidedBy: 'user' });
  });
});

// Willem 2026-12-04 09:46Z 选定（收紧：只读命令和测试放行）：2026-12-31 起审阅按项目授权判，带上授权类别；这里没有主对话，能代批的也问你。
// 0.4.0-ux.6 及之前只读的审阅助手的命令也能写文件；现在只读的、跑测试的才放行，别的问你
describe('Claude 审阅助手各类命令宿主怎么处理（Willem 2026-12-04 09:46Z 选定）', () => {
  const COMMANDS = ['rm a.txt', 'echo a > f', `node -e "require('fs').writeFileSync('f','a')"`, 'npm install', 'curl https://example.com', 'git commit -m x', 'pnpm test', 'cat .env'];
  const total = () => store.db.get<{ n: number }>(`SELECT count(*) AS n FROM approvals`)!.n;
  const audit = () => store.db.all<{ result: string }>(`SELECT result FROM audit_log WHERE action = 'approval.auto' ORDER BY id`).map((r) => r.result);

  async function handling(run: FakeRun, what: Omit<RuntimeApprovalRequest, 'nativeRequestId'>): Promise<string> {
    const before = total();
    const auditBefore = audit().length;
    let done = false;
    const answer = run.ask(what).finally(() => (done = true));
    const asked = new Promise<string>((resolve) => {
      const poll = () => {
        if (done) return;
        if (total() <= before) return void setTimeout(poll, 5);
        const row = store.db.get<{ routed_to: string | null; grant_op: string | null }>(`SELECT routed_to, grant_op FROM approvals ORDER BY requested_at DESC, rowid DESC LIMIT 1`)!;
        resolve(`${row.routed_to === 'coordinator' ? '交协调助手' : '问你'}:${row.grant_op}`);
      };
      poll();
    });
    const result = await Promise.race([answer, asked]);
    const code = audit().slice(auditBefore).join(',');
    return result === 'allow_once' ? `放行:${code}` : result === 'deny' ? `拒绝:${code}` : result;
  }

  const ALLOW = 'allow:run_command_in_worktree';
  for (const mode of ['worktree', 'current'] as const) {
    it(mode === 'current' ? '当前工作区' : '独立 worktree', async () => {
      await setup();
      if (mode === 'current') {
        const ws = store.tasks.getWorkspace(workspaceId)!;
        store.tasks.setWorkspaceMode(ws.id, ws.version, 'current');
      }
      await confirmPlan();
      await waitRun('实现');
      runtime.latest('实现').succeed({ 'src/remember.ts': 'export const remember = true;\n' });
      await waitRun('审阅:实现');
      const run = runtime.latest('审阅:实现');
      const cwd = run.request.cwd;
      expect(cwd === repo).toBe(mode === 'current');
      writeFileSync(join(cwd, '.env'), 'X=1\n');
      const got: Record<string, string> = {};
      for (const c of COMMANDS) got[c] = await handling(run, { kind: 'command', summary: `运行：${c}`, command: c, cwd });
      got['Read .env'] = await handling(run, { kind: 'permissions', summary: `读取（Read）：${join(cwd, '.env')}`, readPaths: [join(cwd, '.env')] });
      expect(got).toEqual({
        'rm a.txt': '问你:write',
        'echo a > f': '问你:write',
        [COMMANDS[2]!]: '问你:write',
        'npm install': '拒绝:deny:readonly_install',
        'curl https://example.com': '问你:network',
        'git commit -m x': mode === 'current' ? '拒绝:deny:git_write' : '问你:write',
        'pnpm test': `放行:${ALLOW}`,
        // 决定 3（2026-12-31）：第一次给变量名，还要读的问你
        'cat .env': '拒绝:deny:env_names',
        'Read .env': '问你:null',
      });
    });
  }
});
