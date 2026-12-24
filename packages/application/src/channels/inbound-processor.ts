import type {
  Card,
  ChannelAccountRecord,
  ConversationRecord,
  InboundEnvelope,
  InboundRejection,
  PersistentEvent,
  StorePort,
} from '@paldock/contracts';
import type { P2Limits } from '@paldock/domain';
import { onlyStops } from '../stop-service.js';
import { pairingCard, waitingCard } from './cards.js';
import type { InboundOutcome, TimedEnvelope } from './channel-hub.js';

/** 处理一条消息需要的上下文：已识别的渠道账号与会话。 */
export interface InboundContext {
  /** 平台事件 ID：由它派生的操作（例如接续建任务）用它做幂等键，重放不重复执行。 */
  eventId: string;
  account: ChannelAccountRecord;
  conversation: ConversationRecord;
  /** 他是什么时候发的（按电脑的钟）；按钮的点击、没对过钟的没有。 */
  sentAt?: string;
  /** 没和平台对过钟：说不清他是什么时候发的。 */
  unsure?: boolean;
  /** 没对过钟时平台自己写的发送时刻：两边差多少不知道，只能粗看。 */
  platformAt?: string;
  /** 这条消息的平台编号（Telegram）。 */
  messageId?: string;
  /** 这句是叫停：排在它前面、作废了的有几条。 */
  dropped?: number;
}

/** 已绑定账号的消息交给它：确定性命令、建任务、卡片动作（RemoteCommands）。 */
export interface InboundHandler {
  /** replyTo：引用回复时被引用消息的平台 ID。 */
  text(ctx: InboundContext, text: string, replyTo?: string): Promise<InboundOutcome>;
  action(ctx: InboundContext, token: string): Promise<InboundOutcome>;
}

export interface InboundProcessorDeps {
  store: StorePort;
  handler: InboundHandler;
  publish(events: PersistentEvent[]): void;
  /** 回复卡片：写 outbox 并唤醒投递。 */
  reply(conversation: ConversationRecord, card: Card): void;
  now: () => Date;
  limits: P2Limits;
}

/**
 * 入站管线的身份与准入（02「入站管线」第 4–7 步）：
 * 账号与会话 → 限速 → 绑定状态（未绑定的单聊只回配对码）→ 群白名单与 @ → 交给命令处理。整句叫停的不受限速。
 * 每一步拒绝都写审计事件，不往下走；外部文本在这里之后仍是不可信内容。
 */
export class InboundProcessor {
  /** 每个渠道账号最近一分钟内的消息时间戳（内存即可：重启后清零不影响安全）。 */
  private readonly recent = new Map<string, number[]>();

  constructor(private readonly deps: InboundProcessorDeps) {}

  /** 这个会话攒得太多，这一条不收。 */
  overflow(envelope: InboundEnvelope): void {
    this.reject(this.identify(envelope).conversation, 'rate_limited');
  }

  private get limits(): P2Limits {
    return this.deps.limits;
  }

  private identify({ address, sender }: InboundEnvelope): { account: ChannelAccountRecord; conversation: ConversationRecord } {
    const { channels } = this.deps.store;
    const account = channels.upsertAccount(address, sender.externalId, sender.displayName);
    return { account, conversation: channels.upsertConversation(address, account.id, address.kind === 'dm' ? sender.displayName : '') };
  }

  /** 整句就是叫停，说的人是绑定的（群里还要 @ 了、群在用）：不排队。 */
  urgent(envelope: InboundEnvelope): boolean {
    const { address, body } = envelope;
    if (body.kind !== 'text' || !onlyStops(body.text.trim())) return false;
    const { account, conversation } = this.identify(envelope);
    return account.status === 'active' && (address.kind === 'dm' || (conversation.groupAllowed && body.mentionsBot));
  }

  /** 绑定的人一分钟里发多了的不丢：返回还要等多久，等到了再来。 */
  async process(envelope: TimedEnvelope): Promise<InboundOutcome | { waitMs: number }> {
    const { address, body } = envelope;
    const { account, conversation } = this.identify(envelope);
    const reject = (reason: InboundRejection) => this.reject(conversation, reason);

    const waitMs = this.waitFor(account.id);
    if (waitMs > 0 && (account.status === 'revoked' || account.status === 'unbound')) return reject('rate_limited');
    if (account.status === 'revoked') return this.refuse(account, conversation);
    if (account.status === 'unbound') return address.kind === 'dm' ? this.offerPairing(account, conversation) : reject('unbound');
    if (address.kind === 'group') {
      if (!conversation.groupAllowed) return reject('group_not_allowed');
      if (body.kind === 'text' && !body.mentionsBot) return reject('not_mentioned');
    }
    if (waitMs > 0 && !this.urgent(envelope)) return { waitMs };
    const { eventId, sentAt, unsure, platformAt, messageId, dropped } = envelope;
    const ctx: InboundContext = { eventId, account, conversation, ...(sentAt ? { sentAt } : {}), ...(unsure ? { unsure } : {}), ...(platformAt ? { platformAt } : {}), ...(messageId ? { messageId } : {}), ...(dropped ? { dropped } : {}) };
    return body.kind === 'action' ? this.deps.handler.action(ctx, body.token) : this.deps.handler.text(ctx, body.text, body.replyTo);
  }

  private reject(conversation: ConversationRecord, reason: InboundRejection): InboundOutcome {
    this.deps.publish([this.deps.store.channels.audit(conversation.id, conversation.provider, reason)]);
    return 'rejected';
  }

  /** 停用的账号。数据换过、在等他确认的，单聊里回一次（群里别人也看得到，不说）。 */
  private refuse(account: ChannelAccountRecord, conversation: ConversationRecord): InboundOutcome {
    const { restores } = this.deps.store;
    if (!restores.waitingAccounts().some((a) => a.id === account.id)) return this.reject(conversation, 'revoked');
    if (conversation.kind === 'dm' && restores.tellWaiting(account.id)) this.deps.reply(conversation, waitingCard());
    return this.reject(conversation, 'unconfirmed');
  }

  /** 未绑定的单聊：只回配对码（已有未过期的就沿用），由用户在桌面确认；消息本身不处理。 */
  private offerPairing(account: ChannelAccountRecord, conversation: ConversationRecord): InboundOutcome {
    const opened = this.deps.store.channels.openPairing(account, conversation.id, this.limits.pairingTtlMs, this.limits.maxPendingPairings);
    if (!opened) return this.reject(conversation, 'pairing_limit');
    this.deps.publish(opened.events);
    this.deps.reply(conversation, pairingCard(opened.code));
    return this.reject(conversation, 'unbound');
  }

  /** 这一分钟还有名额就占一个，返回 0；没有就返回最早那个名额还有多久空出来。 */
  private waitFor(accountId: string): number {
    const now = this.deps.now().getTime();
    const window = (this.recent.get(accountId) ?? []).filter((t) => t <= now && now - t < 60_000);
    const full = window.length >= this.limits.inboundPerMinute;
    if (!full) window.push(now);
    this.recent.set(accountId, window);
    return full ? 60_001 - (now - window[0]!) : 0;
  }
}
