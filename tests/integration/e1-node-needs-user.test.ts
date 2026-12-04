/**
 * E1「需要你做」节点那一种（research-task-analysis.md 3.2、3.9）：计划里的成员交接时带 needsUser →
 * 卡片出在发起对话里，节点「等你」，闸门不判未达成、不判卡住 → 你回了（或不做了）开新一轮、续用同一个会话，不算返工。
 * 执行器是本地假的（云端不碰真实执行器）。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoordinatorService, IntegrationService, McpGateway, PlanService, ReviewGate, RunSupervisor, TaskGraphScheduler, TaskService, UserActionService, type McpCaller } from '@paldock/application';
import type { PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeEvent, SubtaskRecord } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { reportGoalMet } from './fake-handoff.js';
import { expectSendableEvents } from './sendable-events.js';

/** 每一轮工作 Run 里助手做的事；返回后没交接的按「达成」替它交。 */
let onWork: (caller: McpCaller, round: number) => void = () => {};
const prompts: string[] = [];
const resumed: (string | undefined)[] = [];

class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  async discover() {
    return { runtime: this.name, available: true, capabilities: { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false } };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    setImmediate(() => {
      onEvent({ type: 'thread', threadId: request.resumeThreadId ?? `thr_${request.runId}` });
      const caller = gateway.authenticate(request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
      if (/请审阅子任务/.test(request.prompt)) gateway.call(caller, 'submit_review', { decision: 'accept', requirementMet: true, reason: '看过了' });
      else {
        prompts.push(request.prompt);
        resumed.push(request.resumeThreadId);
        onWork(caller, prompts.length);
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
let store: Store;
let supervisor: RunSupervisor;
let gateway: McpGateway;
let plans: PlanService;
let tasks: TaskService;
let coordinator: CoordinatorService;
let proposerRunId: string;
let sessionId: string;
let closing = false;
const events: PersistentEvent[] = [];

async function setup() {
  root = mkdtempSync(join(tmpdir(), 'paldock-e1-node-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  const data = join(root, 'data');
  mkdirSync(data);
  store = await openStore(data);
  let scheduler: TaskGraphScheduler;
  let gate: ReviewGate;
  let actions: UserActionService;
  const publish = (batch: PersistentEvent[]) => {
    if (closing) return;
    events.push(...batch);
    scheduler.onEvents(batch);
    gate.onEvents(batch);
    actions.onEvents(batch);
  };
  const log = () => {};
  actions = new UserActionService({ store, publish, outputs: () => undefined, enqueue: (id, plan) => supervisor.enqueue(id, plan) });
  gateway = new McpGateway({ store, publish, plans: () => plans, userActions: () => actions });
  supervisor = new RunSupervisor({
    store,
    runtimes: { claude: new FakeRuntime() },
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
  coordinator = new CoordinatorService({ store, supervisor, publish, log, now: () => Date.now(), userActions: () => actions });
  const workspaceId = store.tasks.ensureWorkspace('repo', repo).id;
  // 测试里的任务不是从对话里提出的：卡片落到项目最近活跃的对话
  sessionId = store.coordinator.createMainSession(workspaceId, '默认会话').record.sessionId;
  const coord = store.tasks.createTask({ workspaceId, title: 'c', goal: 'g', role: 'coordinator', checkCommand: null, checkConfirmed: false, idempotencyKey: 'c' }).record;
  proposerRunId = store.runs.createRun({ subtaskId: coord.subtask.id, sessionId: coord.session.id, runtime: 'claude' }).record.id;
}

afterEach(async () => {
  closing = true;
  await supervisor?.stop();
  expectSendableEvents(store);
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  closing = false;
  prompts.length = 0;
  resumed.length = 0;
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

async function runTask(goal = '统计上个月的订单'): Promise<{ taskId: string; subtask: () => SubtaskRecord }> {
  const { plan } = await plans.propose(proposerRunId, { title: '订单', goal, nodes: [{ key: 'dev', role: 'researcher', title: '查数', goal, paths: [], dependsOn: [] }] });
  await plans.confirm(plan.id, store.plans.getPlan(plan.id)!.version);
  return { taskId: plan.taskId, subtask: () => store.tasks.listSubtasks(plan.taskId).find((s) => s.nodeKey === 'dev')! };
}

const NEEDS = { title: '在你那边跑一段查询，把结果发回来', steps: ['打开数据库客户端', '运行下面的查询'], content: 'SELECT count(*) FROM 示例订单;', sendBack: '把结果数字发回来' };
/** 第一轮交 needsUser（goalMet 按参数），之后的轮次按达成交接。 */
const askOnFirst = (goalMet = true) => (caller: McpCaller, round: number) => {
  if (round === 1) gateway.call(caller, 'submit_result', { summary: '缺数据，要用户在他那边查', goalMet, needsUser: NEEDS });
};
const card = () => store.userActions.ofSession(sessionId, 10).at(-1)!;
const gateDecided = (subtaskId: string) => events.filter((e) => e.type === 'gate.decided' && e.aggregateId === subtaskId);

describe('E1 节点交 needsUser', { timeout: 30_000 }, () => {
  it('卡片出在对话里、节点等你、闸门不判；你回了开新一轮（续用会话、带原话），不算返工，任务完成', async () => {
    await setup();
    onWork = askOnFirst();
    const { taskId, subtask } = await runTask();
    await until(subtask, (s) => s.status === 'waiting_dependency', '等你');
    expect(subtask().statusReason).toBe(`等你：「${NEEDS.title}」`);
    expect(card()).toMatchObject({ source: 'node', subtaskId: subtask().id, taskId, status: 'open', title: NEEDS.title, content: NEEDS.content });
    expect(gateDecided(subtask().id)).toEqual([]);
    const firstRun = store.runs.latestRun(subtask().id)!;

    coordinator.answerAction(card().id, card().version, '一共 42 笔', false, 'k-node-1');
    expect(card()).toMatchObject({ status: 'answered', reply: '一共 42 笔' });
    // 你的话进了对话，但不唤醒协调助手
    expect(coordinator.detail(sessionId, 20).messages.map((m) => m.body)).toContain('一共 42 笔');
    expect(store.coordinator.listWakes(sessionId, 10)).toEqual([]);
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(`卡片「${NEEDS.title}」`);
    expect(prompts[1]).toContain('他发回来的（原话）：\n「一共 42 笔」');
    expect(resumed[1]).toBe(`thr_${firstRun.id}`);
    expect(store.runs.autoReworkCount(subtask().id)).toBe(0);
    // 同一个键重发：不报错、不再开一轮
    expect(() => coordinator.answerAction(card().id, card().version - 1, '一共 42 笔', false, 'k-node-1')).not.toThrow();
    expect(prompts).toHaveLength(2);
  });

  it('needsUser 和 goalMet=false 同时交：按等你处理，不交给你判未达成；不做了也开新一轮，提示写明不做的原因', async () => {
    await setup();
    onWork = askOnFirst(false);
    const { taskId, subtask } = await runTask();
    await until(subtask, (s) => s.status === 'waiting_dependency', '等你');
    expect(gateDecided(subtask().id)).toEqual([]);
    coordinator.answerAction(card().id, card().version, '没有这个库的权限', true, 'k-node-2');
    expect(card()).toMatchObject({ status: 'declined', reply: '没有这个库的权限' });
    expect(coordinator.detail(sessionId, 20).messages.map((m) => m.body)).toContain(`不做「${NEEDS.title}」：没有这个库的权限`);
    await until(() => store.tasks.getTask(taskId)?.status, (s) => s === 'succeeded', '任务完成');
    expect(prompts[1]).toContain('他不做了');
    expect(prompts[1]).toContain('他不做的原因（原话）：\n「没有这个库的权限」');
  });

  it('任务叫停：在等的卡片作废，之后回不了', async () => {
    await setup();
    onWork = askOnFirst();
    const { taskId, subtask } = await runTask();
    await until(subtask, (s) => s.status === 'waiting_dependency', '等你');
    tasks.cancelTask(taskId);
    await until(() => card().status, (s) => s === 'void', '卡片作废');
    expect(() => coordinator.answerAction(card().id, card().version - 1, '42', false, 'k-node-3')).toThrow(/已经处理过/);
    expect(prompts).toHaveLength(1);
  });
});
