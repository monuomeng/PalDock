/**
 * 0.6.0-p6.2：做到一半停下来的几种情况，接着做时不重做、不重复花额度、不重复对外操作（离线）。
 * 额度用完（A2）、审阅没做成（B3）、批准过没收到结果的对外操作（B2）。模拟执行器由测试控制每一轮怎么结束。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { IntegrationService, McpGateway, PlanService, resumePrompt, ReviewGate, RunSupervisor, TaskGraphScheduler, TaskService } from '@paldock/application';
import type { CheckCommand, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeApprovalRequest, RuntimeEvent, SubtaskRecord } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { expectSendableEvents } from './sendable-events.js';
import { splitReason } from '@paldock/domain';
import { reportGoalMet } from './fake-handoff.js';

interface FakeRun {
  request: RunStartRequest;
  /** 工作 Run 是节点标题，审阅 Run 是「审阅:标题」。 */
  title: string;
  ended: boolean;
  succeed(files?: Record<string, string>): void;
  /** 没做成就结束：执行器报错，或中断。 */
  end(event: Extract<RuntimeEvent, { type: 'failed' | 'interrupted' | 'disconnected' }>): void;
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
      end: (event) => {
        if (run.ended) return;
        run.ended = true;
        begin();
        onEvent(event);
      },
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
    setImmediate(begin);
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
  root = mkdtempSync(join(tmpdir(), 'paldock-p62-stuck-'));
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
  tasks = new TaskService({ store, supervisor, scheduler, gate, dataRoot, publish });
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
const runCount = (title: string) => runtime.runs.filter((r) => r.title === title).length;
const waitRun = (title: string, count = 1) => until(() => runCount(title), (n) => n >= count, `${title} 第 ${count} 次开始`);

