import type { InterruptedExecutors, InterruptedRun, RecoveryReport, RunEndCode, RunStatus, StoredOldRunLock, SubtaskStatus, TaskStatus } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { statusChanged } from './writes.js';

/**
 * 「未结束且未中断」的 Run 状态。必须与部分索引 runs_active 的条件逐字一致（SQLite 按文本匹配部分索引），
 * 测试校验它与 runMachine 推导出的集合相同，新增状态时会提醒同步。
 */
export const ACTIVE_RUN_STATUSES = ['starting', 'running', 'waiting_approval', 'unconfirmed'] as const;
const ACTIVE = `status IN (${ACTIVE_RUN_STATUSES.map((s) => `'${s}'`).join(', ')})`;
/** 排队中或执行中的子任务与任务；与部分索引 subtasks_in_progress / tasks_in_progress 的条件逐字一致。 */
const IN_PROGRESS = `status IN ('queued', 'running')`;

const SQL = {
  activeRuns: `SELECT id, subtask_id AS subtaskId, status, native_thread_id AS nativeThreadId FROM runs WHERE ${ACTIVE}`,
  // 起过执行器的（记了进程号，或者记下了启动时的样子）；目录是它启动时的那个。原来就锁着的不动
  holdDirs: `
    UPDATE runs SET exit_tree = json_set(coalesce(exit_tree, '{}'), '$.lock', json_set(?1, '$.dir', coalesce(
             (SELECT cwd FROM run_launches WHERE run_id = runs.id),
             (SELECT coalesce(s.worktree_path, w.root_path) FROM subtasks s JOIN tasks t ON t.id = s.task_id JOIN workspaces w ON w.id = t.workspace_id WHERE s.id = runs.subtask_id))))
     WHERE ${ACTIVE} AND id NOT IN (SELECT value FROM json_each(?2)) AND exit_tree -> '$.lock' IS NULL
       AND (pid IS NOT NULL OR EXISTS (SELECT 1 FROM run_launches WHERE run_id = runs.id))`,
  markRunsInterrupted: `
    UPDATE runs SET status = 'interrupted', version = version + 1, failure_reason = ?, end_code = ?
     WHERE ${ACTIVE}`,
  // 服务或执行器重启后执行器侧的请求已失效；走 approvals_pending。托管进程的启动审批（AU-14）不挂执行器，重启后照样能批，照常过期
  cancelPendingApprovals: `
    UPDATE approvals SET status = 'cancelled', version = version + 1, decided_at = ?, decided_via = 'policy'
     WHERE status = 'pending' AND grant_op IS NOT 'start_process'
    RETURNING id`,
  // 批准了、还在等结果的审批：Run 都不在了，结果收不到了（AU-06）；走 approvals_awaiting_outcome
  orphanOutcomes: `
    UPDATE approvals SET outcome = 'unreported', outcome_text = ?, outcome_at = ?, version = version + 1
     WHERE outcome = 'pending' AND grant_op IS NOT 'start_process'
    RETURNING id`,
  subtasksInProgress: `SELECT id, status FROM subtasks WHERE ${IN_PROGRESS}`,
  blockSubtasks: `
    UPDATE subtasks SET status = 'blocked', status_reason = ?, version = version + 1, updated_at = ?
     WHERE ${IN_PROGRESS}`,
  tasksInProgress: `SELECT id, status FROM tasks WHERE ${IN_PROGRESS}`,
  blockTasks: `
    UPDATE tasks SET status = 'blocked', version = version + 1, updated_at = ?
     WHERE ${IN_PROGRESS}`,
  reopenInbox: `
    UPDATE inbox SET status = 'pending', lease_until = NULL
     WHERE status = 'processing'`,
  // 发送中被打断的出站消息可能已经到达平台：记为 unknown，不重发（走 outbox_sending）
  unknownOutbox: `UPDATE outbox SET status = 'unknown', last_error = ? WHERE status = 'sending'`,
} as const;

/**
 * 服务启动时（此时没有任何执行器连接、排队也只在内存里）和正常退出前运行，同一事务：
 * - 它们的执行器没核实退了没有的，记下来（哪个目录、最晚活到什么时候），下次启动核实完之前那个目录不给别人写。
 *   和置为 interrupted 是同一步：断在中间，下次就再也没人知道该核实它们（独立审查 2026-12-27 P6-1）；
 * - 未结束的 Run 置为 interrupted，挂起的审批置为 cancelled（执行器侧请求已失效，恢复后会重新请求）；
 *   批准了还在等结果的审批记「执行器没有回报」（AU-06，结果收不到了）；
 * - 执行中或还在排队的子任务和任务一律置为 blocked，出现在「待我处理」里，由用户选择恢复、重新开始或放弃；
 * - 处理中的入站事件放回队列重做；发送中的出站消息记为 unknown，不重发。
 * 外部副作用是否已发生在这里无法判定，交给后续核实。
 */
export function interruptActiveWork(db: Database, events: EventLog, clock: Clock, reason: string, code: RunEndCode = 'service_restarted', executors: InterruptedExecutors = {}): RecoveryReport {
  return db.transaction(() => {
    const at = clock.iso();
    const active = db.all<InterruptedRun & { status: RunStatus }>(SQL.activeRuns);
    const { exited = [], until = null, rootSeenAt = null, resume = true } = executors;
    const unchecked: Omit<StoredOldRunLock, 'dir'> = { state: 'checking', writes: null, stopped: false, since: at, until, resume, processes: [], known: [], rootSeenAt, why: null };
    db.run(SQL.holdDirs, JSON.stringify(unchecked), JSON.stringify(exited));
    db.run(SQL.markRunsInterrupted, reason, code);
    // 被中断的 Run 占着的角色会话放回空闲（续做时优先回到原来的原生会话）
    db.run(`UPDATE role_sessions SET status = 'idle' WHERE status = 'busy'`);
    const emitted = active.map((run) =>
      events.append(run.id, { type: 'run.status_changed', payload: statusChanged(run.status, 'interrupted', reason) }),
    );
    for (const { id } of db.all<{ id: string }>(SQL.cancelPendingApprovals, at)) {
      emitted.push(events.append(id, { type: 'approval.decided', payload: { status: 'cancelled', via: 'policy' } }));
    }
    for (const { id } of db.all<{ id: string }>(SQL.orphanOutcomes, `结果还没回来就${reason}了`, at)) {
      emitted.push(events.append(id, { type: 'approval.outcome', payload: { outcome: 'unreported' } }));
    }
    const subtasks = db.all<{ id: string; status: SubtaskStatus }>(SQL.subtasksInProgress);
    db.run(SQL.blockSubtasks, reason, at);
    for (const s of subtasks) {
      emitted.push(events.append(s.id, { type: 'subtask.status_changed', payload: statusChanged(s.status, 'blocked', reason) }));
    }
    const tasks = db.all<{ id: string; status: TaskStatus }>(SQL.tasksInProgress);
    db.run(SQL.blockTasks, at);
    for (const t of tasks) {
      emitted.push(events.append(t.id, { type: 'task.status_changed', payload: statusChanged(t.status, 'blocked', reason) }));
    }
    return {
      interruptedRuns: active.map(({ id, subtaskId, nativeThreadId }) => ({ id, subtaskId, nativeThreadId })),
      blockedSubtasks: subtasks.map(({ id, status }) => ({ id, from: status })),
      reopenedInbox: db.run(SQL.reopenInbox),
      unknownOutbox: db.run(SQL.unknownOutbox, reason),
      events: emitted,
    };
  });
}
