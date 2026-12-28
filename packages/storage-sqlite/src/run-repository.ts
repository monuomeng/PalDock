import { CodedError, REMOTE_CHANGE_PURPOSE } from '@paldock/contracts';
import type {
  DecidedBy,
  ApprovalChannel,
  Change,
  NewApproval,
  NewRun,
  NewRunResult,
  PersistentEvent,
  RunNoticeCode,
  RunStorePort,
  ApprovalKind,
  ApprovalContentFields,
  ApprovalOutcome,
  ApprovalRecord,
  ApprovalStatus,
  MessageRecord,
  ReviewDecision,
  RiskLevel,
  DispatchKind,
  DispatchOrigin,
  RunDetail,
  RunEndCode,
  RunLaunchFacts,
  StoredOldRunLock,
  RunExitTree,
  LeftoverProcess,
  RunRecord,
  RunResultRecord,
  RunReviewRecord,
  RunStatus,
  RunUsageRecord,
  RunHandoffRecord,
  TaskSpendRows,
} from '@paldock/contracts';
import { approvalMachine, runMachine } from '@paldock/domain';
import type { Clock } from './clock.js';
import { COLUMNS, toResult, type ResultRow } from './columns.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { applyTransition, insertWithEvent, newId, statusChanged, type TransitionSpec } from './writes.js';

type LaunchRow = Omit<RunLaunchFacts, 'dispatch'> & { runId: string; kind: DispatchKind | null; origin: DispatchOrigin | null };
const toLaunchFacts = ({ runId: _, kind, origin, ...rest }: LaunchRow): RunLaunchFacts => ({ dispatch: kind && origin && { kind, origin }, ...rest });
/** 快照按主键取，派工走 dispatches_by_subtask；一次 Run 最多一条派工。 */
const LAUNCH_FACTS = `
  SELECT r.id AS runId, d.kind, d.origin, l.model_reported AS modelReported, l.runtime_version AS runtimeVersion, l.app_version AS appVersion
    FROM runs r LEFT JOIN run_launches l ON l.run_id = r.id LEFT JOIN dispatches d ON d.subtask_id = r.subtask_id AND d.run_id = r.id`;

