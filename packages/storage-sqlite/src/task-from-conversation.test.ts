import type { PlanNodeInput } from '@paldock/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from './index.js';
import { MIGRATIONS, migrate } from './migrations/index.js';

let clock = Date.parse('2026-12-03T08:00:00.000Z');
let store: Store;
beforeEach(async () => {
  store = await openStore(':memory:', () => new Date((clock += 1000)));
});
afterEach(() => store.close());

const queryPlan = (sql: string, ...params: string[]) =>
  store.db.raw
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params)
    .map((r) => String(r.detail))
    .join(' | ');
const NODES: PlanNodeInput[] = [{ key: 'a', role: 'developer', title: '做 a', goal: 'a', paths: [], dependsOn: [] }];
const fromOf = (taskId: string) => store.db.get<{ f: string | null }>('SELECT from_conversation_task_id AS f FROM tasks WHERE id = ?', taskId)!.f;

function seed() {
  const ws = store.tasks.ensureWorkspace('demo', 'D:/demo');
  const conversation = (title: string) => {
    const { record: session } = store.coordinator.createMainSession(ws.id, title);
    const run = store.runs.createRun({ subtaskId: session.subtaskId, sessionId: session.sessionId, runtime: 'claude' }).record.id;
    const propose = (title: string, taskId?: string) => store.plans.propose({ workspaceId: ws.id, title, goal: 'g', nodes: NODES, proposedByRunId: run, ...(taskId ? { taskId } : {}) }).record.taskId;
    return { session, propose };
  };
  // 新建任务页直接建的：没有发起对话
  const direct = store.tasks.createTask({ workspaceId: ws.id, title: '直接建的', goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'direct' }).record.task.id;
  // 不是对话里的协调助手回合提的（旧的单子任务式协调助手）：也没有
  const work = store.tasks.createTask({ workspaceId: ws.id, title: '协调', goal: 'g', role: 'coordinator', checkCommand: null, checkConfirmed: false, idempotencyKey: 'coord' }).record;
  const workRun = store.runs.createRun({ subtaskId: work.subtask.id, sessionId: work.session.id, runtime: 'claude' }).record.id;
  const notFromChat = store.plans.propose({ workspaceId: ws.id, title: '非对话', goal: 'g', nodes: NODES, proposedByRunId: workRun }).record.taskId;
  return { conversation, direct, notFromChat };
}

