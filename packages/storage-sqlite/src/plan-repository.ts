import {
  CodedError,
  type Change,
  type CheckCommand,
  type GraphNode,
  type NewPlan,
  type PersistentEvent,
  type PlanNodeRecord,
  type PlanPreflightRecord,
  type PlanRecord,
  type PreflightChoice,
  type PreflightIssue,
  type PreflightStatus,
  type PlanStatus,
  type PlanNodeEdit,
  type PlanStorePort,
  type SubtaskRecord,
} from '@paldock/contracts';
import { planDiff, planMachine, taskMachine } from '@paldock/domain';
import type { Clock } from './clock.js';
import { COLUMNS, toTask, type TaskRow } from './columns.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import type { TaskRepository } from './task-repository.js';
import { applyTransition, newId, statusChanged, type TransitionSpec } from './writes.js';

type NodeRow = Omit<PlanNodeRecord, 'paths' | 'dependsOn' | 'checkCommand'> & { paths: string; dependsOn: string; checkCommand: string | null };
/** 取消子任务时不碰已经结束的（failed 在子任务状态机里还能重新排队，但这里也不动它）。 */
const FINISHED_SUBTASK = new Set(['succeeded', 'failed', 'cancelled']);
const toNode = (row: NodeRow): PlanNodeRecord => ({
  ...row,
  paths: JSON.parse(row.paths) as string[],
  dependsOn: JSON.parse(row.dependsOn) as string[],
  checkCommand: row.checkCommand === null ? null : (JSON.parse(row.checkCommand) as CheckCommand),
});

type PreflightRow = Omit<PlanPreflightRecord, 'issues'> & { issues: string };
const PREFLIGHT_COLUMNS = `plan_id AS planId, status, issues, choice, chosen_via AS chosenVia, checked_at AS checkedAt`;
const toPreflight = (row: PreflightRow): PlanPreflightRecord => ({ ...row, issues: JSON.parse(row.issues) as PreflightIssue[] });