const SQL = {
  // 每次 Run 是独立尝试，attempt 在子任务内递增（走 UNIQUE (subtask_id, attempt) 索引）；旧 Run 及其证据保留。
  // 开工会、答复轮的 Run（迁移 054、064）：purpose 存 review、记标记，attempt 往负数递减，不占节点的尝试次数
  insertRun: `
    INSERT INTO runs (id, subtask_id, session_id, attempt, runtime, native_thread_id, resumes_run_id, status, started_at, purpose, model, member_id, kickoff, reply)
    VALUES (?1, ?2, ?3,
            CASE WHEN ?11 = 1 OR ?12 = 1 THEN (SELECT coalesce(min(attempt), 0) - 1 FROM runs WHERE subtask_id = ?2 AND attempt < 0)
                 ELSE (SELECT coalesce(max(attempt), 0) + 1 FROM runs WHERE subtask_id = ?2 AND attempt > 0) END,
            ?4, ?5, ?6, 'starting', ?7, ?8, ?9, ?10, ?11, ?12)
    RETURNING ${COLUMNS.run()}`,
  selectRun: `SELECT ${COLUMNS.run()} FROM runs WHERE id = ?`,
  selectRunsOfSubtask: `SELECT ${COLUMNS.run()} FROM runs WHERE subtask_id = ? ORDER BY attempt`,
  // 审阅 Run 不算：按 attempt 倒序跳过（每轮最多一次审阅，扫描很短）
  selectLatestRun: `SELECT ${COLUMNS.run()} FROM runs WHERE subtask_id = ? AND purpose = 'work' ORDER BY attempt DESC LIMIT 1`,
  // 部分索引 runs_by_member（member_id = ? 隐含非空）
  selectLatestOfMember: `SELECT ${COLUMNS.run()} FROM runs WHERE member_id = ? ORDER BY started_at DESC LIMIT 1`,
  // 原生 ID 只写一次：thread 在续做时已预先填好，turn 一旦记录就不再覆盖
  setRoleSession: `UPDATE runs SET role_session_id = ?2, native_thread_id = ?3 WHERE id = ?1 RETURNING ${COLUMNS.run()}`,
  setThread: `
    UPDATE runs SET native_thread_id = ?2 WHERE id = ?1 AND (native_thread_id IS NULL OR native_thread_id = ?2)
    RETURNING ${COLUMNS.run()}`,
  insertRuntimeSession: `
    INSERT INTO runtime_sessions (runtime, native_id, session_id, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (runtime, native_id) DO NOTHING`,
  setPid: `UPDATE runs SET pid = ? WHERE id = ?`,
  // 退出核实（P4-21）：叫停时记 pending，核实后记结果，只记一次
  markExitPending: `UPDATE runs SET exit_state = 'pending' WHERE id = ? AND exit_state IS NULL`,
  setRootStartedAt: `UPDATE runs SET root_started_at = ? WHERE id = ?`,
  // 两样各占一个键，谁后写都不盖掉另一样
  setExitTree: `UPDATE runs SET exit_tree = json_patch(coalesce(exit_tree, '{}'), ?) WHERE id = ?`,
  setOldLock: `UPDATE runs SET exit_tree = json_set(coalesce(exit_tree, '{}'), '$.lock', json(?2)) WHERE id = ?1`,
  dropOldLock: `UPDATE runs SET exit_tree = nullif(json_remove(exit_tree, '$.lock'), '{}') WHERE id = ?1 AND exit_tree -> '$.lock' IS NOT NULL`,
  // 只在启动时读一次，这一列绝大多数是空的
  oldLocks: `SELECT id AS runId, exit_tree -> '$.lock' AS lock FROM runs WHERE exit_tree IS NOT NULL AND exit_tree -> '$.lock' IS NOT NULL ORDER BY rowid`,
  getExitTree: `SELECT exit_tree AS tree FROM runs WHERE id = ?`,
  setLeftover: `UPDATE runs SET leftover = ? WHERE id = ?`,
  getLeftover: `SELECT leftover FROM runs WHERE id = ?`,
  setExitState: `
    UPDATE runs SET exit_state = ?, exit_note = ?, exit_tracked = ? WHERE id = ? AND exit_state = 'pending'
    RETURNING ${COLUMNS.run()}`,
  setTurn: `
    UPDATE runs SET native_turn_id = ? WHERE id = ? AND native_turn_id IS NULL
    RETURNING ${COLUMNS.run()}`,
  insertApproval: `
    INSERT INTO approvals (id, run_id, kind, risk_level, summary, detail, cwd, native_request_id, status, requested_at, expires_at, access, sensitive, group_id, routed_to,
                           grant_op, fingerprint, purpose, reason, background, change_text, impact, ask_why)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING ${COLUMNS.approval()}`,
  selectApproval: `SELECT ${COLUMNS.approval()} FROM approvals WHERE id = ?`,
  // 没给的段保留宿主写的
  explainApproval: `
    UPDATE approvals SET background = coalesce(?2, background), suggestion = coalesce(?3, suggestion)
     WHERE id = ?1 AND status = 'pending'`,
  settleApproval: `
    UPDATE approvals SET outcome = ?2, outcome_text = ?3, outcome_at = ?4, version = version + 1
     WHERE id = ?1 AND outcome = 'pending'
    RETURNING ${COLUMNS.approval()}`,
  // 走部分索引 approvals_awaiting_outcome（条件逐字一致）
  // 托管进程的启动审批（grant_op start_process，AU-14）由宿主核实后记结果，不跟 Run 走
  awaitingOutcome: `SELECT ${COLUMNS.approval()} FROM approvals WHERE run_id = ? AND outcome = 'pending' AND grant_op IS NOT 'start_process'`,
  // 走部分索引 approvals_pending（条件逐字一致）
  selectExpired: `SELECT ${COLUMNS.approval()} FROM approvals WHERE status = 'pending' AND expires_at <= ? ORDER BY requested_at`,
  // Run 结束时一次取消它全部挂起的审批（走 approvals_by_run）
  cancelPendingOfRun: `
    UPDATE approvals SET status = 'cancelled', version = version + 1, decided_at = ?, decided_via = 'policy'
     WHERE run_id = ? AND status = 'pending' AND grant_op IS NOT 'start_process' AND native_request_id NOT LIKE 'host:%'
    RETURNING ${COLUMNS.approval()}`,
  insertResult: `
    INSERT INTO run_results (run_id, final_message, diff_stat, check_status, check_exit_code, check_duration_ms, check_output_ref,
                             commit_sha, out_of_scope, prepare_status, collected_at, outside_writes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING ${COLUMNS.result()}`,
  selectResult: `SELECT ${COLUMNS.result()} FROM run_results WHERE run_id = ?`,
  insertReview: `
    INSERT INTO run_reviews (id, run_id, decision, note, reviewer_run_id, commit_sha, requirement_met, decided_by, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING ${COLUMNS.review()}`,
  // 走部分唯一索引 run_reviews_by_reviewer（= 隐含 IS NOT NULL）
  // 走 run_reviews_by_run
  selectReviewsOfRun: `SELECT ${COLUMNS.review()} FROM run_reviews WHERE run_id = ? ORDER BY decided_at`,
  selectReviewByReviewer: `SELECT ${COLUMNS.review()} FROM run_reviews WHERE reviewer_run_id = ?`,
  // 不是你做的退回（4.7 第 1 条）：审阅助手、PalDock 按检查结果、协调助手；迁移 060 之前没记 decided_by 的按带不带审阅 Run 认
  autoReworks: `
    SELECT x.note, x.decided_by AS decidedBy FROM runs r JOIN run_reviews x ON x.run_id = r.id
     WHERE r.subtask_id = ? AND x.decision = 'rework'
       AND (x.decided_by IN ('reviewer', 'host', 'coordinator') OR (x.decided_by IS NULL AND x.reviewer_run_id IS NOT NULL))
     ORDER BY x.decided_at, x.rowid`,
  // 任务详情：每类数据一条查询，按子任务的各次 Run 联表取，分别走各自按 run_id 的索引
  resultsOfSubtask: `
    SELECT ${COLUMNS.result('x.')} FROM runs r JOIN run_results x ON x.run_id = r.id WHERE r.subtask_id = ?`,
  reviewsOfSubtask: `
    SELECT ${COLUMNS.review('x.')} FROM runs r JOIN run_reviews x ON x.run_id = r.id WHERE r.subtask_id = ? ORDER BY x.decided_at`,
  approvalsOfSubtask: `
    SELECT ${COLUMNS.approval('x.')} FROM runs r JOIN approvals x ON x.run_id = r.id WHERE r.subtask_id = ? ORDER BY x.requested_at`,
  messagesOfSubtask: `
    SELECT ${COLUMNS.message('x.')} FROM runs r JOIN messages x ON x.run_id = r.id WHERE r.subtask_id = ? ORDER BY x.id`,
  // 一次 Run 的：分别走 approvals_by_run、messages_by_run
  approvalsOfRun: `SELECT ${COLUMNS.approval()} FROM approvals WHERE run_id = ? ORDER BY requested_at`,
  messagesOfRun: `SELECT ${COLUMNS.message()} FROM messages WHERE run_id = ? ORDER BY id`,
  launchesOfSubtask: `${LAUNCH_FACTS} WHERE r.subtask_id = ?`,
  launchOfRun: `${LAUNCH_FACTS} WHERE r.id = ?`,
  // 用量只写一次：input_tokens 为空才写
  setUsage: `
    UPDATE runs SET input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?, cost_usd = ?
     WHERE id = ? AND input_tokens IS NULL`,
  selectUsage: `SELECT ${COLUMNS.usage()} FROM runs WHERE id = ? AND input_tokens IS NOT NULL`,
  // runs_by_thread
  threadUsage: `
    SELECT count(*) AS turns,
           coalesce(sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0) + coalesce(cache_read_tokens, 0) + coalesce(cache_write_tokens, 0)), 0) AS tokens
      FROM runs WHERE native_thread_id = ?`,
  // 走 subtasks_by_task、runs_by_subtask
  spendRuns: `
    SELECT r.id, r.started_at AS startedAt, r.ended_at AS endedAt, r.end_code AS endCode,
           coalesce(r.input_tokens, 0) + coalesce(r.output_tokens, 0) + coalesce(r.cache_read_tokens, 0) + coalesce(r.cache_write_tokens, 0) AS tokens
      FROM subtasks s JOIN runs r ON r.subtask_id = s.id
     WHERE s.task_id = ? AND r.started_at >= ? ORDER BY r.started_at, r.id`,
  // 再走 approvals_by_run
  spendWaits: `
    SELECT a.run_id AS runId, a.requested_at AS "from", a.decided_at AS "to"
      FROM subtasks s JOIN runs r ON r.subtask_id = s.id JOIN approvals a ON a.run_id = r.id
     WHERE s.task_id = ? AND r.started_at >= ?`,
  remoteChangesOfTask: `
    SELECT ${COLUMNS.approval('a.')} FROM subtasks s JOIN runs r ON r.subtask_id = s.id JOIN approvals a ON a.run_id = r.id
     WHERE s.task_id = ? AND a.status = 'approved' AND a.purpose LIKE '${REMOTE_CHANGE_PURPOSE}%' ORDER BY a.requested_at`,
  // 每次 Run 一份：主键冲突时不插入，RETURNING 为空
  insertHandoff: `
    INSERT INTO run_handoffs (run_id, summary, notes, goal_met, submitted_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (run_id) DO NOTHING
    RETURNING ${COLUMNS.handoff()}`,
  selectHandoff: `SELECT ${COLUMNS.handoff()} FROM run_handoffs WHERE run_id = ?`,
} as const;

