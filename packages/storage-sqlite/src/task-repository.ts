import {
  type DecidedBy,
  CodedError,
  PERSONAL_SPACE_NAME,
  type AutoPolicy,
  type Change,
  type CheckCommand,
  type CreatedTask,
  type GateDecision,
  type GateStage,
  type PersistentEvent,
  type NewTask,
  type SessionRecord,
  type SubtaskRecord,
  type SubtaskStatus,
  type TaskRecord,
  type TaskStatus,
  type TaskStorePort,
  type TaskSummary,
  type RemoteApprovalLevel,
  type RequirementCheck,
  type WorkspaceRecord,
  type WorkspaceStats,
} from '@paldock/contracts';
import { subtaskCorrectionMachine, subtaskMachine, subtaskReopenMachine, taskMachine } from '@paldock/domain';
import type { Clock } from './clock.js';
import { COLUMNS, toTask, toWorkspace, type TaskRow, type WorkspaceRow } from './columns.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { applyTransition, newId, statusChanged, type TransitionSpec } from './writes.js';

/**
 * 任务列表的一行：任务 + 子任务状态、最近活动时间 + 最新 Run 的状态。
 * 按计划拆分的任务没有单子任务（左联接为空），状态与时间取任务自己的。
 */
const SUMMARY_COLUMNS = `${COLUMNS.task('t.')}, coalesce(s.status, t.status) AS subtaskStatus, coalesce(s.updated_at, t.updated_at) AS lastActivityAt,
       (SELECT r.status FROM runs r WHERE r.subtask_id = s.id ORDER BY r.attempt DESC LIMIT 1) AS latestRunStatus,
       (SELECT count(*) FROM subtasks u WHERE u.task_id = t.id AND u.outcome = 'unmet' AND u.status = 'succeeded') AS unmetClosed,
       (SELECT count(*) FROM subtasks u WHERE u.task_id = t.id AND u.outcome = 'unmet' AND u.status = 'review' AND u.gate_stage = 'human') AS waitingUnmet,
       (SELECT count(*) FROM subtasks u WHERE u.task_id = t.id AND u.status = 'review' AND u.gate_stage = 'human' AND u.outcome IS NOT 'unmet') AS waitingStuck,
       (SELECT p.display_name FROM subtasks u JOIN agent_profiles p ON p.role = u.role
         WHERE u.task_id = t.id AND u.status NOT IN ('succeeded', 'failed', 'cancelled') ORDER BY u.updated_at DESC LIMIT 1) AS activeAgent,
       (SELECT c.provider FROM external_conversations c WHERE c.id = t.origin_conversation_id) AS originChannel,
       (SELECT k.status FROM kickoffs k WHERE k.task_id = t.id AND k.status IN ('asking', 'answering', 'waiting_user') ORDER BY k.created_at DESC LIMIT 1) AS kickoff`;

