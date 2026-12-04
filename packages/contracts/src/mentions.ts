import type { Change } from './storage.js';

/** 群里 @ 成员的投递状态（AU-09）：对外只用三态（已送达 / 送达未知 / 未送达），排队、发送中是还没投出去。 */
export const MENTION_STATUSES = ['queued', 'sending', 'delivered', 'unknown', 'undelivered'] as const;
export type MentionStatus = (typeof MENTION_STATUSES)[number];
/** 三态下面的说明行：已交给执行器（还没读到）、已读到、这次 Run 处理了。 */
export type MentionStage = 'handed' | 'read' | 'handled';
export type MentionVia = 'steer' | 'append' | 'turn_start' | 'interrupt';
/** 追问还是改要求（AU-10）。 */
export type MentionJudgement = 'pending' | 'question' | 'change';
export type MentionJudgedBy = 'assistant' | 'host' | 'user';

export interface MentionRecord {
  id: string;
  taskId: string;
  subtaskId: string;
  memberId: string;
  body: string;
  messageId: number | null;
  quotedMessageId: number | null;
  status: MentionStatus;
  stage: MentionStage | null;
  via: MentionVia | null;
  targetRunId: string | null;
  adoptedRunId: string | null;
  resendOf: string | null;
  judgement: MentionJudgement | null;
  judgedBy: MentionJudgedBy | null;
  judgedAt: string | null;
  reason: string | null;
  /** 成员对这条 @ 的答复记进任务群的那条消息（迁移 064）；还没答复为 null。 */
  replyMessageId: number | null;
  createdAt: string;
  sentAt: string | null;
  updatedAt: string;
}

export interface NewMention {
  id: string;
  taskId: string;
  subtaskId: string;
  memberId: string;
  body: string;
  messageId: number | null;
  quotedMessageId: number | null;
  resendOf?: string | null;
}

/** 投递记录走到下一步时改的字段（只改给了的）。 */
export interface MentionUpdate {
  status?: MentionStatus;
  stage?: MentionStage | null;
  via?: MentionVia | null;
  targetRunId?: string | null;
  adoptedRunId?: string | null;
  reason?: string | null;
  replyMessageId?: number | null;
}

export interface MentionStorePort {
  /** 同一个 id 已有时返回 undefined（幂等键重复提交）。 */
  add(input: NewMention): Change<MentionRecord> | undefined;
  get(id: string): MentionRecord | undefined;
  ofTask(taskId: string): MentionRecord[];
  /** 还没投出去的（排队、发送中），按时间。 */
  open(): MentionRecord[];
  /** 发给这次 Run 的。 */
  ofRun(runId: string): MentionRecord[];
  /** 发送前先落盘：状态改成发送中，记下目标 Run 和投递方式；只在还排着时生效，返回 undefined 表示已经不在排队了。 */
  markSending(id: string, targetRunId: string, via: MentionVia): Change<MentionRecord> | undefined;
  update(id: string, change: MentionUpdate): Change<MentionRecord> | undefined;
  /** 记追问还是改要求（AU-10）：pending 和 null（不用判定了）不记判定人和时间；by 为 null 时只能是这两种。 */
  judge(id: string, judgement: MentionJudgement | null, by: MentionJudgedBy | null): Change<MentionRecord> | undefined;
  /** 这一步还在等判定的 @（AU-10，下游开工、判通过前看），按加入顺序。 */
  judging(subtaskId: string): MentionRecord[];
  /** 同一任务里各步还在等判定的 @，按加入顺序（任务详情一次查完再按步分组）。 */
  judgingOfTask(taskId: string): MentionRecord[];
}