const TRANSITIONS = {
  run: {
    machine: runMachine,
    select: `SELECT status, version FROM runs WHERE id = ?`,
    update: `
      UPDATE runs SET status = $to, version = version + 1, ended_at = coalesce($endedAt, ended_at),
             failure_reason = coalesce($reason, failure_reason), end_code = coalesce($code, end_code)
       WHERE id = $id AND version = $version
      RETURNING ${COLUMNS.run()}`,
  },
  approval: {
    machine: approvalMachine,
    select: `SELECT status, version FROM approvals WHERE id = ?`,
    update: `
      UPDATE approvals SET status = $to, version = version + 1, decided_at = $at, decided_via = $via,
             outcome = CASE WHEN $to = 'approved' THEN 'pending' END
       WHERE id = $id AND version = $version
      RETURNING ${COLUMNS.approval()}`,
  },
} satisfies { run: TransitionSpec<RunStatus>; approval: TransitionSpec<ApprovalStatus> };

const groupByRun = <T extends { runId: string | null }>(rows: T[]) => {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    if (!row.runId) continue;
    const list = map.get(row.runId);
    if (list) list.push(row);
    else map.set(row.runId, [row]);
  }
  return map;
};

/** SQLite 里的 0 / 1 / NULL 转成布尔或 null。 */
const flag = (value: number | null): boolean | null => (value === null ? null : value === 1);
type ReviewRow = Omit<RunReviewRecord, 'requirementMet'> & { requirementMet: number | null };
type HandoffRow = Omit<RunHandoffRecord, 'goalMet'> & { goalMet: number | null };
const toReview = (row: ReviewRow): RunReviewRecord => ({ ...row, requirementMet: flag(row.requirementMet) });
const toHandoff = (row: HandoffRow): RunHandoffRecord => ({ ...row, goalMet: flag(row.goalMet) });

