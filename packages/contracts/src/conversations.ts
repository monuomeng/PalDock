import { z } from 'zod';
import type { MessageRecord, TaskSummary } from './records.js';
import type { PlanDetail } from './plans.js';
import type { GitOpRecord } from './git-ops.js';
import type { QuestionRecord } from './questions.js';
import type { CleanupRecord } from './worktree-cleanup.js';
import type { UserActionRecord } from './user-actions.js';
import type { ChannelProvider } from './channels.js';
import type { RuntimeErrorKind } from './runtime-errors.js';

/**
 * 协调助手主会话（P3-07）：每个项目一个或多个，消息持久化；唤醒循环把你的消息和任务事件变成一次次 Run。
 */

export const TASK_KINDS = ['work', 'conversation'] as const;
export const TaskKind = z.enum(TASK_KINDS);
export type TaskKind = z.infer<typeof TaskKind>;

export const WAKE_TRIGGERS = ['user_message', 'task_event'] as const;
export const WakeTrigger = z.enum(WAKE_TRIGGERS);
export type WakeTrigger = z.infer<typeof WakeTrigger>;

export const WAKE_STATUSES = ['pending', 'running', 'done', 'failed', 'dropped'] as const;
export const WakeStatus = z.enum(WAKE_STATUSES);
export type WakeStatus = z.infer<typeof WakeStatus>;

/** 没有自己开一轮的唤醒是怎么处理的（迁移 075）：kept 只记了进度、等下一轮带上；told 已经带给了那一轮；joined 和那一轮的话合在一起处理。 */
export const WAKE_HANDLINGS = ['kept', 'told', 'joined'] as const;
export type WakeHandling = (typeof WAKE_HANDLINGS)[number];

export const NOTICE_KINDS = ['info', 'question'] as const;
export const NoticeKind = z.enum(NOTICE_KINDS);
export type NoticeKind = z.infer<typeof NoticeKind>;

/** 一个主会话：会话 ID 是对外的标识；对话任务和协调助手子任务是 Run 的载体。 */
export interface MainSessionRecord {
  sessionId: string;
  taskId: string;
  subtaskId: string;
  workspaceId: string;
  title: string;
  createdAt: string;
  /** chat：你和协调助手的对话；delegate：项目的代批席位（P4-15），不显示在会话列表里。 */
  lane: 'chat' | 'delegate';
  /** 置顶时间（2026-11-30 会话管理）：置顶的排在项目分组最前。 */
  pinnedAt: string | null;
  /** 归档时间：列表和 /sessions 不列，收到新消息自动取消归档。 */
  archivedAt: string | null;
  /** 名字从哪来：default（「会话 N」）、auto（第一条消息起的）、user（你改过）。只有 default 会自动改名。 */
  titleSource: SessionTitleSource;
}

export const SESSION_TITLE_SOURCES = ['default', 'auto', 'user'] as const;
export type SessionTitleSource = (typeof SESSION_TITLE_SOURCES)[number];
/** 会话名最长 60 字（和新建会话一致）。 */
export const SESSION_TITLE_MAX = 60;

/** 会话列表的一行（P4-10）：左侧按项目分组显示，标出「在等你」和未读。 */
export interface SessionOverview {
  session: MainSessionRecord;
  workspaceName: string;
  /** 这个对话里有正在问你的问题（0.3.8）。 */
  waiting: boolean;
  /** 协调助手正在处理这个会话的一次唤醒（桌宠的「在想」，P4-03）。 */
  thinking: boolean;
  /** 还没看过的通知条数。 */
  unread: number;
  /** 最后一条消息（截断）和时间；没有消息时为 null。 */
  last: { body: string; at: string } | null;
  /** 对话是从哪个外部聊天开始的（你说的第一句来自哪里，对话页左栏的「来自飞书」）；在桌面开始的为 null，旧版本没有。 */
  channel?: ChannelProvider | null;
  /** 这个对话里还在等你答的编号问题（Q 编号和问题前 120 个字；桌宠气泡的问题行用，2026-12-01）。 */
  asks?: { id: number; text: string }[];
}

export interface WakeRecord {
  id: number;
  sessionId: string;
  trigger: WakeTrigger;
  summary: string;
  status: WakeStatus;
  runId: string | null;
  /** 这次唤醒里协调助手调用 MCP 工具的次数（模型请求次数的近似）。 */
  requests: number;
  note: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  /** 触发这次唤醒的那条用户消息（0.3.9；任务事件唤醒为 null）。 */
  messageId: number | null;
  /** 没有自己开一轮时是怎么处理的；照常自己开一轮的为 null。 */
  handling: WakeHandling | null;
  /** 带给了、合到了哪一次唤醒（handling 是 told、joined 时）。 */
  intoWake: number | null;
}

/** 协调助手发给你的通知；编号（Q + id）就是问题编号，外部回复时带上它。 */
export interface NoticeRecord {
  id: number;
  sessionId: string;
  runId: string | null;
  kind: NoticeKind;
  body: string;
  status: 'open' | 'read';
  escalatedAt: string | null;
  /** 问题的答复已交回提问的协调助手（P3-10）。 */
  answeredAt: string | null;
  answerMessageId: number | null;
  /** 专业助手（执行器）问你的问题：执行器侧的请求 ID，答复交回那次执行（2026-11-27）；协调助手的问题为 null。 */
  askNativeId: string | null;
  createdAt: string;
}

