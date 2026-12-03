import {
  CodedError,
  HOSTED_ACTIVE,
  type Change,
  type HostedPatch,
  type HostedProcessRecord,
  type HostedProcessStorePort,
  type HostedStatus,
  type NewHostedProcess,
} from '@paldock/contracts';
import type { SQLInputValue } from 'node:sqlite';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { newId } from './writes.js';

const COLS = `id, kind, workspace_id AS workspaceId, task_id AS taskId, subtask_id AS subtaskId, run_id AS runId, role, name, purpose,
  command, cwd, ready_check AS readyCheck, result_check AS resultCheck, max_minutes AS maxMinutes, fingerprint, approval_id AS approvalId,
  replaces, status, outcome, outcome_text AS outcomeText, pid, process_started_at AS processStartedAt, child_pid AS childPid,
  child_started_at AS childStartedAt, wrapper_gone AS wrapperGone, log_path AS logPath, exit_code AS exitCode, launched_at AS launchedAt,
  ready_at AS readyAt, ended_at AS endedAt, stop_reason AS stopReason, notified_at AS notifiedAt, reported_at AS reportedAt,
  woke_at AS wokeAt, log_warned_at AS logWarnedAt, version, created_at AS createdAt, updated_at AS updatedAt`;
const ACTIVE = HOSTED_ACTIVE.map((s) => `'${s}'`).join(', ');

type Row = Omit<HostedProcessRecord, 'command' | 'readyCheck' | 'resultCheck' | 'wrapperGone'> & {
  command: string;
  readyCheck: string | null;
  resultCheck: string | null;
  wrapperGone: number;
};

/** 记录字段 → 列名（只列 HostedPatch 里能改的）。 */
const PATCH_COLUMNS: Record<keyof HostedPatch, string> = {
  approvalId: 'approval_id',
  outcome: 'outcome',
  outcomeText: 'outcome_text',
  pid: 'pid',
  processStartedAt: 'process_started_at',
  childPid: 'child_pid',
  childStartedAt: 'child_started_at',
  wrapperGone: 'wrapper_gone',
  logPath: 'log_path',
  exitCode: 'exit_code',
  launchedAt: 'launched_at',
  readyAt: 'ready_at',
  endedAt: 'ended_at',
  stopReason: 'stop_reason',
  notifiedAt: 'notified_at',
  reportedAt: 'reported_at',
  wokeAt: 'woke_at',
  logWarnedAt: 'log_warned_at',
};

const SQL = {
  insert: `
    INSERT INTO hosted_processes (id, kind, workspace_id, task_id, subtask_id, run_id, role, name, purpose, command, cwd, ready_check,
      result_check, max_minutes, fingerprint, replaces, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'asking', ?, ?) RETURNING ${COLS}`,
  get: `SELECT ${COLS} FROM hosted_processes WHERE id = ?`,
  // 走 hosted_by_approval
  byApproval: `SELECT ${COLS} FROM hosted_processes WHERE approval_id = ?`,
  // 走 hosted_by_run
  ofRun: `SELECT ${COLS} FROM hosted_processes WHERE run_id = ? ORDER BY created_at, rowid`,
  // 走 hosted_by_subtask
  ofSubtask: `SELECT ${COLS} FROM hosted_processes WHERE subtask_id = ? ORDER BY created_at, rowid`,
  jobsWaiting: `SELECT ${COLS} FROM hosted_processes WHERE subtask_id = ? AND kind = 'job' AND woke_at IS NULL ORDER BY created_at, rowid`,
  // 走 hosted_by_task
  ofTask: `SELECT ${COLS} FROM hosted_processes WHERE task_id = ? ORDER BY created_at, rowid`,
  // 走 hosted_active（条件和部分索引的一样写）
  activeOfWorkspace: `SELECT ${COLS} FROM hosted_processes WHERE workspace_id = ? AND status IN (${ACTIVE}) ORDER BY created_at, rowid`,
  active: `SELECT ${COLS} FROM hosted_processes WHERE status IN (${ACTIVE}) ORDER BY created_at, rowid`,
  // 走 hosted_quit_unreported（056，条件和部分索引的一样写）
  quitUnreported: `SELECT ${COLS} FROM hosted_processes WHERE stop_reason = 'quit' AND reported_at IS NULL ORDER BY created_at`,
  limit: `SELECT hosted_limit AS n FROM project_agent_settings WHERE workspace_id = ?`,
} as const;

const DEFAULT_LIMIT = 5;

