import type { Change } from './storage.js';
/**
 * 任务群的成员（AU-04）：每个任务里谁在干活。成员有稳定 ID，派工、Run、团队动态的发言都挂它；改名只改显示名，@ 认 ID。
 * 成员怎么分（2026-12-02 监督线程定，见 decisions.md）：成员是任务里的一个角色位，默认每个角色一个，负责这个角色的所有步骤；
 * 同一角色只有两步可能同时进行（互不为上下游）时才分成两个，出现第二个时显示名加 A / B。步骤归谁定下就存库不再重算。
 * 审阅助手、协调助手每个任务各一个；代批席位的回合挂在协调助手上；单子任务的任务按只有一步算。
 */

/** 成员怎么跑：这轮只有本地执行器；以后接外部会话（自己来领任务）、API 助手时加。 */
export type MemberRunMode = 'local';

export interface TaskMemberRecord {
  id: string;
  taskId: string;
  role: string;
  /** 同一任务里同角色的第几个（从 1 起），显示名的 A / B 按它排。 */
  seq: number;
  /** 你改过的显示名；没改过为 null（按角色名和序号生成）。 */
  customName: string | null;
  runMode: MemberRunMode;
  createdAt: string;
}

/** 一步归哪个成员；键是计划节点键，单子任务是子任务 ID。 */
export interface MemberStep {
  nodeKey: string;
  memberId: string;
}

export interface MemberStorePort {
  /** 给这个角色新开一个成员（序号接着排）。 */
  create(taskId: string, role: string): TaskMemberRecord;
  /** 这个角色的第一个成员，没有就建（审阅、协调助手这类每个任务一个的）。 */
  ensureRole(taskId: string, role: string): TaskMemberRecord;
  get(memberId: string): TaskMemberRecord | undefined;
  ofTask(taskId: string): TaskMemberRecord[];
  /** 记下一步归谁；已经定下的不改。 */
  assign(taskId: string, nodeKey: string, memberId: string): void;
  steps(taskId: string): MemberStep[];
  /** 改显示名；null 恢复成按角色生成。 */
  rename(memberId: string, name: string | null): Change<TaskMemberRecord> | undefined;
}

/**
 * 成员现在的状态（不调模型，从团队动态和子任务状态推出来）：在做、等谁、排队、完成、被拦、停了、没事做；
 * claimable（等待领取）给以后自己来领任务的外部成员预留，这轮不会出现。
 */
export type MemberStatus = 'working' | 'waiting' | 'queued' | 'done' | 'blocked' | 'stopped' | 'idle' | 'claimable';

export interface TaskMemberView {
  /** 推断出来的旧任务成员没有记录，ID 形如 inferred:角色:序号，不能 @、不能改名。 */
  id: string;
  role: string;
  name: string;
  /** 本任务职责：正在做或下一步要做的那一步的标题；审阅、协调助手按角色写。 */
  duty: string;
  /** 它负责的全部步骤（节点键，按计划顺序）；审阅、协调助手为空。 */
  steps: string[];
  runMode: MemberRunMode;
  status: MemberStatus;
  /** 状态的一句话（等谁、做什么、为什么被拦）。 */
  statusText: string;
  /** 改版前的任务没有成员记录，按派工记录和 Run 推出来的。 */
  inferred: boolean;
}