const SQL = {
  // 按项目路径找到或创建；DO UPDATE 让 RETURNING 在已存在时也返回该行
  upsertWorkspace: `
    INSERT INTO workspaces (id, name, root_path, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (root_path) DO UPDATE SET name = name
    RETURNING ${COLUMNS.workspace()}`,
  selectWorkspace: `SELECT ${COLUMNS.workspace()} FROM workspaces WHERE id = ?`,
  // 个人空间（AU-16）：已有就不动（目录或个人空间已存在都算冲突），再按 kind 取（走部分唯一索引 workspaces_one_personal）
  insertPersonal: `INSERT INTO workspaces (id, name, root_path, kind, created_at) VALUES (?, ?, ?, 'personal', ?) ON CONFLICT DO NOTHING`,
  selectPersonal: `SELECT ${COLUMNS.workspace()} FROM workspaces WHERE kind = 'personal'`,
  // 项目数量很少（每个仓库一行），整表按创建顺序读
  // 项目页（AU-19）目录和项目现况的数字：每个项目逐个按 tasks_by_workspace（任务、在跑的）和 tasks_conversations（对话）找
  workspaceStats: `
    SELECT w.id AS workspaceId,
           (SELECT count(*) FROM tasks t WHERE t.workspace_id = w.id AND t.kind = 'work') AS tasks,
           (SELECT count(*) FROM tasks t WHERE t.workspace_id = w.id AND t.kind = 'work'
               AND t.status IN ('queued', 'running', 'waiting_approval', 'waiting_dependency', 'blocked')) AS active,
           (SELECT count(*) FROM tasks t JOIN subtasks s ON s.task_id = t.id JOIN sessions ss ON ss.subtask_id = s.id
             WHERE t.workspace_id = w.id AND t.kind = 'conversation' AND ss.lane = 'chat' AND ss.deleted_at IS NULL AND ss.archived_at IS NULL) AS conversations
      FROM workspaces w`,
  selectWorkspaces: `SELECT ${COLUMNS.workspace()} FROM workspaces ORDER BY created_at`,
  setPrepareCommand: `
    UPDATE workspaces SET prepare_command = ?, version = version + 1 WHERE id = ? AND version = ?
    RETURNING ${COLUMNS.workspace()}`,
  markPrepared: `UPDATE subtasks SET prepared_at = ? WHERE id = ? AND prepared_at IS NULL`,
  // 改要求后的复核结论（迁移 066，决定 86）：只按主键读写，开关关着时不调用
  requirementCheck: `SELECT requirement_checked_version AS version, requirement_check_verdict AS verdict FROM subtasks WHERE id = ?`,
  setRequirementCheck: `UPDATE subtasks SET requirement_checked_version = ?, requirement_check_verdict = ? WHERE id = ?`,
  // 停止意图只写一次（P4-21）：先到的时刻和来源为准，不改版本号（不和正在进行的状态变化抢版本）
  requestStop: `
    UPDATE tasks SET stop_requested_at = ?1, stop_requested_by = ?2, stop_session_id = ?4, updated_at = ?1
     WHERE id = ?3 AND stop_requested_at IS NULL`,
  // 叫停过、还要收拾的任务：还没结束，或有等核实退出的 Run。外层条件与部分索引 tasks_stop_requested 逐字一致
  stopsToSettle: `
    SELECT ${COLUMNS.task('t.')} FROM tasks t
     WHERE stop_requested_at IS NOT NULL
       AND (t.status NOT IN ('succeeded', 'failed', 'cancelled')
            OR EXISTS (SELECT 1 FROM subtasks s JOIN runs r ON r.subtask_id = s.id WHERE s.task_id = t.id AND r.exit_state = 'pending'))`,
  setRemoteApprovalLevel: `
    UPDATE workspaces SET remote_approval_level = ?, version = version + 1 WHERE id = ? AND version = ?
    RETURNING ${COLUMNS.workspace()}`,
  insertTask: `
    INSERT INTO tasks (id, workspace_id, title, goal, status, check_command, check_confirmed_at, idempotency_key, origin_conversation_id,
                       continued_from_task_id, created_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, 'queued', ?5, ?6, ?7, ?9, ?10, ?8, ?8)
    RETURNING ${COLUMNS.task()}`,
  // 条件与部分索引 tasks_by_idempotency_key 一致（= 隐含 IS NOT NULL）
  selectTaskByKey: `SELECT ${COLUMNS.task()} FROM tasks WHERE idempotency_key = ?`,
  selectTask: `SELECT ${COLUMNS.task()} FROM tasks WHERE id = ?`,
  // 主键范围：'~' 排在十六进制数字和连字符之后
  selectTasksByIdPrefix: `SELECT ${COLUMNS.task()} FROM tasks WHERE id >= ?1 AND id < ?1 || '~' ORDER BY id LIMIT ?2`,
  insertSubtask: `
    INSERT INTO subtasks (id, task_id, role, goal, status, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 'queued', ?5, ?5)
    RETURNING ${COLUMNS.subtask()}`,
  selectSubtask: `SELECT ${COLUMNS.subtask()} FROM subtasks WHERE id = ?`,
  // 单子任务（P1 / P2）：不属于任何计划的那个
  selectSubtaskByTask: `SELECT ${COLUMNS.subtask()} FROM subtasks WHERE task_id = ? AND plan_id IS NULL ORDER BY created_at LIMIT 1`,
  // 单子任务，或当前确认版本的计划节点（运行中改计划后，旧版本的子任务不再算进任务）
  selectSubtasksOfTask: `
    SELECT ${COLUMNS.subtask()} FROM subtasks
     WHERE task_id = ?1 AND (plan_id IS NULL OR plan_id = (SELECT id FROM plans WHERE task_id = ?1 AND status = 'confirmed'))
     ORDER BY created_at`,
  // 审阅中的节点：status = 'review' 的行很少，走 subtasks_needing_attention（WHERE 含 review）后再按阶段过滤
  // 计划步骤交付了、还没过闸门（重启恢复重走判定）：走 subtasks_needing_attention
  deliveredBeforeGate: `SELECT ${COLUMNS.subtask()} FROM subtasks WHERE status IN ('blocked', 'review') AND status = 'review' AND gate_stage IS NULL AND plan_id IS NOT NULL`,
  subtasksInReview: `SELECT ${COLUMNS.subtask()} FROM subtasks WHERE status IN ('blocked', 'review') AND status = 'review' AND gate_stage = 'review'`,
  setAutoPolicy: `
    UPDATE workspaces SET auto_policy = ?, version = version + 1 WHERE id = ? AND version = ?
    RETURNING ${COLUMNS.workspace()}`,
  setWorktree: `
    UPDATE subtasks SET worktree_path = ?, branch = ?, base_commit = ?, version = version + 1
     WHERE id = ? AND worktree_path IS NULL
    RETURNING ${COLUMNS.subtask()}`,
  setWorktreeBase: `
    UPDATE subtasks SET base_commit = ?, version = version + 1 WHERE id = ? AND worktree_path IS NOT NULL
    RETURNING ${COLUMNS.subtask()}`,
  insertSession: `
    INSERT INTO sessions (id, kind, subtask_id, role, created_at) VALUES (?, 'agent', ?, ?, ?)
    RETURNING ${COLUMNS.session()}`,
  selectSessionBySubtask: `SELECT ${COLUMNS.session()} FROM sessions WHERE subtask_id = ?`,
  // 集成分支只写一次
  setIntegration: `
    UPDATE tasks SET integration_branch = ?2, integration_worktree = ?3, integration_base = ?4, version = version + 1
     WHERE id = ?1 AND integration_branch IS NULL
    RETURNING ${COLUMNS.task()}`,
  rebaseSubtask: `
    UPDATE subtasks SET base_commit = ?3, version = version + 1 WHERE id = ?1 AND version = ?2
    RETURNING ${COLUMNS.subtask()}`,
  insertLooseSession: `
    INSERT INTO sessions (id, kind, role, created_at) VALUES (?, 'agent', ?, ?)
    RETURNING ${COLUMNS.session()}`,
  // 只在 review 内设置；版本条件保证先到者为准
  // 交给你时：说了是哪种（未达成 / 卡住）就记哪种，没说就保留已有的结局（比如先判了未达成再交给你），都没有算卡住
  setGateStage: `
    UPDATE subtasks
       SET gate_stage = ?1, status_reason = ?2,
           outcome = CASE WHEN ?1 = 'human' THEN coalesce(?3, outcome, 'stuck') END,
           version = version + 1, updated_at = ?4
     WHERE id = ?5 AND version = ?6 AND status = 'review'
    RETURNING ${COLUMNS.subtask()}`,
  // 最新 Run 走 UNIQUE (subtask_id, attempt) 索引倒序取一条
  // 两条都按各自的索引倒序取前 N 条（tasks_by_created / subtasks_by_activity）
  listTasks: `
    SELECT ${SUMMARY_COLUMNS}
      FROM tasks t
      LEFT JOIN subtasks s ON s.task_id = t.id AND s.plan_id IS NULL
     WHERE t.kind = 'work'
     ORDER BY t.created_at DESC
     LIMIT ?`,
  // 某个项目：走 tasks_by_workspace 取本项目的，再按创建时间排（每个项目的任务数有限）
  listTasksOfWorkspace: `
    SELECT ${SUMMARY_COLUMNS}
      FROM tasks t
      LEFT JOIN subtasks s ON s.task_id = t.id AND s.plan_id IS NULL
     WHERE t.workspace_id = ? AND t.kind = 'work'
     ORDER BY t.created_at DESC
     LIMIT ?`,
  // 对话页右栏：这个对话提出的任务（迁移 048），走部分索引 tasks_from_conversation
  tasksFromConversation: `
    SELECT ${SUMMARY_COLUMNS}
      FROM tasks t
      LEFT JOIN subtasks s ON s.task_id = t.id AND s.plan_id IS NULL
     WHERE t.from_conversation_task_id = ?
     ORDER BY t.created_at DESC
     LIMIT ?`,
  // 外部渠道的 /continue 列表只列单子任务的任务（任务图在渠道里的入口随 P3-10）
  recentTasks: `
    SELECT ${SUMMARY_COLUMNS}
      FROM subtasks s
      JOIN tasks t ON t.id = s.task_id
     WHERE s.plan_id IS NULL AND t.kind = 'work'
     ORDER BY s.updated_at DESC
     LIMIT ?`,
} as const;

