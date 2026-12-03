import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from './index.js';

let clock = Date.parse('2026-12-03T09:00:00.000Z');
let store: Store;
beforeEach(async () => {
  store = await openStore(':memory:', () => new Date((clock += 1000)));
});
afterEach(() => store.close());

const queryPlan = (sql: string) =>
  store.db.raw
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all()
    .map((r) => String(r.detail))
    .join(' | ');

function taskIn(workspaceId: string, key: string) {
  const record = store.tasks.createTask({ workspaceId, title: key, goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: key }).record;
  const run = store.runs.createRun({ subtaskId: record.subtask.id, sessionId: record.session.id, runtime: 'claude' }).record.id;
  return { task: record.task.id, subtask: record.subtask.id, run };
}
const setStatus = (subtaskId: string, status: string, gate: string | null) => store.db.run('UPDATE subtasks SET status = ?, gate_stage = ? WHERE id = ?', status, gate, subtaskId);

describe('待我处理按项目（AU-18）', () => {
  it('每条带所在项目；阻塞和交给你决定的步骤算卡住；助手审阅中的不列；单子任务交付后等你验收的列、不算卡住', () => {
    const a = store.tasks.ensureWorkspace('a', 'D:/a');
    const b = store.tasks.ensureWorkspace('b', 'D:/b');
    const approval = taskIn(a.id, 'approval');
    store.runs.requestApproval({ runId: approval.run, kind: 'command', riskLevel: 'medium', summary: 'pnpm install', detail: null, cwd: null, nativeRequestId: 'r1', ttlMs: 60_000 });
    const human = taskIn(b.id, 'human');
    setStatus(human.subtask, 'review', 'human');
    const reviewing = taskIn(b.id, 'reviewing');
    setStatus(reviewing.subtask, 'review', 'review');
    const delivered = taskIn(b.id, 'delivered');
    setStatus(delivered.subtask, 'review', null);
    const blocked = taskIn(a.id, 'blocked');
    setStatus(blocked.subtask, 'blocked', null);

    const items = store.attention.list();
    const of = (taskId: string) => items.find((i) => i.taskId === taskId);
    // subtaskId：审批按 Run 找回子任务，步骤条目就是那一步（卡片上写哪个助手、哪一步）
    expect(of(approval.task)).toMatchObject({ kind: 'approval', workspaceId: a.id, stuck: false, subtaskId: approval.subtask });
    expect(of(human.task)).toMatchObject({ kind: 'review', workspaceId: b.id, stuck: true, subtaskId: human.subtask });
    expect(of(reviewing.task)).toBeUndefined();
    expect(of(delivered.task)).toMatchObject({ kind: 'review', workspaceId: b.id, stuck: false });
    expect(of(blocked.task)).toMatchObject({ kind: 'blocked', workspaceId: a.id, stuck: true });
    const count = (ws: string) => ({ cards: items.filter((i) => i.workspaceId === ws).length, stuck: items.filter((i) => i.workspaceId === ws && i.stuck).length });
    expect(count(a.id)).toEqual({ cards: 2, stuck: 1 });
    expect(count(b.id)).toEqual({ cards: 2, stuck: 1 });
  });

  it('等你确认的计划也是一条；确认或退回后自动消失；计划里刚交付、还没进审阅的步骤不列', () => {
    const ws = store.tasks.ensureWorkspace('a', 'D:/a');
    const nodes = [{ key: 'a', role: 'developer', title: '做 a', goal: 'a', paths: [], dependsOn: [] }];
    const propose = (title: string) => store.plans.propose({ workspaceId: ws.id, title, goal: 'g', nodes, proposedByRunId: null }).record;
    const plans = () => store.attention.list().filter((i) => i.kind === 'plan');
    const first = propose('第一个');
    const second = propose('第二个');
    expect(plans()).toEqual([expect.objectContaining({ itemId: first.id, taskId: first.taskId, workspaceId: ws.id, title: '第一个', stuck: false }), expect.objectContaining({ itemId: second.id, title: '第二个' })]);
    const step = store.plans.confirm(first.id, first.version).record.created[0]!;
    store.plans.reject(second.id, second.version, null);
    expect(plans()).toEqual([]);
    setStatus(step.id, 'review', null);
    expect(store.attention.list()).toEqual([]);
  });

  it('找项目和卡住都按主键', () => {
    const plan = queryPlan(`SELECT t.workspace_id, (SELECT 1 FROM subtasks u WHERE u.id = coalesce((SELECT run.subtask_id FROM runs run WHERE run.id = 'x'), 'y') AND u.gate_stage = 'human') FROM tasks t WHERE t.id = 'z'`);
    expect(plan).not.toMatch(/SCAN (t|u|run)\b/);
  });
});