/** 以审阅助手的身份交结论（令牌来自这次审阅 Run 注入的 MCP 服务器）。 */
function submitReview(run: FakeRun, decision: 'accept' | 'rework', reason?: string) {
  const caller = gateway.authenticate(run.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
  expect(caller.role).toBe('reviewer');
  return gateway.call(caller, 'submit_review', { decision, requirementMet: decision === 'accept', reason: reason ?? '对照原话做到了' }) as { commitSha: string };
}


const actions = (taskId: string) => tasks.getTask(taskId).plan!.nodes[0]!.actions;
/** 会不会自己又开一轮：等一下再数。 */
async function noMore(count: number): Promise<void> {
  await new Promise((r) => setTimeout(r, 200));
  expect(runtime.runs.map((r) => r.title)).toHaveLength(count);
}
/** 说给人看的那半句（原文在细节里）。 */
const said = (taskId: string) => splitReason(node(taskId, 'dev').statusReason!).text;

describe('额度用完（A2）', () => {
  const resetsAt = new Date(new Date().setHours(17, 0, 0, 0) + 24 * 3600_000).toISOString();

  it('写明是额度、什么时候恢复；不自己续；点「继续」在同一个会话里接着做', async () => {
    await setup();
    const taskId = await confirmPlan();
    await waitRun('实现');
    const first = runtime.latest('实现');
    first.end({ type: 'failed', message: "You've hit your session limit · resets 5pm", kind: 'quota', resetsAt });
    await until(() => node(taskId, 'dev').status, (s) => s === 'blocked', '停下');
    expect(said(taskId)).toMatch(/这一轮没做完：额度用完了，.*17:00 恢复$/);
    expect(actions(taskId)).toMatchObject({ resume: true, restart: true, abandon: true });
    await noMore(1);

    const dev = node(taskId, 'dev');
    tasks.recover(dev.id, dev.version, 'resume');
    await until(() => runtime.runs.length, (n) => n === 2, '接着做');
    const again = runtime.runs[1]!;
    expect(again.request.resumeThreadId).toBe(`thr_${first.request.runId}`);
    expect(store.runs.getRun(again.request.runId)!.resumesRunId).toBe(first.request.runId);
  });

  it.each(["You've hit your weekly limit · resets Mon 12:00am", 'Credit balance is too low', "You're out of usage credits"])('执行器只给了原文「%s」，也认得出是额度', async (message) => {
    await setup();
    const taskId = await confirmPlan();
    await waitRun('实现');
    runtime.latest('实现').end({ type: 'failed', message });
    await until(() => node(taskId, 'dev').status, (s) => s === 'blocked', '停下');
    expect(said(taskId)).toContain('额度用完了');
    expect(actions(taskId).resume).toBe(true);
  });

  it('别的报错照旧：没有「继续」，只能重新开始', async () => {
    await setup();
    const taskId = await confirmPlan();
    await waitRun('实现');
    runtime.latest('实现').end({ type: 'failed', message: 'stream disconnected before completion' });
    await until(() => node(taskId, 'dev').status, (s) => s === 'blocked', '停下');
    expect(said(taskId)).not.toContain('额度');
    expect(actions(taskId)).toMatchObject({ resume: false, restart: true });
  });
});

describe('审阅没做成（B3）', () => {
  /** 做完、送审，审阅那一轮按 how 结束；返回送审时的提交。 */
  async function reviewEnds(how: (review: FakeRun) => void): Promise<{ taskId: string; commit: string }> {
    await setup();
    const taskId = await confirmPlan();
    await waitRun('实现');
    runtime.latest('实现').succeed({ 'src/a.ts': 'a\n' });
    await waitRun('审阅:实现');
    how(runtime.latest('审阅:实现'));
    await until(() => node(taskId, 'dev').gateStage, (s) => s === 'human', '交给人');
    return { taskId, commit: store.runs.getResult(store.runs.latestRun(node(taskId, 'dev').id)!.id)!.commitSha! };
  }

  it.each<[string, (review: FakeRun) => void]>([
    ['额度用完', (r) => r.end({ type: 'failed', message: "You've hit your session limit", kind: 'quota' })],
    ['报错', (r) => r.end({ type: 'failed', message: 'stream disconnected before completion' })],
    ['中断', (r) => r.end({ type: 'interrupted' })],
    ['执行器自己退了', (r) => r.end({ type: 'disconnected', message: 'Claude Code 意外退出（1）', kind: 'exited' })],
    ['没给结论', (r) => r.succeed()],
  ])('%s：可以「再审一次」，审的是同一次交付，开发不重跑；点了才起', async (_, how) => {
    const { taskId, commit } = await reviewEnds(how);
    expect(actions(taskId)).toMatchObject({ reviewAgain: true, review: true });
    await noMore(2);

    const dev = node(taskId, 'dev');
    tasks.recover(dev.id, dev.version, 'review');
    await waitRun('审阅:实现', 2);
    expect(node(taskId, 'dev')).toMatchObject({ status: 'review', gateStage: 'review' });
    expect(actions(taskId).reviewAgain).toBeUndefined();
    const review = runtime.latest('审阅:实现');
    expect(review.request.prompt).toContain(commit);
    // 点两下只起一次
    expect(() => tasks.recover(dev.id, dev.version, 'review')).toThrow();
    submitReview(review, 'accept');
    review.succeed();
    await until(() => node(taskId, 'dev').status, (s) => s === 'succeeded', '审过了');
    await waitRun('写文档');
    expect([runCount('实现'), runCount('审阅:实现'), store.runs.autoReworkCount(dev.id)]).toEqual([1, 2, 0]);
  });

  it('又没审成：再给一次「再审一次」，也不自己重试', async () => {
    const { taskId } = await reviewEnds((r) => r.end({ type: 'failed', message: "You've hit your session limit", kind: 'quota' }));
    const dev = node(taskId, 'dev');
    tasks.recover(dev.id, dev.version, 'review');
    await waitRun('审阅:实现', 2);
    runtime.latest('审阅:实现').end({ type: 'failed', message: "You've hit your session limit", kind: 'quota' });
    await until(() => node(taskId, 'dev').gateStage, (s) => s === 'human', '又交给人');
    expect(said(taskId)).toContain('额度用完了');
    expect(actions(taskId).reviewAgain).toBe(true);
    await noMore(3);
  });

  it('审阅给过结论、要他来定的：没有「再审一次」，硬点也不行', async () => {
    const { taskId } = await reviewEnds((r) => {
      submitReview(r, 'rework', '需先通过正常权限/工作目录配置流程解决写入受限，不得绕过拒绝');
      r.succeed();
    });
    expect(actions(taskId).reviewAgain).toBeUndefined();
    const dev = node(taskId, 'dev');
    expect(() => tasks.recover(dev.id, dev.version, 'review')).toThrow('不用再审');
    await noMore(2);
  });
});

describe('批准过、没收到结果的对外操作（B2）', () => {
  const PUBLISH = 'npm publish --access public';
  const ask = (run: FakeRun) => run.ask({ kind: 'command', summary: `运行：${PUBLISH}`, command: PUBLISH, cwd: run.request.cwd, detail: PUBLISH });
  const pending = () => store.runs.pendingApprovalsOfWorkspace(workspaceId);

  /** 做到要发布、他批准了，还没收到结果就断了，他点「继续」；ask 为 false 时没有这一步。返回续做的那一轮。 */
  async function resumed(asks: boolean): Promise<{ taskId: string; again: FakeRun }> {
    await setup();
    const taskId = await confirmPlan();
    await waitRun('实现');
    const first = runtime.latest('实现');
    if (asks) {
      const decided = ask(first);
      const [approval] = await until(pending, (list) => list.length === 1, '审批');
      expect(approval!.background ?? '').not.toContain('可能已经做过');
      await tasks.decideApproval(approval!.id, approval!.version, 'allow_once');
      expect(await decided).toBe('allow_once');
    }
    first.end({ type: 'interrupted' });
    await until(() => node(taskId, 'dev').status, (s) => s === 'blocked', '断了');
    const dev = node(taskId, 'dev');
    tasks.recover(dev.id, dev.version, 'resume');
    await until(() => runtime.runs.length, (n) => n === 2, '接着做');
    return { taskId, again: runtime.runs[1]! };
  }

  it('续做的提示词里写明可能已经做过；又来问同一条时审批卡也写明', async () => {
    const { again } = await resumed(true);
    expect(again.request.prompt).toContain('可能已经做过了');
    expect(again.request.prompt).toContain(`- 运行：${PUBLISH}`);
    void ask(again);
    const [approval] = await until(pending, (list) => list.length === 1, '又问');
    expect(approval!.background).toContain('同一条之前批准过，结果没有核实到，可能已经做过了');
  });

  it('没有这种记录时：续做的提示词一个字不变', async () => {
    const { taskId, again } = await resumed(false);
    // 前面是工作方式和授权（不归这里管），任务这一段到结尾一个字不多
    expect(again.request.prompt.endsWith(`\n\n${resumePrompt(node(taskId, 'dev').goal)}`)).toBe(true);
  });
});
