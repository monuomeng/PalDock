import { CodedError, type Change, type NewSavedOutput, type OutputStatus, type SavedOutputRecord, type SavedOutputStorePort } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { newId } from './writes.js';

const COLS = `id, workspace_id AS workspaceId, task_id AS taskId, run_id AS runId, name, dir, path, bytes, sha256, status, reason,
  approval_id AS approvalId, version, created_at AS createdAt, updated_at AS updatedAt`;

const SQL = {
  insert: `
    INSERT INTO saved_outputs (id, workspace_id, task_id, run_id, name, dir, bytes, sha256, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'asking', ?, ?) RETURNING ${COLS}`,
  get: `SELECT ${COLS} FROM saved_outputs WHERE id = ?`,
  // 走 saved_outputs_by_approval
  byApproval: `SELECT ${COLS} FROM saved_outputs WHERE approval_id = ?`,
  // 走 saved_outputs_by_task
  ofTask: `SELECT ${COLS} FROM saved_outputs WHERE task_id = ? ORDER BY created_at, rowid`,
  // 走 saved_outputs_asking（条件逐字一致）
  asking: `SELECT ${COLS} FROM saved_outputs WHERE status = 'asking' ORDER BY created_at`,
  // 补丁里没给的列保持原值
  update: `
    UPDATE saved_outputs SET status = ?, path = COALESCE(?, path), reason = COALESCE(?, reason), approval_id = COALESCE(?, approval_id),
      version = version + 1, updated_at = ?
     WHERE id = ? AND version = ? RETURNING ${COLS}`,
} as const;

/** 宿主代存的文件（save_output）：每次状态变化发 output.changed（聚合 ID 是这条记录，带任务、Run 和状态）。 */
export class OutputRepository implements SavedOutputStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  create(input: NewSavedOutput): Change<SavedOutputRecord> {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      const record = this.db.get<SavedOutputRecord>(SQL.insert, newId('out'), input.workspaceId, input.taskId, input.runId, input.name, input.dir, input.bytes, input.sha256, at, at)!;
      return { record, events: [this.changed(record)] };
    });
  }

  get(id: string): SavedOutputRecord | undefined {
    return this.db.get<SavedOutputRecord>(SQL.get, id);
  }

  byApproval(approvalId: string): SavedOutputRecord | undefined {
    return this.db.get<SavedOutputRecord>(SQL.byApproval, approvalId);
  }

  update(id: string, expectedVersion: number, status: OutputStatus, patch: { path?: string; reason?: string; approvalId?: string } = {}): Change<SavedOutputRecord> {
    return this.db.transaction(() => {
      const record = this.db.get<SavedOutputRecord>(SQL.update, status, patch.path ?? null, patch.reason ?? null, patch.approvalId ?? null, this.clock.iso(), id, expectedVersion);
      if (!record) throw new CodedError('conflict', '这个文件的状态已经变了，请刷新');
      return { record, events: [this.changed(record)] };
    });
  }

  ofTask(taskId: string): SavedOutputRecord[] {
    return this.db.all<SavedOutputRecord>(SQL.ofTask, taskId);
  }

  asking(): SavedOutputRecord[] {
    return this.db.all<SavedOutputRecord>(SQL.asking);
  }

  private changed(record: SavedOutputRecord) {
    return this.events.append(record.id, { type: 'output.changed', payload: { taskId: record.taskId, runId: record.runId, status: record.status } });
  }
}