const TRANSITIONS = {
  task: {
    machine: taskMachine,
    select: `SELECT status, version FROM tasks WHERE id = ?`,
    update: `
      UPDATE tasks SET status = $to, version = version + 1, updated_at = $at
       WHERE id = $id AND version = $version
      RETURNING ${COLUMNS.task()}`,
  },
  subtask: {
    machine: subtaskMachine,
    select: `SELECT status, version FROM subtasks WHERE id = ?`,
    update: `
      UPDATE subtasks SET status = $to, status_reason = $reason, version = version + 1, updated_at = $at,
             rework_count = rework_count + $rework, gate_stage = NULL,
             outcome = CASE WHEN $to IN ('succeeded', 'failed') THEN outcome END
       WHERE id = $id AND version = $version
      RETURNING ${COLUMNS.subtask()}`,
  },
} satisfies { task: TransitionSpec<TaskStatus>; subtask: TransitionSpec<SubtaskStatus> };

/** 改要求时重开做完的节点（AU-10）：同一条更新语句，换成只认 succeeded → queued / waiting_dependency 的那张表。 */
const REOPEN: TransitionSpec<SubtaskStatus> = { ...TRANSITIONS.subtask, machine: subtaskReopenMachine };
const CORRECT: TransitionSpec<SubtaskStatus> = { ...TRANSITIONS.subtask, machine: subtaskCorrectionMachine };

