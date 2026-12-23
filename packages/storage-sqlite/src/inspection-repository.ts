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
  NewWatchRule,
  SeenRecord,
  TodoOriginRecord,
  WatchRuleRecord,
} from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import { newId } from './writes.js';

const STATUS = `workspace_id AS workspaceId, stage, stage_changed_at AS stageChangedAt, milestone_title AS milestoneTitle, milestone_on AS milestoneOn, updated_at AS updatedAt`;
const SOURCE = `workspace_id AS workspaceId, kind, owner, repo, enabled, default_branch AS defaultBranch, branches, watch, on_hit AS onHit, credential, login,
  baseline_at AS baselineAt, baselined_branches AS baselinedBranches, issues_since AS issuesSince, issues_etag AS issuesEtag, last_checked_at AS lastCheckedAt, last_result AS lastResult,
  last_reason AS lastReason, failing_since AS failingSince, limited_until AS limitedUntil, moved, created_at AS createdAt, updated_at AS updatedAt`;
const LINE = `workspace_id AS workspaceId, branch, workflow_id AS workflowId, workflow_name AS workflowName, state, last_run_id AS lastRunId, acknowledged,
  run_url AS runUrl, changed_at AS changedAt, prev_state AS prevState, prev_changed_at AS prevChangedAt, head_sha AS headSha`;
/** 命中的列；p 是表的别名前缀（连表时用）。 */
const hitColumns = (p = '') => `${p}id AS id, ${p}workspace_id AS workspaceId, ${p}round_at AS roundAt, ${p}kind AS kind, ${p}stable_key AS stableKey, ${p}number AS number,
  ${p}title AS title, ${p}labels AS labels, ${p}branch AS branch, ${p}workflow AS workflow, ${p}url AS url, ${p}urgent AS urgent, ${p}assigned_to_me AS assignedToMe,
  ${p}head_sha AS headSha, ${p}acknowledged_at AS acknowledgedAt, ${p}created_at AS createdAt`;
