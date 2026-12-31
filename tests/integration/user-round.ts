import type { ChannelProvider } from '@paldock/contracts';
import type { Store } from '@paldock/storage-sqlite';

let said = 0;

/**
 * 把一次 Run 记成「谁说的一句话开的那一轮」：缺省是他本人在桌面上说的。source 是外部客户端的名字，channel 是从哪个渠道来的。
 * 同一次 Run 再调一次，就是又有一条消息并进这一轮。自动确认只认他本人说的话开的那一轮提的计划。
 */
export function userRound(store: Store, runId: string, { source = null, channel = null }: { source?: string | null; channel?: ChannelProvider | null } = {}): void {
  const sessionId = store.runs.getRun(runId)!.sessionId!;
  const wake = store.coordinator.addWake({ sessionId, trigger: 'user_message', dedupeKey: `user-round:${++said}:${runId}`, summary: '改一下' })!.record;
  store.coordinator.setWakeMessage(wake.id, store.messages.append(sessionId, 'user', '改一下', null, channel, source).record.id);
  store.coordinator.setWake(wake.id, 'done', { runId });
}
