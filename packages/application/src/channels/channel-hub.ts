import {
  CHANNEL_PROVIDERS,
  ChannelDeliveryError,
  InboundEnvelope,
  type Card,
  type ChannelAdapter,
  type ChannelAddress,
  type ChannelProvider,
  type ChannelSink,
  type ChannelState,
  type ChannelStatus,
  type EphemeralEvent,
  type OutboxItem,
  type StorePort,
} from '@paldock/contracts';
import { LATE_MS, momentText, type P2Limits } from '@paldock/domain';
import { errorText } from '../util.js';

export type InboundOutcome = 'done' | 'rejected';

/** 换算过的入站事件：sentAt 是电脑的钟；没和平台对过钟的（unsure）发送时刻不可信，不带，只给平台自己写的那个（platformAt）。叫停的那句带上它作废了几条排着的（dropped）。 */
export type TimedEnvelope = InboundEnvelope & { unsure?: boolean; platformAt?: string; dropped?: number };

/** 对过一次钟管多久；问平台时间最多等多久（排在后面的话都等着它）。 */
const CLOCK_FRESH_MS = 60_000;
const CLOCK_WAIT_MS = 3_000;

export interface ChannelHubDeps {
  store: StorePort;
  publishEphemeral(event: EphemeralEvent): void;
  log(message: string): void;
  /** 处理一条已落库的入站事件（身份、准入、路由、命令），见 InboundProcessor。 */
  process(envelope: TimedEnvelope): Promise<InboundOutcome | { waitMs: number }>;
  /** 整句就是叫停、说的人也有资格：不排队，排在它前面的作废。 */
  urgent(envelope: InboundEnvelope): boolean;
  /** 这个会话攒得太多，这一条不收（记审计）。 */
  overflow(envelope: InboundEnvelope): void;
  /** 这张还没发过的卡片还要不要发（排着的时候可能已经在别处处理掉了）。 */
  wanted(item: OutboxItem): boolean;
  /** 一直没发出去、不再试了。 */
  gaveUp(item: OutboxItem): unknown;
  now: () => Date;
  limits: P2Limits;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** inbox 的队列名与会话键；会话键决定串行处理的粒度。 */
export const inboxQueue = (provider: ChannelProvider, account: string) => `${provider}:${account}`;
export const conversationKey = (a: ChannelAddress) => [a.provider, a.account, a.tenant, a.chatId, a.threadKey].join('|');

/**
 * 渠道公共管线的运转部分：适配器的启停与连接状态、入站「先落库再处理」、出站按到期时间逐条投递。
 * 不认识任何具体平台；身份与命令交给 deps.process。
 */
export class ChannelHub {
  private readonly adapters = new Map<ChannelProvider, ChannelAdapter>();
  private readonly statuses = new Map<ChannelProvider, ChannelStatus>();
  private draining: Promise<void> | undefined;
  private dispatching: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private kickQueued = false;
  /** 正在跑的时候又有了新的工作：跑完再看一遍。 */
  private readonly again = new Set<'draining' | 'dispatching'>();
  /** 连不上的渠道：整队停着，到 until 拿最早的一条去试；连着几次没成，间隔就越长。failures 为 0 的只是平台说在重连，还没试过。 */
  private readonly down = new Map<ChannelProvider, { failures: number; until: number }>();

  /** 电脑的钟比平台的快多少（毫秒），什么时候对的。发成一条对一次，处理手机来的话之前太久没对也问一次。 */
  private readonly clocks = new Map<ChannelProvider, { ahead: number; at: number }>();
  /** 上次问平台时间是什么时候：不说时间的平台也只一分钟问一次。 */
  private readonly asked = new Map<ChannelProvider, number>();
  private sendingSince = 0;
  /** 手上正在处理的那一条：已经交出去了，叫停作废不了它。 */
  private handling: string | undefined;
  /** 叫停的那几句各作废了几条。 */
  private readonly dropped = new Map<string, number>();

  constructor(private readonly deps: ChannelHubDeps) {}