/**
 * 项目、任务、子任务与助手会话的写入口。每个写方法一个事务，状态表与事件同时提交；
 * 返回值直接来自 RETURNING，不回查。
 */
export class TaskRepository implements TaskStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  ensureWorkspace(name: string, rootPath: string): WorkspaceRecord {
    return toWorkspace(this.db.get<WorkspaceRow>(SQL.upsertWorkspace, newId('ws'), name, rootPath, this.clock.iso())!);
  }

  /** 个人空间：没有就建一个（每次启动调一次），返回它。 */
  ensurePersonalSpace(rootPath: string): WorkspaceRecord {
    this.db.run(SQL.insertPersonal, newId('ws'), PERSONAL_SPACE_NAME, rootPath, this.clock.iso());
    const row = this.db.get<WorkspaceRow>(SQL.selectPersonal);
    if (!row) throw new Error(`个人空间建不起来：目录 ${rootPath} 已被一个项目占用`);
    return toWorkspace(row);
  }

  getWorkspace(id: string): WorkspaceRecord | undefined {
    const row = this.db.get<WorkspaceRow>(SQL.selectWorkspace, id);
    return row && toWorkspace(row);
  }

  listWorkspaces(): WorkspaceRecord[] {
    return this.db.all<WorkspaceRow>(SQL.selectWorkspaces).map(toWorkspace);
  }

  /** 每个项目有几个任务（几个还没结束）、几个对话（不含归档）：项目页的目录和项目现况用。 */
  workspaceStats(): WorkspaceStats[] {
    return this.db.all<WorkspaceStats>(SQL.workspaceStats);
  }

  setWorkspaceMode(id: string, expectedVersion: number, mode: 'current' | 'worktree'): Change<WorkspaceRecord> {
    return this.db.transaction(() => {
      const row = this.db.get<WorkspaceRow>(
        `UPDATE workspaces SET workspace_mode = ?, version = version + 1 WHERE id = ? AND version = ? RETURNING ${COLUMNS.workspace()}`,
        mode,
        id,
        expectedVersion,
      );
      if (!row) throw new CodedError(this.getWorkspace(id) ? 'conflict' : 'not_found', '项目已被修改，请刷新');
      const record = toWorkspace(row);
      return { record, events: [this.events.append(id, { type: 'workspace.mode_changed', payload: { mode, pausedReason: record.pausedReason } })] };
    });
  }

  setPaused(id: string, reason: string | null): Change<WorkspaceRecord> {
    return this.db.transaction(() => {
      const row = this.db.get<WorkspaceRow>(`UPDATE workspaces SET paused_reason = ?1, resumed_at = CASE WHEN ?1 IS NULL THEN ?3 ELSE resumed_at END, version = version + 1 WHERE id = ?2 RETURNING ${COLUMNS.workspace()}`,
        reason,
        id,
        this.clock.iso(),
      );
      if (!row) throw new CodedError('not_found', '项目不存在');
      const record = toWorkspace(row);
      return { record, events: [this.events.append(id, { type: 'workspace.mode_changed', payload: { mode: record.workspaceMode, pausedReason: reason } })] };
    });
  }

  /** 远程审批等级只能在桌面修改（命令只对管理窗口开放）；先到者为准。 */
  setRemoteApprovalLevel(id: string, expectedVersion: number, level: RemoteApprovalLevel): Change<WorkspaceRecord> {
    return this.db.transaction(() => {
      const row = this.db.get<WorkspaceRow>(SQL.setRemoteApprovalLevel, level, id, expectedVersion);
      if (!row) throw new CodedError(this.getWorkspace(id) ? 'conflict' : 'not_found', '项目不存在或已被修改');
      const record = toWorkspace(row);
      return {
        record,
        events: [this.events.append(id, { type: 'workspace.settings_changed', payload: { remoteApprovalLevel: level } })],
      };
    });
  }

  setPrepareCommand(id: string, expectedVersion: number, command: CheckCommand | null): Change<WorkspaceRecord> {
    return this.db.transaction(() => {
      const row = this.db.get<WorkspaceRow>(SQL.setPrepareCommand, command && JSON.stringify(command), id, expectedVersion);
      if (!row) throw new CodedError(this.getWorkspace(id) ? 'conflict' : 'not_found', '项目不存在或已被修改');
      return {
        record: toWorkspace(row),
        events: [this.events.append(id, { type: 'workspace.prepare_command_changed', payload: { configured: command !== null } })],
      };
    });
  }

  setAutoPolicy(id: string, expectedVersion: number, policy: AutoPolicy): Change<WorkspaceRecord> {
    return this.db.transaction(() => {
      const row = this.db.get<WorkspaceRow>(SQL.setAutoPolicy, JSON.stringify(policy), id, expectedVersion);
      if (!row) throw new CodedError(this.getWorkspace(id) ? 'conflict' : 'not_found', '项目不存在或已被修改');
      return {
        record: toWorkspace(row),
        events: [this.events.append(id, { type: 'workspace.auto_policy_changed', payload: { skipReviewRoles: policy.skipReviewRoles, autoConfirmSimplePlans: policy.autoConfirmSimplePlans } })],
      };
    });
  }

  markPrepared(subtaskId: string): void {
    this.db.run(SQL.markPrepared, this.clock.iso(), subtaskId);
  }

  requirementCheck(subtaskId: string): RequirementCheck {
    return this.db.get<RequirementCheck>(SQL.requirementCheck, subtaskId) ?? { version: null, verdict: null };
  }

  setRequirementCheck(subtaskId: string, check: RequirementCheck): void {
    this.db.run(SQL.setRequirementCheck, check.version, check.verdict, subtaskId);
  }

  requirementReviewed(subtaskId: string, payload: Extract<PersistentEvent, { type: 'requirement.reviewed' }>['payload']): PersistentEvent {
    return this.events.append(subtaskId, { type: 'requirement.reviewed', payload });
  }

  requestStop(taskId: string, by: string, sessionId: string | null = null): PersistentEvent[] {
    const source = by.slice(0, 100);
    if (this.db.run(SQL.requestStop, this.clock.iso(), source, taskId, sessionId) === 0) return [];
    return [this.events.append(taskId, { type: 'task.stop_requested', payload: { by: source } })];
  }

  stopsToSettle(): TaskRecord[] {
    return this.db.all<TaskRow>(SQL.stopsToSettle).map(toTask);
  }

  /** 任务、开发子任务和它的助手会话同一事务创建；P1 不经草稿与计划确认，直接排队。 */
  createTask(input: NewTask): Change<CreatedTask> {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      const task = toTask(
        this.db.get<TaskRow>(
          SQL.insertTask,
          newId('task'),
          input.workspaceId,
          input.title,
          input.goal,
          input.checkCommand && JSON.stringify(input.checkCommand),
          input.checkCommand && input.checkConfirmed ? at : null,
          input.idempotencyKey,
          at,
          input.originConversationId ?? null,
          input.continuedFromTaskId ?? null,
        )!,
      );
      const subtask = this.db.get<SubtaskRecord>(SQL.insertSubtask, newId('sub'), task.id, input.role, input.goal, at)!;
      const session = this.db.get<SessionRecord>(SQL.insertSession, newId('sess'), subtask.id, input.role, at)!;
      return {
        record: { task, subtask, session },
        events: [
          this.events.append(task.id, { type: 'task.created', payload: { workspaceId: task.workspaceId, title: task.title } }),
          this.events.append(subtask.id, { type: 'subtask.created', payload: { taskId: task.id, role: input.role } }),
        ],
      };
    });
  }

  findTaskByIdempotencyKey(key: string): TaskRecord | undefined {
    const row = this.db.get<TaskRow>(SQL.selectTaskByKey, key);
    return row && toTask(row);
  }

  getTask(id: string): TaskRecord | undefined {
    const row = this.db.get<TaskRow>(SQL.selectTask, id);
    return row && toTask(row);
  }

  getSubtask(id: string): SubtaskRecord | undefined {
    return this.db.get<SubtaskRecord>(SQL.selectSubtask, id);
  }

  getSubtaskOfTask(taskId: string): SubtaskRecord | undefined {
    return this.db.get<SubtaskRecord>(SQL.selectSubtaskByTask, taskId);
  }

  deliveredBeforeGate(): SubtaskRecord[] {
    return this.db.all<SubtaskRecord>(SQL.deliveredBeforeGate);
  }

  subtasksInReview(): SubtaskRecord[] {
    return this.db.all<SubtaskRecord>(SQL.subtasksInReview);
  }

  listSubtasks(taskId: string): SubtaskRecord[] {
    return this.db.all<SubtaskRecord>(SQL.selectSubtasksOfTask, taskId);
  }

  getSessionOfSubtask(subtaskId: string): SessionRecord | undefined {
    return this.db.get<SessionRecord>(SQL.selectSessionBySubtask, subtaskId);
  }

  listTasks(limit: number): TaskSummary[] {
    return this.summaries(SQL.listTasks, limit);
  }

  listTasksOfWorkspace(workspaceId: string, limit: number): TaskSummary[] {
    return this.summaries(SQL.listTasksOfWorkspace, workspaceId, limit);
  }

  tasksFromConversation(conversationTaskId: string, limit: number): TaskSummary[] {
    return this.summaries(SQL.tasksFromConversation, conversationTaskId, limit);
  }

  findTasksByIdPrefix(prefix: string, limit: number): TaskRecord[] {
    return this.db.all<TaskRow>(SQL.selectTasksByIdPrefix, prefix, limit).map(toTask);
  }

  recentTasks(limit: number): TaskSummary[] {
    return this.summaries(SQL.recentTasks, limit);
  }

  private summaries(sql: string, ...params: (string | number)[]): TaskSummary[] {
    return this.db
      .all<TaskRow & Omit<TaskSummary, 'task'>>(sql, ...params)
      .map(({ subtaskStatus, latestRunStatus, lastActivityAt, unmetClosed, waitingUnmet, waitingStuck, activeAgent, originChannel, kickoff, ...task }) => ({
        task: toTask(task),
        subtaskStatus,
        latestRunStatus,
        lastActivityAt,
        unmetClosed,
        waitingUnmet,
        waitingStuck,
        activeAgent,
        originChannel,
        kickoff,
      }));
  }

  /** worktree 只设置一次；之后各次 Run 共用。 */
  setWorktree(subtaskId: string, worktreePath: string, branch: string, baseCommit: string): SubtaskRecord | undefined {
    return this.db.get<SubtaskRecord>(SQL.setWorktree, worktreePath, branch, baseCommit, subtaskId);
  }

  setWorktreeBase(subtaskId: string, baseCommit: string): SubtaskRecord | undefined {
    return this.db.get<SubtaskRecord>(SQL.setWorktreeBase, baseCommit, subtaskId);
  }

  setGateStage(subtaskId: string, expectedVersion: number, stage: GateStage, decision: GateDecision): Change<SubtaskRecord> {
    return this.db.transaction(() => {
      const record = this.db.get<SubtaskRecord>(SQL.setGateStage, stage, decision.reason ?? null, decision.kind ?? null, this.clock.iso(), subtaskId, expectedVersion);
      if (!record) throw new CodedError(this.getSubtask(subtaskId) ? 'conflict' : 'not_found', '子任务不存在、不在待验收或已被修改');
      // 事件里的结局和行上保留下来的一致
      return { record, events: [this.gateDecided(subtaskId, record.outcome ? { ...decision, kind: record.outcome } : decision)] };
    });
  }

  gateDecided(subtaskId: string, decision: GateDecision): PersistentEvent {
    const { stage, outcome, runId, reason } = decision;
    const kind = outcome === 'human' ? { kind: decision.kind ?? 'stuck' } : {};
    const payload = reason === undefined ? { stage, outcome, runId, ...kind } : { stage, outcome, runId, reason: reason.slice(0, 500), ...kind };
    return this.events.append(subtaskId, { type: 'gate.decided', payload });
  }

  setIntegration(taskId: string, branch: string, worktree: string, base: string): TaskRecord | undefined {
    const row = this.db.get<TaskRow>(SQL.setIntegration, taskId, branch, worktree, base);
    return row && toTask(row);
  }

  rebaseSubtask(subtaskId: string, expectedVersion: number, baseCommit: string): SubtaskRecord {
    const record = this.db.get<SubtaskRecord>(SQL.rebaseSubtask, subtaskId, expectedVersion, baseCommit);
    if (!record) throw new CodedError(this.getSubtask(subtaskId) ? 'conflict' : 'not_found', '子任务不存在或已被修改');
    return record;
  }

  createSession(role: string): SessionRecord {
    return this.db.get<SessionRecord>(SQL.insertLooseSession, newId('sess'), role, this.clock.iso())!;
  }

  transitionTask(id: string, expectedVersion: number, to: TaskStatus, reason?: string): Change<TaskRecord> {
    const change = applyTransition<TaskStatus, TaskRow>(this.db, this.events, TRANSITIONS.task, id, expectedVersion, to, (from) => ({
      params: { at: this.clock.iso() },
      event: { type: 'task.status_changed', payload: statusChanged(from, to, reason) },
    }));
    return { record: toTask(change.record), events: change.events };
  }

  reopenSubtask(id: string, expectedVersion: number, to: 'queued' | 'waiting_dependency' | 'review', reason: string): Change<SubtaskRecord> {
    return applyTransition(this.db, this.events, REOPEN, id, expectedVersion, to, (from) => ({
      params: { at: this.clock.iso(), reason, rework: 0 },
      event: { type: 'subtask.status_changed', payload: statusChanged(from, to, reason) },
    }));
  }

  /** 打断并纠偏后回到待做（AU-09 第 6 条）：只许 running → queued，带版本，不计返工。 */
  requeueSubtask(id: string, expectedVersion: number, reason: string): Change<SubtaskRecord> {
    return applyTransition(this.db, this.events, CORRECT, id, expectedVersion, 'queued', (from) => ({
      params: { at: this.clock.iso(), reason, rework: 0 },
      event: { type: 'subtask.status_changed', payload: statusChanged(from, 'queued', reason) },
    }));
  }

  /** 原因随状态一起更新（缺省清空）；从 review 退回重做（→ queued）时累计次数，不设上限。 */
  transitionSubtask(id: string, expectedVersion: number, to: SubtaskStatus, reason?: string, by?: DecidedBy): Change<SubtaskRecord> {
    return applyTransition(this.db, this.events, TRANSITIONS.subtask, id, expectedVersion, to, (from) => ({
      params: { at: this.clock.iso(), reason: reason ?? null, rework: Number(from === 'review' && to === 'queued') },
      event: { type: 'subtask.status_changed', payload: { ...statusChanged(from, to, reason), ...(by ? { by } : {}) } },
    }));
  }
}
