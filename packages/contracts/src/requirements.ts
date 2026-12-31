/**
 * 任务要求（管理端改版 AU-00 起，AU-10 / AU-13 接着用）：验收依据是用户的原话，不是协调助手写的节点目标。
 * 每条一个版本；v1 是原话，之后的变更、开工确认单、更正都只追加，不改历史。
 */

/** original：你的原话；kickoff：开工确认单（AU-13）；change：你改要求（AU-10）；correction：「这只是问问」的更正。 */
export type RequirementKind = 'original' | 'kickoff' | 'change' | 'correction';

/** pending：@ 收到、还没判定是不是改要求（AU-10）；active：生效；rejected：判定为追问或被更正撤销。 */
export type RequirementStatus = 'pending' | 'active' | 'rejected';

/**
 * 原话从哪来：message 对话或渠道里的消息（sourceMessageIds）；task_form 建任务时填写（桌面表单、/new）；
 * none 没找到用户原话（例如计划由任务事件触发），这时按任务目标验收并写明。
 */
export type RequirementSource = 'message' | 'task_form' | 'none';

export interface TaskRequirementRecord {
  id: number;
  taskId: string;
  /** 只针对某个子任务的要求（AU-10）；整个任务的为 null。 */
  subtaskId: string | null;
  /** 同一任务内从 1 递增。 */
  version: number;
  kind: RequirementKind;
  status: RequirementStatus;
  source: RequirementSource;
  body: string;
  sourceMessageIds: number[];
  createdAt: string;
}

export interface NewRequirement {
  taskId: string;
  subtaskId?: string | null;
  kind: RequirementKind;
  status?: RequirementStatus;
  source: RequirementSource;
  body: string;
  sourceMessageIds?: number[];
}

export interface RequirementStorePort {
  /** 追加一版（版本号取这个任务的下一个）。 */
  add(input: NewRequirement): TaskRequirementRecord;
  /** 这个子任务当前生效的要求：子任务自己的和整个任务的里版本最新的一条；没有时 undefined。 */
  current(taskId: string, subtaskId?: string | null): TaskRequirementRecord | undefined;
  list(taskId: string): TaskRequirementRecord[];
  /**
   * 原话的来源消息：同一对话里，从上一次为别的任务提计划之后，到这个任务最后一版计划的触发消息为止，用户说的话
   * （含对问题的回答；最多最近几条），按先后排列。primary：直接让协调助手提出这个任务计划的那几句（主要原话），
   * 其余是规划期间的补充。计划不是由用户消息触发的返回空。
   */
  planSourceMessages(taskId: string): { id: number; body: string; createdAt: string; primary: boolean; source: string | null }[];
  /** 你确认或退回这个任务的计划时写的意见（按版本先后）。 */
  planNotes(taskId: string): string[];
}
