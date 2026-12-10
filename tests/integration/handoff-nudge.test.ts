/**
 * 成员的工作轮正常结束却没交 submit_result（监督线程 2026-12-10，第二次探针 Q1 Claude 测试成员就是这样停住的）：
 * 评估开关开着时，宿主在同一个会话里追一句让它交，每个工作轮最多一次；追问那一轮还是没交，照旧交给你。
 * 开关关着时和以前一样直接交给你。执行器是本地假的（云端不碰真实执行器）。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HANDOFF_NUDGE_PROMPT, IntegrationService, McpGateway, NUDGE_NOTE, PlanService, ReviewGate, RunSupervisor, setCoordinatorEval, TaskGraphScheduler, type McpCaller } from '@paldock/application';
import type { PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeEvent, SubtaskRecord } from '@paldock/contracts';
import { REASON } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { expectSendableEvents } from './sendable-events.js';

/** 每一轮工作 Run 里助手做的事（第几轮从 1 数）；要交接自己调 submit_result，不调就是没交。 */
let onWork: (caller: McpCaller, round: number, cwd: string) => void = () => {};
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
  };
  const log = () => {};
  gateway = new McpGateway({ store, publish, plans: () => plans });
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
  const ws = store.tasks.ensureWorkspace('repo', repo);
  workspaceId = mode === 'current' ? store.tasks.setWorkspaceMode(ws.id, ws.version, 'current').record.id : ws.id;
  const coord = store.tasks.createTask({ workspaceId, title: 'c', goal: 'g', role: 'coordinator', checkCommand: null, checkConfirmed: false, idempotencyKey: 'c' }).record;
  proposerRunId = store.runs.createRun({ subtaskId: coord.subtask.id, sessionId: coord.session.id, runtime: 'claude' }).record.id;
}

afterEach(async () => {
  setCoordinatorEval(false);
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
    await new Promise((r) => setTimeout(r, 200));
    expect(prompts).toHaveLength(2);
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
