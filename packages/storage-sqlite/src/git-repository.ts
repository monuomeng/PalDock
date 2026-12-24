import {
  CodedError,
  type Change,
  type GitOpRecord,
  type GitOpRequest,
  type GitOpStatus,
  type GitStorePort,
  type RunSnapshotRecord,
  type RunWriteRecord,
  type TaskSnapshot,
} from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { ACTIVE_RUN_STATUSES } from './recovery.js';
import { newId } from './writes.js';

const SNAPSHOT = `run_id AS runId, workspace_id AS workspaceId, branch, head, start_tree AS startTree, end_tree AS endTree,
  created_at AS createdAt, ended_at AS endedAt`;
/** 同上，列名带表别名 n.（和 runs、subtasks 联查时用）。 */
const SNAPSHOT_N = SNAPSHOT.replace(/(^|, |\n\s*)(?=\w)/g, '$1n.');
const OP = `id, workspace_id AS workspaceId, session_id AS sessionId, run_id AS runId, kind, status, request, result, version,
  created_at AS createdAt, decided_at AS decidedAt, confirmed_at AS confirmedAt`;
type OpRow = Omit<GitOpRecord, 'request'> & { request: string };
const toOp = (row: OpRow): GitOpRecord => ({ ...row, request: JSON.parse(row.request) as GitOpRequest });

/** 从 runs_active 出发（条件和索引逐字一致；CROSS JOIN 定死 runs 在外层），按主键找快照：正在跑的 Run 只有几个，不扫项目的全部快照。 */
export const WRITING_RUNS_SQL = `
    SELECT r.id AS id FROM runs r CROSS JOIN run_snapshots n ON n.run_id = r.id
     WHERE r.status IN (${ACTIVE_RUN_STATUSES.map((s) => `'${s}'`).join(', ')}) AND n.workspace_id = ? AND n.end_tree IS NULL
     ORDER BY n.created_at, n.rowid`;