  private get limits(): P2Limits {
    return this.deps.limits;
  }

  /** 定时兜底：等得太久的出站消息、租约过期的入站事件、到期重试的出站消息；没有连接任何渠道时只做头一样。 */
  start(): void {
    this.timer = setInterval(() => {
      this.expire();
      if (this.adapters.size > 0) this.kick();
    }, 5_000);
    this.timer.unref();
    this.kick();
  }

  stopTimers(): void {
    clearInterval(this.timer);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopTimers();
    await Promise.allSettled([...this.adapters.keys()].map((provider) => this.detach(provider)));
    await Promise.allSettled([this.draining, this.dispatching]);
  }

  /** 启动适配器；同一渠道已有适配器时先停掉旧的。启动失败时状态记为 error 并抛出。 */
  async attach(adapter: ChannelAdapter): Promise<void> {
    await this.detach(adapter.provider);
    this.adapters.set(adapter.provider, adapter);
    this.setState(adapter.provider, 'connecting', null);
    const sink: ChannelSink = {
      inbound: (envelope) => this.ingest(adapter, envelope),
      state: (state, detail) => {
        if (this.adapters.get(adapter.provider) === adapter) this.setState(adapter.provider, state, detail ?? null);
      },
      // 减的是开始发的那一刻：网络慢的时候宁可把他的话算早一点，也不把问题之前说的话算成答复
      clock: (platformMs) => this.align(adapter.provider, this.sendingSince, platformMs),
    };
    try {
      await adapter.start(sink);
    } catch (error) {
      this.adapters.delete(adapter.provider);
      this.setState(adapter.provider, 'error', errorText(error));
      throw error;
    }
  }

  async detach(provider: ChannelProvider): Promise<void> {
    const adapter = this.adapters.get(provider);
    if (!adapter) return;
    this.adapters.delete(provider);
    await adapter.stop().catch((error) => this.deps.log(`${provider} stop failed: ${errorText(error)}`));
    this.setState(provider, 'stopped', null);
  }

  /** 设置失败（例如凭据缺失）但没有适配器可启动时，也让界面看到原因。 */
  reportError(provider: ChannelProvider, detail: string): void {
    this.setState(provider, 'error', detail);
  }

  isAttached(provider: ChannelProvider): boolean {
    return this.adapters.has(provider);
  }

  status(provider: ChannelProvider): ChannelStatus | undefined {
    return this.statuses.get(provider);
  }

  /**
   * 有新的入站或出站工作：各自串行跑一轮，已在跑时不重复启动。
   * 推迟到当前同步代码之后再领取，调用方可以在事务里放心调用（事务提交后才会看到新行）。
   */
  kick(): void {
    if (this.stopped || this.kickQueued) return;
    this.kickQueued = true;
    queueMicrotask(() => {
      this.kickQueued = false;
      if (this.stopped) return;
      this.loop('draining', 'inbox', () => this.drainInbox());
      this.loop('dispatching', 'outbox', () => this.dispatchOutbox());
    });
  }

  /**
   * 已经在跑的不重复启动，记下来：它可能刚看过「没有了」、还没收尾，跑完再看一遍，不然新来的要等到 5 秒一次的兜底。
   * 存储出错（例如数据库忙）只记日志，下次唤醒或定时兜底再试，不让服务因未处理的拒绝退出。
   */
  private loop(slot: 'draining' | 'dispatching', name: string, work: () => Promise<void>): void {
    if (this[slot]) return void this.again.add(slot);
    this[slot] = work()
      .catch((error) => this.deps.log(`${name} failed: ${errorText(error)}`))
      .finally(() => {
        this[slot] = undefined;
        if (this.again.delete(slot)) this.kick();
      });
  }