const HIT = hitColumns();
const RULE = `id, workspace_id AS workspaceId, kind, label, source, source_message_id AS sourceMessageId, paused, armed, created_at AS createdAt, updated_at AS updatedAt`;
const ORIGIN = `todo_id AS todoId, hit_id AS hitId, kind, number, url, title, created_at AS createdAt`;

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
  seen: `SELECT number, assigned_to_me AS assignedToMe, open FROM inspection_seen WHERE workspace_id = ?`,
  saveSeen: `INSERT INTO inspection_seen (workspace_id, number, assigned_to_me, open) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET assigned_to_me = excluded.assigned_to_me, open = excluded.open`,
  lines: `SELECT ${LINE} FROM inspection_lines WHERE workspace_id = ? ORDER BY branch, workflow_id`,
  saveLine: `
    INSERT INTO inspection_lines (workspace_id, branch, workflow_id, workflow_name, state, last_run_id, acknowledged, run_url, changed_at, prev_state, prev_changed_at, head_sha)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET workflow_name = excluded.workflow_name, state = excluded.state, last_run_id = excluded.last_run_id, acknowledged = excluded.acknowledged,
      run_url = excluded.run_url, changed_at = excluded.changed_at, prev_state = excluded.prev_state, prev_changed_at = excluded.prev_changed_at, head_sha = excluded.head_sha`,
  insertHit: `
    INSERT INTO inspection_hits (id, workspace_id, round_at, kind, stable_key, number, title, labels, branch, workflow, url, urgent, assigned_to_me, head_sha, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${HIT}`,
  // 走 inspection_hits_by_workspace
  hits: `SELECT ${HIT} FROM inspection_hits WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
  acknowledge: `UPDATE inspection_hits SET acknowledged_at = coalesce(acknowledged_at, ?2) WHERE id = ?1 RETURNING ${HIT}`,
  // 「知道了」的那次失败：这条线还红着才记（已经恢复的不动）
  acknowledgeLine: `UPDATE inspection_lines SET acknowledged = 1 WHERE workspace_id = ? AND branch = ? AND workflow_id = ? AND state = 'red'`,
  recordRequests: `INSERT INTO inspection_requests (at, workspace_id, authed, count) VALUES (?, ?, ?, ?)`,
  // 走 inspection_requests_by_time
  unauthSince: `SELECT coalesce(sum(count), 0) AS n FROM inspection_requests WHERE authed = 0 AND at >= ?1 AND (?2 IS NULL OR at <= ?2)`,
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
  hit: `SELECT ${HIT} FROM inspection_hits WHERE id = ?`,
  // 走 inspection_hits_by_workspace
  hitsSince: `SELECT ${HIT} FROM inspection_hits WHERE workspace_id = ? AND created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
  // 走 inspection_hits_by_workspace，再按主键对见过的编号；同一个编号只取最新那条
  waitingHits: `
    SELECT ${hitColumns('h.')} FROM inspection_hits h
      JOIN inspection_seen s ON s.workspace_id = h.workspace_id AND s.number = h.number
     WHERE h.workspace_id = ?1 AND h.assigned_to_me = 1 AND h.acknowledged_at IS NULL AND s.open = 1 AND s.assigned_to_me = 1
       AND h.kind IN ('new_issue', 'new_pr', 'assigned')
       AND NOT EXISTS (SELECT 1 FROM inspection_hits n WHERE n.workspace_id = ?1 AND n.number = h.number AND n.assigned_to_me = 1 AND n.acknowledged_at IS NULL
                         AND n.kind IN ('new_issue', 'new_pr', 'assigned') AND (n.created_at > h.created_at OR (n.created_at = h.created_at AND n.rowid > h.rowid)))
     ORDER BY h.created_at, h.rowid`,
  acknowledgeAssigned: `
    UPDATE inspection_hits SET acknowledged_at = ?3
     WHERE workspace_id = ?1 AND number = ?2 AND assigned_to_me = 1 AND acknowledged_at IS NULL AND kind IN ('new_issue', 'new_pr', 'assigned')`,
  // 走 tasks_by_workspace
  endedTasks: `SELECT id AS taskId, title, status, updated_at AS at FROM tasks WHERE workspace_id = ? AND status IN ('succeeded', 'failed') AND updated_at >= ? ORDER BY updated_at DESC LIMIT ?`,
  checksSince: `
    SELECT rr.run_id AS runId, t.id AS taskId, rr.check_exit_code AS exitCode, rr.collected_at AS at FROM run_results rr
      JOIN runs r ON r.id = rr.run_id JOIN subtasks s ON s.id = r.subtask_id JOIN tasks t ON t.id = s.task_id
     WHERE t.workspace_id = ? AND rr.check_exit_code IS NOT NULL AND rr.collected_at >= ? ORDER BY rr.collected_at DESC LIMIT ?`,
  rules: `SELECT ${RULE} FROM watch_rules WHERE workspace_id = ? ORDER BY created_at, rowid`,
  rule: `SELECT ${RULE} FROM watch_rules WHERE id = ?`,
  // 走 watch_rules_one
  sameRule: `SELECT ${RULE} FROM watch_rules WHERE workspace_id = ? AND kind = ? AND lower(coalesce(label, '')) = lower(coalesce(?, ''))`,
  insertRule: `
    INSERT INTO watch_rules (id, workspace_id, kind, label, source, source_message_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7) RETURNING ${RULE}`,
  removeRule: `DELETE FROM watch_rules WHERE id = ? RETURNING ${RULE}`,
  localRules: `SELECT ${RULE} FROM watch_rules WHERE workspace_id = ? AND kind = 'local_check' AND paused = 0`,
  todoOrigin: `SELECT ${ORIGIN} FROM todo_origins WHERE todo_id = ?`,
  originOfHit: `SELECT ${ORIGIN} FROM todo_origins WHERE hit_id = ?`,
  addHandOver: `INSERT INTO handover_wakes (wake_id, hit_id, created_at) VALUES (?, ?, ?)`,
  // 走 handover_wakes_by_hit
  handOverInFlight: `
    SELECT w.session_id AS sessionId FROM handover_wakes h JOIN wakes w ON w.id = h.wake_id WHERE h.hit_id = ? AND w.status IN ('pending', 'running') LIMIT 1`,
  isHandOverWake: `SELECT 1 AS x FROM handover_wakes WHERE wake_id = ?`,
  addHandOverRun: `INSERT OR IGNORE INTO handover_runs (run_id, wake_id, created_at) VALUES (?, ?, ?)`,
  isHandOverRun: `SELECT 1 AS x FROM handover_runs WHERE run_id = ?`,
  // 按子任务的 Run 走 UNIQUE (subtask_id, attempt)，handover_runs 按主键核
  handOverRunsOf: `
    SELECT r.id AS runId, r.attempt FROM runs r JOIN handover_runs h ON h.run_id = r.id
     WHERE r.subtask_id = ?1 AND r.attempt <= coalesce((SELECT attempt FROM runs WHERE id = ?2), r.attempt) ORDER BY r.attempt`,
  // 走 wakes_by_run
  userRoundsAfter: `
    SELECT w.message_id AS messageId, r.attempt FROM runs r JOIN wakes w ON w.run_id = r.id
     WHERE r.subtask_id = ?1 AND r.attempt > ?3 AND r.attempt <= coalesce((SELECT attempt FROM runs WHERE id = ?2), r.attempt)
       AND (r.native_turn_id IS NOT NULL OR r.id = ?2) AND w.trigger = 'user_message' AND w.message_id IS NOT NULL`,
  latestOutsideHandOver: `
    SELECT r.id AS runId, EXISTS (SELECT 1 FROM runs o JOIN handover_runs h ON h.run_id = o.id WHERE o.subtask_id = r.subtask_id AND o.native_thread_id = r.native_thread_id) AS used
      FROM runs r
     WHERE r.subtask_id = ?1 AND r.purpose = 'work' AND NOT EXISTS (SELECT 1 FROM handover_runs h WHERE h.run_id = r.id)
     ORDER BY r.attempt DESC LIMIT 1`,
  // messages_by_run；通知按会话走 notices_by_session
  saidInRun: `
    SELECT body, created_at AS at, 1 AS kind, id FROM messages WHERE run_id = ?1 AND role = 'assistant'
     UNION ALL
    SELECT body, created_at, 0, id FROM user_notices WHERE session_id = (SELECT session_id FROM runs WHERE id = ?1) AND run_id = ?1
     ORDER BY at, kind, id`,
  // 计划走 UNIQUE (task_id, revision)；确认过才有带 plan_id 的子任务（subtasks_by_task）
  isUnconfirmedHandOverTask: `
    SELECT 1 AS x FROM plans p JOIN handover_runs h ON h.run_id = p.proposed_by_run_id
     WHERE p.task_id = ?1 AND NOT EXISTS (SELECT 1 FROM subtasks s WHERE s.task_id = ?1 AND s.plan_id IS NOT NULL) LIMIT 1`,
  addOrigin: `INSERT INTO todo_origins (todo_id, hit_id, kind, number, url, title, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING ${ORIGIN}`,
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
const ruleOf = (row: Row): WatchRuleRecord => ({ ...(row as unknown as WatchRuleRecord), paused: row.paused === 1, armed: row.armed === 1 });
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

  seen(workspaceId: string): Map<number, SeenRecord> {
    return new Map(
      this.db.all<{ number: number; assignedToMe: number; open: number }>(SQL.seen, workspaceId).map((r) => [r.number, { number: r.number, assignedToMe: r.assignedToMe === 1, open: r.open === 1 }]),
    );
  }

  saveSeen(workspaceId: string, items: readonly SeenRecord[]): void {
    this.db.transaction(() => {
      for (const item of items) this.db.run(SQL.saveSeen, workspaceId, item.number, item.assignedToMe ? 1 : 0, item.open ? 1 : 0);
    });
  }

  lines(workspaceId: string): InspectionLineRecord[] {
    return this.db.all<Row>(SQL.lines, workspaceId).map(lineOf);
  }

  saveLine(l: InspectionLineRecord): void {
    this.db.run(SQL.saveLine, l.workspaceId, l.branch, l.workflowId, l.workflowName, l.state, l.lastRunId, l.acknowledged ? 1 : 0, l.runUrl, l.changedAt, l.prevState, l.prevChangedAt, l.headSha);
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
            h.headSha,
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

  unauthRequestsSince(since: string, until: string | null = null): number {
    return this.db.get<{ n: number }>(SQL.unauthSince, since, until)!.n;
  }

  pruneRequests(before: string): void {
    this.db.run(SQL.pruneRequests, before);
  }

  hit(id: string): InspectionHitRecord | null {
    const row = this.db.get<Row>(SQL.hit, id);
    return row ? hitOf(row) : null;
  }

  hitsSince(workspaceId: string, since: string, limit: number): InspectionHitRecord[] {
    return this.db.all<Row>(SQL.hitsSince, workspaceId, since, limit).map(hitOf);
  }

  waitingHits(workspaceId: string): InspectionHitRecord[] {
    return this.db.all<Row>(SQL.waitingHits, workspaceId).map(hitOf);
  }

  acknowledgeAssigned(workspaceId: string, number: number): number {
    return this.db.run(SQL.acknowledgeAssigned, workspaceId, number, this.clock.iso());
  }

  endedTasksSince(workspaceId: string, since: string, limit: number): { taskId: string; title: string; status: 'succeeded' | 'failed'; at: string }[] {
    return this.db.all(SQL.endedTasks, workspaceId, since, limit);
  }

  checksSince(workspaceId: string, since: string, limit: number): { runId: string; taskId: string; exitCode: number; at: string }[] {
    return this.db.all(SQL.checksSince, workspaceId, since, limit);
  }

  rules(workspaceId: string): WatchRuleRecord[] {
    return this.db.all<Row>(SQL.rules, workspaceId).map(ruleOf);
  }

  rule(id: string): WatchRuleRecord | null {
    const row = this.db.get<Row>(SQL.rule, id);
    return row ? ruleOf(row) : null;
  }

  addRule(input: NewWatchRule): { rule: WatchRuleRecord; created: boolean } {
    return this.db.transaction(() => {
      const had = this.db.get<Row>(SQL.sameRule, input.workspaceId, input.kind, input.label);
      if (had) return { rule: ruleOf(had), created: false };
      const row = this.db.get<Row>(SQL.insertRule, newId('wrule'), input.workspaceId, input.kind, input.label, input.source, input.sourceMessageId, this.clock.iso())!;
      return { rule: ruleOf(row), created: true };
    });
  }

  updateRule(id: string, patch: Partial<Pick<WatchRuleRecord, 'paused' | 'armed'>>): WatchRuleRecord | null {
    const keys = (['paused', 'armed'] as const).filter((k) => patch[k] !== undefined);
    if (keys.length > 0) this.db.run(`UPDATE watch_rules SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map((k) => (patch[k] ? 1 : 0)), this.clock.iso(), id);
    return this.rule(id);
  }

  removeRule(id: string): WatchRuleRecord | null {
    const row = this.db.get<Row>(SQL.removeRule, id);
    return row ? ruleOf(row) : null;
  }

  localRules(workspaceId: string): WatchRuleRecord[] {
    return this.db.all<Row>(SQL.localRules, workspaceId).map(ruleOf);
  }

  todoOrigin(todoId: string): TodoOriginRecord | null {
    return this.db.get<TodoOriginRecord>(SQL.todoOrigin, todoId) ?? null;
  }

  originOfHit(hitId: string): TodoOriginRecord | null {
    return this.db.get<TodoOriginRecord>(SQL.originOfHit, hitId) ?? null;
  }

  addTodoOrigin(o: Omit<TodoOriginRecord, 'createdAt'>): TodoOriginRecord {
    return this.db.get<TodoOriginRecord>(SQL.addOrigin, o.todoId, o.hitId, o.kind, o.number, o.url, o.title, this.clock.iso())!;
  }

  addHandOver(wakeId: number, hitId: string): void {
    this.db.run(SQL.addHandOver, wakeId, hitId, this.clock.iso());
  }

  handOverInFlight(hitId: string): string | null {
    return this.db.get<{ sessionId: string }>(SQL.handOverInFlight, hitId)?.sessionId ?? null;
  }

  isHandOverWake(wakeId: number): boolean {
    return this.db.get(SQL.isHandOverWake, wakeId) !== undefined;
  }

  addHandOverRun(runId: string, wakeId: number): void {
    this.db.run(SQL.addHandOverRun, runId, wakeId, this.clock.iso());
  }

  isHandOverRun(runId: string): boolean {
    return this.db.get(SQL.isHandOverRun, runId) !== undefined;
  }

  handOverRounds(subtaskId: string, runId: string | null) {
    const handOvers = this.db.all<{ runId: string; attempt: number }>(SQL.handOverRunsOf, subtaskId, runId);
    const first = handOvers[0]?.attempt;
    return { handOvers, rounds: first === undefined ? [] : this.db.all<{ messageId: number; attempt: number }>(SQL.userRoundsAfter, subtaskId, runId, first) };
  }

  latestRunOutsideHandOver(subtaskId: string): { runId: string; threadUsedByHandOver: boolean } | null {
    const row = this.db.get<{ runId: string; used: number }>(SQL.latestOutsideHandOver, subtaskId);
    return row ? { runId: row.runId, threadUsedByHandOver: row.used === 1 } : null;
  }

  saidInRun(runId: string): string[] {
    return this.db.all<{ body: string }>(SQL.saidInRun, runId).map((r) => r.body);
  }

  isUnconfirmedHandOverTask(taskId: string): boolean {
    return this.db.get(SQL.isUnconfirmedHandOverTask, taskId) !== undefined;
  }
}
