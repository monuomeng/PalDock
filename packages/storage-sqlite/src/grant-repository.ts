import {
  CodedError,
  type Change,
  type GrantException,
  type GrantExceptionRecord,
  type GrantStorePort,
  type ProjectGrant,
  type ProjectGrantPatch,
  type RunGrantRecord,
} from '@paldock/contracts';
import { DEFAULT_PROJECT_GRANT } from '@paldock/domain';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';

type ProjectRow = Omit<ProjectGrant, 'externalMcp'> & { externalMcp: string };
type RunRow = Omit<RunGrantRecord, 'scope' | 'enforcement'> & { scope: string; enforcement: string };
type ExceptionRow = Omit<GrantException, 'decidedBy'> & { decidedBy: GrantException['decidedBy'] };

/** 「本任务内同范围」批一次管多久；过了重新问（2026-12-31 Willem 补充四：授权要有有效期）。 */
const EXCEPTION_TTL_MS = 12 * 60 * 60_000;

const SQL = {
  project: `SELECT workspace_id AS workspaceId, access, approver, network, external_mcp AS externalMcp, version FROM project_grants WHERE workspace_id = ?`,
  upsertProject: `
    INSERT INTO project_grants (workspace_id, access, approver, network, external_mcp, version, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, 1, ?7)
    ON CONFLICT (workspace_id) DO UPDATE SET access = ?2, approver = ?3, network = ?4, external_mcp = ?5, version = version + 1, updated_at = ?7
    WHERE version = ?6`,
  insertRun: `
    INSERT INTO run_grants (run_id, subtask_id, role, executor, platform, workspace_mode, scope, enforcement, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  run: `
    SELECT run_id AS runId, subtask_id AS subtaskId, role, executor, platform, workspace_mode AS workspaceMode, scope, enforcement, created_at AS createdAt
      FROM run_grants WHERE run_id = ?`,
  exceptions: `
    SELECT op, fingerprint, label, decided_by AS decidedBy, created_at AS at
      FROM grant_exceptions WHERE task_id = ? AND revoked_at IS NULL AND created_at > ? ORDER BY id`,
  // 走 grant_exceptions_by_task（042）
  exceptionHistory: `
    SELECT op, fingerprint, label, decided_by AS decidedBy, created_at AS at, revoked_at AS revokedAt
      FROM grant_exceptions WHERE task_id = ? ORDER BY id`,
  insertException: `
    INSERT INTO grant_exceptions (task_id, op, fingerprint, label, decided_by, approval_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  revoke: `UPDATE grant_exceptions SET revoked_at = ? WHERE task_id = ? AND revoked_at IS NULL`,
  revokeWorkspace: `
    UPDATE grant_exceptions SET revoked_at = ?1
     WHERE revoked_at IS NULL AND task_id IN (SELECT id FROM tasks WHERE workspace_id = ?2)`,
  revokeEnded: `
    UPDATE grant_exceptions SET revoked_at = ?1
     WHERE revoked_at IS NULL AND task_id IN (SELECT id FROM tasks WHERE status IN ('succeeded', 'failed', 'cancelled'))`,
} as const;

/**
 * 项目授权、任务授权记录、批准过的例外（P4-14）。项目授权按版本号更新，先到者为准；没有行的项目按新项目默认。
 */
export class GrantRepository implements GrantStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  project(workspaceId: string): ProjectGrant {
    const row = this.db.get<ProjectRow>(SQL.project, workspaceId);
    if (!row) return { workspaceId, ...DEFAULT_PROJECT_GRANT, externalMcp: [], version: 0 };
    return { ...row, externalMcp: JSON.parse(row.externalMcp) as string[] };
  }

  setProject(workspaceId: string, expectedVersion: number, patch: ProjectGrantPatch): Change<ProjectGrant> {
    return this.db.transaction(() => {
      const current = this.project(workspaceId);
      if (current.version !== expectedVersion) throw new CodedError('conflict', '项目授权已被修改，请刷新');
      const next = { ...current, ...patch };
      const changed = this.db.run(SQL.upsertProject, workspaceId, next.access, next.approver, next.network, JSON.stringify(next.externalMcp), expectedVersion, this.clock.iso());
      if (changed === 0) throw new CodedError('conflict', '项目授权已被修改，请刷新');
      // 项目授权改了：按旧授权批过的「本任务内同范围」例外一并失效，之后的请求按新授权重新判断
      this.db.run(SQL.revokeWorkspace, this.clock.iso(), workspaceId);
      return { record: this.project(workspaceId), events: [this.events.append(workspaceId, { type: 'project.settings_changed', payload: { role: null } })] };
    });
  }

  recordRun(record: Omit<RunGrantRecord, 'createdAt'>): RunGrantRecord {
    const createdAt = this.clock.iso();
    this.db.run(SQL.insertRun, record.runId, record.subtaskId, record.role, record.executor, record.platform, record.workspaceMode, JSON.stringify(record.scope), JSON.stringify(record.enforcement), createdAt);
    return { ...record, createdAt };
  }

  ofRun(runId: string): RunGrantRecord | undefined {
    const row = this.db.get<RunRow>(SQL.run, runId);
    return row ? { ...row, scope: JSON.parse(row.scope), enforcement: JSON.parse(row.enforcement) } : undefined;
  }

  exceptions(taskId: string): GrantException[] {
    return this.db.all<ExceptionRow>(SQL.exceptions, taskId, this.clock.isoAfter(-EXCEPTION_TTL_MS));
  }

  exceptionHistory(taskId: string): GrantExceptionRecord[] {
    return this.db.all<GrantExceptionRecord>(SQL.exceptionHistory, taskId);
  }

  addException(taskId: string, exception: Omit<GrantException, 'at'> & { approvalId?: string | null }): GrantException {
    const at = this.clock.iso();
    this.db.run(SQL.insertException, taskId, exception.op, exception.fingerprint, exception.label, exception.decidedBy, exception.approvalId ?? null, at);
    return { op: exception.op, fingerprint: exception.fingerprint, label: exception.label, decidedBy: exception.decidedBy, at };
  }

  revokeExceptions(taskId: string): number {
    return this.db.run(SQL.revoke, this.clock.iso(), taskId);
  }

  revokeEnded(): number {
    return this.db.run(SQL.revokeEnded, this.clock.iso());
  }
}
