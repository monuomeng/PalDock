import type { AttentionItem, AttentionKind } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';

/**
 * 「等你」的口径（AU-17、AU-18 共用这一处）：任务 w 有待批的审批、阻塞或交给你决定的步骤、执行状态待确认的 Run，
 * 或有等你确认的计划。协调助手的通知不算。每一项都从任务出发按索引找：subtasks_by_task、runs_by_subtask、
 * approvals_by_run、plans 的 (task_id, revision) 唯一索引。
 */
const TASK_NEEDS_YOU = (w: string) => `(
  EXISTS (SELECT 1 FROM subtasks s WHERE s.task_id = ${w}.id AND (s.status = 'blocked' OR (s.status = 'review' AND s.gate_stage = 'human')))
  OR EXISTS (SELECT 1 FROM subtasks s JOIN runs r ON r.subtask_id = s.id WHERE s.task_id = ${w}.id AND r.status = 'unconfirmed')
  OR EXISTS (SELECT 1 FROM subtasks s JOIN runs r ON r.subtask_id = s.id JOIN approvals a ON a.run_id = r.id WHERE s.task_id = ${w}.id AND a.status = 'pending')
  OR EXISTS (SELECT 1 FROM plans p WHERE p.task_id = ${w}.id AND p.status = 'proposed'))`;

const SQL = {
  // 在等你的对话：有没答的提问，或这个对话提出的任务（迁移 048 的来源列）有上面那几类事。对话不多，逐个对话按索引查
  waitingSessions: `
    SELECT ss.id
      FROM sessions ss
      JOIN subtasks cs ON cs.id = ss.subtask_id
     WHERE ss.kind = 'main' AND ss.lane = 'chat' AND ss.deleted_at IS NULL
       AND (EXISTS (SELECT 1 FROM approval_questions q WHERE q.session_id = ss.id AND q.status = 'open')
            OR EXISTS (SELECT 1 FROM tasks w WHERE w.from_conversation_task_id = cs.task_id AND ${TASK_NEEDS_YOU('w')}))`,
  // 项目（AU-18 按项目分组）：任务按主键找到项目；卡住 = 阻塞的步骤，或交给你决定的步骤（AU-00 的未达成、卡住，审阅关口在你这里）。
  // 审阅条目的 item_id 是最近一次 Run（没有 Run 时是子任务本身），按主键找回子任务
  list: `
    SELECT i.kind, i.item_id AS itemId, i.task_id AS taskId, i.run_id AS runId, i.title, i.reason, i.since, r.item_id IS NOT NULL AS read,
           t.workspace_id AS workspaceId,
           CASE i.kind
             WHEN 'blocked' THEN 1
             WHEN 'review' THEN EXISTS (
               SELECT 1 FROM subtasks u
                WHERE u.id = coalesce((SELECT run.subtask_id FROM runs run WHERE run.id = i.run_id), i.item_id) AND u.gate_stage = 'human')
             ELSE 0
           END AS stuck
      FROM attention_items AS i
      JOIN tasks t ON t.id = i.task_id
      LEFT JOIN attention_reads AS r ON r.item_kind = i.kind AND r.item_id = i.item_id
     ORDER BY i.since`,
  markRead: `
    INSERT INTO attention_reads (item_kind, item_id, read_at) VALUES (?, ?, ?)
    ON CONFLICT (item_kind, item_id) DO NOTHING`,
} as const;

/**
 * 「待我处理」：列表由业务状态实时派生，只有已读单独存储。
 * 已读不改变待办本身；审批决定、验收完成或退回后，对应条目自然从视图消失。
 */
export class AttentionQueries {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  list(): AttentionItem[] {
    return this.db.all<Omit<AttentionItem, 'read' | 'stuck'> & { read: number; stuck: number }>(SQL.list).map((row) => ({
      ...row,
      read: row.read === 1,
      stuck: row.stuck === 1,
    }));
  }

  /** 在等你的对话（会话 id）：左栏的点、切项目下拉里的数字都用它。 */
  waitingSessions(): string[] {
    return this.db.all<{ id: string }>(SQL.waitingSessions).map((r) => r.id);
  }

  markRead(kind: AttentionKind, itemId: string): void {
    this.db.run(SQL.markRead, kind, itemId, this.clock.iso());
  }
}
