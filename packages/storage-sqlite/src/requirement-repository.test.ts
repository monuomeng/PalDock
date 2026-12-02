import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from './index.js';

let clock = Date.parse('2026-12-02T08:00:00.000Z');
let store: Store;
beforeEach(async () => {
  store = await openStore(':memory:', () => new Date((clock += 1000)));
});
afterEach(() => store.close());

const queryPlan = (sql: string, ...params: unknown[]) =>
  store.db.raw
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...(params as string[]))
    .map((r) => String(r.detail))
    .join(' | ');

function seed() {
  const ws = store.tasks.ensureWorkspace('demo', 'D:/demo');
  const { record: session } = store.coordinator.createMainSession(ws.id, '默认会话');
  const sid = session.sessionId;
  /** 你说一句话、协调助手为它跑一轮：返回这一轮的 Run。 */
  const say = (text: string) => {
    const wake = store.coordinator.addWake({ sessionId: sid, trigger: 'user_message', dedupeKey: `msg:${text}`, summary: text })!.record;
    const message = store.messages.append(sid, 'user', text, null, null).record;
    store.coordinator.setWakeMessage(wake.id, message.id);
    const run = store.runs.createRun({ subtaskId: session.subtaskId, sessionId: sid, runtime: 'claude' }).record;
    store.coordinator.setWake(wake.id, 'running', { runId: run.id });
    return { run, message };
  };
  const propose = (runId: string, title: string, taskId?: string) =>
    store.plans.propose({
      workspaceId: ws.id,
      title,
      goal: `${title}（协调助手写的目标）`,
      nodes: [{ key: 'dev', role: 'developer', title: '实现', goal: 'g', paths: [], dependsOn: [] }],
      proposedByRunId: runId,
      ...(taskId ? { taskId } : {}),
    }).record;
  return { ws, sid, say, propose };
}

describe('任务要求（AU-00）', () => {
  it('版本按任务递增；当前要求取最新生效的一条，子任务自己的优先于整个任务的旧版本', () => {
    const { say, propose } = seed();
    const plan = propose(say('做 A').run.id, 'A');
    const v1 = store.requirements.add({ taskId: plan.taskId, kind: 'original', source: 'message', body: '做 A', sourceMessageIds: [1] });
    expect(v1).toMatchObject({ version: 1, status: 'active', sourceMessageIds: [1], subtaskId: null });
    store.requirements.add({ taskId: plan.taskId, kind: 'change', status: 'pending', source: 'message', body: '只做 A1' });
    expect(store.requirements.current(plan.taskId)?.version).toBe(1);
    expect(store.requirements.list(plan.taskId).map((r) => [r.version, r.status])).toEqual([
      [1, 'active'],
      [2, 'pending'],
    ]);
  });

  it('原话：协调助手先追问、你回答、它才提计划，你最早那句也在；上一次为别的任务提计划之前的话不算', () => {
    const { say, propose } = seed();
    propose(say('先修登录页').run.id, '修登录页');
    say('再帮我让 tree.cjs 一直运行');
    say('是 tools/tree.cjs，用 node 跑');
    const plan = propose(say('对，就这样').run.id, '跑 tree');
    expect(store.requirements.planSourceMessages(plan.taskId).map((m) => [m.body, m.primary])).toEqual([
      ['再帮我让 tree.cjs 一直运行', false],
      ['是 tools/tree.cjs，用 node 跑', false],
      ['对，就这样', true],
    ]);
  });

  it('同一任务提了新一版计划：原话到最后一版的触发消息为止；只取最近 10 条', () => {
    const { say, propose } = seed();
    for (let i = 1; i <= 11; i++) say(`第 ${i} 句`);
    const plan = propose(say('提计划吧').run.id, 'X');
    expect(store.requirements.planSourceMessages(plan.taskId)).toHaveLength(10);
    propose(say('第二步也要').run.id, 'X', plan.taskId);
    const bodies = store.requirements.planSourceMessages(plan.taskId).map((m) => m.body);
    expect(bodies.at(-1)).toBe('第二步也要');
    expect(bodies).toHaveLength(10);
  });

  it('计划由任务事件触发（没有你的消息）：没有原话；确认 / 退回时写的意见算原话', () => {
    const { ws, sid } = seed();
    const session = store.coordinator.getMainSession(sid)!;
    const wake = store.coordinator.addWake({ sessionId: sid, trigger: 'task_event', dedupeKey: 'evt:1', summary: '节点失败' })!.record;
    const run = store.runs.createRun({ subtaskId: session.subtaskId, sessionId: sid, runtime: 'claude' }).record;
    store.coordinator.setWake(wake.id, 'running', { runId: run.id });
    const nodes = [{ key: 'dev', role: 'developer', title: '实现', goal: 'g', paths: [], dependsOn: [] }];
    const first = store.plans.propose({ workspaceId: ws.id, title: 'Y', goal: 'y', nodes, proposedByRunId: run.id }).record;
    expect(store.requirements.planSourceMessages(first.taskId)).toEqual([]);
    store.plans.reject(first.id, first.version, '范围太大，只改 README', 'desktop');
    const second = store.plans.propose({ workspaceId: ws.id, taskId: first.taskId, title: 'Y', goal: 'y', nodes, proposedByRunId: run.id }).record;
    store.plans.confirm(second.id, second.version, '确认，记得写测试', 'feishu');
    expect(store.requirements.planNotes(first.taskId)).toEqual(['范围太大，只改 README', '确认，记得写测试']);
  });

  it('查询走索引', () => {
    const { sid } = seed();
    expect(queryPlan('SELECT message_id FROM wakes WHERE run_id = ? AND trigger = ?', 'r', 'user_message')).toContain('wakes_by_run');
    expect(queryPlan('SELECT 1 FROM plans WHERE proposed_by_run_id = ?', 'r')).toContain('plans_by_proposer');
    expect(queryPlan("SELECT 1 FROM task_requirements WHERE task_id = ? AND status = 'active' ORDER BY version DESC", 't')).toContain('USING INDEX');
    expect(queryPlan("SELECT id FROM messages WHERE session_id = ? AND role = 'user' AND id > ? AND id <= ? ORDER BY id DESC", sid, 0, 9)).toContain(
      'messages_by_session',
    );
  });
});
