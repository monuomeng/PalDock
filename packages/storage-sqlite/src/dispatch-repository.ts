import type { DispatchRecord, DispatchStorePort } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import { newId } from './writes.js';

const COLS = `id, task_id AS taskId, subtask_id AS subtaskId, kind, origin, role, brief, run_id AS runId, member_id AS memberId, dispatched_at AS dispatchedAt`;

const SQL = {
  insert: `
    INSERT INTO dispatches (id, task_id, subtask_id, kind, origin, role, brief, member_id, dispatched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING ${COLS}`,
  attachRun: `UPDATE dispatches SET run_id = ?2 WHERE id = ?1 AND run_id IS NULL`,
  ofSubtask: `SELECT ${COLS} FROM dispatches WHERE subtask_id = ? ORDER BY dispatched_at, id`,
} as const;

/** 派工记录（P4-19）：只追加，Run 起来后补 run_id。 */
export class DispatchRepository implements DispatchStorePort {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  record(input: Omit<DispatchRecord, 'id' | 'runId' | 'dispatchedAt'>): DispatchRecord {
    return this.db.get<DispatchRecord>(SQL.insert, newId('disp'), input.taskId, input.subtaskId, input.kind, input.origin, input.role, input.brief.slice(0, 1000), input.memberId, this.clock.iso())!;
  }

  attachRun(dispatchId: string, runId: string): void {
    this.db.run(SQL.attachRun, dispatchId, runId);
  }

  ofSubtask(subtaskId: string): DispatchRecord[] {
    return this.db.all<DispatchRecord>(SQL.ofSubtask, subtaskId);
  }
}
