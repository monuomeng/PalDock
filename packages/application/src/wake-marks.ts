import type { PersistentEvent, StorePort, WakeRecord } from '@paldock/contracts';
import { HANDOVER_WAKE_MARK } from '@paldock/domain';
import { ASK_WAKE_MARK } from './approval-conversation.js';

/** 进度唤醒（P4-19）的标记：这一轮的回复不发给你。 */
export const PROGRESS_WAKE_MARK = '【进度：这一轮的回复不会发给用户】';

/**
 * 受频率限制的任务事件唤醒（对话会话里）：等频率间隔时让排在后面的你的消息先跑，今天满了就跳过。
 * 审批唤醒、进度唤醒、你点的「交给助手看看」（P5 第三片）不受限。回执算「排在第几个」时，这类不算在你的消息前面（AU-15）。
 */
export const gatedEventWake = (wake: Pick<WakeRecord, 'trigger' | 'summary'>) =>
  wake.trigger === 'task_event' && !wake.summary.startsWith(ASK_WAKE_MARK) && !wake.summary.startsWith(PROGRESS_WAKE_MARK) && !wake.summary.startsWith(HANDOVER_WAKE_MARK);

/**
 * 只记进度、不单开一轮协调助手的唤醒（评估开关后，监督线程 2026-12-10）：交给你处理那次、@ 成员那次。
 * 记成 dropped、handling 是 kept，协调助手下次真的开轮时放在开头带给它（那一轮跑成了才改成 told；没跑成的下一轮再带）。
 * 说明后面可以接「；原因」：任务事件的那一轮自己没跑成、或今天满了没开（host_progress 开着时），也留给下一轮。
 */
export const CARRIED_NOTE = '只记进度：下次协调助手开轮时带上';

export const carryWake = (store: Pick<StorePort, 'coordinator'>, wakeId: number): PersistentEvent[] => store.coordinator.setWake(wakeId, 'dropped', { note: CARRIED_NOTE, handling: 'kept' }).events;

/** 本来要开轮、没开成或没跑成的任务事件，留给下一轮带上（host_progress）：说明里写为什么。 */
export const carriedBecause = (why: string): string => `${CARRIED_NOTE}；${why}`;
