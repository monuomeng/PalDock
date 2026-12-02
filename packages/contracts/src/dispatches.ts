/**
 * 派工记录（P4-19，2026-11-27 Willem 定）：每次把一个节点交给助手都记一条，团队动态的「派工」行只从这里来，
 * 不再从计划节点拼。Run 起来后补上 Run ID，所以能点到对应的节点和那次执行。
 */
export type DispatchKind = 'work' | 'rework' | 'resume' | 'review';

/**
 * 谁派的：coordinator 按协调助手提出、你确认的计划；you 你在桌面或渠道里直接让它做（新建任务、继续、恢复）；
 * gate 验收闸门安排审阅或退回重做；restart 重启后由 PalDock 续做或重新排队。
 */
export type DispatchOrigin = 'coordinator' | 'you' | 'gate' | 'restart';

export interface DispatchRecord {
  id: string;
  taskId: string;
  subtaskId: string;
  kind: DispatchKind;
  origin: DispatchOrigin;
  role: string;
  /** 交给助手的任务说明（开头一段，不含角色说明）。 */
  brief: string;
  /** 这次派工起来的 Run；排队中还没起的为 null。 */
  runId: string | null;
  /** 派给哪个成员（AU-04）；迁移 039 之前的派工为 null。 */
  memberId: string | null;
  dispatchedAt: string;
}

export interface DispatchStorePort {
  record(input: Omit<DispatchRecord, 'id' | 'runId' | 'dispatchedAt'>): DispatchRecord;
  /** 这次派工的 Run 起来了：记下 Run，Run 也挂上派工的成员。 */
  attachRun(dispatchId: string, runId: string): void;
  ofSubtask(subtaskId: string): DispatchRecord[];
}
