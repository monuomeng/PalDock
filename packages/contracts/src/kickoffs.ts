import type { Change } from './storage.js';

/**
 * 开工会（管理端改版 AU-13，派发前澄清）：你确认计划之后、节点开工之前，每个有节点的角色在只读的一轮里看计划和你的原话，
 * 交一组问题或「没有疑问」；协调助手逐条作答，要你拿主意的合成一张编号问题一次问完；你答完（或没有要问你的）才派工。
 * 你的回答和原话一起成为要求的新一版（kind kickoff），审阅和测试按它判；协调助手写的「开工说明」原样发给成员，只作参考，不进版本。
 */

/** asking 成员在问；answering 等协调助手作答；waiting_user 等你答；started 已开工；stopped 任务叫停，一并停掉。 */
export const KICKOFF_STATUSES = ['asking', 'answering', 'waiting_user', 'started', 'stopped'] as const;
export type KickoffStatus = (typeof KICKOFF_STATUSES)[number];
export const OPEN_KICKOFF: readonly KickoffStatus[] = ['asking', 'answering', 'waiting_user'];

/**
 * 成员这一轮：pending 还没起；running 在问；asked 交了问题；clear 交了「没有疑问」；silent 没交就结束了（按没有疑问处理）；
 * failed / stopped / timeout 失败、被叫停、10 分钟没交（不卡住开工，开工会卡上写明原因）。
 */
export const KICKOFF_MEMBER_STATUSES = ['pending', 'running', 'asked', 'clear', 'silent', 'failed', 'stopped', 'timeout'] as const;
export type KickoffMemberStatus = (typeof KICKOFF_MEMBER_STATUSES)[number];
/** 这一轮已经结束（不管交没交）。 */
export const KICKOFF_MEMBER_DONE: readonly KickoffMemberStatus[] = ['asked', 'clear', 'silent', 'failed', 'stopped', 'timeout'];

export interface KickoffRecord {
  id: string;
  taskId: string;
  planId: string;
  status: KickoffStatus;
  /** 先挂起不派的子任务（这版计划新加或改了的节点）。 */
  held: string[];
  /** 协调助手写的「开工说明」（做什么、怎么做、结果、验收）；没有疑问直接开工时为 null。 */
  brief: string | null;
  /** 合起来问你的那张编号问题（通知 ID）。 */
  noticeId: number | null;
  /** 开工时写给你看的一句（谁没问上、协调助手没作答之类）。 */
  note: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface KickoffMemberRecord {
  kickoffId: string;
  role: string;
  /** 这一轮挂在哪个节点上跑（这个角色的第一个节点，只读）。 */
  subtaskId: string;
  runId: string | null;
  status: KickoffMemberStatus;
  /** failed / stopped / timeout 的原因。 */
  reason: string | null;
  updatedAt: string;
}

export interface KickoffQuestionRecord {
  id: number;
  kickoffId: string;
  role: string;
  body: string;
  answer: string | null;
  answeredBy: 'coordinator' | 'user' | null;
  /** 协调助手标了「问用户」。 */
  askUser: boolean;
  /** 协调助手标了「以后也适用」：这轮只记标记，记忆功能做好后才能存。 */
  later: boolean;
  createdAt: string;
}

/** 任务页「开工会」卡的数据。 */
export interface KickoffView {
  kickoff: KickoffRecord;
  members: (KickoffMemberRecord & { name: string })[];
  questions: (KickoffQuestionRecord & { name: string })[];
}

export interface KickoffStorePort {
  /** 开一次开工会：每个成员一行（pending）。 */
  create(input: { taskId: string; planId: string; held: readonly string[]; members: readonly { role: string; subtaskId: string }[] }): Change<KickoffRecord>;
  get(id: string): KickoffRecord | undefined;
  /** 这个任务最近一次开工会。 */
  latestOfTask(taskId: string): KickoffRecord | undefined;
  /** 还开着的（重启时接着走）。 */
  open(): KickoffRecord[];
  /** 把这个子任务挂起的、还开着的开工会（派单前查）。 */
  holding(taskId: string, subtaskId: string): KickoffRecord | undefined;
  /** 挂起过这个子任务的最近一次开工会（不管开着没有；开工时取回答和开工说明）。 */
  heldBy(taskId: string, subtaskId: string): KickoffRecord | undefined;
  members(kickoffId: string): KickoffMemberRecord[];
  memberOfRun(runId: string): KickoffMemberRecord | undefined;
  /** 改成员这一轮的状态（起了 Run 时带 runId）；事件挂在开工会上。 */
  setMember(kickoffId: string, role: string, status: KickoffMemberStatus, extra?: { runId?: string; reason?: string | null }): Change<KickoffMemberRecord>;
  addQuestions(kickoffId: string, role: string, bodies: readonly string[]): KickoffQuestionRecord[];
  questions(kickoffId: string): KickoffQuestionRecord[];
  /** 记一条回答（协调助手答的、或标了问用户 / 以后也适用；你答的）。 */
  answer(questionId: number, patch: { answer: string | null; answeredBy: 'coordinator' | 'user' | null; askUser: boolean; later: boolean }): void;
  /** 改开工会状态（带版本，先到者为准）；同时可写开工说明、问你的那张问题、给你看的一句。只能写上，不给的不改（写上了就不再清掉）。 */
  setStatus(id: string, expectedVersion: number, status: KickoffStatus, patch?: { brief?: string; noticeId?: number; note?: string }): Change<KickoffRecord>;
}
