import type { Change } from './storage.js';

/**
 * 「需要你做」卡片（research-task-analysis.md 三、E1）：只有你能做的事（在你那边跑查询或命令、提供文件或数据、登录某个系统）。
 * 来源 coordinator：协调助手在对话里用 request_user_action 发的；node：计划节点的成员在 submit_result 里交的 needsUser。
 * status：open 等你、answered 你发回来了、declined 你不做了、void 作废（等的那一方已经不在了，例如任务叫停）。
 * 不加编号：同一对话里只有一张等你的卡片时，你的下一句话就是回复；卡片上的「我发回来了」直接绑定那张。
 */
export const USER_ACTION_STATUSES = ['open', 'answered', 'declined', 'void'] as const;
export type UserActionStatus = (typeof USER_ACTION_STATUSES)[number];
export const USER_ACTION_SOURCES = ['coordinator', 'node'] as const;
export type UserActionSource = (typeof USER_ACTION_SOURCES)[number];

/** 卡片上直接摆出来的内容上限：超过就另存到任务的输出目录，卡上写文件名和大小。 */
export const USER_ACTION_INLINE_LINES = 400;
export const USER_ACTION_INLINE_BYTES = 64 * 1024;

/** 卡片等了这么久还没回：再提醒一次，只一次（不自动失败）。 */
export const USER_ACTION_REMIND_MS = 24 * 60 * 60 * 1000;

export interface UserActionRecord {
  id: string;
  workspaceId: string;
  /** 卡片属于哪个任务：协调助手发的是对话那个任务，节点交的是那个工作任务。 */
  taskId: string;
  /** 卡片出在哪个对话里（任务的发起对话）。 */
  sessionId: string;
  /** 发卡片的那次运行。 */
  runId: string;
  /** 节点交的：哪个子任务在等；协调助手发的为 null。 */
  subtaskId: string | null;
  source: UserActionSource;
  title: string;
  steps: string[];
  /** 完整的查询或命令；另存成文件时为 null，见 contentPath。 */
  content: string | null;
  /** 太长另存的文件（任务的输出目录里）；没另存为 null。 */
  contentPath: string | null;
  contentBytes: number;
  /** 做完把什么发回来。 */
  sendBack: string;
  status: UserActionStatus;
  /** 你发回来的话（或不做的原因）；还没回为 null。 */
  reply: string | null;
  /** 回复是对话里的哪条消息；在卡片上「不做了」的为 null。 */
  replyMessageId: number | null;
  version: number;
  createdAt: string;
  closedAt: string | null;
}

export type NewUserAction = Pick<UserActionRecord, 'workspaceId' | 'taskId' | 'sessionId' | 'runId' | 'subtaskId' | 'source' | 'title' | 'steps' | 'content' | 'contentPath' | 'contentBytes' | 'sendBack'>;

export interface UserActionStorePort {
  create(input: NewUserAction): Change<UserActionRecord>;
  get(id: string): UserActionRecord | undefined;
  /** 这个对话里还在等你的卡片，按时间。 */
  openOfSession(sessionId: string): UserActionRecord[];
  /** 这个节点在等你的卡片（节点交的 needsUser），按时间。 */
  openOfSubtask(subtaskId: string): UserActionRecord[];
  /** 所有还在等你的卡片，按时间（不多：一个对话最多几张）。 */
  allOpen(): UserActionRecord[];
  /** 这个对话里的卡片（最近的 limit 张），按时间。 */
  ofSession(sessionId: string, limit: number): UserActionRecord[];
  /** 结束一张卡片（带版本，先到者为准）。 */
  close(id: string, expectedVersion: number, status: Exclude<UserActionStatus, 'open'>, reply: string | null, replyMessageId: number | null): Change<UserActionRecord>;
}
