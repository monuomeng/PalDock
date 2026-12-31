import type { NewRequirement, RequirementStorePort, TaskRequirementRecord } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';

const COLS = `id, task_id AS taskId, subtask_id AS subtaskId, version, kind, status, source, body,
  source_message_ids AS sourceMessageIds, created_at AS createdAt`;

type Row = Omit<TaskRequirementRecord, 'sourceMessageIds'> & { sourceMessageIds: string };

const SQL = {
  // 版本号在同一语句里取，UNIQUE (task_id, version) 兜底
  insert: `
    INSERT INTO task_requirements (task_id, subtask_id, version, kind, status, source, body, source_message_ids, created_at)
    VALUES (?1, ?2, (SELECT coalesce(max(version), 0) + 1 FROM task_requirements WHERE task_id = ?1), ?3, ?4, ?5, ?6, ?7, ?8)
    RETURNING ${COLS}`,
  // 走 UNIQUE (task_id, version) 的自动索引倒序
  current: `
    SELECT ${COLS} FROM task_requirements
     WHERE task_id = ?1 AND status = 'active' AND (subtask_id IS NULL OR subtask_id = ?2)
     ORDER BY version DESC LIMIT 1`,
  list: `SELECT ${COLS} FROM task_requirements WHERE task_id = ? ORDER BY version`,
  // 提出这个任务各版计划的唤醒的触发消息：plans 走 UNIQUE (task_id, revision)，wakes 走 wakes_by_run
  triggers: `
    SELECT w.session_id AS sessionId, w.message_id AS id FROM plans p JOIN wakes w ON w.run_id = p.proposed_by_run_id
     WHERE p.task_id = ? AND w.trigger = 'user_message' AND w.message_id IS NOT NULL ORDER BY w.message_id`,
  // 同一对话里上一次为别的任务提计划时的那条消息：走 wakes_by_session，plans 走 plans_by_proposer
  boundary: `
    SELECT max(w.message_id) AS id FROM wakes w JOIN plans p ON p.proposed_by_run_id = w.run_id
     WHERE w.session_id = ? AND w.message_id < ? AND p.task_id <> ?`,
  // 走 messages_by_session
  window: `
    SELECT id, body, created_at AS createdAt, source FROM messages
     WHERE session_id = ? AND role = 'user' AND id > ? AND id <= ? ORDER BY id DESC LIMIT ?`,
  // 你确认或退回计划时写的意见（自动确认的 decided_via 为空）：走 UNIQUE (task_id, revision)
  planNotes: `
    SELECT decision_note AS note FROM plans
     WHERE task_id = ? AND status IN ('confirmed', 'rejected') AND decided_via IS NOT NULL AND decision_note IS NOT NULL ORDER BY revision`,
} as const;

/** 原话最多取几条消息（最近的）。 */
const MAX_MESSAGES = 10;

const toRecord = (row: Row): TaskRequirementRecord => ({ ...row, sourceMessageIds: JSON.parse(row.sourceMessageIds) as number[] });

/** 任务要求（AU-00）：只追加，不改历史。 */
export class RequirementRepository implements RequirementStorePort {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  add(input: NewRequirement): TaskRequirementRecord {
    const row = this.db.get<Row>(
      SQL.insert,
      input.taskId,
      input.subtaskId ?? null,
      input.kind,
      input.status ?? 'active',
      input.source,
      input.body,
      JSON.stringify(input.sourceMessageIds ?? []),
      this.clock.iso(),
    )!;
    return toRecord(row);
  }

  current(taskId: string, subtaskId: string | null = null): TaskRequirementRecord | undefined {
    const row = this.db.get<Row>(SQL.current, taskId, subtaskId);
    return row && toRecord(row);
  }

  list(taskId: string): TaskRequirementRecord[] {
    return this.db.all<Row>(SQL.list, taskId).map(toRecord);
  }

  planNotes(taskId: string): string[] {
    return this.db.all<{ note: string }>(SQL.planNotes, taskId).map((r) => r.note);
  }

  /**
   * 原话的来源消息：从这个对话里上一次为别的任务提计划之后，到最后一版计划的触发消息为止，你说的话（最多最近 10 条）；外部客户端发来的也在里面，source 是它的名字。
   * 这样协调助手先追问、你回答、它才提计划的情况，你最早那句要求也在里面。
   */
  planSourceMessages(taskId: string): { id: number; body: string; createdAt: string; primary: boolean; source: string | null }[] {
    const triggers = this.db.all<{ sessionId: string; id: number }>(SQL.triggers, taskId);
    const first = triggers[0];
    if (!first) return [];
    const last = triggers.filter((t) => t.sessionId === first.sessionId).at(-1)!;
    const boundary = this.db.get<{ id: number | null }>(SQL.boundary, first.sessionId, first.id, taskId)?.id ?? 0;
    const primary = new Set(triggers.map((t) => t.id));
    return this.db
      .all<{ id: number; body: string; createdAt: string; source: string | null }>(SQL.window, first.sessionId, boundary, last.id, MAX_MESSAGES)
      .reverse()
      .map((m) => ({ ...m, primary: primary.has(m.id) }));
  }
}