  private setState(provider: ChannelProvider, state: ChannelState, detail: string | null): void {
    const previous = this.statuses.get(provider);
    if (previous?.state === state && previous.detail === detail) return;
    const at = this.deps.now().toISOString();
    // 从断线或出错恢复：之后一段时间内平台可能补投延迟的消息，界面据此提示
    const recovered = state === 'connected' && (previous?.state === 'reconnecting' || previous?.state === 'error');
    const status: ChannelStatus = { provider, state, detail, since: at, recoveredAt: recovered ? at : (previous?.recoveredAt ?? null) };
    this.statuses.set(provider, status);
    this.deps.publishEphemeral({ type: 'channel.status', ...status });
    // 平台报的是收消息那条连接，发不发得出去要试了才知道：只当提示，先等一下再试；已经停着的不延长
    if (state === 'reconnecting' && !this.down.has(provider)) this.down.set(provider, { failures: 0, until: this.deps.now().getTime() + this.limits.outboxRetryBaseMs });
    else if (state === 'connected') this.recover(provider);
  }

  /** 连不上：这个渠道整队停一会儿。断着的这段日志只记头一行。 */
  private pause(provider: ChannelProvider, why: string): number {
    const failures = (this.down.get(provider)?.failures ?? 0) + 1;
    const delay = Math.min(this.limits.outboxRetryBaseMs * 2 ** (failures - 1), this.limits.outboxRetryMaxMs);
    if (failures === 1) this.deps.log(`${provider} 断了，先不发：${why}`);
    this.down.set(provider, { failures, until: this.deps.now().getTime() + delay });
    return delay;
  }

  /** 又能发了：攒着的按原来的次序接着发。 */
  private recover(provider: ChannelProvider): void {
    const was = this.down.get(provider);
    if (!was) return;
    this.down.delete(provider);
    const waiting = this.deps.store.outbox.resume(provider);
    if (was.failures > 0) this.deps.log(`${provider} 恢复了，攒着 ${waiting} 条`);
    this.kick();
  }

  /** 此刻先不发的渠道：没启动的、连不上还没到再试的时刻的（那个时刻比最长间隔还远，是时钟往回调过）。 */
  private paused(): ChannelProvider[] {
    const now = this.deps.now().getTime();
    const waiting = (p: ChannelProvider) => {
      const until = this.down.get(p)?.until;
      return until !== undefined && until > now && until <= now + this.limits.outboxRetryMaxMs;
    };
    return CHANNEL_PROVIDERS.filter((p) => !this.adapters.has(p) || waiting(p));
  }

