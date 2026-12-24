import { CodedError, type Change, type CleanupRecord, type CleanupResult, type CleanupScan, type CleanupStorePort, type PersistentEvent } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { newId } from './writes.js';

const COLS = `id, workspace_id AS workspaceId, session_id AS sessionId, run_id AS runId, status, scan, results, version,
  created_at AS createdAt, decided_at AS decidedAt`;
type Row = Omit<CleanupRecord, 'scan' | 'results'> & { scan: string; results: string };
const toRecord = (row: Row): CleanupRecord => ({ ...row, scan: JSON.parse(row.scan) as CleanupScan, results: JSON.parse(row.results) as CleanupResult[] });

const SQL = {
  insert: `
    INSERT INTO worktree_cleanups (id, workspace_id, session_id, run_id, status, scan, created_at)
    VALUES (?, ?, ?, ?, 'proposed', ?, ?) RETURNING ${COLS}`,
  get: `SELECT ${COLS} FROM worktree_cleanups WHERE id = ?`,
  start: `
    UPDATE worktree_cleanups SET status = 'running', results = ?2, decided_at = ?3, version = version + 1
     WHERE id = ?1 AND version = ?4 AND status = 'proposed' RETURNING ${COLS}`,
  finish: `
    UPDATE worktree_cleanups SET status = ?2, results = ?3, decided_at = coalesce(decided_at, ?4), version = version + 1
     WHERE id = ?1 AND status IN ('proposed', 'running') RETURNING ${COLS}`,
  // 只在启动时查一次；这张表一次清理一行
  running: `SELECT ${COLS} FROM worktree_cleanups WHERE status = 'running' ORDER BY created_at`,
  // worktree_cleanups_by_session / _by_workspace，取最近的
  ofSession: `SELECT * FROM (SELECT ${COLS} FROM worktree_cleanups WHERE session_id = ? ORDER BY created_at DESC LIMIT ?) ORDER BY createdAt`,
  ofWorkspace: `SELECT ${COLS} FROM worktree_cleanups WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?`,
} as const;

/** 工作树清理卡片（P4-17）：盘点结果和确认后的处置与结果。 */
export class CleanupRepository implements CleanupStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  propose(input: { workspaceId: string; sessionId: string | null; runId: string | null; scan: CleanupScan }): Change<CleanupRecord> {
    return this.db.transaction(() => {
      const row = this.db.get<Row>(SQL.insert, newId('clean'), input.workspaceId, input.sessionId, input.runId, JSON.stringify(input.scan), this.clock.iso())!;
      const record = toRecord(row);
      return { record, events: [this.event(record)] };
    });
  }

  get(id: string): CleanupRecord | undefined {
    const row = this.db.get<Row>(SQL.get, id);
    return row && toRecord(row);
  }

  start(id: string, expectedVersion: number, results: CleanupResult[]): Change<CleanupRecord> {
    return this.db.transaction(() => {
      const row = this.db.get<Row>(SQL.start, id, JSON.stringify(results), this.clock.iso(), expectedVersion);
      if (!row) throw new CodedError('conflict', '这张清理卡片已经处理过或已被修改，请重新扫描');
      const record = toRecord(row);
      return { record, events: [this.event(record)] };
    });
  }

  finish(id: string, status: 'done' | 'cancelled', results: CleanupResult[]): Change<CleanupRecord> {
    return this.db.transaction(() => {
      const row = this.db.get<Row>(SQL.finish, id, status, JSON.stringify(results), this.clock.iso());
      if (!row) throw new CodedError('conflict', '这张清理卡片已经结束');
      const record = toRecord(row);
      return { record, events: [this.event(record)] };
    });
  }

  running(): CleanupRecord[] {
    return this.db.all<Row>(SQL.running).map(toRecord);
  }

  ofSession(sessionId: string, limit: number): CleanupRecord[] {
    return this.db.all<Row>(SQL.ofSession, sessionId, limit).map(toRecord);
  }

  ofWorkspace(workspaceId: string, limit: number): CleanupRecord[] {
    return this.db.all<Row>(SQL.ofWorkspace, workspaceId, limit).map(toRecord);
  }

  private event(record: CleanupRecord): PersistentEvent {
    return this.events.append(record.id, { type: 'cleanup.changed', payload: { workspaceId: record.workspaceId, sessionId: record.sessionId, status: record.status } });
  }
}
