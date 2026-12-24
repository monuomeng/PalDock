import { HELD_TARGET, type ChannelActionRecord, type HeldMessage, type StorePort } from '@paldock/contracts';
import type { InboundContext } from './inbound-processor.js';

/**
 * 恢复数据以前发的话，平台又投来一次（P6-02，设计稿 restore-design.md 12.9）：挡重复的编号也回到了备份那时，
 * 认不出当时做过没有。不照做，留成一个没点的按钮，手机的卡片和「待我处理」里都能点。
 */

/** 对过钟的也只准到一两秒。 */
const MARGIN_MS = 2_000;
/** 说不清什么时候发的：恢复以后这么久才当成新话。 */
const UNSURE_MS = 24 * 60 * 60 * 1000;
/** 拦下的话留多久等他点。 */
export const HELD_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function saidBeforeRestore(store: Pick<StorePort, 'restores'>, said: Pick<InboundContext, 'sentAt' | 'platformAt'>, now: Date): boolean {
  const restored = store.restores.lastAt();
  if (restored === null) return false;
  const since = (at: string) => Date.parse(at) - Date.parse(restored);
  return said.sentAt ? since(said.sentAt) <= MARGIN_MS : since(said.platformAt ?? now.toISOString()) <= UNSURE_MS;
}

/** 按钮里存的：原话，和他什么时候发的（说不准的为 null）。 */
interface HeldText {
  text: string;
  sentAt: string | null;
}
export const heldPayload = (held: HeldText): string => JSON.stringify(held);
export const heldOf = (action: ChannelActionRecord): HeldText | undefined => (action.targetId.startsWith(HELD_TARGET) ? (JSON.parse(action.payload!) as HeldText) : undefined);

/** 还等他点的，先来的在前。 */
export const heldMessages = (store: Pick<StorePort, 'channels'>): HeldMessage[] =>
  store.channels.pendingActions(HELD_TARGET).flatMap((action) => {
    const conversation = store.channels.getConversation(action.conversationId);
    const { text, sentAt } = heldOf(action)!;
    return conversation ? [{ token: action.token, provider: conversation.provider, text, at: sentAt ?? action.createdAt }] : [];
  });
