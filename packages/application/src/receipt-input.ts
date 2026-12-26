import type { ReceiptProgress, StorePort, WakeRecord } from '@paldock/contracts';
import { headline, lateNote, redact } from '@paldock/domain';
import type { RunSupervisor } from './run-supervisor.js';
import { gatedEventWake } from './wake-marks.js';

/**
 * 一次唤醒的回执输入（AU-15）：飞书 / Telegram 回执卡片（channels/receipts.ts）和桌面对话页「处理中」那一行共用，
 * 状态句由 domain 的 receiptStatus 按现在的时间算。
 */

/** 回执要看的执行器进度：排队、启动、在跑和最近一条宿主事件。 */
export type ReceiptSupervisor = Pick<RunSupervisor, 'progress'>;

/** 一次唤醒现在的回执输入（不含现在时间）：桌面对话页也用它，自己按秒算「已用多久」。 */
export function receiptInput(store: StorePort, supervisor: ReceiptSupervisor, wake: WakeRecord): ReceiptProgress {
  // 没做成的原因会发到飞书 / Telegram：只要第一句（细节可能带路径、报错原文，在桌面看），再过一遍脱敏
  const failure = wake.status === 'failed' && wake.note ? redact(headline(wake.note)) : null;
  const base: ReceiptProgress = { receivedMs: Date.parse(wake.createdAt), wake: wake.status, ahead: 0, startedMs: null, waiting: null, last: null, failure };
  // 合到后面那句的一轮里的（lean_rounds）：不是在排队，进度就是那一轮的
  const into = wake.status === 'pending' && wake.handling === 'joined' ? store.coordinator.getWake(wake.intoWake!) : undefined;
  if (into?.status === 'running') return { ...receiptInput(store, supervisor, into), receivedMs: base.receivedMs, joined: true };
  if (wake.status === 'pending') return { ...base, ahead: wakesAhead(store, wake) };
  if (wake.status !== 'running') return base;
  const subtaskId = store.coordinator.getMainSession(wake.sessionId)?.subtaskId;
  const progress = subtaskId ? supervisor.progress(subtaskId) : undefined;
  if (progress?.state !== 'running') return { ...base, waiting: progress?.state === 'queued' ? progress.locked || 'busy' : 'starting' };
  return { ...base, startedMs: progress.startedMs, last: progress.last, command: progress.command ?? null, retry: progress.retry ?? null, waitingFor: progress.waitingFor ?? null, behind: wakesBehind(store, wake.sessionId) };
}

/** 触发这次唤醒的那句话晚到了多久（发的时刻记在消息上，收到的时刻是唤醒的）；没晚的是空的。 */
export function lateWake(store: StorePort, wake: WakeRecord): string {
  const said = wake.messageId === null ? undefined : store.messages.get(wake.messageId);
  return said?.channel ? lateNote(new Date(said.createdAt), new Date(wake.createdAt)) : '';
}

/** 在处理时排在后面的：你的消息、任务动态各几条。 */
function wakesBehind(store: StorePort, sessionId: string): { user: number; other: number } {
  // 合在正在跑的那一轮里的不算排在后面
  const pending = store.coordinator.pendingWakes(sessionId).filter((w) => w.handling !== 'joined');
  const user = pending.filter((w) => w.trigger === 'user_message').length;
  return { user, other: pending.length - user };
}

/** 真的会排在它前面的：正在跑的那次，加编号更小、调度时不会被它越过的待处理唤醒（受频率限制的任务事件会让你的消息先跑）。 */
function wakesAhead(store: StorePort, wake: WakeRecord): number {
  const running = store.coordinator.runningWake(wake.sessionId) ? 1 : 0;
  const pending = store.coordinator.pendingWakesBefore(wake).filter((w) => w.handling !== 'joined' && (wake.trigger !== 'user_message' || !gatedEventWake(w)));
  return running + pending.length;
}

