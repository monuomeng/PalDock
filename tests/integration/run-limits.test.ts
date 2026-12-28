/**
 * 没人看着时的护栏（自主协作专项 AR-5，run_limits 组，评估开关后面）：任务到额度、时间、轮数的上限就停、说清楚做到哪，
 * 连着没有进展就停；批准过但结果不明的对外操作不直接重做；叫停以后一轮都不多开。执行器是假的，不花额度；库落盘，重启是真的重开。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOSING_NOTE, CoordinatorService, IntegrationService, McpGateway, PlanService, RecoveryService, ReviewGate, RunSupervisor, setEvalGroups, TaskGraphScheduler, TaskService, type Limits } from '@paldock/application';
import type { EvalGroup, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeApprovalRequest, RuntimeEvent, SubtaskRecord } from '@paldock/contracts';
import { LIMIT_REACHED, NO_PROGRESS } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportGoalMet, withoutHandoff } from './fake-handoff.js';

interface FakeRun {
  request: RunStartRequest;
  title: string;
  ended: boolean;
  /** 叫它停也没反应，直到被杀。 */
  stuck: boolean;
  steered: string[];
  /** 来问过的请求编号。 */
  asked: string[];
  emit(event: RuntimeEvent): void;
  spend(tokens: number): void;
  ask(command: string): Promise<string>;
  /** 审阅那一轮自己先交结论再结束。 */
  succeed(files?: Record<string, string>, said?: string | null): void;
}

