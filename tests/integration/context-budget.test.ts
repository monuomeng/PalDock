/**
 * 上下文管理（自主协作专项 AR-3，context_budget 组，评估开关后面）：主对话的会话太长就换新，换之前请旧会话写摘要，
 * 换新时宿主写没结束的任务、要求和等用户答的问题；上下文账从运行快照现算。执行器是假的，不花额度。
 */
import { contextAccount, CoordinatorService, setEvalGroups, type RunPlan } from '@paldock/application';
import type { EvalGroup, PersistentEvent } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

let store: Store;
let coordinator: CoordinatorService;
let sessionId: string;
let taskId: string;
let plans: RunPlan[];
let live: string | undefined;
let threads = 0;

const publish = (events: PersistentEvent[]) => coordinator.onEvents(events);

async function setup(groups: EvalGroup[]) {
  setEvalGroups(groups);
  let clock = Date.parse('2026-12-24T00:00:00.000Z');
  store = await openStore(':memory:', () => new Date((clock += 1000)));
  plans = [];
  live = undefined;
  const ws = store.tasks.ensureWorkspace('demo', '/repo/demo');
  const main = store.coordinator.createMainSession(ws.id, '默认会话').record;
  sessionId = main.sessionId;
  const proposer = store.runs.createRun({ subtaskId: main.subtaskId, sessionId, runtime: 'claude' }).record;
  store.runs.transitionRun(proposer.id, proposer.version, 'cancelled');
  const plan = store.plans.propose({ workspaceId: ws.id, title: '导出报表', goal: 'g', nodes: [{ key: 'a', role: 'developer', title: '写导出', goal: '做', paths: [], dependsOn: [] }], proposedByRunId: proposer.id }).record;
  store.plans.confirm(plan.id, 0);
  taskId = plan.taskId;
  store.requirements.add({ taskId, kind: 'change', source: 'message', body: '只导出已付款的订单' });
  coordinator = new CoordinatorService({
    store,
    supervisor: {
      enqueue: (subtaskId, runPlan) => {
        plans.push(runPlan);
        const run = store.runs.createRun({ subtaskId, sessionId, runtime: 'claude' });
        live = run.record.id;
        store.launches.record({ runId: live, segments: [{ kind: 'role', body: runPlan.instructions ?? null }, { kind: 'sent', body: runPlan.prompt }], requirementVersion: null, runtime: 'claude', modelConfigured: null, cwd: null, branch: null, head: null });
        publish(run.events);
        publish(store.runs.transitionRun(live, run.record.version, 'running').events);
      },
      isActive: () => live !== undefined,
      cancel: () => false,
      forwardDecision: () => {},
    },
    publish,
    log: (m) => {
      throw new Error(m);
    },
  });
}

afterEach(() => {
  setEvalGroups([]);
  store.close();
});

const settle = () => new Promise<void>((r) => setImmediate(r));

/** 说一句话，跑完这一轮，报这么多用量；返回这一轮的计划。 */
async function round(text: string, tokens: number): Promise<RunPlan> {
  coordinator.send(sessionId, text, `k-${plans.length}-${text}`);
  await settle();
  const plan = plans.at(-1)!;
  const id = live!;
  store.runs.recordThread(store.runs.getRun(id)!, plan.threadId ?? `thr_${++threads}`);
  store.runs.recordUsage(id, { inputTokens: 0, outputTokens: 0, cacheReadTokens: tokens, cacheWriteTokens: 0, costUsd: null });
  if (plan.prompt.includes('write_summary')) coordinator.writeSummary(id, '摘要：说好了导出格式用 CSV');
  live = undefined;
  publish(store.runs.transitionRun(id, store.runs.getRun(id)!.version, 'succeeded').events);
  await settle();
  return plan;
}

describe('主对话的会话轮换', () => {
  it('到八成先请旧会话写摘要，满了换新；新会话带宿主写的事实和旧会话的摘要，不再请它写摘要', async () => {
    await setup(['context_budget']);
    store.coordinator.addNotice({ sessionId, runId: null, kind: 'question', body: '日期按哪个时区？' });
    const first = await round('一', 1_000_000);
    expect(first.threadId).toBeUndefined();
    const second = await round('二', 2_300_000);
    expect(second.threadId).toBeDefined();
    expect(second.prompt).not.toContain('write_summary');
    const closing = await round('三', 900_000);
    expect(closing.threadId).toBe(second.threadId);
    expect(closing.prompt).toContain('write_summary');
    const fresh = await round('四', 100_000);
    expect(fresh.threadId).toBeUndefined();
    expect(fresh.prompt).not.toContain('write_summary');
    for (const text of ['以这里为准', '导出报表', '「写导出」', '只导出已付款的订单', '日期按哪个时区？', '导出格式用 CSV', '用户：三']) expect(fresh.prompt).toContain(text);
    // 换了以后按新会话重新算
    expect((await round('五', 1)).threadId).toBeDefined();
  });

  it('没报用量的执行器按轮数换', async () => {
    await setup(['context_budget']);
    for (let i = 0; i < 30; i++) await round(`第${i}句`, 0);
    expect(plans.slice(1).every((p) => p.threadId)).toBe(true);
    expect((await round('下一句', 0)).threadId).toBeUndefined();
  });

  it('组关着：再长也不换，新开的会话里没有宿主写的事实', async () => {
    await setup([]);
    const first = await round('一', 9_000_000);
    expect(first.prompt).not.toContain('以这里为准');
    expect((await round('二', 9_000_000)).threadId).toBeDefined();
    expect((await round('三', 1)).threadId).toBeDefined();
  });
});

describe('上下文账', () => {
  it('每一轮给了多少字、各段多少、同一个会话里重复发了多少、第几轮、用量', async () => {
    await setup([]);
    const long = '这是一段很长的说明，会在两轮里一字不差地各发一遍，用来数重复了多少个字，所以要写得比四十个字更长一些。';
    await round(long, 10);
    await round(long, 20);
    const session = store.coordinator.getMainSession(sessionId)!;
    const account = contextAccount(store, session.taskId).filter((e) => e.sent !== null);
    expect(account.map((e) => [e.turn, e.repeated, e.usage?.cacheReadTokens])).toEqual([[1, 0, 10], [2, long.length, 20]]);
    expect(account[0]!.sent).toBe(plans[0]!.prompt.length);
    expect(account[0]!.segments.role).toBe(plans[0]!.instructions!.length);
    expect(account[1]!.segments.role).toBeUndefined();
  });
});