  private expire(): void {
    try {
      for (const item of this.deps.store.outbox.expire(this.limits.outboxKeepMs)) {
        this.deps.log(`${item.provider} delivery gave up: ${item.subject ?? `#${item.id}`}`);
        this.deps.gaveUp(item);
      }
    } catch (error) {
      this.deps.log(`outbox expire failed: ${errorText(error)}`);
    }
  }

  /** 适配器回调：校验后整体写入 inbox（平台事件 ID 去重），返回后适配器才向平台确认。 */
  private ingest(adapter: ChannelAdapter, raw: InboundEnvelope): void {
    if (this.stopped) return; // 数据库可能已关闭；平台会补投
    const parsed = InboundEnvelope.safeParse(raw);
    if (!parsed.success || parsed.data.address.provider !== adapter.provider || parsed.data.address.account !== adapter.account) {
      this.deps.log(`${adapter.provider} dropped malformed inbound event`);
      return;
    }
    const envelope = parsed.data;
    const { inbox } = this.deps.store;
    const queue = inboxQueue(adapter.provider, adapter.account);
    const key = conversationKey(envelope.address);
    if (!inbox.accept(queue, envelope.eventId, key, JSON.stringify(envelope))) return;
    if (this.deps.urgent(envelope)) this.clearFor(envelope, key);
    if (inbox.openCount(key) > this.limits.inboundWaitingMax) {
      inbox.finish(queue, envelope.eventId, 'rejected');
      return this.deps.overflow(envelope);
    }
    this.kick();
  }

  /** 叫停：同一个会话里在它之前说、还没处理的都作废，免得叫停以后再去开工。过后才补投来的叫停，不碰它之后说的。 */
  private clearFor(stop: InboundEnvelope, key: string): void {
    const { inbox } = this.deps.store;
    const before = inbox.waiting(key, [stop.eventId, ...(this.handling ? [this.handling] : [])]).filter(({ payload }) => {
      const { sentAt } = JSON.parse(payload) as InboundEnvelope;
      return !sentAt || !stop.sentAt || Date.parse(sentAt) <= Date.parse(stop.sentAt);
    });
    for (const { queue, eventId } of before) inbox.finish(queue, eventId, 'rejected');
    if (before.length > 0) this.dropped.set(stop.eventId, before.length);
  }

  /** 单个工作器按到达顺序处理，天然满足同一会话串行；处理出错的事件记为 rejected，不无限重试。 */
  private async drainInbox(): Promise<void> {
    for (;;) {
      if (this.stopped) return;
      const item = this.deps.store.inbox.claim(this.limits.inboxLeaseMs);
      if (!item) return;
      let outcome: InboundOutcome = 'rejected';
      try {
        const envelope = await this.onPcClock(InboundEnvelope.parse(JSON.parse(item.payload)));
        // 等平台时间的这一会儿，他叫停了
        if (!this.deps.store.inbox.isOpen(item.queue, item.eventId)) continue;
        this.handling = item.eventId;
        const dropped = this.dropped.get(item.eventId);
        const result = await this.deps.process(dropped ? { ...envelope, dropped } : envelope);
        this.dropped.delete(item.eventId);
        if (typeof result === 'object') {
          if (this.stopped) return;
          this.deps.store.inbox.defer(item.queue, item.eventId, Math.min(result.waitMs, this.limits.inboxLeaseMs));
          continue;
        }
        outcome = result;
      } catch (error) {
        this.deps.log(`inbound ${item.queue} failed: ${errorText(error)}`);
      } finally {
        this.handling = undefined;
      }
      if (this.stopped) return; // 数据库可能已关闭；租约过期后下次启动重做
      this.deps.store.inbox.finish(item.queue, item.eventId, outcome);
    }
  }

  /** 发送时刻换成电脑的钟，好和这边记的时刻比；不会晚于现在。 */
  private async onPcClock({ sentAt, ...envelope }: InboundEnvelope): Promise<TimedEnvelope> {
    if (!sentAt) return envelope;
    const { provider } = envelope.address;
    await this.askClock(provider);
    // 换算出来比现在还晚：对过以后电脑的钟被往回调了，作废重对
    if (this.sentMs(provider, sentAt) > this.deps.now().getTime() + 1_000) {
      this.clocks.delete(provider);
      this.asked.delete(provider);
      await this.askClock(provider);
    }
    // 上次对的太久了、这次又没问到：中间电脑的钟可能调过，不拿旧的换算
    if (!this.freshClock(this.clocks.get(provider)?.at)) return { ...envelope, unsure: true, platformAt: sentAt };
    return { ...envelope, sentAt: new Date(Math.min(this.sentMs(provider, sentAt), this.deps.now().getTime())).toISOString() };
  }

  private sentMs(provider: ChannelProvider, sentAt: string): number {
    return Date.parse(sentAt) + (this.clocks.get(provider)?.ahead ?? 0);
  }

  private align(provider: ChannelProvider, askedAt: number, platformMs: number): void {
    this.clocks.set(provider, { ahead: askedAt - platformMs, at: this.deps.now().getTime() });
  }

  /** 对过（问过）不到一分钟；钟往回调了也算过期。 */
  private freshClock(at: number | undefined): boolean {
    return at !== undefined && Math.abs(this.deps.now().getTime() - at) < CLOCK_FRESH_MS;
  }

  /** 太久没对钟就问一次平台现在几点。 */
  private async askClock(provider: ChannelProvider): Promise<void> {
    const now = this.deps.now().getTime();
    const adapter = this.adapters.get(provider);
    if (!adapter?.clock || this.freshClock(this.clocks.get(provider)?.at) || this.freshClock(this.asked.get(provider))) return;
    this.asked.set(provider, now);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), CLOCK_WAIT_MS)));
    const platformMs = await Promise.race([adapter.clock().catch(() => undefined), timeout]);
    clearTimeout(timer);
    if (platformMs) this.align(provider, now, platformMs);
  }

  private async dispatchOutbox(): Promise<void> {
    for (;;) {
      if (this.stopped) return;
      const paused = this.paused();
      // 停着的到了再试的时刻：等着的都算到期，拿去试的就是最早的那条
      for (const provider of this.down.keys()) if (!paused.includes(provider)) this.deps.store.outbox.resume(provider);
      const item = this.deps.store.outbox.claimDue(this.limits.outboxRetryMaxMs, paused);
      if (!item) return;
      await this.deliver(item);
      await sleep(this.limits.outboxSpacingMs);
    }
  }

  /** 有主题且已发过卡片的更新原卡片（更新失败时改发新卡片），否则发新卡片。 */
  private async deliver(item: OutboxItem): Promise<void> {
    const { store } = this.deps;
    const adapter = this.adapters.get(item.provider);
    const conversation = store.channels.getConversation(item.conversationId);
    if (!conversation) return store.outbox.markFinal(item.id, 'failed', '会话不存在');
    if (!adapter) return store.outbox.markRetry(item.id, 0, '渠道未连接', false);
    const address: ChannelAddress = conversation;
    this.sendingSince = this.deps.now().getTime();
    try {
      const ref = item.subject ? store.outbox.messageRef(item.conversationId, item.subject) : undefined;
      if (!ref && !this.deps.wanted(item)) return store.outbox.markFinal(item.id, 'failed', '还没发出去就处理掉了');
      if (ref) {
        try {
          await adapter.edit(address, ref, item.card);
          store.outbox.markSent(item, ref);
          return this.recover(item.provider);
        } catch (error) {
          // 原卡片不能再更新（被删、过期）时改发新卡片
          if (!(error instanceof ChannelDeliveryError && error.outcome === 'failed')) throw error;
        }
      }
      store.outbox.markSent(item, await adapter.send(address, this.withTime(item)));
      this.recover(item.provider);
    } catch (error) {
      const known = error instanceof ChannelDeliveryError ? error : undefined;
      const outcome = known?.outcome ?? 'retry';
      // 连不上、结果不明的：整个渠道先停一会儿，免得后面的一条条撞上去
      if (known?.offline || outcome === 'unknown') {
        const delay = this.pause(item.provider, errorText(error));
        if (outcome === 'retry') return store.outbox.markRetry(item.id, delay, errorText(error), false);
      } else if (known) this.recover(item.provider); // 平台回了话，说明连得上
      if (outcome === 'retry' && item.attempts < this.limits.outboxMaxAttempts) {
        const delay = Math.min(this.limits.outboxRetryBaseMs * 2 ** (item.attempts - 1), this.limits.outboxRetryMaxMs);
        // 适配器自己出错，说不清连没连上：原来停着的接着停到这条再试的时刻
        const down = this.down.get(item.provider);
        if (down) this.down.set(item.provider, { ...down, until: this.deps.now().getTime() + delay });
        return store.outbox.markRetry(item.id, delay, errorText(error), true);
      }
      const final = outcome === 'unknown' ? 'unknown' : 'failed';
      store.outbox.markFinal(item.id, final, errorText(error));
      this.deps.log(`${item.provider} delivery ${final}: ${errorText(error)}`);
      if (outcome === 'retry') this.deps.gaveUp(item);
    }
  }

  /** 晚到的新卡片末尾写明是几点发出的，不然 09:45 的提醒 10:50 才到，看着像刚到点。 */
  private withTime(item: OutboxItem): Card {
    const now = this.deps.now();
    const sent = new Date(item.createdAt);
    return now.getTime() - sent.getTime() < LATE_MS ? item.card : { ...item.card, lines: [...item.card.lines, `（${momentText(sent, now)} 发出，晚到了）`] };
  }
}