export const noticeRef = (id: number) => `Q${id}`;

/** 滚动摘要（每会话带版本号）。 */
export interface SummaryRecord {
  sessionId: string;
  version: number;
  body: string;
  runId: string | null;
  wakesDone: number;
  createdAt: string;
}

export interface ConversationDetail {
  session: MainSessionRecord;
  /** 最近的消息，按时间升序。 */
  messages: MessageRecord[];
  notices: NoticeRecord[];
  /** 最近几次唤醒，新的在前。 */
  wakes: WakeRecord[];
  summary: SummaryRecord | null;
  /** 这个会话里协调助手提出的计划（每一版各一张卡片，按提出时间升序）；对话页在消息流里显示并可直接确认。 */
  plans: PlanDetail[];
  /** 这个会话里提出的提交 / 推送 / 合并卡片（按时间升序）。 */
  gitOps: GitOpRecord[];
  /** 协调助手在这个对话里问你的问题（0.3.8，按时间升序），按钮挂在问题那条消息下面。 */
  questions: QuestionRecord[];
  /** 这个对话里提出的工作树清理卡片（P4-17，按时间升序）；旧版本没有。 */
  cleanups?: CleanupRecord[];
  /** 这个对话里的「需要你做」卡片（E1，按时间升序）；旧版本没有。 */
  userActions?: UserActionRecord[];
  /** 你在这个对话里说的第一句的时间和来源（AU-17 顶上「开始于 … · 来自飞书」）；还没说过话为 null，旧版本没有。 */
  origin?: { at: string; channel: ChannelProvider | null } | null;
  /** 这个对话提出的任务（AU-17 右栏，迁移 048），新的在前；旧版本没有。 */
  tasks?: TaskSummary[];
  /** 正在处理的那次唤醒的回执输入（AU-15）：页面用 domain 的 receiptStatus 按秒算出「处理中」那一行写的一句；没有在处理的为 null，旧版本没有。 */
  receipt?: ReceiptProgress | null;
  /** 这个对话的协调助手现在用的执行器和模型（model 为 null 是执行器默认）；solo 是单人模式。旧版本没有。 */
  coordinator?: { executor: string; model: string | null; solo: boolean };
  /** 消息是哪次运行写的、那次用的执行器和模型（按 runId；model 为 null 是执行器默认）：中途换过执行器时，早先的回复写的是当时的。旧版本没有。 */
  runAgents?: Record<string, { executor: string; model: string | null }>;
}

/**
 * 一次唤醒现在的回执输入（AU-15）：宿主能核实的进度，不含现在时间；状态句由 @paldock/domain 的 receiptStatus 算。
 */
/**
 * 在等什么（4.7 第 2 条）：批准、回答问题、你那边要做的事（需要你做的卡片）、托管的长任务跑完。
 * label 是给人看的一句（卡片标题、长任务名）；只说是什么，不贴命令原文。
 */
export interface ReceiptWaitingFor {
  kind: 'approval' | 'question' | 'user_action' | 'job';
  label: string | null;
  sinceMs: number;
}

export interface ReceiptProgress {
  /** 收到这句话的时间（毫秒）。 */
  receivedMs: number;
  /** pending 排队、running 在处理、done 已回复、failed / dropped 没做成。 */
  wake: WakeStatus;
  /** 和你后面说的几句合在一轮里处理：进度是那一轮的。旧版本没有。 */
  joined?: true;
  /** 前面还有几件（真的会先跑的）。 */
  ahead: number;
  /** 执行器开这一轮的时间（离开启动）；还没开为 null。 */
  startedMs: number | null;
  /** 还没开时卡在哪一步：同时在跑的助手满了、被上次没退干净的执行器挡着（P6-03；locked_talk 为说不清，再发一句就接着做）、执行器在启动。 */
  waiting: 'busy' | 'locked' | 'locked_talk' | 'starting' | null;
  /** 最近一条宿主事件（类别，不含命令原文）。 */
  last: { atMs: number; kind: 'reply' | 'command' | 'file' | 'approval' | 'tool' | 'reasoning' | 'read' | 'other' } | null;
  /** 正在跑的一条命令（执行器报了开始、还没报结束，4.7 第 2 条）：开始的时间、最近一次有输出的时间；没有为 null，旧版本没有。 */
  command?: { sinceMs: number; outputMs: number | null } | null;
  /** 给模型服务的请求没成、执行器在自己重试（P6-14）：从什么时候起、最近说的下一次重试在什么时候；又有回应了为 null，旧版本没有。 */
  retry?: { sinceMs: number; nextMs: number; kind: RuntimeErrorKind } | null;
  /** 在等人（批准、回答问题）：等的是什么、从什么时候起；这时不算卡住。没有为 null，旧版本没有。 */
  waitingFor?: ReceiptWaitingFor | null;
  /** 没做成时的原因。 */
  failure: string | null;
  /** 在处理时，同一对话里排在后面等着的：你的消息几条、任务动态几条（research-task-analysis.md 2.4.1）。 */
  behind?: { user: number; other: number };
}
