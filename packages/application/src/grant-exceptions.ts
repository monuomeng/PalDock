import type { ApprovalRecord, PersistentEvent, StorePort } from '@paldock/contracts';
import { exceptionLabel, taskMachine } from '@paldock/domain';

/**
 * 「本任务内同范围都允许」（P4-15，2026-11-27 已定）：把这条审批的范围记成本任务的例外。
 * 之后同一个运行目标、同一份产物（哈希）、同一组目录、同样的网络、没有新增上传的请求由宿主直接放行；
 * 换了目标或产物、新增上传、扩大读写范围时指纹不同，重新判断。任务结束或取消时一并失效。
 * 只有带授权信息（grantOp / fingerprint）的审批能这样批；返回是否记下了例外。
 */
export function allowForTask(store: StorePort, approval: ApprovalRecord, decidedBy: 'you' | 'coordinator'): boolean {
  if (!approval.grantOp || !approval.fingerprint) return false;
  const run = store.runs.getRun(approval.runId);
  const taskId = run && store.tasks.getSubtask(run.subtaskId)?.taskId;
  if (!taskId) return false;
  store.grants.addException(taskId, {
    op: approval.grantOp,
    fingerprint: approval.fingerprint,
    label: exceptionLabel(approval.grantOp, approval.summary),
    decidedBy,
    approvalId: approval.id,
  });
  return true;
}

/** 任务叫停（P4-21）或到了终态（完成、失败、取消）：它的例外一并失效，晚到的同范围请求不能再借旧授权放行。 */
export function revokeOnTaskEnd(store: StorePort, events: readonly PersistentEvent[]): void {
  for (const event of events) {
    const ended = event.type === 'task.stop_requested' || (event.type === 'task.status_changed' && taskMachine.isTerminal(event.payload.to));
    if (!ended) continue;
    store.grants.revokeExceptions(event.aggregateId);
    // 还没回复的请示一并结束：等回复的助手拿到 cancelled 就停下，晚到的回复也不会再被采纳
    store.agentRequests.cancelOfTask(event.aggregateId, '任务已结束');
  }
}
