/**
 * 成员的工作轮正常结束却没交 submit_result（监督线程 2026-12-10，第二次探针 Q1 Claude 测试成员就是这样停住的）：
 * 评估开关开着时，宿主在同一个会话里追一句让它交，每个工作轮最多一次；追问那一轮还是没交，照旧交给你。
 * 开关关着时和以前一样直接交给你。执行器是本地假的（云端不碰真实执行器）。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CARRIED_NOTE, carryWake, CoordinatorService, HANDOFF_NUDGE_PROMPT, IntegrationService, McpGateway, NUDGE_NOTE, PlanService, ReviewGate, RunSupervisor, setCoordinatorEval, setEvalGroups, TaskGraphScheduler, type McpCaller } from '@paldock/application';
import type { PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeEvent, SubtaskRecord } from '@paldock/contracts';
import { REASON } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { expectSendableEvents } from './sendable-events.js';

/** 每一轮工作 Run 里助手做的事（第几轮从 1 数）；要交接自己调 submit_result，不调就是没交。 */
let onWork: (caller: McpCaller, round: number, cwd: string) => void = () => {};
const prompts: string[] = [];
const resumed: (string | undefined)[] = [];
/** 协调助手每一轮的提示词（交给你、进度这些唤醒开的轮）。 */
const coordinatorPrompts: string[] = [];
/** 协调助手接下来几轮跑不成（每轮减一）。 */
let coordinatorFails = 0;

/**
 * 每个用例一个：拿的是那个用例自己的库和网关（模块级的 store 到下一个用例就换了）。
 * 收尾时 retire()：还没跑的回调直接不做（2026-12-18 全量跑出过一次：上一个用例留下的回调读到下一个用例的库，getRun 为空）。
 */
