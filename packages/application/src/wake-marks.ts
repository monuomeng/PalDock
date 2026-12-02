import type { WakeRecord } from '@paldock/contracts';
import { ASK_WAKE_MARK } from './approval-conversation.js';

/** 进度唤醒（P4-19）的标记：这一轮的回复不发给你。 */
export const PROGRESS_WAKE_MARK = '【进度：这一轮的回复不会发给用户】';

/**
 * 受频率限制的任务事件唤醒（对话会话里）：等频率间隔时让排在后面的你的消息先跑，今天满了就跳过。
 * 审批唤醒、进度唤醒不受限。回执算「排在第几个」时，这类不算在你的消息前面（AU-15）。
 */
export const gatedEventWake = (wake: Pick<WakeRecord, 'trigger' | 'summary'>) =>
  wake.trigger === 'task_event' && !wake.summary.startsWith(ASK_WAKE_MARK) && !wake.summary.startsWith(PROGRESS_WAKE_MARK);
