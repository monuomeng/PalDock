import { CodedError, type Change, type NewUserAction, type UserActionRecord, type UserActionStatus, type UserActionStorePort } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { newId } from './writes.js';

const COLS = `id, workspace_id AS workspaceId, task_id AS taskId, session_id AS sessionId, run_id AS runId, subtask_id AS subtaskId, source, title, steps,
  content, content_path AS contentPath, content_bytes AS contentBytes, send_back AS sendBack, status, reply, reply_message_id AS replyMessageId,
  version, created_at AS createdAt, closed_at AS closedAt`;

const SQL = {
  insert: `
    INSERT INTO user_actions (id, workspace_id, task_id, session_id, run_id, subtask_id, source, title, steps, content, content_path, content_bytes, send_back, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?) RETURNING ${COLS}`,
  get: `SELECT ${COLS} FROM user_actions WHERE id = ?`,
  // 走 user_actions_open（条件逐字一致）
  openOfSession: `SELECT ${COLS} FROM user_actions WHERE session_id = ? AND status = 'open' ORDER BY created_at`,
  // 在等的卡片不多：扫 user_actions_open 部分索引（条件逐字一致）再按节点筛
  // 外发提醒时扫一遍在等的：走 user_actions_open 部分索引（条件逐字一致）
  allOpen: `SELECT ${COLS} FROM user_actions WHERE status = 'open' ORDER BY created_at`,
  openOfSubtask: `SELECT ${COLS} FROM user_actions WHERE status = 'open' AND subtask_id = ? ORDER BY created_at`,
  // 走 user_actions_by_session：取最近的 limit 张，再按时间正序
  ofSession: `SELECT * FROM (SELECT ${COLS} FROM user_actions WHERE session_id = ? ORDER BY created_at DESC LIMIT ?) ORDER BY createdAt`,
  close: `
    UPDATE user_actions SET status = ?, reply = ?, reply_message_id = ?, closed_at = ?, version = version + 1
     WHERE id = ? AND version = ? AND status = 'open' RETURNING ${COLS}`,
} as const;

type Row = Omit<UserActionRecord, 'steps'> & { steps: string };
const toRecord = (row: Row): UserActionRecord => ({ ...row, steps: JSON.parse(row.steps) as string[] });

/** 「需要你做」卡片：每次变化发 user_action.changed（聚合 ID 是卡片，带对话、任务和状态）。 */
export class UserActionRepository implements UserActionStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  create(input: NewUserAction): Change<UserActionRecord> {
    return this.db.transaction(() => {
      const row = this.db.get<Row>(
        SQL.insert,
        newId('act'),
        input.workspaceId,
        input.taskId,
        input.sessionId,
        input.runId,
        input.subtaskId,
        input.source,
        input.title,
        JSON.stringify(input.steps),
        input.content,
        input.contentPath,
        input.contentBytes,
        input.sendBack,
        this.clock.iso(),
      )!;
      const record = toRecord(row);
      return { record, events: [this.changed(record)] };
    });
  }

  get(id: string): UserActionRecord | undefined {
    const row = this.db.get<Row>(SQL.get, id);
    return row && toRecord(row);
  }

  openOfSession(sessionId: string): UserActionRecord[] {
    return this.db.all<Row>(SQL.openOfSession, sessionId).map(toRecord);
  }

  openOfSubtask(subtaskId: string): UserActionRecord[] {
    return this.db.all<Row>(SQL.openOfSubtask, subtaskId).map(toRecord);
  }

  allOpen(): UserActionRecord[] {
    return this.db.all<Row>(SQL.allOpen).map(toRecord);
  }

  ofSession(sessionId: string, limit: number): UserActionRecord[] {
    return this.db.all<Row>(SQL.ofSession, sessionId, limit).map(toRecord);
  }

  close(id: string, expectedVersion: number, status: Exclude<UserActionStatus, 'open'>, reply: string | null, replyMessageId: number | null): Change<UserActionRecord> {
    return this.db.transaction(() => {
      const row = this.db.get<Row>(SQL.close, status, reply, replyMessageId, this.clock.iso(), id, expectedVersion);
      if (!row) throw new CodedError('conflict', '这张卡片已经处理过了，请刷新');
      const record = toRecord(row);
      return { record, events: [this.changed(record)] };
    });
  }

  private changed(record: UserActionRecord) {
    return this.events.append(record.id, { type: 'user_action.changed', payload: { sessionId: record.sessionId, taskId: record.taskId, status: record.status } });
  }
}
