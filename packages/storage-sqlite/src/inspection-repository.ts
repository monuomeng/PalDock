import type {
  LocalEvidence,
  InspectionHitRecord,
  InspectionLineRecord,
  InspectionSourcePatch,
  InspectionSourceRecord,
  InspectionStorePort,
  NewInspectionHit,
  ProjectStageValue,
  ProjectStatusRecord,
} from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import { newId } from './writes.js';

const STATUS = `workspace_id AS workspaceId, stage, stage_changed_at AS stageChangedAt, milestone_title AS milestoneTitle, milestone_on AS milestoneOn, updated_at AS updatedAt`;
const SOURCE = `workspace_id AS workspaceId, kind, owner, repo, enabled, default_branch AS defaultBranch, branches, watch, on_hit AS onHit, credential, login,
  baseline_at AS baselineAt, baselined_branches AS baselinedBranches, issues_since AS issuesSince, issues_etag AS issuesEtag, last_checked_at AS lastCheckedAt, last_result AS lastResult,
  last_reason AS lastReason, failing_since AS failingSince, limited_until AS limitedUntil, moved, created_at AS createdAt, updated_at AS updatedAt`;
const LINE = `workspace_id AS workspaceId, branch, workflow_id AS workflowId, workflow_name AS workflowName, state, last_run_id AS lastRunId, acknowledged,
  run_url AS runUrl, changed_at AS changedAt, prev_state AS prevState, prev_changed_at AS prevChangedAt`;
const HIT = `id, workspace_id AS workspaceId, round_at AS roundAt, kind, stable_key AS stableKey, number, title, labels, branch, workflow, url, urgent,
  assigned_to_me AS assignedToMe, acknowledged_at AS acknowledgedAt, created_at AS createdAt`;

/** 来源表里可以改的列（patch 的键 → 列名）。 */
const SOURCE_COLUMNS: Record<keyof InspectionSourcePatch, string> = {
  owner: 'owner',
  repo: 'repo',
  enabled: 'enabled',
  defaultBranch: 'default_branch',
  branches: 'branches',
  watch: 'watch',
  onHit: 'on_hit',
  credential: 'credential',
  login: 'login',
  baselineAt: 'baseline_at',
  baselinedBranches: 'baselined_branches',
  issuesSince: 'issues_since',
  issuesEtag: 'issues_etag',
  lastCheckedAt: 'last_checked_at',
  lastResult: 'last_result',
  lastReason: 'last_reason',
  failingSince: 'failing_since',
  limitedUntil: 'limited_until',
  moved: 'moved',
};

/** 打开巡检前的缺省：几类都看，没有要叫我的标签。 */
const DEFAULT_WATCH = JSON.stringify({ issues: true, prs: true, assigned: true, actions: true, urgentLabels: [] });