/** Run、审批、证据与验收记录的写入口；规则同 TaskRepository。 */
export class RunRepository implements RunStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  createRun(input: NewRun): Change<RunRecord> {
    const params = [
      newId('run'),
      input.subtaskId,
      input.sessionId,
      input.runtime,
      input.nativeThreadId ?? null,
      input.resumesRunId ?? null,
      this.clock.iso(),
      input.purpose === 'kickoff' || input.purpose === 'reply' ? 'review' : (input.purpose ?? 'work'),
      input.model ?? null,
      input.memberId ?? null,
      input.purpose === 'kickoff' ? 1 : 0,
      input.purpose === 'reply' ? 1 : 0,
    ];
    return insertWithEvent<RunRecord>(this.db, this.events, SQL.insertRun, params, (run) => ({
      type: 'run.created',
      payload: { subtaskId: run.subtaskId, runtime: run.runtime, attempt: run.attempt },
    }));
  }

  getRun(id: string): RunRecord | undefined {
    return this.db.get<RunRecord>(SQL.selectRun, id);
  }

  latestRun(subtaskId: string): RunRecord | undefined {
    return this.db.get<RunRecord>(SQL.selectLatestRun, subtaskId);
  }

  latestOfMember(memberId: string): RunRecord | undefined {
    return this.db.get<RunRecord>(SQL.selectLatestOfMember, memberId);
  }

  /** 记录原生会话，并登记到 runtime_sessions；同一 Run 换 thread 会被拒绝（返回 undefined）。 */
  recordThread(run: Pick<RunRecord, 'id' | 'runtime' | 'sessionId'>, threadId: string): RunRecord | undefined {
    return this.db.transaction(() => {
      const updated = this.db.get<RunRecord>(SQL.setThread, run.id, threadId);
      if (updated && run.sessionId) this.db.run(SQL.insertRuntimeSession, run.runtime, threadId, run.sessionId, this.clock.iso());
      return updated;
    });
  }

  setRoleSession(runId: string, roleSessionId: string, threadId: string | null): RunRecord {
    const run = this.db.get<RunRecord>(SQL.setRoleSession, runId, roleSessionId, threadId);
    if (!run) throw new CodedError('not_found', 'Run 不存在');
    return run;
  }

  /** turn 只记录一次；已有值时返回 undefined，调用方据此发现执行器异常。 */
  setPid(runId: string, pid: number): void {
    this.db.run(SQL.setPid, pid, runId);
  }

  markExitPending(runId: string): void {
    this.db.run(SQL.markExitPending, runId);
  }

  setRootStartedAt(runId: string, startedAt: string): void {
    this.db.run(SQL.setRootStartedAt, startedAt, runId);
  }

  setExitTree(runId: string, tree: RunExitTree): void {
    this.db.run(SQL.setExitTree, JSON.stringify(tree), runId);
  }

  setLeftover(runId: string, processes: LeftoverProcess[]): void {
    this.db.run(SQL.setLeftover, JSON.stringify(processes), runId);
  }

  getLeftover(runId: string): LeftoverProcess[] | null {
    const row = this.db.get<{ leftover: string | null }>(SQL.getLeftover, runId);
    return row?.leftover ? (JSON.parse(row.leftover) as LeftoverProcess[]) : null;
  }

  getExitTree(runId: string): RunExitTree | null {
    const row = this.db.get<{ tree: string | null }>(SQL.getExitTree, runId);
    const { members, gaps } = row?.tree ? (JSON.parse(row.tree) as Partial<RunExitTree>) : {};
    return members && gaps ? { members, gaps } : null;
  }

  setOldLock(runId: string, lock: StoredOldRunLock | null, reason?: string): PersistentEvent[] {
    const row = this.db.get<{ tree: string | null }>(SQL.getExitTree, runId);
    const before = row?.tree ? (JSON.parse(row.tree) as { lock?: StoredOldRunLock }).lock : undefined;
    if (lock) this.db.run(SQL.setOldLock, runId, JSON.stringify(lock));
    else this.db.run(SQL.dropOldLock, runId);
    // 还没核实完就不说；一核实就都没了的也不说
    const state = lock ? lock.state : before && before.state !== 'checking' ? 'released' : 'checking';
    if (state === 'checking') return [];
    return [this.events.append(runId, { type: 'run.old_checked', payload: { state, ...(reason ? { reason: reason.slice(0, 500) } : {}) } })];
  }

  oldLocks(): { runId: string; lock: StoredOldRunLock }[] {
    return this.db.all<{ runId: string; lock: string }>(SQL.oldLocks).map((r) => ({ runId: r.runId, lock: JSON.parse(r.lock) as StoredOldRunLock }));
  }

  setExitState(runId: string, state: 'exited' | 'unverified', reason?: string, tracked?: number): PersistentEvent[] {
    if (!this.db.get<RunRecord>(SQL.setExitState, state, reason?.slice(0, 500) ?? null, tracked ?? null, runId)) return [];
    return [this.events.append(runId, { type: 'run.exit_checked', payload: { state, ...(reason ? { reason: reason.slice(0, 500) } : {}) } })];
  }

  recordTurn(runId: string, turnId: string): RunRecord | undefined {
    return this.db.get<RunRecord>(SQL.setTurn, turnId, runId);
  }

  /** 进入终态时写结束时间；reason、code 缺省时保留原有的。 */
  transitionRun(id: string, expectedVersion: number, to: RunStatus, reason?: string, code?: RunEndCode): Change<RunRecord> {
    return applyTransition(this.db, this.events, TRANSITIONS.run, id, expectedVersion, to, (from) => ({
      params: { endedAt: runMachine.isTerminal(to) ? this.clock.iso() : null, reason: reason ?? null, code: code ?? null },
      event: { type: 'run.status_changed', payload: statusChanged(from, to, reason) },
    }));
  }

  requestApproval(input: NewApproval): Change<ApprovalRecord> {
    const expiresAt = this.clock.isoAfter(input.ttlMs);
    const params = [
      newId('appr'),
      input.runId,
      input.kind,
      input.riskLevel,
      input.summary,
      input.detail,
      input.cwd,
      input.nativeRequestId,
      this.clock.iso(),
      expiresAt,
      input.access ?? null,
      input.sensitive ? 1 : 0,
      input.groupId ?? null,
      input.routedTo ?? null,
      input.grantOp ?? null,
      input.fingerprint ?? null,
      input.purpose ?? null,
      input.reason?.slice(0, 2000) ?? null,
      input.content?.background ?? null,
      input.content?.change ?? null,
      input.content?.impact ?? null,
      input.content?.askWhy ?? null,
    ];
    return insertWithEvent(this.db, this.events, SQL.insertApproval, params, () => ({
      type: 'approval.requested',
      payload: { runId: input.runId, kind: input.kind, riskLevel: input.riskLevel, expiresAt },
    }));
  }

  getApproval(id: string): ApprovalRecord | undefined {
    return this.db.get<ApprovalRecord>(SQL.selectApproval, id);
  }

  /** 交给协调助手判断，或回到你这里（to 为 null）；只改还在等待的。 */
  routeApproval(id: string, to: 'coordinator' | null, reason?: string): Change<ApprovalRecord> | undefined {
    return this.db.transaction(() => {
      const record = this.db.get<ApprovalRecord>(
        // 转回给你时记下原因和时间（P4-19），团队动态据此写「协调助手 → 你」
        `UPDATE approvals SET routed_to = ?2, version = version + 1,
                route_reason = CASE WHEN ?2 IS NULL THEN ?3 ELSE route_reason END,
                routed_at = CASE WHEN ?2 IS NULL THEN ?4 ELSE routed_at END
          WHERE id = ?1 AND status = 'pending' RETURNING ${COLUMNS.approval()}`,
        id,
        to,
        reason?.slice(0, 500) ?? null,
        this.clock.iso(),
      );
      if (!record) return undefined;
      return { record, events: [this.events.append(id, { type: 'approval.routed', payload: { to, ...(reason ? { reason } : {}) } })] };
    });
  }

  /** 项目里还在等待的审批（按请求时间）。 */
  pendingApprovalsOfWorkspace(workspaceId: string): ApprovalRecord[] {
    return this.db.all<ApprovalRecord>(
      `SELECT ${COLUMNS.approval('a.')} FROM approvals a JOIN runs r ON r.id = a.run_id JOIN subtasks s ON s.id = r.subtask_id JOIN tasks t ON t.id = s.task_id
        WHERE a.status = 'pending' AND t.workspace_id = ? ORDER BY a.requested_at, a.rowid`,
      workspaceId,
    );
  }

  /** 同一组的审批（按请求时间）。 */
  approvalsOfGroup(groupId: string): ApprovalRecord[] {
    return this.db.all<ApprovalRecord>(`SELECT ${COLUMNS.approval()} FROM approvals WHERE group_id = ? ORDER BY requested_at, rowid`, groupId);
  }

  /** Run 结束或执行器断线时，把这次 Run 仍挂起的审批一次置为 cancelled（policy），每条各写一个事件。 */
  cancelPendingApprovals(runId: string): Change<ApprovalRecord[]> {
    return this.db.transaction(() => {
      const record = this.db.all<ApprovalRecord>(SQL.cancelPendingOfRun, this.clock.iso(), runId);
      const events = record.map((a) => this.events.append(a.id, { type: 'approval.decided', payload: { status: 'cancelled', via: 'policy' } }));
      return { record, events };
    });
  }

  expiredApprovals(): ApprovalRecord[] {
    return this.db.all<ApprovalRecord>(SQL.selectExpired, this.clock.iso());
  }

  /** 先到者为准：两端同时处理时只有带着正确 version 的一方成功，另一方得到 conflict。 */
  decideApproval(
    id: string,
    expectedVersion: number,
    status: Exclude<ApprovalStatus, 'pending'>,
    via: ApprovalChannel,
  ): Change<ApprovalRecord> {
    // 有效期从提出时算，只此一次：重新投递、换渠道、晚到的按钮都不能在过期后批准（拒绝、撤销、记过期照常）
    if (status === 'approved') {
      const row = this.db.get<{ expiresAt: string }>(`SELECT expires_at AS expiresAt FROM approvals WHERE id = ?`, id);
      if (row && row.expiresAt <= this.clock.iso()) throw new CodedError('conflict', '这条审批已经过期，不能再批准；需要的话请让助手重新申请');
    }
    return applyTransition(this.db, this.events, TRANSITIONS.approval, id, expectedVersion, status, () => ({
      params: { at: this.clock.iso(), via },
      event: { type: 'approval.decided', payload: { status, via } },
    }));
  }

  noteApproval(id: string, note: string): void {
    this.db.run(`UPDATE approvals SET decision_note = ? WHERE id = ?`, note.slice(0, 500), id);
  }

  explainApproval(id: string, fields: { background?: string | undefined; suggestion?: string | undefined }): void {
    this.db.run(SQL.explainApproval, id, fields.background?.trim().slice(0, 1000) || null, fields.suggestion?.trim().slice(0, 1000) || null);
  }

  settleApproval(id: string, outcome: Exclude<ApprovalOutcome, 'pending'>, text: string): Change<ApprovalRecord> | undefined {
    return this.db.transaction(() => {
      const record = this.db.get<ApprovalRecord>(SQL.settleApproval, id, outcome, text.slice(0, 2000), this.clock.iso());
      return record && { record, events: [this.events.append(id, { type: 'approval.outcome', payload: { outcome } })] };
    });
  }

  awaitingOutcome(runId: string): ApprovalRecord[] {
    return this.db.all<ApprovalRecord>(SQL.awaitingOutcome, runId);
  }

  saveResult(result: NewRunResult): Change<RunResultRecord> {
    const params = [
      result.runId,
      result.finalMessage,
      result.diffStat,
      result.checkStatus,
      result.checkExitCode,
      result.checkDurationMs,
      result.checkOutputRef,
      result.commitSha ?? null,
      result.outOfScope ? JSON.stringify(result.outOfScope) : null,
      result.prepareStatus ?? null,
      this.clock.iso(),
      result.outsideWrites?.length ? JSON.stringify(result.outsideWrites) : null,
    ];
    const change = insertWithEvent<ResultRow>(
      this.db,
      this.events,
      SQL.insertResult,
      params,
      (r) => ({ type: 'run.result_collected', payload: { checkStatus: r.checkStatus } }),
      (r) => r.runId,
    );
    return { record: toResult(change.record), events: change.events };
  }

  getResult(runId: string): RunResultRecord | undefined {
    const row = this.db.get<ResultRow>(SQL.selectResult, runId);
    return row && toResult(row);
  }

  addReview(
    runId: string,
    decision: ReviewDecision,
    note: string | null,
    reviewer?: { runId: string; commitSha: string | null; requirementMet: boolean },
    by?: 'host',
  ): Change<RunReviewRecord> {
    const met = reviewer ? Number(reviewer.requirementMet) : null;
    // 带审阅 Run 的是审阅助手交的结论；PalDock 按检查结果退回的写明 host；其余是你在桌面或渠道上点的「通过」「继续」
    const decidedBy: DecidedBy = reviewer ? 'reviewer' : (by ?? 'user');
    const params = [newId('rev'), runId, decision, note, reviewer?.runId ?? null, reviewer?.commitSha ?? null, met, decidedBy, this.clock.iso()];
    const { record, events } = insertWithEvent<ReviewRow>(this.db, this.events, SQL.insertReview, params, () => ({ type: 'review.decided', payload: { decision, decidedBy } }));
    return { record: toReview(record), events };
  }

  reviewsOfRun(runId: string): RunReviewRecord[] {
    return this.db.all<ReviewRow>(SQL.selectReviewsOfRun, runId).map(toReview);
  }

  reviewOf(reviewerRunId: string): RunReviewRecord | undefined {
    const row = this.db.get<ReviewRow>(SQL.selectReviewByReviewer, reviewerRunId);
    return row && toReview(row);
  }

  autoReworkCount(subtaskId: string): number {
    return this.autoReworks(subtaskId).length;
  }

  autoReworks(subtaskId: string): { note: string | null; decidedBy: DecidedBy | null }[] {
    return this.db.all(SQL.autoReworks, subtaskId);
  }

  recordUsage(runId: string, u: RunUsageRecord): void {
    this.db.run(SQL.setUsage, u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens, u.costUsd, runId);
  }

  getUsage(runId: string): RunUsageRecord | undefined {
    return this.db.get<RunUsageRecord>(SQL.selectUsage, runId);
  }

  threadUsage(nativeThreadId: string): { turns: number; tokens: number } {
    return this.db.get<{ turns: number; tokens: number }>(SQL.threadUsage, nativeThreadId)!;
  }

  spendOfTask(taskId: string, since: string): TaskSpendRows {
    return { runs: this.db.all(SQL.spendRuns, taskId, since), waits: this.db.all(SQL.spendWaits, taskId, since) };
  }

  remoteChangesOfTask(taskId: string): ApprovalRecord[] {
    return this.db.all<ApprovalRecord>(SQL.remoteChangesOfTask, taskId);
  }

  submitHandoff(runId: string, summary: string, notes: string | null, goalMet: boolean | null): Change<RunHandoffRecord> {
    return this.db.transaction(() => {
      const run = this.getRun(runId);
      if (!run) throw new CodedError('not_found', 'Run 不存在');
      const row = this.db.get<HandoffRow>(SQL.insertHandoff, runId, summary, notes, goalMet === null ? null : Number(goalMet), this.clock.iso());
      if (!row) throw new CodedError('conflict', '这次 Run 已经提交过交接记录');
      const record = toHandoff(row);
      return { record, events: [this.events.append(runId, { type: 'run.handoff_submitted', payload: { subtaskId: run.subtaskId } })] };
    });
  }

  getHandoff(runId: string): RunHandoffRecord | undefined {
    const row = this.db.get<HandoffRow>(SQL.selectHandoff, runId);
    return row && toHandoff(row);
  }

  addNotice(runId: string, code: RunNoticeCode, detail: string): PersistentEvent {
    return this.events.append(runId, { type: 'run.notice', payload: { code, detail: detail.slice(0, 500) } });
  }

  /** 子任务的全部 Run 及其证据，按 attempt 升序；共 6 条查询，与 Run 的数量无关。 */
  runDetails(subtaskId: string, options: { messages?: boolean } = {}): RunDetail[] {
    const runs = this.db.all<RunRecord>(SQL.selectRunsOfSubtask, subtaskId);
    const results = new Map(this.db.all<ResultRow>(SQL.resultsOfSubtask, subtaskId).map((r) => [r.runId, toResult(r)]));
    const reviews = groupByRun(this.db.all<ReviewRow>(SQL.reviewsOfSubtask, subtaskId).map(toReview));
    const approvals = groupByRun(this.db.all<ApprovalRecord>(SQL.approvalsOfSubtask, subtaskId));
    const messages = options.messages === false ? new Map<string, MessageRecord[]>() : groupByRun(this.db.all<MessageRecord>(SQL.messagesOfSubtask, subtaskId));
    const launches = new Map(this.db.all<LaunchRow>(SQL.launchesOfSubtask, subtaskId).map((l) => [l.runId, toLaunchFacts(l)]));
    return runs.map((run) => ({
      run,
      launch: launches.get(run.id)!,
      result: results.get(run.id) ?? null,
      reviews: reviews.get(run.id) ?? [],
      approvals: approvals.get(run.id) ?? [],
      messages: messages.get(run.id) ?? [],
    }));
  }

  runDetail(runId: string): RunDetail | undefined {
    const run = this.getRun(runId);
    if (!run) return undefined;
    return {
      run,
      launch: toLaunchFacts(this.db.get<LaunchRow>(SQL.launchOfRun, runId)!),
      result: this.getResult(runId) ?? null,
      reviews: this.reviewsOfRun(runId),
      approvals: this.db.all<ApprovalRecord>(SQL.approvalsOfRun, runId),
      messages: this.db.all<MessageRecord>(SQL.messagesOfRun, runId),
    };
  }
}