describe('任务从哪个对话提出（迁移 048）', () => {
  it('对话里提的计划建任务时记上发起对话；另一个对话提新一版不改；直接建的、不是对话回合提的没有；右栏按新的在前列出', () => {
    const { conversation, direct, notFromChat } = seed();
    const a = conversation('对话 A');
    const b = conversation('对话 B');
    const first = a.propose('第一个');
    const second = a.propose('第二个');
    b.propose('第一个的新一版', first);
    expect(fromOf(first)).toBe(a.session.taskId);
    expect(store.coordinator.originSession(first)?.sessionId).toBe(a.session.sessionId);
    expect(store.tasks.tasksFromConversation(a.session.taskId, 10).map((t) => t.task.title)).toEqual(['第二个', '第一个']);
    expect(store.tasks.tasksFromConversation(b.session.taskId, 10)).toEqual([]);
    for (const id of [direct, notFromChat, a.session.taskId]) expect(fromOf(id)).toBeNull();
    expect(store.coordinator.originSession(direct)).toBeUndefined();
    // 对话删了：任务还在，只是找不到发起对话
    store.db.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', 'x', a.session.sessionId);
    expect(store.coordinator.originSession(first)).toBeUndefined();
  });

  it('升级时回填：按第 1 版计划的提出者，只写对话提出的任务，对话任务本身不写', async () => {
    const { conversation, direct, notFromChat } = seed();
    const a = conversation('对话 A');
    const b = conversation('对话 B');
    const first = a.propose('第一个');
    b.propose('新一版', first);
    // 退回 047：拿掉这一列和索引（以及后面的迁移），再升级一次
    store.db.raw.exec(`DROP INDEX wakes_kept; ALTER TABLE wakes DROP COLUMN handling; ALTER TABLE wakes DROP COLUMN into_wake; DROP INDEX tasks_from_conversation; ALTER TABLE tasks DROP COLUMN from_conversation_task_id; DROP TABLE user_profile; ALTER TABLE sessions DROP COLUMN fresh_requested; DROP TABLE role_prompts; ALTER TABLE project_role_settings DROP COLUMN source; ALTER TABLE project_role_settings DROP COLUMN source_task_id; ALTER TABLE project_role_settings DROP COLUMN source_at; DROP TABLE kickoff_questions; DROP TABLE kickoff_members; DROP TABLE kickoffs; ALTER TABLE project_agent_settings DROP COLUMN kickoff; ALTER TABLE subtasks DROP COLUMN requirement_check_verdict; ALTER TABLE subtasks DROP COLUMN requirement_checked_version; ALTER TABLE runs DROP COLUMN reply; ALTER TABLE mentions DROP COLUMN reply_message_id; ALTER TABLE runs DROP COLUMN kickoff; DROP TABLE hosted_processes; ALTER TABLE project_agent_settings DROP COLUMN hosted_limit; ALTER TABLE runs DROP COLUMN leftover; DROP TABLE saved_outputs; ALTER TABLE run_reviews DROP COLUMN decided_by; DROP TABLE user_actions; DROP TABLE event_wake_cursor; DROP TABLE mentions; DROP INDEX workspaces_one_personal; ALTER TABLE workspaces DROP COLUMN kind; DELETE FROM schema_migrations WHERE version >= 48;`);
    // 只重放到 066（067 起的新表没拿掉，也不重放），断言不变
    expect((await migrate(store.db, { migrations: MIGRATIONS.filter((m) => m.version <= 66) })).to).toBe(66);
    expect(fromOf(first)).toBe(a.session.taskId);
    for (const id of [direct, notFromChat, a.session.taskId, b.session.taskId]) expect(fromOf(id)).toBeNull();
  });

  it('「等你」的口径：没答的提问、等确认的计划、它提出的任务有待批审批 / 阻塞 / 等你决定 / 执行状态待确认；助手审阅中、通知不算；对话删了就不算', () => {
    const { conversation } = seed();
    const a = conversation('对话 A');
    const b = conversation('对话 B');
    const waiting = () => store.attention.waitingSessions();
    const first = a.propose('第一个');
    // 等确认的计划
    expect(waiting()).toEqual([a.session.sessionId]);
    const plan = store.plans.latestPlan(first)!;
    const sub = store.plans.confirm(plan.id, plan.version).record.created[0]!;
    expect(waiting()).toEqual([]);
    const run = store.runs.createRun({ subtaskId: sub.id, sessionId: null, runtime: 'claude' }).record.id;
    // 待批审批
    const approval = store.runs.requestApproval({ runId: run, kind: 'command', riskLevel: 'medium', summary: 'pnpm install', detail: null, cwd: null, nativeRequestId: 'r1', ttlMs: 60_000 }).record;
    expect(waiting()).toEqual([a.session.sessionId]);
    store.runs.decideApproval(approval.id, approval.version, 'approved', 'desktop');
    expect(waiting()).toEqual([]);
    // 步骤：阻塞、交给你决定的算；助手审阅中的不算
    const step = (status: string, gate: string | null) => store.db.run('UPDATE subtasks SET status = ?, gate_stage = ? WHERE id = ?', status, gate, sub.id);
    step('blocked', null);
    expect(waiting()).toEqual([a.session.sessionId]);
    step('review', 'human');
    expect(waiting()).toEqual([a.session.sessionId]);
    step('review', 'review');
    expect(waiting()).toEqual([]);
    // 执行状态待确认
    store.db.run(`UPDATE runs SET status = 'unconfirmed' WHERE id = ?`, run);
    expect(waiting()).toEqual([a.session.sessionId]);
    store.db.run(`UPDATE runs SET status = 'succeeded' WHERE id = ?`, run);
    // 协调助手的通知不算；没答的提问算
    store.coordinator.addNotice({ sessionId: b.session.sessionId, runId: null, kind: 'info', body: '做完了' });
    expect(waiting()).toEqual([]);
    store.questions.create({ sessionId: b.session.sessionId, runId: null, messageId: null, author: 'host', text: '要批吗', items: [], delivery: 'desktop' });
    expect(waiting()).toEqual([b.session.sessionId]);
    // 对话删了就不算
    step('blocked', null);
    expect(waiting().sort()).toEqual([a.session.sessionId, b.session.sessionId].sort());
    store.db.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', 'x', a.session.sessionId);
    expect(waiting()).toEqual([b.session.sessionId]);
  });

  it('「等你」按对话逐个查，每一项都走索引', () => {
    const plan = queryPlan(`SELECT 1 FROM tasks w WHERE w.from_conversation_task_id = 'x' AND (
      EXISTS (SELECT 1 FROM subtasks s WHERE s.task_id = w.id AND (s.status = 'blocked' OR (s.status = 'review' AND s.gate_stage = 'human')))
      OR EXISTS (SELECT 1 FROM subtasks s JOIN runs r ON r.subtask_id = s.id WHERE s.task_id = w.id AND r.status = 'unconfirmed')
      OR EXISTS (SELECT 1 FROM subtasks s JOIN runs r ON r.subtask_id = s.id JOIN approvals a ON a.run_id = r.id WHERE s.task_id = w.id AND a.status = 'pending')
      OR EXISTS (SELECT 1 FROM plans p WHERE p.task_id = w.id AND p.status = 'proposed'))`);
    expect(plan).not.toMatch(/SCAN (s|r|a|p|w)\b/);
  });

  it('右栏和发起对话的查询走索引', () => {
    expect(queryPlan(`SELECT DISTINCT ss.id FROM approvals a JOIN runs r ON r.id = a.run_id JOIN subtasks s ON s.id = r.subtask_id JOIN tasks w ON w.id = s.task_id JOIN subtasks cs ON cs.task_id = w.from_conversation_task_id JOIN sessions ss ON ss.subtask_id = cs.id WHERE a.status = 'pending' AND ss.kind = 'main' AND ss.lane = 'chat' AND ss.deleted_at IS NULL`)).toContain('USING INDEX approvals_pending');
    expect(queryPlan('SELECT id FROM tasks t WHERE t.from_conversation_task_id = ? ORDER BY t.created_at DESC', 'x')).toContain('USING INDEX tasks_from_conversation');
  });
});