const toRecord = (row: Row): HostedProcessRecord => ({
  ...row,
  command: JSON.parse(row.command) as HostedProcessRecord['command'],
  readyCheck: row.readyCheck === null ? null : (JSON.parse(row.readyCheck) as HostedProcessRecord['readyCheck']),
  resultCheck: row.resultCheck === null ? null : (JSON.parse(row.resultCheck) as HostedProcessRecord['resultCheck']),
  wrapperGone: row.wrapperGone === 1,
});

/** 补丁 → SET 片段和参数（布尔存 0 / 1）。 */
function assignments(patch: HostedPatch): { sets: string[]; values: SQLInputValue[] } {
  const entries = Object.entries(patch).filter(([, v]) => v !== undefined) as [keyof HostedPatch, SQLInputValue | boolean][];
  return { sets: entries.map(([k]) => `${PATCH_COLUMNS[k]} = ?`), values: entries.map(([, v]) => (typeof v === 'boolean' ? (v ? 1 : 0) : v)) };
}

/** 托管进程（AU-14）：每次状态变化发 process.changed（聚合 ID 是进程，带任务、Run 和状态），界面、闸门和渠道据此刷新。 */
export class HostedRepository implements HostedProcessStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  create(input: NewHostedProcess): Change<HostedProcessRecord> {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      const row = this.db.get<Row>(
        SQL.insert,
        newId('proc'),
        input.kind,
        input.workspaceId,
        input.taskId,
        input.subtaskId,
        input.runId,
        input.role,
        input.name,
        input.purpose,
        JSON.stringify(input.command),
        input.cwd,
        input.readyCheck === null ? null : JSON.stringify(input.readyCheck),
        input.resultCheck ? JSON.stringify(input.resultCheck) : null,
        input.maxMinutes ?? null,
        input.fingerprint,
        input.replaces,
        at,
        at,
      )!;
      const record = toRecord(row);
      return { record, events: [this.changed(record)] };
    });
  }

  get(id: string): HostedProcessRecord | undefined {
    const row = this.db.get<Row>(SQL.get, id);
    return row && toRecord(row);
  }

  update(id: string, expectedVersion: number, status: HostedStatus, patch: HostedPatch = {}): Change<HostedProcessRecord> {
    return this.db.transaction(() => {
      const { sets, values } = assignments(patch);
      const sql = `UPDATE hosted_processes SET ${['status = ?', ...sets, 'version = version + 1', 'updated_at = ?'].join(', ')} WHERE id = ? AND version = ?`;
      if (this.db.run(sql, status, ...values, this.clock.iso(), id, expectedVersion) === 0) throw new CodedError('conflict', '进程状态已经变了，请刷新');
      const record = this.get(id)!;
      return { record, events: [this.changed(record)] };
    });
  }

  mark(id: string, patch: HostedPatch): void {
    const { sets, values } = assignments(patch);
    if (sets.length > 0) this.db.run(`UPDATE hosted_processes SET ${sets.join(', ')} WHERE id = ?`, ...values, id);
  }

  byApproval(approvalId: string): HostedProcessRecord | undefined {
    const row = this.db.get<Row>(SQL.byApproval, approvalId);
    return row && toRecord(row);
  }

  ofRun(runId: string): HostedProcessRecord[] {
    return this.db.all<Row>(SQL.ofRun, runId).map(toRecord);
  }

  ofSubtask(subtaskId: string): HostedProcessRecord[] {
    return this.db.all<Row>(SQL.ofSubtask, subtaskId).map(toRecord);
  }

  jobsWaiting(subtaskId: string): HostedProcessRecord[] {
    return this.db.all<Row>(SQL.jobsWaiting, subtaskId).map(toRecord);
  }

  ofTask(taskId: string): HostedProcessRecord[] {
    return this.db.all<Row>(SQL.ofTask, taskId).map(toRecord);
  }

  activeOfWorkspace(workspaceId: string): HostedProcessRecord[] {
    return this.db.all<Row>(SQL.activeOfWorkspace, workspaceId).map(toRecord);
  }

  active(): HostedProcessRecord[] {
    return this.db.all<Row>(SQL.active).map(toRecord);
  }

  quitUnreported(): HostedProcessRecord[] {
    return this.db.all<Row>(SQL.quitUnreported).map(toRecord);
  }

  limitOf(workspaceId: string): number {
    return this.db.get<{ n: number }>(SQL.limit, workspaceId)?.n ?? DEFAULT_LIMIT;
  }

  private changed(record: HostedProcessRecord) {
    return this.events.append(record.id, {
      type: 'process.changed',
      payload: { taskId: record.taskId, runId: record.runId, kind: record.kind, status: record.status, outcome: record.outcome },
    });
  }
}