const SQL = {
  // 计划走 UNIQUE (task_id, revision)，唤醒走 wakes_by_run，消息按主键；确认过才有带 plan_id 的子任务（subtasks_by_task）
  isUnconfirmedClientTask: `
    SELECT 1 AS x FROM plans p JOIN wakes w ON w.run_id = p.proposed_by_run_id JOIN messages m ON m.id = w.message_id
     WHERE p.task_id = ?1 AND m.source IS NOT NULL AND NOT EXISTS (SELECT 1 FROM subtasks s WHERE s.task_id = ?1 AND s.plan_id IS NOT NULL) LIMIT 1`,
  preflight: `SELECT ${PREFLIGHT_COLUMNS} FROM plan_preflights WHERE plan_id = ?`,
  // 重新检查覆盖结果，已做的选择保留
  setPreflight: `
    INSERT INTO plan_preflights (plan_id, status, issues, checked_at) VALUES (?1, ?2, ?3, ?4)
    ON CONFLICT (plan_id) DO UPDATE SET status = excluded.status, issues = excluded.issues, checked_at = excluded.checked_at
    RETURNING ${PREFLIGHT_COLUMNS}`,
  // plan_preflights_pending
  pendingPreflights: `SELECT ${COLUMNS.plan('p.')} FROM plan_preflights f JOIN plans p ON p.id = f.plan_id WHERE f.status = 'pending' AND p.status = 'proposed'`,
  choosePreflight: `UPDATE plan_preflights SET choice = ?, chosen_via = ? WHERE plan_id = ? AND choice IS NULL RETURNING ${PREFLIGHT_COLUMNS}`,
  // 和任务转为 queued 在同一个事务里（版本由那次转换加）
  setTaskMode: `UPDATE tasks SET workspace_mode = ? WHERE id = ? AND status = 'draft'`,
  // 发起对话（迁移 048）：提出这一版的协调助手回合所在的对话任务；不是对话里的回合就为空。runs 按主键、subtasks 按主键
  insertDraftTask: `
    INSERT INTO tasks (id, workspace_id, title, goal, status, created_at, updated_at, from_conversation_task_id)
    VALUES (?1, ?2, ?3, ?4, 'draft', ?5, ?5,
            (SELECT c.id FROM runs r JOIN subtasks s ON s.id = r.subtask_id JOIN tasks c ON c.id = s.task_id AND c.kind = 'conversation' WHERE r.id = ?6))
    RETURNING ${COLUMNS.task()}`,
  // 新一版的版本号与「还在等确认的旧版本」都走 UNIQUE (task_id, revision) 的自动索引
  insertPlan: `
    INSERT INTO plans (id, task_id, revision, status, proposed_by_run_id, created_at)
    VALUES (?1, ?2, (SELECT coalesce(max(revision), 0) + 1 FROM plans WHERE task_id = ?2), 'proposed', ?3, ?4)
    RETURNING ${COLUMNS.plan()}`,
  proposedOfTask: `SELECT id, version FROM plans WHERE task_id = ? AND status = 'proposed'`,
  insertNode: `
    INSERT INTO plan_nodes (plan_id, position, node_key, role, title, goal, paths, depends_on, check_command) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  setNodeExecutor: `UPDATE plan_nodes SET executor = ? WHERE plan_id = ? AND node_key = ?`,
  setNodeCheck: `UPDATE plan_nodes SET check_command = ? WHERE plan_id = ? AND node_key = ?`,
  deleteNode: `DELETE FROM plan_nodes WHERE plan_id = ? AND node_key = ?`,
  // 删节点后位置重新连续（主键 (plan_id, position)：先挪到负数再挪回，避免中途撞主键）
  shiftNodes: `UPDATE plan_nodes SET position = -position - 1 WHERE plan_id = ? AND position > ?`,
  unshiftNodes: `UPDATE plan_nodes SET position = -position - 2 WHERE plan_id = ? AND position < 0`,
  bumpPlan: `UPDATE plans SET version = version + 1 WHERE id = ? AND version = ? AND status = 'proposed' RETURNING ${COLUMNS.plan()}`,
  // 当前确认版本：UNIQUE (task_id, revision) 的自动索引按 task_id 找，再按状态过滤（每个任务只有几版）
  openPlanTasks: `
    SELECT p.task_id AS taskId FROM plans p JOIN tasks t ON t.id = p.task_id
     WHERE p.status = 'confirmed' AND t.status NOT IN ('succeeded', 'failed', 'cancelled')`,
  confirmedOfTask: `SELECT ${COLUMNS.plan()} FROM plans WHERE task_id = ? AND status = 'confirmed'`,
  subtasksOfPlan: `SELECT ${COLUMNS.subtask()} FROM subtasks WHERE task_id = ? AND plan_id = ?`,
  movePlan: `UPDATE subtasks SET plan_id = ?, version = version + 1 WHERE id = ?`,
  clearDeps: `DELETE FROM subtask_deps WHERE subtask_id = ?`,
  selectPlan: `SELECT ${COLUMNS.plan()} FROM plans WHERE id = ?`,
  setAutoConfirm: `UPDATE plans SET auto_confirm_at = ?, version = version + 1 WHERE id = ? AND version = ? AND status = 'proposed' RETURNING ${COLUMNS.plan()}`,
  // plans_auto_confirm，条件逐字一致
  pendingAutoConfirms: `SELECT ${COLUMNS.plan()} FROM plans WHERE status = 'proposed' AND auto_confirm_at IS NOT NULL ORDER BY auto_confirm_at`,
  // 会话里的协调助手 Run 提出的计划：每个会话的计划不多，按提出时间取最近的
  plansOfSession: `
    SELECT * FROM (SELECT ${COLUMNS.plan('p.')} FROM plans p JOIN runs r ON r.id = p.proposed_by_run_id
                    WHERE r.session_id = ? ORDER BY p.created_at DESC, p.revision DESC LIMIT ?)
     ORDER BY createdAt, revision`,
  // 从最后的事件往回找，找到它改过或者提出的那一条为止，不翻整张表
  lastContent: `SELECT type, occurred_at AS at FROM events WHERE aggregate_id = ? AND type IN ('plan.proposed', 'plan.edited') ORDER BY seq DESC LIMIT 1`,
  latestPlan: `SELECT ${COLUMNS.plan()} FROM plans WHERE task_id = ? ORDER BY revision DESC LIMIT 1`,
  // 主键 (plan_id, position)：按节点顺序读，不排序
  nodes: `SELECT ${COLUMNS.planNode()} FROM plan_nodes WHERE plan_id = ? ORDER BY position`,
  node: `SELECT ${COLUMNS.planNode()} FROM plan_nodes WHERE plan_id = ? AND node_key = ?`,
  insertSubtask: `
    INSERT INTO subtasks (id, task_id, role, goal, status, plan_id, node_key, created_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
    RETURNING ${COLUMNS.subtask()}`,
  insertSession: `INSERT INTO sessions (id, kind, subtask_id, role, created_at) VALUES (?, 'agent', ?, ?, ?)`,
  insertDep: `INSERT INTO subtask_deps (subtask_id, depends_on_id) VALUES (?, ?)`,
  // 子任务走 subtasks_by_task，标题走 plan_nodes 的 UNIQUE (plan_id, node_key)，依赖走 subtask_deps 主键
  graph: `
    SELECT s.id, n.title, s.status, s.status_reason AS statusReason, s.version,
           (SELECT json_group_array(d.depends_on_id) FROM subtask_deps d WHERE d.subtask_id = s.id) AS dependsOn
      FROM subtasks s
      JOIN plan_nodes n ON n.plan_id = s.plan_id AND n.node_key = s.node_key
     WHERE s.task_id = ?1 AND s.plan_id = (SELECT id FROM plans WHERE task_id = ?1 AND status = 'confirmed')
     ORDER BY n.position`,
} as const;

const TRANSITION = {
  machine: planMachine,
  select: `SELECT status, version FROM plans WHERE id = ?`,
  update: `
    UPDATE plans SET status = $to, decision_note = $note, decided_at = $at, decided_via = $via, version = version + 1
     WHERE id = $id AND version = $version
    RETURNING ${COLUMNS.plan()}`,
} satisfies TransitionSpec<PlanStatus>;

/**
 * 计划的写入口：提出新一版、确认（物化为子任务）、退回。每个写方法一个事务，计划、子任务、任务与事件同时提交。
 * 校验（角色、无环、路径）在 domain 的 validatePlan，由应用层在调用前做；这里只守住状态与版本。
 */
export class PlanRepository implements PlanStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
    private readonly tasks: TaskRepository,
  ) {}

  propose(input: NewPlan): Change<PlanRecord> {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      const events: PersistentEvent[] = [];
      let taskId = input.taskId;
      if (taskId) {
        const task = this.tasks.getTask(taskId);
        if (!task || task.workspaceId !== input.workspaceId) throw new CodedError('not_found', '任务不存在');
        // 草稿任务提新一版替换待确认的；运行中的任务也能提新一版（确认后替换正在执行的那一版）
        if (taskMachine.isTerminal(task.status)) throw new CodedError('conflict', '任务已结束，不能再提新一版');
        for (const old of this.db.all<{ id: string; version: number }>(SQL.proposedOfTask, taskId)) {
          events.push(...this.transition(old.id, old.version, 'superseded', '有了新一版').events);
        }
      } else {
        const task = toTask(this.db.get<TaskRow>(SQL.insertDraftTask, newId('task'), input.workspaceId, input.title, input.goal, at, input.proposedByRunId)!);
        taskId = task.id;
        events.push(this.events.append(task.id, { type: 'task.created', payload: { workspaceId: task.workspaceId, title: task.title } }));
      }
      const plan = this.db.get<PlanRecord>(SQL.insertPlan, newId('plan'), taskId, input.proposedByRunId, at)!;
      input.nodes.forEach((n, position) =>
        this.db.run(
          SQL.insertNode,
          plan.id,
          position,
          n.key,
          n.role,
          n.title,
          n.goal,
          JSON.stringify(n.paths),
          JSON.stringify(n.dependsOn),
          n.check ? JSON.stringify(n.check) : null,
        ),
      );
      events.push(this.events.append(plan.id, { type: 'plan.proposed', payload: { taskId, revision: plan.revision, nodes: input.nodes.length } }));
      return { record: plan, events };
    });
  }

  preflight(planId: string): PlanPreflightRecord | undefined {
    const row = this.db.get<PreflightRow>(SQL.preflight, planId);
    return row && toPreflight(row);
  }

  setPreflight(planId: string, status: PreflightStatus, issues: PreflightIssue[]): Change<PlanPreflightRecord> {
    return this.db.transaction(() => {
      const record = toPreflight(this.db.get<PreflightRow>(SQL.setPreflight, planId, status, JSON.stringify(issues), this.clock.iso())!);
      return { record, events: [this.preflightEvent(record)] };
    });
  }

  pendingPreflights(): PlanRecord[] {
    return this.db.all<PlanRecord>(SQL.pendingPreflights);
  }

  private choosePreflight(planId: string, choice: PreflightChoice, via: string): Change<PlanPreflightRecord> {
    return this.db.transaction(() => {
      const row = this.db.get<PreflightRow>(SQL.choosePreflight, choice, via, planId);
      if (!row) throw new CodedError(this.preflight(planId) ? 'conflict' : 'not_found', '这个计划的开工预检已经选过了，或还没有结果');
      const record = toPreflight(row);
      return { record, events: [this.preflightEvent(record)] };
    });
  }

  private preflightEvent(record: PlanPreflightRecord): PersistentEvent {
    return this.events.append(record.planId, { type: 'plan.preflight_changed', payload: { status: record.status, choice: record.choice } });
  }

  getPlan(id: string): PlanRecord | undefined {
    return this.db.get<PlanRecord>(SQL.selectPlan, id);
  }

  latestPlan(taskId: string): PlanRecord | undefined {
    return this.db.get<PlanRecord>(SQL.latestPlan, taskId);
  }

  nodes(planId: string): PlanNodeRecord[] {
    return this.db.all<NodeRow>(SQL.nodes, planId).map(toNode);
  }

  node(planId: string, key: string): PlanNodeRecord | undefined {
    const row = this.db.get<NodeRow>(SQL.node, planId, key);
    return row && toNode(row);
  }

  /**
   * 确认。草稿任务：按节点建子任务（没有依赖的 queued，有依赖的 waiting_dependency），任务 draft → queued。
   * 运行中的任务：上一版 superseded；没变的节点沿用原子任务（换挂到新版本），改了的、新增的建新子任务
   * （新建的一律先 waiting_dependency，由调度器按依赖放行），被替换的和没了的取消。依赖按新版本重建。
   */
  confirm(
    id: string,
    expectedVersion: number,
    note: string | null = null,
    via: 'desktop' | 'feishu' | 'telegram' | null = 'desktop',
    preflightChoice?: PreflightChoice,
  ): Change<{ created: SubtaskRecord[]; cancelled: string[] }> {
    return this.db.transaction(() => {
      const plan0 = this.getPlan(id);
      const task = plan0 && this.tasks.getTask(plan0.taskId);
      if (!plan0 || !task) throw new CodedError('not_found', '计划不存在');
      if (taskMachine.isTerminal(task.status)) throw new CodedError('conflict', '任务已结束（可能已取消）');
      // 只有待确认的才能确认（先于取代上一版检查，免得把正在执行的那一版当成「上一版」）
      planMachine.assertTransition(plan0.status, 'confirmed');
      const previous = task.status === 'draft' ? undefined : this.confirmedPlan(task.id);
      const events: PersistentEvent[] = [];
      if (previous) events.push(...this.transition(previous.id, previous.version, 'superseded', `第 ${plan0.revision} 版已确认`).events);
      const planChange = this.transition(id, expectedVersion, 'confirmed', note ?? undefined, via);
      const plan = planChange.record;
      events.push(...planChange.events);
      // 开工预检的选择和确认一起记下：确认失败时选择也不留
      if (preflightChoice) events.push(...this.choosePreflight(plan.id, preflightChoice, via ?? 'auto').events);

      const at = this.clock.iso();
      const nodes = this.nodes(plan.id);
      const diff = previous ? planDiff(this.nodes(previous.id), nodes) : { keep: [], replace: [], add: nodes.map((n) => n.key), drop: [] };
      const old = new Map((previous ? this.db.all<SubtaskRecord>(SQL.subtasksOfPlan, task.id, previous.id) : []).map((s) => [s.nodeKey!, s]));
      const ids = new Map<string, string>();
      const cancelled: string[] = [];
      const cancel = (subtask: SubtaskRecord | undefined, reason: string) => {
        if (!subtask || FINISHED_SUBTASK.has(subtask.status)) return;
        events.push(...this.tasks.transitionSubtask(subtask.id, subtask.version, 'cancelled', reason).events);
        cancelled.push(subtask.id);
      };
      for (const key of diff.keep) {
        const kept = old.get(key)!;
        this.db.run(SQL.movePlan, plan.id, kept.id);
        this.db.run(SQL.clearDeps, kept.id);
        ids.set(key, kept.id);
      }
      for (const key of diff.replace) cancel(old.get(key), `计划第 ${plan.revision} 版改了这个节点，按新版本重新执行`);
      for (const key of diff.drop) cancel(old.get(key), `计划第 ${plan.revision} 版删掉了这个节点`);

      const created: SubtaskRecord[] = [];
      for (const n of nodes) {
        if (ids.has(n.key)) continue;
        const status = !previous && n.dependsOn.length === 0 ? 'queued' : 'waiting_dependency';
        const subtask = this.db.get<SubtaskRecord>(SQL.insertSubtask, newId('sub'), task.id, n.role, n.goal, status, plan.id, n.key, at)!;
        this.db.run(SQL.insertSession, newId('sess'), subtask.id, n.role, at);
        events.push(this.events.append(subtask.id, { type: 'subtask.created', payload: { taskId: task.id, role: n.role } }));
        ids.set(n.key, subtask.id);
        created.push(subtask);
      }
      for (const n of nodes) for (const dep of n.dependsOn) this.db.run(SQL.insertDep, ids.get(n.key)!, ids.get(dep)!);
      // 开工预检里选了「这个任务改用共享当前分支」：只在第一次确认（节点还没开工）时写下
      if (!previous && this.preflight(plan.id)?.choice === 'shared') this.db.run(SQL.setTaskMode, 'current', task.id);
      if (!previous) events.push(...this.tasks.transitionTask(task.id, task.version, 'queued', `计划第 ${plan.revision} 版已确认`).events);
      return { record: { created, cancelled }, events };
    });
  }

  openPlanTasks(): string[] {
    return this.db.all<{ taskId: string }>(SQL.openPlanTasks).map((r) => r.taskId);
  }

  isUnconfirmedClientTask(taskId: string): boolean {
    return this.db.get(SQL.isUnconfirmedClientTask, taskId) !== undefined;
  }

  confirmedPlan(taskId: string): PlanRecord | undefined {
    return this.db.get<PlanRecord>(SQL.confirmedOfTask, taskId);
  }

  editedAt(planId: string): string | null {
    const last = this.db.get<{ type: string; at: string }>(SQL.lastContent, planId);
    return last?.type === 'plan.edited' ? last.at : null;
  }

  /** 确认前改一个节点：执行器、检查命令，或删掉（有别的节点依赖它时拒绝）。计划版本 + 1。 */
  editNode(id: string, expectedVersion: number, edit: PlanNodeEdit): Change<PlanRecord> {
    return this.db.transaction(() => {
      const plan = this.db.get<PlanRecord>(SQL.bumpPlan, id, expectedVersion);
      if (!plan) throw new CodedError(this.getPlan(id) ? 'conflict' : 'not_found', '计划不存在、已确认或已被修改');
      const nodes = this.nodes(id);
      const node = nodes.find((n) => n.key === edit.nodeKey);
      if (!node) throw new CodedError('not_found', `计划里没有节点 ${edit.nodeKey}`);
      switch (edit.kind) {
        case 'executor':
          this.db.run(SQL.setNodeExecutor, edit.executor, id, edit.nodeKey);
          break;
        case 'check':
          this.db.run(SQL.setNodeCheck, edit.check && JSON.stringify(edit.check), id, edit.nodeKey);
          break;
        case 'remove': {
          const dependents = nodes.filter((n) => n.dependsOn.includes(edit.nodeKey)).map((n) => n.key);
          if (dependents.length > 0) throw new CodedError('bad_request', `${dependents.join('、')} 依赖它，先删掉或让它们不依赖它`);
          if (nodes.length === 1) throw new CodedError('bad_request', '计划至少要有一个节点；不需要的话请退回');
          this.db.run(SQL.deleteNode, id, edit.nodeKey);
          this.db.run(SQL.shiftNodes, id, node.position);
          this.db.run(SQL.unshiftNodes, id);
          break;
        }
      }
      return { record: plan, events: [this.events.append(id, { type: 'plan.edited', payload: { nodeKey: edit.nodeKey, kind: edit.kind } })] };
    });
  }

  setAutoConfirm(id: string, expectedVersion: number, at: string | null): Change<PlanRecord> {
    return this.db.transaction(() => {
      const plan = this.db.get<PlanRecord>(SQL.setAutoConfirm, at, id, expectedVersion);
      if (!plan) throw new CodedError(this.getPlan(id) ? 'conflict' : 'not_found', '计划不存在、已确认或已被修改');
      return { record: plan, events: [this.events.append(id, { type: 'plan.auto_confirm_changed', payload: { at } })] };
    });
  }

  pendingAutoConfirms(): PlanRecord[] {
    return this.db.all<PlanRecord>(SQL.pendingAutoConfirms);
  }

  plansOfSession(sessionId: string, limit: number): PlanRecord[] {
    return this.db.all<PlanRecord>(SQL.plansOfSession, sessionId, limit);
  }

  reject(id: string, expectedVersion: number, note: string | null, via: 'desktop' | 'feishu' | 'telegram' = 'desktop'): Change<PlanRecord> {
    return this.transition(id, expectedVersion, 'rejected', note ?? undefined, via);
  }

  /** 依赖按节点顺序排（子查询按依赖 ID 扫描，顺序随机），阻塞原因因此稳定指向最靠前的上游。 */
  graph(taskId: string): GraphNode[] {
    const rows = this.db.all<Omit<GraphNode, 'dependsOn'> & { dependsOn: string }>(SQL.graph, taskId);
    const position = new Map(rows.map((row, i) => [row.id, i]));
    return rows.map((row) => ({
      ...row,
      dependsOn: (JSON.parse(row.dependsOn) as string[]).sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0)),
    }));
  }

  private transition(id: string, expectedVersion: number, to: PlanStatus, note?: string, via: string | null = null): Change<PlanRecord> {
    return applyTransition(this.db, this.events, TRANSITION, id, expectedVersion, to, (from) => ({
      params: { at: this.clock.iso(), note: note ?? null, via },
      event: { type: 'plan.status_changed', payload: statusChanged(from, to, note) },
    }));
  }
}
