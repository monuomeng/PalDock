import type { Change, MentionJudgedBy, MentionJudgement, MentionRecord, MentionStorePort, MentionUpdate, MentionVia, NewMention } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';

const COLS = `id, task_id AS taskId, subtask_id AS subtaskId, member_id AS memberId, body, message_id AS messageId, quoted_message_id AS quotedMessageId,
  status, stage, via, target_run_id AS targetRunId, adopted_run_id AS adoptedRunId, resend_of AS resendOf, judgement, judged_by AS judgedBy,
  judged_at AS judgedAt, reason, reply_message_id AS replyMessageId, created_at AS createdAt, sent_at AS sentAt, updated_at AS updatedAt`;

const SQL = {
  insert: `
    INSERT INTO mentions (id, task_id, subtask_id, member_id, body, message_id, quoted_message_id, status, resend_of, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING ${COLS}`,
  get: `SELECT ${COLS} FROM mentions WHERE id = ?`,
  // 走 mentions_by_task
  ofTask: `SELECT ${COLS} FROM mentions WHERE task_id = ? ORDER BY created_at, rowid`,
  // 走 mentions_open（条件逐字一致）
  open: `SELECT ${COLS} FROM mentions WHERE status IN ('queued', 'sending') ORDER BY created_at, rowid`,
  // 走 mentions_by_run
  ofRun: `SELECT ${COLS} FROM mentions WHERE target_run_id = ? ORDER BY created_at, rowid`,
  sending: `
    UPDATE mentions SET status = 'sending', target_run_id = ?, via = ?, sent_at = ?, updated_at = ?
     WHERE id = ? AND status = 'queued' RETURNING ${COLS}`,
  judge: `
    UPDATE mentions SET judgement = ?, judged_by = ?, judged_at = ?, updated_at = ? WHERE id = ? RETURNING ${COLS}`,
  // 走 mentions_judging（条件逐字一致）
  judging: `SELECT ${COLS} FROM mentions WHERE subtask_id = ? AND judgement = 'pending' ORDER BY created_at, rowid`,
  // 走 mentions_by_task，判定条件逐行过滤（一个任务的 @ 不多）
  judgingOfTask: `SELECT ${COLS} FROM mentions WHERE task_id = ? AND judgement = 'pending' ORDER BY created_at, rowid`,
  update: `
    UPDATE mentions SET status = ?, stage = ?, via = ?, target_run_id = ?, adopted_run_id = ?, reason = ?, reply_message_id = ?, updated_at = ?
     WHERE id = ? RETURNING ${COLS}`,
} as const;

/** 群里 @ 成员的投递记录（迁移 063）：每次变化发 mention.changed（聚合 ID 是投递编号，带任务和状态）。 */
export class MentionRepository implements MentionStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  add(input: NewMention): Change<MentionRecord> | undefined {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      const record = this.db.get<MentionRecord>(
        SQL.insert,
        input.id,
        input.taskId,
        input.subtaskId,
        input.memberId,
        input.body,
        input.messageId,
        input.quotedMessageId,
        input.resendOf ?? null,
        at,
        at,
      );
      return record && { record, events: [this.changed(record)] };
    });
  }

  get(id: string): MentionRecord | undefined {
    return this.db.get<MentionRecord>(SQL.get, id);
  }

  ofTask(taskId: string): MentionRecord[] {
    return this.db.all<MentionRecord>(SQL.ofTask, taskId);
  }

  open(): MentionRecord[] {
    return this.db.all<MentionRecord>(SQL.open);
  }

  ofRun(runId: string): MentionRecord[] {
    return this.db.all<MentionRecord>(SQL.ofRun, runId);
  }

  markSending(id: string, targetRunId: string, via: MentionVia): Change<MentionRecord> | undefined {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      const record = this.db.get<MentionRecord>(SQL.sending, targetRunId, via, at, at, id);
      return record && { record, events: [this.changed(record)] };
    });
  }

  update(id: string, change: MentionUpdate): Change<MentionRecord> | undefined {
    return this.db.transaction(() => {
      const current = this.get(id);
      if (!current) return undefined;
      const next = { ...current, ...change };
      const record = this.db.get<MentionRecord>(SQL.update, next.status, next.stage, next.via, next.targetRunId, next.adoptedRunId, next.reason, next.replyMessageId, this.clock.iso(), id)!;
      return { record, events: [this.changed(record)] };
    });
  }

  judge(id: string, judgement: MentionJudgement | null, by: MentionJudgedBy | null): Change<MentionRecord> | undefined {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      const record = this.db.get<MentionRecord>(SQL.judge, judgement, by, by === null ? null : at, at, id);
      return record && { record, events: [this.changed(record)] };
    });
  }

  judging(subtaskId: string): MentionRecord[] {
    return this.db.all<MentionRecord>(SQL.judging, subtaskId);
  }

  judgingOfTask(taskId: string): MentionRecord[] {
    return this.db.all<MentionRecord>(SQL.judgingOfTask, taskId);
  }

  private changed(record: MentionRecord) {
    return this.events.append(record.id, { type: 'mention.changed', payload: { taskId: record.taskId, status: record.status } });
  }
}