const SQL = {
  startSnapshot: `INSERT OR REPLACE INTO run_snapshots (run_id, workspace_id, branch, head, start_tree, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  endSnapshot: `UPDATE run_snapshots SET end_tree = ?2, ended_at = ?3 WHERE run_id = ?1`,
  snapshot: `SELECT ${SNAPSHOT} FROM run_snapshots WHERE run_id = ?`,
  // run_snapshots_by_workspace，取最近的
  snapshotsOfWorkspace: `
    SELECT * FROM (
      SELECT ${SNAPSHOT_N}, s.task_id AS taskId, n.rowid AS seq
        FROM run_snapshots n JOIN runs r ON r.id = n.run_id JOIN subtasks s ON s.id = r.subtask_id
       WHERE n.workspace_id = ? ORDER BY n.created_at DESC, n.rowid DESC LIMIT ?
    ) ORDER BY createdAt, seq`,
  writingRunIds: WRITING_RUNS_SQL,
  addWrite: `INSERT INTO run_writes (run_id, path, kind, detail, before_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  insertOp: `
    INSERT INTO git_ops (id, workspace_id, session_id, run_id, kind, status, request, created_at)
    VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?) RETURNING ${OP}`,
  getOp: `SELECT ${OP} FROM git_ops WHERE id = ?`,
  confirmOp: `
    UPDATE git_ops SET confirmed_at = ?2, version = version + 1
     WHERE id = ?1 AND status = 'proposed' AND confirmed_at IS NULL AND version = ?3
    RETURNING ${OP}`,
  // git_ops_unfinished（条件逐字一致）
  unfinishedOps: `SELECT ${OP} FROM git_ops WHERE status = 'proposed' AND confirmed_at IS NOT NULL ORDER BY confirmed_at`,
  finishOp: `
    UPDATE git_ops SET status = ?2, result = ?3, decided_at = ?4, version = version + 1
     WHERE id = ?1 AND version = ?5 AND status = 'proposed' RETURNING ${OP}`,
  // git_ops_by_session，取最近的
  opsOfSession: `SELECT * FROM (SELECT ${OP} FROM git_ops WHERE session_id = ? ORDER BY created_at DESC LIMIT ?) ORDER BY createdAt`,
  // git_ops_open
  openOps: `SELECT ${OP} FROM git_ops WHERE workspace_id = ? AND status = 'proposed' ORDER BY created_at`,
  // 只在评估开关后的审阅副本用，每次审阅一次
  doneOpsSince: `SELECT ${OP} FROM git_ops WHERE workspace_id = ? AND status = 'done' AND decided_at >= ? ORDER BY decided_at`,
} as const;

/** 快照、写入记录、提交 / 推送 / 合并卡片（默认在当前仓库协作，2026-11-26 已定）。 */
export class GitRepository implements GitStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  startSnapshot(input: Omit<RunSnapshotRecord, 'endTree' | 'createdAt' | 'endedAt'>): void {
    this.db.run(SQL.startSnapshot, input.runId, input.workspaceId, input.branch, input.head, input.startTree, this.clock.iso());
  }

  endSnapshot(runId: string, endTree: string): void {
    this.db.run(SQL.endSnapshot, runId, endTree, this.clock.iso());
  }

  snapshot(runId: string): RunSnapshotRecord | undefined {
    return this.db.get<RunSnapshotRecord>(SQL.snapshot, runId);
  }

  snapshotsOfWorkspace(workspaceId: string, limit: number): TaskSnapshot[] {
    return this.db.all<TaskSnapshot>(SQL.snapshotsOfWorkspace, workspaceId, limit);
  }

  writingRunIds(workspaceId: string): string[] {
    return this.db.all<{ id: string }>(SQL.writingRunIds, workspaceId).map((r) => r.id);
  }

  lastSnapshotOfTask(taskId: string): RunSnapshotRecord | undefined {
    return this.db.get<RunSnapshotRecord>(
      `SELECT ${SNAPSHOT_N} FROM run_snapshots n JOIN runs r ON r.id = n.run_id JOIN subtasks s ON s.id = r.subtask_id
        WHERE s.task_id = ? ORDER BY n.created_at DESC LIMIT 1`,
      taskId,
    );
  }

  addWrite(input: Omit<RunWriteRecord, 'id' | 'createdAt' | 'beforeHash'> & { beforeHash?: string | null }): void {
    // 截断过的内容没法重放核对：整文件写入超长时不记证据
    if (input.detail.length > 2_000_000) return;
    this.db.run(SQL.addWrite, input.runId, input.path, input.kind, input.detail, input.beforeHash ?? null, this.clock.iso());
  }

  writesOfRuns(runIds: readonly string[]): RunWriteRecord[] {
    if (runIds.length === 0) return [];
    const marks = runIds.map(() => '?').join(', ');
    return this.db.all<RunWriteRecord>(
      `SELECT id, run_id AS runId, path, kind, detail, before_hash AS beforeHash, created_at AS createdAt FROM run_writes WHERE run_id IN (${marks}) ORDER BY id`,
      ...runIds,
    );
  }

  proposeOp(input: { workspaceId: string; sessionId: string | null; runId: string | null; request: GitOpRequest }): Change<GitOpRecord> {
    return this.db.transaction(() => {
      const op = toOp(
        this.db.get<OpRow>(SQL.insertOp, newId('git'), input.workspaceId, input.sessionId, input.runId, input.request.kind, JSON.stringify(input.request), this.clock.iso())!,
      );
      return { record: op, events: [this.events.append(op.id, { type: 'git.proposed', payload: { kind: op.kind, workspaceId: op.workspaceId, sessionId: op.sessionId } })] };
    });
  }

  getOp(id: string): GitOpRecord | undefined {
    const row = this.db.get<OpRow>(SQL.getOp, id);
    return row && toOp(row);
  }

  confirmOp(id: string, expectedVersion: number): Change<GitOpRecord> {
    return this.db.transaction(() => {
      const row = this.db.get<OpRow>(SQL.confirmOp, id, this.clock.iso(), expectedVersion);
      if (!row) throw new CodedError(this.getOp(id) ? 'conflict' : 'not_found', '这张卡片已经处理过或正在执行，请刷新');
      return { record: toOp(row), events: [this.events.append(id, { type: 'git.confirmed', payload: {} })] };
    });
  }

  unfinishedOps(): GitOpRecord[] {
    return this.db.all<OpRow>(SQL.unfinishedOps).map(toOp);
  }

  finishOp(id: string, expectedVersion: number, status: Exclude<GitOpStatus, 'proposed'>, result: string | null): Change<GitOpRecord> {
    return this.db.transaction(() => {
      const row = this.db.get<OpRow>(SQL.finishOp, id, status, result, this.clock.iso(), expectedVersion);
      if (!row) throw new CodedError(this.getOp(id) ? 'conflict' : 'not_found', '这张卡片已经处理过或已被修改，请刷新');
      return { record: toOp(row), events: [this.events.append(id, { type: 'git.finished', payload: { status } })] };
    });
  }

  opsOfSession(sessionId: string, limit: number): GitOpRecord[] {
    return this.db.all<OpRow>(SQL.opsOfSession, sessionId, limit).map(toOp);
  }

  openOps(workspaceId: string): GitOpRecord[] {
    return this.db.all<OpRow>(SQL.openOps, workspaceId).map(toOp);
  }

  doneOpsSince(workspaceId: string, since: string): GitOpRecord[] {
    return this.db.all<OpRow>(SQL.doneOpsSince, workspaceId, since).map(toOp);
  }
}