class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  readonly runs: FakeRun[] = [];
  gateway!: McpGateway;

  async discover() {
    return { runtime: this.name, available: true, capabilities: { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false } };
  }

  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const review = /请审阅子任务「(.+?)」/.exec(request.prompt)?.[1];
    const coordinator = request.instructions?.includes('协调助手') || /^(用户说：|任务事件)/.test(request.prompt);
    const title = review ? `审阅:${review}` : coordinator ? '协调' : (/你负责的子任务：(.+)/.exec(request.prompt)?.[1] ?? /目标：\n做 (.+)/.exec(request.prompt)?.[1] ?? '?');
    const answers = new Map<string, (decision: string) => void>();
    let begun = false;
    const begin = () => {
      if (begun) return;
      begun = true;
      onEvent({ type: 'thread', threadId: request.resumeThreadId ?? `thr_${request.runId}` });
      onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
    };
    const run: FakeRun = {
      request,
      title,
      ended: false,
      stuck: false,
      steered: [],
      asked: [],
      emit: onEvent,
      spend: (tokens) => onEvent({ type: 'usage', usage: { inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }),
      ask: (command) =>
        new Promise((resolve) => {
          const nativeRequestId = `perm_${Math.random()}`;
          answers.set(nativeRequestId, resolve);
          run.asked.push(nativeRequestId);
          onEvent({ type: 'approval_request', request: { nativeRequestId, kind: 'command', summary: command, command, cwd: request.cwd } as RuntimeApprovalRequest });
        }),
      succeed: (files = {}, said = `${title} 完成`) => {
        if (run.ended) return;
        run.ended = true;
        for (const [path, content] of Object.entries(files)) writeFileSync(join(request.cwd, path), content);
        begin();
        if (said === null) withoutHandoff(request.runId);
        else reportGoalMet(this.gateway, request, said);
        onEvent({ type: 'completed', finalMessage: said });
      },
    };
    this.runs.push(run);
    setImmediate(begin);
    return {
      cancel: async () => {
        if (run.ended || run.stuck) return;
        run.ended = true;
        onEvent({ type: 'interrupted' });
      },
      steer: async (_id: string, text: string) => (run.steered.push(text), 'handed' as const),
      respondApproval: (id: string, decision: string) => answers.get(id)?.(decision),
      dispose: async () => void (run.ended = true),
    };
  }

  async checkTurn() {
    return { status: 'not_found' as const };
  }

  of(title: string): FakeRun[] {
    return this.runs.filter((r) => r.title === title);
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' }).trim();

let root: string;
let repo: string;
let runtime: FakeRuntime;
let store: Store;
let supervisor: RunSupervisor;
let integration: IntegrationService;
let coordinator: CoordinatorService;
let gateway: McpGateway;
let plans: PlanService;
let tasks: TaskService;
let sessionId: string;
let limits: Partial<Limits>;
const logs: string[] = [];

async function setup(groups: EvalGroup[], given: Partial<Limits> = {}) {
  setEvalGroups(groups);
  limits = { limitPollMs: 20, ...given };
  root = mkdtempSync(join(tmpdir(), 'paldock-limits-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  mkdirSync(join(root, 'data'));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  runtime = new FakeRuntime();
  await boot(false);
  sessionId = store.coordinator.createMainSession(store.tasks.ensureWorkspace('repo', repo).id, '默认会话').record.sessionId;
}

async function boot(restart: boolean) {
  const dataRoot = join(root, 'data');
  store = await openStore(dataRoot);
  const report = restart ? store.interruptActiveWork('服务重启', 'service_restarted') : undefined;
  let scheduler!: TaskGraphScheduler;
  let gate!: ReviewGate;
  const publish = (batch: PersistentEvent[]) => {
    scheduler.onEvents(batch);
    gate.onEvents(batch);
    coordinator.onEvents(batch);
  };
  const log = (message: string) => void logs.push(message);
  gateway = new McpGateway({ store, publish, plans: () => plans, coordinator: () => coordinator });
  runtime.gateway = gateway;
  supervisor = new RunSupervisor({
    store,
    runtimes: { claude: runtime },
    mcp: { gateway, server: (token) => ({ name: 'paldock', command: 'node', args: [], env: { PALDOCK_MCP_TOKEN: token } }) },
    dataRoot,
    publish,
    publishEphemeral: () => {},
    log,
    limits,
    onLimitReached: (taskId, text) => coordinator.hostSaysAbout(taskId, text),
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  integration = new IntegrationService({ store, supervisor, dataRoot, publish, log });
  gate = new ReviewGate({ store, supervisor, publish, log, integration, dataRoot });
  coordinator = new CoordinatorService({ store, supervisor, publish, log });
  plans = new PlanService({ store, scheduler, integration, supervisor, publish });
  tasks = new TaskService({ store, supervisor, scheduler, integration, dataRoot, publish });
  supervisor.start();
  if (report) await new RecoveryService({ store, supervisor, scheduler, gate, integration, coordinator, publish, log }).recover(report);
  else coordinator.start();
}

/** 模拟被杀：停掉执行器和定时器、关库，不跑正常退出的收尾；再按启动顺序重开。 */
async function restart() {
  await down();
  await boot(true);
}

async function down() {
  coordinator.stop();
  await supervisor.stop();
  await integration.idle();
  await new Promise((r) => setTimeout(r, 30));
  store.close();
}

afterEach(async () => {
  await down();
  setEvalGroups([]);
  const failures = logs.filter((l) => / failed/.test(l) && !/finished: failed/.test(l));
  logs.length = 0;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  expect(failures).toEqual([]);
});

async function until<T>(read: () => T, ok: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}（当前 ${JSON.stringify(value)}；日志 ${logs.join(' / ')}）`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const idle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

async function confirmPlan(nodes: { key: string; dependsOn?: string[]; check?: { executable: string; args: string[] } }[]): Promise<string> {
  const main = store.coordinator.getMainSession(sessionId)!;
  const proposer = store.runs.createRun({ subtaskId: main.subtaskId, sessionId, runtime: 'claude' }).record;
  const { plan } = await plans.propose(proposer.id, { title: '导出', goal: '加导出', nodes: nodes.map((n) => ({ role: 'developer', title: n.key, goal: `做 ${n.key}`, paths: [], dependsOn: [], ...n })) });
  store.runs.transitionRun(proposer.id, proposer.version, 'running');
  store.runs.transitionRun(proposer.id, proposer.version + 1, 'succeeded');
  await plans.confirm(plan.id, store.plans.getPlan(plan.id)!.version);
  return plan.taskId;
}
const node = (taskId: string, key: string): SubtaskRecord => store.tasks.listSubtasks(taskId).find((s) => s.nodeKey === key)!;
const started = (title: string, count = 1) => until(() => runtime.of(title)[count - 1], (r) => r !== undefined, `${title} 第 ${count} 次`).then((r) => r!);
const reaches = (taskId: string, key: string, status: string) => until(() => node(taskId, key), (s) => s.status === status, `${key} ${status}`);
/** PalDock 在提出任务的对话里说过的「到上限了」。 */
const said = (taskId: string) => store.messages.ofTask(taskId).map((m) => m.body).filter((b) => b.includes(LIMIT_REACHED));
const standing = (taskId: string, key: string) => tasks.getTask(taskId).plan!.nodes.find((n) => n.node.key === key)!.standing?.text;
/** 不算协调助手的：任务里开过几轮。 */
const teamRuns = () => runtime.runs.filter((r) => r.title !== '协调').length;

function review(run: FakeRun, decision: 'accept' | 'rework', reason = '对照原话做到了') {
  gateway.call(gateway.authenticate(run.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!, 'submit_review', { decision, requirementMet: decision === 'accept', reason });
  run.succeed();
}

describe('任务到上限就停', () => {
  it('额度：快到时请正在做的收尾一次，到了停下；两步都等你，下游不开，不为它开协调助手的轮，对话里说做到哪', async () => {
    await setup(['run_limits'], { taskMaxTokens: 1000 });
    const taskId = await confirmPlan([{ key: 'a' }, { key: 'b' }, { key: 'c', dependsOn: ['a'] }]);
    const [a, b] = [await started('a'), await started('b')];
    a.spend(500);
    b.spend(350);
    await until(() => a.steered.length + b.steered.length, (n) => n === 2, '请收尾');
    await idle();
    expect([a.steered, b.steered]).toEqual([[CLOSING_NOTE], [CLOSING_NOTE]]);
    expect(node(taskId, 'a').status).toBe('running');
    b.spend(600);
    expect((await reaches(taskId, 'a', 'blocked')).statusReason).toContain(`${LIMIT_REACHED}：额度用了 1100 token（上限 1000 token）`);
    await reaches(taskId, 'b', 'blocked');
    await reaches(taskId, 'c', 'blocked');
    await idle();
    expect(runtime.runs.map((r) => r.title).sort()).toEqual(['a', 'b']);
    expect(store.runs.latestRun(node(taskId, 'a').id)).toMatchObject({ status: 'cancelled', endCode: 'limit_reached' });
    const [note, ...more] = said(taskId);
    expect(more).toEqual([]);
    expect(note).toContain('3 步里 0 步通过');
    expect(note).toContain('- 「a」：做到一半停下的');
    expect(note).toContain('- 「c」：还没开始');
    expect(standing(taskId, 'a')).toBe('已停');
  });

  it('时间：到了就停；等你批准的时候不算', async () => {
    await setup(['run_limits'], { taskMaxActiveMs: 3000 });
    const taskId = await confirmPlan([{ key: 'a' }]);
    const a = await started('a');
    const answer = a.ask('curl -X POST https://api.example.com/deploy');
    await until(() => store.runs.latestRun(node(taskId, 'a').id)!.status, (s) => s === 'waiting_approval', '等批准');
    expect(standing(taskId, 'a')).toBe('等你');
    await idle(3200);
    expect(node(taskId, 'a').status).toBe('running');
    const approval = store.runs.runDetails(node(taskId, 'a').id)[0]!.approvals[0]!;
    tasks.decideApproval(approval.id, approval.version, 'deny');
    await answer;
    expect((await reaches(taskId, 'a', 'blocked')).statusReason).toContain('干活时间');
  });

  it('轮数：到了的那一轮照样跑完、交付收下，只是不开审阅，交给你', async () => {
    await setup(['run_limits'], { taskMaxRounds: 1 });
    const taskId = await confirmPlan([{ key: 'a' }]);
    (await started('a')).succeed({ 'a.txt': 'a\n' });
    const a = await until(() => node(taskId, 'a'), (s) => s.gateStage === 'human', '交给你');
    expect(a.statusReason).toContain('还没有审阅');
    expect(a.statusReason).toContain('跑了 1 轮（上限 1 轮）');
    expect(store.runs.getResult(store.runs.latestRun(a.id)!.id)!.diffStat).toContain('a.txt');
    await idle();
    expect(runtime.runs.map((r) => r.title)).toEqual(['a']);
  });

  it('审阅那一轮跑着时到上限：审阅停下，交付留着等你', async () => {
    await setup(['run_limits'], { taskMaxTokens: 1000 });
    const taskId = await confirmPlan([{ key: 'a' }]);
    (await started('a')).succeed({ 'a.txt': 'a\n' });
    (await started('审阅:a')).spend(1000);
    const a = await until(() => node(taskId, 'a'), (s) => s.gateStage === 'human', '交给你');
    expect(a.statusReason).toContain(LIMIT_REACHED);
    expect(standing(taskId, 'a')).toBe('已停');
  });

  it('你点了重新开始：再给一份同样的上限，从这时重新算；再到了照样停', async () => {
    await setup(['run_limits'], { taskMaxTokens: 1000 });
    const taskId = await confirmPlan([{ key: 'a' }]);
    (await started('a')).spend(1500);
    const blocked = await reaches(taskId, 'a', 'blocked');
    await idle(30);
    tasks.recover(blocked.id, blocked.version, 'resume');
    const again = await started('a', 2);
    again.spend(700);
    await idle();
    expect(node(taskId, 'a').status).toBe('running');
    again.spend(1000);
    await reaches(taskId, 'a', 'blocked');
    expect(said(taskId)).toHaveLength(2);
  });

  it('到上限停下以后重启两次：停着的不续做，一轮都不多开', async () => {
    await setup(['run_limits'], { taskMaxTokens: 1000 });
    const taskId = await confirmPlan([{ key: 'a' }, { key: 'b', dependsOn: ['a'] }]);
    (await started('a')).spend(1500);
    await reaches(taskId, 'a', 'blocked');
    const before = teamRuns();
    await restart();
    await restart();
    await idle();
    expect(teamRuns()).toBe(before);
    expect(node(taskId, 'a').status).toBe('blocked');
  });

  it('正停着、执行器还没退就断了：重启时推一次队列，这一步和排在后面的都不开；你点了恢复才接着做', async () => {
    await setup(['run_limits'], { taskMaxTokens: 1000, maxRunsPerTask: 1 });
    const taskId = await confirmPlan([{ key: 'a' }, { key: 'b' }]);
    const a = await started('a');
    a.stuck = true;
    a.spend(1500);
    await until(() => said(taskId), (m) => m.length === 1, '说到上限了');
    expect((await reaches(taskId, 'b', 'blocked')).statusReason).toContain(LIMIT_REACHED);
    expect(store.runs.latestRun(node(taskId, 'a').id)!.status).toBe('running');
    await restart();
    await idle();
    await restart();
    await idle();
    expect(teamRuns()).toBe(1);
    expect([node(taskId, 'a').status, node(taskId, 'b').status]).toEqual(['blocked', 'blocked']);
    const blocked = node(taskId, 'a');
    tasks.recover(blocked.id, blocked.version, 'resume');
    await started('a', 2);
  });

  /** 让头一次停执行器出错（记退出状态那一步写库失败），把日志里预料中的那条拿掉。 */
  const breakFirstStop = () => {
    const spy = vi.spyOn(store.runs, 'markExitPending').mockImplementationOnce(() => {
      throw new Error('写库出错');
    });
    return async () => {
      await until(() => logs.findIndex((l) => l.includes('写库出错')), (i) => i >= 0, '记了日志').then((i) => logs.splice(i, 1));
      spy.mockRestore();
    };
  };

  it('停其中一个时出错：别的照停，排着的照样交回，话照说一次；出错的那个过一会儿再停', async () => {
    await setup(['run_limits'], { taskMaxTokens: 1000, maxRunsPerTask: 2 });
    const taskId = await confirmPlan([{ key: 'a' }, { key: 'b' }, { key: 'c' }]);
    const a = await started('a');
    await started('b');
    const settled = breakFirstStop();
    a.spend(1500);
    for (const key of ['a', 'b', 'c']) expect((await reaches(taskId, key, 'blocked')).statusReason).toContain(LIMIT_REACHED);
    await settled();
    await idle();
    expect(said(taskId)).toHaveLength(1);
    expect(teamRuns()).toBe(2);
    expect(store.runs.latestRun(node(taskId, 'a').id)).toMatchObject({ status: 'cancelled', endCode: 'limit_reached' });
  });

  it('派下一轮时才发现到了上限、停别的又出错：这一步照样交回，话照说一次', async () => {
    await setup(['run_limits'], { taskMaxRounds: 2 });
    const taskId = await confirmPlan([{ key: 'a' }, { key: 'b' }]);
    const a = await started('a');
    await started('b');
    const settled = breakFirstStop();
    a.succeed({ 'a.txt': 'a\n' });
    expect((await until(() => node(taskId, 'a'), (s) => s.gateStage === 'human', '交给你')).statusReason).toContain('还没有审阅');
    expect((await reaches(taskId, 'b', 'blocked')).statusReason).toContain(LIMIT_REACHED);
    await settled();
    await idle();
    expect(said(taskId)).toHaveLength(1);
    expect(teamRuns()).toBe(2);
  });

  it('排着队时把轮数用完了：轮到它时不开，交回给你', async () => {
    await setup(['run_limits'], { taskMaxRounds: 2, maxRunsPerTask: 1, limitPollMs: 60_000 });
    const taskId = await confirmPlan([{ key: 'a' }, { key: 'b' }, { key: 'c' }]);
    (await started('a')).emit({ type: 'failed', message: '断了' });
    (await started('b')).emit({ type: 'failed', message: '断了' });
    expect((await reaches(taskId, 'c', 'blocked')).statusReason).toContain('跑了 2 轮（上限 2 轮）');
    await idle();
    expect(teamRuns()).toBe(2);
    expect(runtime.of('c')).toEqual([]);
    expect(said(taskId)).toHaveLength(1);
  });

  it('你点了两步重新开始：只再给一份；排着的那一步轮到时额度又用完了，不开，也不再多给一份', async () => {
    await setup(['run_limits'], { taskMaxTokens: 1000, maxRunsPerTask: 1, limitPollMs: 20 });
    const taskId = await confirmPlan([{ key: 'a' }, { key: 'b' }]);
    (await started('a')).spend(1500);
    const [a, b] = [await reaches(taskId, 'a', 'blocked'), await reaches(taskId, 'b', 'blocked')];
    await until(() => supervisor.isActive(a.id), (busy) => !busy, '收尾');
    // 只看轮到时查不查，不靠定时看
    (supervisor as unknown as { checkLimits: () => void }).checkLimits = () => {};
    tasks.recover(a.id, a.version, 'resume');
    tasks.recover(b.id, node(taskId, 'b').version, 'restart');
    const again = await started('a', 2);
    again.spend(1500);
    again.emit({ type: 'failed', message: '断了' });
    await until(() => node(taskId, 'b'), (s) => s.status === 'blocked' && s.version > b.version, 'b 交回');
    await idle();
    expect(node(taskId, 'b').statusReason).toContain(LIMIT_REACHED);
    expect(runtime.of('b')).toEqual([]);
    expect(store.audit.ofActor(`task:${taskId}`, 'task.limit').filter((e) => e.result === 'extend')).toHaveLength(1);
  });

  it('到上限停下的那一轮，工具令牌照旧作废', async () => {
    await setup(['run_limits'], { taskMaxTokens: 1000 });
    const taskId = await confirmPlan([{ key: 'a' }]);
    const a = await started('a');
    const token = a.request.mcpServer!.env.PALDOCK_MCP_TOKEN!;
    expect(gateway.authenticate(token)).toBeDefined();
    a.spend(1500);
    await reaches(taskId, 'a', 'blocked');
    await until(() => supervisor.isActive(node(taskId, 'a').id), (busy) => !busy, '收尾');
    expect(store.runs.latestRun(node(taskId, 'a').id)!.endCode).toBe('limit_reached');
    expect(gateway.authenticate(token)).toBeUndefined();
  });

  it('组关着：不看用量，不停也不说，页面上没有这几种状态', async () => {
    await setup([], { taskMaxTokens: 10, taskMaxRounds: 1 });
    const taskId = await confirmPlan([{ key: 'a' }]);
    const a = await started('a');
    a.spend(5000);
    await idle();
    expect(node(taskId, 'a').status).toBe('running');
    expect(standing(taskId, 'a')).toBeUndefined();
    a.succeed({ 'a.txt': 'a\n' });
    review(await started('审阅:a'), 'accept');
    await reaches(taskId, 'a', 'succeeded');
    expect(store.audit.ofActor(`task:${taskId}`, 'task.limit')).toEqual([]);
  });
});

describe('没有进展就停', () => {
  const FAIL = { executable: process.execPath, args: ['-e', 'process.exit(1)'] };

  it('连着两轮没有改动、说的也是老一套：不再退回，交给你', async () => {
    await setup(['run_limits']);
    const taskId = await confirmPlan([{ key: 'a', check: FAIL }]);
    (await started('a')).succeed({ 'a.txt': 'a\n' }, '已经按要求做完了');
    (await started('a', 2)).succeed({}, '已经按要求做完了。');
    const third = await started('a', 3);
    third.succeed({}, '已经按要求做完了');
    const a = await until(() => node(taskId, 'a'), (s) => s.gateStage === 'human', '交给你');
    expect(a.statusReason).toContain(NO_PROGRESS);
    expect(a.statusReason).toContain('检查没过（退出码 1）');
    expect(standing(taskId, 'a')).toBe('没有进展');
    await idle();
    expect(runtime.of('a')).toHaveLength(3);
  });

  it('审阅退回两次、两次都没改：第三次不再送审，省下那一轮审阅', async () => {
    await setup(['run_limits']);
    const taskId = await confirmPlan([{ key: 'a' }]);
    (await started('a')).succeed({ 'a.txt': 'a\n' }, '做完了');
    for (const n of [1, 2]) {
      review(await started('审阅:a', n), 'rework', '少了表头');
      (await started('a', n + 1)).succeed({}, '做完了');
    }
    const a = await until(() => node(taskId, 'a'), (s) => s.gateStage === 'human', '交给你');
    expect(a.statusReason).toContain(`${NO_PROGRESS}。它上一轮说：做完了`);
    await idle();
    expect(runtime.of('审阅:a')).toHaveLength(2);
  });

  it('说的一个字没变：停下；你说了怎么做以后重新数', async () => {
    await setup(['run_limits']);
    const taskId = await confirmPlan([{ key: 'a', check: FAIL }]);
    (await started('a')).succeed({}, '看过了');
    // 第一轮有交接，算有新结论；后两轮一个字没变
    (await started('a', 2)).succeed({}, '看过了');
    (await started('a', 3)).succeed({}, '看过了');
    const a = await until(() => node(taskId, 'a'), (s) => s.gateStage === 'human', '交给你');
    expect(a.statusReason).toContain(NO_PROGRESS);
    await tasks.decideReview(a.id, a.version, 'rework', '改用另一种写法');
    (await started('a', 4)).succeed({}, '看过了');
    const again = await until(() => node(taskId, 'a'), (s) => s.gateStage === 'human' && s.version > a.version, '再交给你');
    expect(again.statusReason).not.toContain(NO_PROGRESS);
  });

  it('每一轮都有新改动：照旧退回到上限才交给你', async () => {
    await setup(['run_limits']);
    const taskId = await confirmPlan([{ key: 'a', check: FAIL }]);
    for (const n of [1, 2, 3]) (await started('a', n)).succeed({ 'a.txt': `${n}\n` }, '做完了');
    const a = await until(() => node(taskId, 'a'), (s) => s.gateStage === 'human', '交给你');
    expect(a.statusReason).toContain('自动退回已经 2 次');
  });
});

describe('对外的操作结果不明', () => {
  const DEPLOY = 'npm publish';
  const pending = (taskId: string) => store.runs.runDetails(node(taskId, 'a').id).at(-1)!.approvals.findLast((a) => a.status === 'pending');

  it('批准以后、没收到结果就断了：续做时先请它核实；再来问时说清楚上次可能已经做过，不自动放行', async () => {
    await setup(['run_limits']);
    const taskId = await confirmPlan([{ key: 'a' }]);
    const a = await started('a');
    const first = a.ask(DEPLOY);
    const asked = await until(() => pending(taskId), (x) => x !== undefined, '来问');
    expect(asked!.background).not.toContain('之前批准过');
    tasks.decideApproval(asked!.id, asked!.version, 'allow_once');
    expect(await first).toBe('allow_once');
    await restart();
    const again = await started('a', 2);
    expect(again.request.prompt).toContain(`先用只读的办法核实，确认没做成再重新提出，不要直接再做一遍：\n- ${DEPLOY}`);
    let answered = false;
    void again.ask(DEPLOY).then(() => (answered = true));
    const second = await until(() => pending(taskId), (x) => x !== undefined, '再来问');
    expect(second!.background).toContain('同一条之前批准过，结果没有核实到，可能已经做过了');
    await idle();
    expect(answered).toBe(false);
  });

  it('做成了的：再来问时说清楚再批就是再做一遍；续做时不再请它核实', async () => {
    await setup(['run_limits']);
    const taskId = await confirmPlan([{ key: 'a' }]);
    const a = await started('a');
    const first = a.ask(DEPLOY);
    const asked = await until(() => pending(taskId), (x) => x !== undefined, '来问');
    tasks.decideApproval(asked!.id, asked!.version, 'allow_once');
    await first;
    a.emit({ type: 'approval_result', nativeRequestId: a.asked.at(-1)!, ok: true, detail: '退出码 0' });
    expect(store.runs.getApproval(asked!.id)!.outcome).toBe('succeeded');
    void a.ask(DEPLOY);
    const second = await until(() => pending(taskId), (x) => x !== undefined, '再来问');
    expect(second!.background).toContain('已经批准并做成过一次');
    await restart();
    expect((await started('a', 2)).request.prompt).not.toContain('先用只读的办法核实');
  });
});

/**
 * 叫停后新增派工为 0（Codex 补充第 4 条）：在一份计划能停下的每个地方叫停，迟到的交付、审阅结论都送到，再重启两次，
 * 数叫停以后执行器又起了几次。真的走派工、闸门、合并、调度、恢复。
 */
describe('叫停后新增派工为 0', () => {
  const CHAIN = [{ key: 'a' }, { key: 'b' }, { key: 'c', dependsOn: ['a', 'b'] }];
  const points: Record<string, (taskId: string) => Promise<void>> = {
    '两步都在做': async () => void (await Promise.all([started('a'), started('b')])),
    '一步在等批准': async (taskId) => {
      void (await started('a')).ask('npm publish');
      await until(() => store.runs.latestRun(node(taskId, 'a').id)!.status, (s) => s === 'waiting_approval', '等批准');
    },
    '一步在审': async () => {
      (await started('a')).succeed({ 'a.txt': 'a\n' });
      await started('审阅:a');
    },
    '刚退回重做': async () => {
      (await started('a')).succeed({ 'a.txt': 'a\n' });
      review(await started('审阅:a'), 'rework', '少了表头');
    },
    '审阅刚通过、在合并': async () => {
      await started('b');
      (await started('a')).succeed({ 'a.txt': 'a\n' });
      review(await started('审阅:a'), 'accept');
    },
    '排在并发后面': async () => void (await started('a')),
  };
  for (const groups of [[], ['run_limits']] as EvalGroup[][])
    for (const [what, reach] of Object.entries(points))
      it(`${what}时叫停${groups.length > 0 ? '（组开着）' : ''}`, async () => {
        await setup(groups, what === '排在并发后面' ? { maxRunsPerTask: 1 } : {});
        const taskId = await confirmPlan(CHAIN);
        await reach(taskId);
        tasks.cancelTask(taskId);
        const before = teamRuns();
        // 迟到的都送到：干活的说做完了，审阅的说通过
        for (const run of runtime.runs) if (run.title !== '协调') run.succeed(run.title.startsWith('审阅') ? {} : { 'late.txt': 'x\n' });
        await idle();
        await restart();
        await idle();
        await restart();
        await idle();
        expect(teamRuns() - before).toBe(0);
        expect(store.tasks.listSubtasks(taskId).map((s) => s.status).filter((s) => !['cancelled', 'succeeded'].includes(s))).toEqual([]);
      });

  for (const groups of [[], ['run_limits', 'host_progress', 'lean_rounds']] as EvalGroup[][])
    for (const stop of [true, false])
      it(`协调助手正为它的阻塞开着一轮时${stop ? '叫停：重启两次都不重开那一轮，一轮都不多开' : '重启（没叫停）：那一轮放回队列'}${groups.length > 0 ? '（组开着）' : ''}`, async () => {
        await setup(groups);
        const taskId = await confirmPlan([{ key: 'a' }]);
        (await started('a')).emit({ type: 'failed', message: '断了' });
        const round = await started('协调');
        expect(round.request.prompt).toContain('任务事件');
        const wake = store.coordinator.runningWake(sessionId)!;
        expect(store.coordinator.wakeTask(wake.id)).toBe(taskId);
        if (stop) tasks.cancelTask(taskId);
        const before = runtime.runs.length;
        for (let i = 0; i < 2; i++) {
          await restart();
          await idle();
        }
        // 没叫停的放回队列（自动唤醒有最短间隔，不一定马上开），叫停了的作废：不是因为间隔才没开
        if (!stop) return expect(['pending', 'running']).toContain(store.coordinator.getWake(wake.id)!.status);
        expect(runtime.runs.length - before).toBe(0);
        expect(store.coordinator.getWake(wake.id)!.status).toBe('dropped');
        expect(store.coordinator.nextPendingWake(sessionId)).toBeUndefined();
      });
});
