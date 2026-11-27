import type { PersistentEvent } from './events.js';
import type { Change } from './storage.js';

/**
 * 助手之间的请示（P4-16，2026-11-27 已定）：专业助手卡在一个判断上时，用 ask_coordinator 原话问协调助手，
 * 协调助手在代批席位里用 answer_request 原话回复。请求和回复都带编号，团队动态按编号把两句话连起来，主对话不出声。
 */
export type AgentRequestStatus = 'open' | 'answered' | 'cancelled';

export interface AgentRequestRecord {
  id: string;
  taskId: string;
  subtaskId: string;
  /** 发出请示的那次 Run。 */
  runId: string;
  fromRole: string;
  /** 请示原话。 */
  body: string;
  status: AgentRequestStatus;
  /** 回复原话；取消时是取消原因。 */
  answer: string | null;
  /** 回复的协调助手 Run；任务叫停时为 null。 */
  answeredByRun: string | null;
  createdAt: string;
  answeredAt: string | null;
}

export interface AgentRequestStorePort {
  create(input: Pick<AgentRequestRecord, 'taskId' | 'subtaskId' | 'runId' | 'fromRole' | 'body'>): Change<AgentRequestRecord>;
  get(id: string): AgentRequestRecord | undefined;
  /** 回复（只回一次，先到者为准）；已回复或已取消返回 undefined。 */
  answer(id: string, answer: string, byRun: string): Change<AgentRequestRecord> | undefined;
  /** 任务结束或叫停：还开着的请示一并取消。 */
  cancelOfTask(taskId: string, reason: string): PersistentEvent[];
  ofSubtask(subtaskId: string): AgentRequestRecord[];
}