const SQL = {
  status: `SELECT ${STATUS} FROM project_status WHERE workspace_id = ?`,
  setStage: `
    INSERT INTO project_status (workspace_id, stage, stage_changed_at, updated_at) VALUES (?1, ?2, ?3, ?3)
    ON CONFLICT (workspace_id) DO UPDATE SET stage = ?2, stage_changed_at = ?3, updated_at = ?3 RETURNING ${STATUS}`,
  setMilestone: `
    INSERT INTO project_status (workspace_id, milestone_title, milestone_on, updated_at) VALUES (?1, ?2, ?3, ?4)
    ON CONFLICT (workspace_id) DO UPDATE SET milestone_title = ?2, milestone_on = ?3, updated_at = ?4 RETURNING ${STATUS}`,
  source: `SELECT ${SOURCE} FROM inspection_sources WHERE workspace_id = ?`,
  // 走 inspection_sources_enabled
  enabled: `SELECT ${SOURCE} FROM inspection_sources WHERE enabled = 1 ORDER BY created_at`,
  insertSource: `INSERT INTO inspection_sources (workspace_id, kind, owner, repo, watch, created_at, updated_at) VALUES (?1, 'github', ?2, ?3, ?4, ?5, ?5) ON CONFLICT DO NOTHING`,
  seen: `SELECT number, assigned_to_me AS assignedToMe FROM inspection_seen WHERE workspace_id = ?`,
  saveSeen: `INSERT INTO inspection_seen (workspace_id, number, assigned_to_me) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET assigned_to_me = excluded.assigned_to_me`,
  lines: `SELECT ${LINE} FROM inspection_lines WHERE workspace_id = ? ORDER BY branch, workflow_id`,
  saveLine: `
    INSERT INTO inspection_lines (workspace_id, branch, workflow_id, workflow_name, state, last_run_id, acknowledged, run_url, changed_at, prev_state, prev_changed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET workflow_name = excluded.workflow_name, state = excluded.state, last_run_id = excluded.last_run_id, acknowledged = excluded.acknowledged,
      run_url = excluded.run_url, changed_at = excluded.changed_at, prev_state = excluded.prev_state, prev_changed_at = excluded.prev_changed_at`,
  insertHit: `
    INSERT INTO inspection_hits (id, workspace_id, round_at, kind, stable_key, number, title, labels, branch, workflow, url, urgent, assigned_to_me, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${HIT}`,
  // 走 inspection_hits_by_workspace
  hits: `SELECT ${HIT} FROM inspection_hits WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
  acknowledge: `UPDATE inspection_hits SET acknowledged_at = coalesce(acknowledged_at, ?2) WHERE id = ?1 RETURNING ${HIT}`,
  // 「知道了」的那次失败：这条线还红着才记（已经恢复的不动）
  acknowledgeLine: `UPDATE inspection_lines SET acknowledged = 1 WHERE workspace_id = ? AND branch = ? AND workflow_id = ? AND state = 'red'`,
  recordRequests: `INSERT INTO inspection_requests (at, workspace_id, authed, count) VALUES (?, ?, ?, ?)`,
  // 走 inspection_requests_by_time
  unauthSince: `SELECT coalesce(sum(count), 0) AS n FROM inspection_requests WHERE authed = 0 AND at >= ?`,
  pruneRequests: `DELETE FROM inspection_requests WHERE at < ?`,
  clearSeen: `DELETE FROM inspection_seen WHERE workspace_id = ?`,
  clearLines: `DELETE FROM inspection_lines WHERE workspace_id = ?`,
  // 走 tasks_by_workspace 再按运行找结果
  lastCheck: `
    SELECT rr.run_id AS runId, rr.check_exit_code AS exitCode, rr.collected_at AS at FROM run_results rr
      JOIN runs r ON r.id = rr.run_id JOIN subtasks s ON s.id = r.subtask_id JOIN tasks t ON t.id = s.task_id
     WHERE t.workspace_id = ? AND rr.check_exit_code IS NOT NULL ORDER BY rr.collected_at DESC LIMIT 1`,
  // 走 subtasks_needing_attention（部分索引）
  blocked: `SELECT s.id AS subtaskId, s.updated_at AS at FROM subtasks s JOIN tasks t ON t.id = s.task_id WHERE s.status = 'blocked' AND t.workspace_id = ? ORDER BY s.updated_at`,
  // 走 tasks_by_workspace
  lastDoneTask: `SELECT id AS taskId, updated_at AS at FROM tasks WHERE workspace_id = ? AND status = 'succeeded' ORDER BY updated_at DESC LIMIT 1`,
};

type Row = Record<string, unknown>;

function sourceOf(row: Row | undefined): InspectionSourceRecord | null {
  if (!row) return null;
  return {
    ...(row as unknown as InspectionSourceRecord),
    enabled: row.enabled === 1,
    moved: row.moved === 1,
    branches: JSON.parse(row.branches as string),
    baselinedBranches: JSON.parse(row.baselinedBranches as string),
    watch: JSON.parse(row.watch as string),
  };
}
const lineOf = (row: Row): InspectionLineRecord => ({ ...(row as unknown as InspectionLineRecord), acknowledged: row.acknowledged === 1 });
const hitOf = (row: Row): InspectionHitRecord => ({ ...(row as unknown as InspectionHitRecord), labels: JSON.parse(row.labels as string), urgent: row.urgent === 1, assignedToMe: row.assignedToMe === 1 });
/** 布尔存 0 / 1，数组和对象存 JSON。 */
const columnValue = (value: unknown) => (typeof value === 'boolean' ? (value ? 1 : 0) : value !== null && typeof value === 'object' ? JSON.stringify(value) : (value as string | number | null));

export class InspectionRepository implements InspectionStorePort {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  status(workspaceId: string): ProjectStatusRecord | null {
    return this.db.get<ProjectStatusRecord>(SQL.status, workspaceId) ?? null;
  }

  setStage(workspaceId: string, stage: ProjectStageValue): ProjectStatusRecord {
    return this.db.get<ProjectStatusRecord>(SQL.setStage, workspaceId, stage, this.clock.iso())!;
  }

  setMilestone(workspaceId: string, title: string | null, on: string | null): ProjectStatusRecord {
    return this.db.get<ProjectStatusRecord>(SQL.setMilestone, workspaceId, title, on, this.clock.iso())!;
  }

  source(workspaceId: string): InspectionSourceRecord | null {
    return sourceOf(this.db.get<Row>(SQL.source, workspaceId));
  }

  enabledSources(): InspectionSourceRecord[] {
    return this.db.all<Row>(SQL.enabled).map((r) => sourceOf(r)!);
  }

  saveSource(workspaceId: string, repo: { owner: string; repo: string }, patch: InspectionSourcePatch): InspectionSourceRecord {
    return this.db.transaction(() => {
      const now = this.clock.iso();
      this.db.run(SQL.insertSource, workspaceId, repo.owner, repo.repo, DEFAULT_WATCH, now);
      const keys = Object.keys(patch) as (keyof InspectionSourcePatch)[];
      if (keys.length > 0) {
        const sets = keys.map((k) => `${SOURCE_COLUMNS[k]} = ?`).join(', ');
        this.db.run(`UPDATE inspection_sources SET ${sets}, updated_at = ? WHERE workspace_id = ?`, ...keys.map((k) => columnValue(patch[k])), now, workspaceId);
      }
      return this.source(workspaceId)!;
    });
  }

  seen(workspaceId: string): Map<number, { number: number; assignedToMe: boolean }> {
    return new Map(this.db.all<{ number: number; assignedToMe: number }>(SQL.seen, workspaceId).map((r) => [r.number, { number: r.number, assignedToMe: r.assignedToMe === 1 }]));
  }

  saveSeen(workspaceId: string, items: readonly { number: number; assignedToMe: boolean }[]): void {
    this.db.transaction(() => {
      for (const item of items) this.db.run(SQL.saveSeen, workspaceId, item.number, item.assignedToMe ? 1 : 0);
    });
  }

  lines(workspaceId: string): InspectionLineRecord[] {
    return this.db.all<Row>(SQL.lines, workspaceId).map(lineOf);
  }

  saveLine(l: InspectionLineRecord): void {
    this.db.run(SQL.saveLine, l.workspaceId, l.branch, l.workflowId, l.workflowName, l.state, l.lastRunId, l.acknowledged ? 1 : 0, l.runUrl, l.changedAt, l.prevState, l.prevChangedAt);
  }

  addHits(workspaceId: string, roundAt: string, hits: readonly NewInspectionHit[]): InspectionHitRecord[] {
    return this.db.transaction(() =>
      hits.map((h) =>
        hitOf(
          this.db.get<Row>(
            SQL.insertHit,
            newId('ihit'),
            workspaceId,
            roundAt,
            h.kind,
            h.stableKey,
            h.number,
            h.title,
            JSON.stringify(h.labels),
            h.branch,
            h.workflow,
            h.url,
            h.urgent ? 1 : 0,
            h.assignedToMe ? 1 : 0,
            this.clock.iso(),
          )!,
        ),
      ),
    );
  }

  hits(workspaceId: string, limit: number): InspectionHitRecord[] {
    return this.db.all<Row>(SQL.hits, workspaceId, limit).map(hitOf);
  }

  clearRepoState(workspaceId: string): void {
    this.db.transaction(() => {
      this.db.run(SQL.clearSeen, workspaceId);
      this.db.run(SQL.clearLines, workspaceId);
    });
  }

  localEvidence(workspaceId: string): LocalEvidence {
    return {
      lastCheck: this.db.get<{ runId: string; exitCode: number; at: string }>(SQL.lastCheck, workspaceId) ?? null,
      blocked: this.db.all<{ subtaskId: string; at: string }>(SQL.blocked, workspaceId),
      lastDoneTask: this.db.get<{ taskId: string; at: string }>(SQL.lastDoneTask, workspaceId) ?? null,
    };
  }

  acknowledgeHit(id: string): InspectionHitRecord | null {
    return this.db.transaction(() => {
      const row = this.db.get<Row>(SQL.acknowledge, id, this.clock.iso());
      if (!row) return null;
      const hit = hitOf(row);
      const m = hit.kind === 'check_failed' ? /^check:(.+):(\d+)$/.exec(hit.stableKey) : null;
      if (m) this.db.run(SQL.acknowledgeLine, hit.workspaceId, m[1]!, Number(m[2]));
      return hit;
    });
  }

  recordRequests(workspaceId: string, authed: boolean, count: number): void {
    if (count > 0) this.db.run(SQL.recordRequests, this.clock.iso(), workspaceId, authed ? 1 : 0, count);
  }

  unauthRequestsSince(since: string): number {
    return this.db.get<{ n: number }>(SQL.unauthSince, since)!.n;
  }

  pruneRequests(before: string): void {
    this.db.run(SQL.pruneRequests, before);
  }
}