class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  private retired = false;
  constructor(
    private readonly store: Store,
    private readonly gateway: McpGateway,
  ) {}
  retire(): void {
    this.retired = true;
  }
  async discover() {
    return { runtime: this.name, available: true, capabilities: { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false } };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const { store, gateway } = this;
    setImmediate(() => {
      if (this.retired) return;
      onEvent({ type: 'thread', threadId: request.resumeThreadId ?? `thr_${request.runId}` });
      // 协调助手的对话回合：只记提示词，直接答完
      if (store.tasks.getTask(store.tasks.getSubtask(store.runs.getRun(request.runId)!.subtaskId)!.taskId)?.kind === 'conversation') {
        coordinatorPrompts.push(request.prompt);
        if (coordinatorFails-- > 0) return onEvent({ type: 'failed', message: '执行器断了' });
        return onEvent({ type: 'completed', finalMessage: '好的' });
      }
      const caller = gateway.authenticate(request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
      if (/请审阅子任务/.test(request.prompt)) gateway.call(caller, 'submit_review', { decision: 'accept', requirementMet: true, reason: '看过了' });
      else {
        prompts.push(request.prompt);
        resumed.push(request.resumeThreadId);
        onWork(caller, prompts.length, request.cwd);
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
let store: Store;
let supervisor: RunSupervisor;
let gateway: McpGateway;
let plans: PlanService;
let proposerRunId: string;
let workspaceId: string;
let sessionId: string;
let coordinator: CoordinatorService;
let runtime: FakeRuntime | undefined;
let closing = false;
const events: PersistentEvent[] = [];

async function setup(evalOn: boolean, mode: 'current' | 'worktree' = 'worktree') {
  root = mkdtempSync(join(tmpdir(), 'paldock-nudge-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  const data = join(root, 'data');
  mkdirSync(data);
  setCoordinatorEval(evalOn);
  store = await openStore(data);
  let scheduler: TaskGraphScheduler;
  let gate: ReviewGate;
  const publish = (batch: PersistentEvent[]) => {
    if (closing) return;
    events.push(...batch);
    scheduler.onEvents(batch);
    gate.onEvents(batch);
    coordinator.onEvents(batch);
  };
  const log = () => {};
  gateway = new McpGateway({ store, publish, plans: () => plans });
  runtime = new FakeRuntime(store, gateway);
  supervisor = new RunSupervisor({
    store,
    runtimes: { claude: runtime },
    mcp: { gateway, server: (token) => ({ name: 'paldock', command: 'node', args: [], env: { PALDOCK_MCP_TOKEN: token } }) },
    dataRoot: data,
    publish,
    publishEphemeral: () => {},
    log,
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  gate = new ReviewGate({ store, supervisor, publish, log, integration: new IntegrationService({ store, supervisor, dataRoot: data, publish, log }) });
  plans = new PlanService({ store, scheduler, supervisor, publish });
  coordinator = new CoordinatorService({ store, supervisor, publish, log, now: () => Date.now() });
  const ws = store.tasks.ensureWorkspace('repo', repo);
  workspaceId = mode === 'current' ? store.tasks.setWorkspaceMode(ws.id, ws.version, 'current').record.id : ws.id;
  // 计划由这个对话里的协调助手提出：任务的唤醒落回这个对话
  const main = store.coordinator.createMainSession(workspaceId, '默认会话').record;
  sessionId = main.sessionId;
  proposerRunId = store.runs.createRun({ subtaskId: main.subtaskId, sessionId: main.sessionId, runtime: 'claude' }).record.id;
}

afterEach(async () => {
  setCoordinatorEval(false);
  closing = true;
  coordinator?.stop();
  await supervisor?.stop();
  runtime?.retire();
  runtime = undefined;
  expectSendableEvents(store);
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  closing = false;
  prompts.length = 0;
  resumed.length = 0;
  coordinatorPrompts.length = 0;
  coordinatorFails = 0;
  events.length = 0;
  onWork = () => {};
});

async function until<T>(read: () => T, ok: (value: T) => boolean, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}（当前 ${JSON.stringify(value)}）`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function runTask(role = 'researcher'): Promise<{ taskId: string; subtask: () => SubtaskRecord }> {
  const goal = '核对 docs/report.md 里的数字';
  const { plan } = await plans.propose(proposerRunId, { title: '核对', goal, nodes: [{ key: 'check', role, title: '核对报告', goal, paths: [], dependsOn: [] }] });
  await plans.confirm(plan.id, store.plans.getPlan(plan.id)!.version);
  return { taskId: plan.taskId, subtask: () => store.tasks.listSubtasks(plan.taskId).find((s) => s.nodeKey === 'check')! };
}

const handedToYou = (s: SubtaskRecord) => s.status === 'review' && s.gateStage === 'human';
const done = (taskId: string) => until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
const submit = (caller: McpCaller) => gateway.call(caller, 'submit_result', { summary: '数字都对得上', goalMet: true });
const runsOf = (subtaskId: string) => store.runs.runDetails(subtaskId, { messages: false }).map((d) => d.run);
const nudges = (runId: string) => store.audit.ofActor(`run:${runId}`, 'handoff.nudge');

describe('没交 submit_result 时宿主追问一次', { timeout: 30_000 }, () => {
  it('开关开着：第一轮没交 → 同一个会话追一句（只要交接），记审计和自动处理记录；交了照常判，任务完成', async () => {
    await setup(true);
    onWork = (caller, round) => {
      if (round === 2) submit(caller);
    };
    const { taskId, subtask } = await runTask();
    await done(taskId);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.endsWith(HANDOFF_NUDGE_PROMPT)).toBe(true);
    const [first, second] = runsOf(subtask().id);
    expect(resumed[1]).toBe(`thr_${first!.id}`);
    expect(second!.resumesRunId).toBe(first!.id);
    expect(nudges(first!.id)).toHaveLength(1);
    expect(nudges(second!.id)).toEqual([]);
    // 派工记录：闸门派的续做；节点上写过追问的说明；自动处理记录单一行
    expect(store.dispatches.ofSubtask(subtask().id).map((d) => `${d.kind}:${d.origin}`)).toEqual(['work:coordinator', 'resume:gate']);
    expect(events.some((e) => e.type === 'subtask.status_changed' && e.aggregateId === subtask().id && e.payload.reason === NUDGE_NOTE)).toBe(true);
    expect(store.autoDecisions.list(workspaceId, 20).filter((d) => d.reason === NUDGE_NOTE)).toHaveLength(1);
    // 追问不算检查或审阅退回
    expect(store.runs.autoReworkCount(subtask().id)).toBe(0);
  });

  it('开关开着：追问那一轮还是没交 → 照旧交给你（没说目标达成没有，卡住），不再追第二次', async () => {
    await setup(true);
    const { subtask } = await runTask();
    await until(subtask, handedToYou, '交给你');
    expect(prompts).toHaveLength(2);
    expect(subtask()).toMatchObject({ outcome: 'stuck', statusReason: REASON.goalMissing });
    const [first, second] = runsOf(subtask().id);
    expect(nudges(first!.id)).toHaveLength(1);
    expect(nudges(second!.id)).toEqual([]);
    // 交给你以后这一步不会再自己开一轮：没有在跑的、也没有排着的（不靠等一段时间看会不会起来）
    expect(supervisor.liveRunId(subtask().id)).toBeUndefined();
    expect(supervisor.queuedPurpose(subtask().id)).toBeUndefined();
  });

  it('开关开着、共享当前分支：判的是上一轮的交付，上一轮越界的文件照样算越界，不会因为追问那一轮没改东西就漏掉', async () => {
    await setup(true, 'current');
    onWork = (caller, round, cwd) => {
      if (round === 1) writeFileSync(join(cwd, 'notes.txt'), '临时记下的数字\n');
      else submit(caller);
    };
    const { subtask } = await runTask('tester');
    await until(subtask, handedToYou, '交给你');
    expect(prompts).toHaveLength(2);
    expect(subtask().statusReason).toContain('越出交付范围：notes.txt');
    const [, second] = runsOf(subtask().id);
    expect(store.runs.getResult(second!.id)!.outOfScope).toEqual([]);
  });

  it('开关关着：和以前一样，没交就直接交给你，不追问、不记审计', async () => {
    await setup(false);
    const { subtask } = await runTask();
    await until(subtask, handedToYou, '交给你');
    expect(subtask()).toMatchObject({ outcome: 'stuck', statusReason: REASON.goalMissing });
    expect(prompts).toHaveLength(1);
    expect(nudges(runsOf(subtask().id)[0]!.id)).toEqual([]);
  });
});

describe('交给你那次不单开一轮协调助手，只记进度（评估开关）', { timeout: 30_000 }, () => {
  const wakes = () => store.coordinator.listWakes(sessionId, 20).reverse();

  it('开关开着：交给你时记一条只记进度的唤醒、不开轮；你下次在对话里说话时那一轮开头带上它，带过的不再带', async () => {
    await setup(true);
    const { subtask } = await runTask();
    await until(subtask, handedToYou, '交给你');
    const handed = await until(wakes, (w) => w.some((x) => x.summary.includes('交给用户处理')), '交给你的唤醒');
    expect(handed.find((x) => x.summary.includes('交给用户处理'))).toMatchObject({ status: 'dropped', note: CARRIED_NOTE, handling: 'kept' });
    // 协调助手只从待处理的唤醒开轮：没有待处理、也没有在跑的唤醒，就不会为它开轮（不靠等一段时间看会不会起来）
    expect(store.coordinator.nextPendingWake(sessionId)).toBeUndefined();
    expect(store.coordinator.runningWake(sessionId)).toBeUndefined();
    expect(coordinatorPrompts).toEqual([]);
    coordinator.send(sessionId, '那一步怎么了？', 'k-ask');
    await until(() => coordinatorPrompts.length, (n) => n === 1, '协调助手开轮');
    expect(coordinatorPrompts[0]).toContain('（这之前还有 1 条进度，只记下了、没有单开一轮）');
    expect(coordinatorPrompts[0]).toContain('节点「核对报告」交给用户处理');
    expect(coordinatorPrompts[0]).toContain('那一步怎么了？');
    const asked = wakes().find((w) => w.trigger === 'user_message')!;
    await until(() => store.coordinator.getWake(asked.id)?.status, (s) => s === 'done', '这一轮结束');
    expect(wakes().find((x) => x.summary.includes('交给用户处理'))).toMatchObject({ note: `已带给唤醒 #${asked.id}`, handling: 'told', intoWake: asked.id });
    coordinator.send(sessionId, '好的', 'k-ok');
    await until(() => coordinatorPrompts.length, (n) => n === 2, '第二轮');
    expect(coordinatorPrompts[1]).not.toContain('只记下了');
  });

  it('攒了很多条：逐条只列最近 50 条，前面说清另有几条；一轮最多取 200 条，剩下的下一轮接着带', async () => {
    await setup(true);
    for (let i = 1; i <= 230; i++) {
      const wake = store.coordinator.addWake({ sessionId, trigger: 'task_event', summary: `第 ${i} 条。`, dedupeKey: `many-${i}` })!.record;
      carryWake(store, wake.id);
    }
    coordinator.send(sessionId, '怎么样了？', 'k-many-1');
    await until(() => coordinatorPrompts.length, (n) => n === 1, '第一轮');
    expect(coordinatorPrompts[0]).toContain('- 另有 150 条更早的没列');
    expect(coordinatorPrompts[0]!.match(/^- 第 \d+ 条。$/gm)).toEqual(Array.from({ length: 50 }, (_, i) => `- 第 ${151 + i} 条。`));
    await until(() => store.coordinator.runningWake(sessionId), (w) => !w, '第一轮结束');
    coordinator.send(sessionId, '还有吗？', 'k-many-2');
    await until(() => coordinatorPrompts.length, (n) => n === 2, '第二轮');
    expect(coordinatorPrompts[1]!.match(/^- 第 \d+ 条。$/gm)).toHaveLength(30);
    expect(coordinatorPrompts[1]).not.toContain('- 另有');
  });

  it('开关开着：带着进度的那一轮没跑成，下一轮照样带上，不丢', async () => {
    await setup(true);
    const { subtask } = await runTask();
    await until(subtask, handedToYou, '交给你');
    coordinatorFails = 1;
    const first = coordinator.send(sessionId, '那一步怎么了？', 'k-1')!;
    await until(() => store.coordinator.getWake(first.wakeId)?.status, (s) => s === 'failed', '第一轮没跑成');
    expect(wakes().find((x) => x.summary.includes('交给用户处理'))).toMatchObject({ note: CARRIED_NOTE, handling: 'kept' });
    coordinator.send(sessionId, '还在吗？', 'k-2');
    await until(() => coordinatorPrompts.length, (n) => n === 2, '第二轮');
    expect(coordinatorPrompts[1]).toContain('节点「核对报告」交给用户处理');
  });

  it('只开 host_progress：两步的任务只在收工时开一轮，开头有宿主写的两步现状和交接', async () => {
    await setup(false);
    setEvalGroups(['host_progress']);
    onWork = (caller) => submit(caller);
    const nodes = ['查数', '复核'].map((title, i) => ({ key: `n${i}`, role: 'researcher', title, goal: 'g', paths: [], dependsOn: i ? ['n0'] : [] }));
    const { plan } = await plans.propose(proposerRunId, { title: '两步', goal: 'g', nodes });
    await plans.confirm(plan.id, store.plans.getPlan(plan.id)!.version);
    await done(plan.taskId);
    await until(() => wakes().at(-1), (w) => w?.status === 'done' && w.summary.includes('全部节点已通过'), '收工那一轮');
    expect(coordinatorPrompts).toHaveLength(1);
    expect(coordinatorPrompts[0]).toContain('（已收工）：2 步里 2 步通过');
    for (const title of ['查数', '复核']) expect(coordinatorPrompts[0]).toMatch(new RegExp(`「${title}」（.+）已通过。交接：数字都对得上`));
    expect(coordinatorPrompts[0]).toContain('全部节点已通过');
  });

  it('开关开着：步骤通过这类进度唤醒照常开轮，提示里多一句只更新进度、不用读文件核对', async () => {
    await setup(true);
    onWork = (caller) => submit(caller);
    const { plan } = await plans.propose(proposerRunId, {
      title: '两步',
      goal: 'g',
      nodes: [
        { key: 'a', role: 'researcher', title: '查数', goal: 'g', paths: [], dependsOn: [] },
        { key: 'b', role: 'researcher', title: '复核', goal: 'g', paths: [], dependsOn: ['a'] },
      ],
    });
    await plans.confirm(plan.id, store.plans.getPlan(plan.id)!.version);
    await done(plan.taskId);
    const progress = await until(() => coordinatorPrompts.find((p) => p.includes('交付并通过验收')), Boolean, '进度唤醒');
    expect(progress).toContain('只更新进度，不用读文件核对。');
  });

  it('开关关着：交给你那次照旧单开一轮，提示词里没有带进来的进度、也没有那一句', async () => {
    await setup(false);
    const { subtask } = await runTask();
    await until(subtask, handedToYou, '交给你');
    await until(() => coordinatorPrompts.length, (n) => n === 1, '协调助手开轮');
    expect(coordinatorPrompts[0]).toContain('交给用户处理');
    expect(coordinatorPrompts[0]).not.toContain('只记下了');
    expect(coordinatorPrompts[0]).not.toContain('不用读文件核对');
    expect(wakes().every((w) => w.note !== CARRIED_NOTE && w.handling === null)).toBe(true);
  });
});
