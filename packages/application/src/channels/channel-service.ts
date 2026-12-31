import type { ApprovalConversation } from '../approval-conversation.js';
import {
  CodedError,
  type Card,
  type ChannelAccountRecord,
  type ChannelAdapter,
  type ChannelOverview,
  type ChannelProvider,
  type ChannelSettingsRecord,
  type ConversationRecord,
  type EphemeralEvent,
  type HeldMessage,
  type PairingRecord,
  type PersistentEvent,
  type StorePort,
} from '@paldock/contracts';
import { P2_DEFAULTS, type DesktopPresence, type P2Limits } from '@paldock/domain';
import type { CoordinatorService } from '../coordinator.js';
import type { DeliveryService } from '../delivery.js';
import type { HostedProcessService } from '../hosted-processes.js';
import type { StewardService } from '../steward-service.js';
import type { PlanService } from '../plan-service.js';
import type { StopService } from '../stop-service.js';
import type { TaskService } from '../task-service.js';
import { keptCard, pairedCard, unsureTitle } from './cards.js';
import { ChannelHub } from './channel-hub.js';
import { InboundProcessor } from './inbound-processor.js';
import { ChannelNotifier } from './notifier.js';
import type { ReceiptSupervisor } from '../receipt-input.js';
import { ReceiptService } from './receipts.js';
import { heldMessages } from './held.js';
import { RemoteCommands } from './remote-commands.js';

/** 渠道凭据：飞书 user = App ID、secret = App Secret；Telegram user 固定为 bot、secret = Bot Token。 */
export interface ChannelCredential {
  user: string;
  secret: string;
}

/** 系统凭据库（Windows 凭据管理器、macOS 钥匙串），见 packages/platform/src/credentials.ts。 */
export interface CredentialPort {
  read(target: string): Promise<ChannelCredential | undefined>;
  write(target: string, credential: ChannelCredential): Promise<void>;
  remove(target: string): Promise<void>;
}

/** 渠道自己的收取游标（Telegram 的 update offset），按账号存在本地库。 */
export interface ChannelCursor {
  get(account: string): string | undefined;
  set(account: string, cursor: string): void;
}

/** 由宿主（本地服务）按渠道创建具体适配器；应用层不依赖飞书或 Telegram 的 SDK。 */
export type AdapterFactory = (
  provider: ChannelProvider,
  credential: ChannelCredential,
  settings: ChannelSettingsRecord,
  cursor: ChannelCursor,
) => Promise<ChannelAdapter>;

export const credentialTarget = (provider: ChannelProvider) => `paldock/${provider}`;

export interface ChannelServiceDeps {
  store: StorePort;
  tasks: TaskService;
  /** 外部普通消息进协调助手主会话、计划确认卡片（P3-10）；缺省时按 P2 的规则。 */
  coordinator?: CoordinatorService;
  plans?: PlanService;
  /** 协调助手在对话里问你的问题（0.3.8）：外部会话里问题卡片上的按钮。 */
  approvals?: () => ApprovalConversation | undefined;
  credentials: CredentialPort;
  createAdapter: AdapterFactory;
  publish(events: PersistentEvent[]): void;
  publishEphemeral(event: EphemeralEvent): void;
  log(message: string): void;
  now?: () => Date;
  limits?: Partial<P2Limits>;
  /** 免打扰（P4-09）：单聊升级看它，/dnd 设它。 */
  delivery?: () => DeliveryService | undefined;
  /** 停止任务（P4-21）：/cancel 确认后和对话里叫停走同一个操作。 */
  stop?: () => StopService | undefined;
  /** 托管进程（AU-14）：/stop 名字。 */
  hosted?: () => HostedProcessService | undefined;
  /** 项目管家（P5 第三片）：巡检单聊卡片上的按钮。 */
  steward?: () => StewardService | undefined;
  /** 一直没发出去、不再试了的那条消息的主题：到点提醒落进「错过的提醒」。 */
  gaveUp?: (subject: string) => void;
  /** 回执卡片看执行器进度（AU-15）；缺省时照旧回「收到，已交给协调助手」。 */
  supervisor?: ReceiptSupervisor;
}

export interface ChannelConfigInput {
  provider: ChannelProvider;
  expectedVersion: number;
  enabled: boolean;
  proxyUrl: string | null;
  /** 只在用户填写时更新凭据；飞书需要 App ID 与 App Secret 一起填。 */
  credential?: ChannelCredential;
  forgetCredential?: boolean;
}

/**
 * 外部渠道的组装与对桌面的用例：设置与凭据、适配器启停、配对确认、账号与群白名单、桌面状态。
 * 管线本身在 ChannelHub（运转）、InboundProcessor（身份与准入）、RemoteCommands（命令与动作）、
 * ChannelNotifier（通知与审批升级）。
 */
export class ChannelService {
  private readonly hub: ChannelHub;
  private readonly notifier: ChannelNotifier;
  private readonly commands: RemoteCommands;
  private readonly limits: P2Limits;
  private readonly now: () => Date;
  private readonly appIds = new Map<ChannelProvider, string>();
  private presence: DesktopPresence = { uiRunning: true, locked: false, idle: false };
  private escalationTimer: NodeJS.Timeout | undefined;
  private receiptTimer: NodeJS.Timeout | undefined;
  private readonly receipts: ReceiptService | undefined;
  /** 同一渠道的启停串行执行，避免连续保存设置时新旧适配器交错。 */
  private readonly applying = new Map<ChannelProvider, Promise<void>>();

  constructor(private readonly deps: ChannelServiceDeps) {
    this.limits = { ...P2_DEFAULTS, ...deps.limits };
    this.now = deps.now ?? (() => new Date());
    // 限额与时钟在这里定一次，管线各部分共用
    const common = { store: deps.store, publish: deps.publish, limits: this.limits, now: this.now };
    const send = (c: ConversationRecord, card: Card, subject?: string) => this.send(c, card, subject);
    const coordinator = deps.coordinator;
    this.receipts =
      deps.supervisor && coordinator
        ? new ReceiptService({ store: deps.store, supervisor: deps.supervisor, stopRound: (wakeId) => coordinator.stopRound(wakeId), send, now: this.now, actionTtlMs: this.limits.confirmActionTtlMs })
        : undefined;
    this.commands = new RemoteCommands({
      ...common,
      tasks: deps.tasks,
      ...(deps.coordinator ? { coordinator: deps.coordinator } : {}),
      ...(deps.plans ? { plans: deps.plans } : {}),
      ...(deps.approvals ? { approvals: deps.approvals } : {}),
      ...(deps.delivery ? { delivery: deps.delivery } : {}),
      ...(deps.stop ? { stop: deps.stop } : {}),
      ...(deps.hosted ? { hosted: deps.hosted } : {}),
      ...(deps.steward ? { steward: deps.steward } : {}),
      ...(this.receipts ? { receipts: this.receipts } : {}),
      reply: send,
    });
    const processor = new InboundProcessor({ ...common, handler: this.commands, reply: send });
    this.hub = new ChannelHub({
      ...common,
      publishEphemeral: deps.publishEphemeral,
      log: deps.log,
      process: (envelope) => processor.process(envelope),
      urgent: (envelope) => processor.urgent(envelope),
      overflow: (envelope) => processor.overflow(envelope),
      wanted: (item) => item.subject === null || this.notifier.wanted(item.subject),
      gaveUp: (item) => item.subject !== null && deps.gaveUp?.(item.subject),
    });
    this.notifier = new ChannelNotifier({
      ...common,
      send,
      presence: () => this.presence,
      attached: (p) => this.hub.isAttached(p),
      ...(deps.approvals ? { approvals: deps.approvals } : {}),
      ...(deps.delivery ? { quiet: (workspaceId: string | null) => deps.delivery?.()?.quiet(workspaceId) ?? false } : {}),
    });
  }

  /** 启动已启用的渠道（不阻塞服务启动）与升级扫描。 */
  start(): void {
    this.hub.start();
    for (const settings of this.deps.store.channels.listSettings()) {
      if (settings.enabled) void this.apply(settings);
      // 停用的飞书也在设置页显示已保存的 App ID（启用的在启动时读到）
      else if (settings.provider === 'feishu') void this.loadAppId();
    }
    this.escalationTimer = setInterval(() => this.escalate(), this.limits.escalationScanMs);
    this.escalationTimer.unref();
    if (this.receipts) {
      const receipts = this.receipts;
      this.receiptTimer = setInterval(() => receipts.tick(), this.limits.receiptTickMs);
      this.receiptTimer.unref();
    }
  }

  /** 只停定时器，适配器不管。 */
  stopTimers(): void {
    clearInterval(this.escalationTimer);
    clearInterval(this.receiptTimer);
    this.hub.stopTimers();
  }

  async stop(): Promise<void> {
    this.stopTimers();
    await Promise.allSettled([...this.applying.values()]);
    await this.hub.stop();
  }

  /** 应用层写入的持久事件也送到这里：从外部建的任务的进度、审批的处理结果。 */
  onEvents(events: PersistentEvent[]): void {
    this.notifier.onEvents(events);
  }

  /** 有人在桌面前：没锁屏、没闲置。锁屏或闲置时打开着的对话页不算「看过」（2026-12-02 实测 Q33）。 */
  attended(): boolean {
    return !this.presence.locked && !this.presence.idle;
  }

  /** 桌面状态来自 Electron 主进程（powerMonitor）；锁屏或空闲时待审批立即满足升级条件。 */
  setPresence(presence: DesktopPresence): void {
    const changed = presence.locked !== this.presence.locked || presence.idle !== this.presence.idle;
    this.presence = presence;
    if (changed) this.escalate();
  }

  /** 恢复数据以前发、又投来一次的话：没有照做的，和在电脑上处理其中一句。 */
  held(): HeldMessage[] {
    return heldMessages(this.deps.store);
  }

  settleHeld(token: string, forward: boolean): void {
    this.commands.settleHeld(token, forward);
  }

  escalate(): void {
    this.notifier.escalate();
  }

  /** 他回的是改之前的计划：那个对话连着的聊天里换上现在这一版的卡片，返回有没有。 */
  showPlan(planId: string, sessionId: string): boolean {
    return this.notifier.showPlan(planId, sessionId);
  }

  currentPresence(): DesktopPresence {
    return this.presence;
  }

  /** 发一条消息到所有可发的已绑定单聊（不在电脑前时的出口）；没有可发的返回 false。 */
  toPhone(card: Card, subject: string): boolean {
    const targets = this.notifier.escalationTargets();
    for (const conversation of targets) this.send(conversation, card, subject);
    return targets.length > 0;
  }

  /**
   * 只发一个单聊（到点提醒，P5-03）：来源那个单聊；来源是群，发同一渠道的单聊；来源不在了或在桌面记的，发最近用过的。
   * 没有可发的返回 false。
   */
  toOnePhone(card: Card, subject: string, origin: string | null): boolean {
    const from = origin ? this.deps.store.channels.getConversation(origin) : undefined;
    const target = pickPhone(this.notifier.escalationTargets(), from);
    if (!target) return false;
    this.send(target, card, subject);
    return true;
  }

  /**
   * 巡检「叫你」那一档（P5 第三片）：只发一个单聊（最近用过的），卡片在选定单聊以后现拼（按钮令牌属于那个单聊）。
   * 只进 outbox，不写任何对话的消息。没有可发的返回 false。
   */
  toWatchPhone(build: (conversationId: string) => Card, subject: string): boolean {
    const target = pickPhone(this.notifier.escalationTargets(), undefined);
    if (!target) return false;
    this.send(target, build(target.id), subject);
    return true;
  }

  /** 发一条消息到指定的外部聊天（群提醒用，P5-03）；聊天不在了返回 false。 */
  toConversation(conversationId: string, card: Card, subject: string): boolean {
    const conversation = this.deps.store.channels.getConversation(conversationId);
    if (!conversation) return false;
    this.send(conversation, card, subject);
    return true;
  }

  /** 这个主题说的事还等着告诉他吗（处理掉了就不用再说）。 */
  wanted(subject: string): boolean {
    return this.notifier.wanted(subject);
  }

  /** 写 outbox 并唤醒投递（唤醒推迟到当前事务之后）。 */
  private send(conversation: ConversationRecord, card: Card, subject?: string): void {
    this.deps.store.outbox.enqueue(conversation.provider, conversation.id, card, subject ?? null);
    this.hub.kick();
  }

  overview(): ChannelOverview[] {
    const nowMs = this.now().getTime();
    const unsure = this.deps.store.outbox.unsure(this.limits.outboxUnsureMs).reverse();
    return this.deps.store.channels.listSettings().map((settings) => {
      const status = this.hub.status(settings.provider) ?? {
        provider: settings.provider,
        state: 'stopped' as const,
        detail: null,
        since: this.now().toISOString(),
        recoveredAt: null,
      };
      const recentlyRecovered = status.recoveredAt !== null && nowMs - Date.parse(status.recoveredAt) < this.limits.recoveryNoticeMs;
      return { settings, status, appId: this.appIds.get(settings.provider) ?? null, recentlyRecovered, unsure: unsure.filter((u) => u.provider === settings.provider).map((u) => ({ title: unsureTitle(u), at: u.createdAt })) };
    });
  }

  /** 保存设置：先写凭据（只写不回显），再写设置并按新设置重启或停用渠道。 */
  async configure(input: ChannelConfigInput): Promise<ChannelOverview[]> {
    const { provider } = input;
    // 先过版本校验：设置页过时的保存整体被拒，不会只写进凭据
    const change = this.deps.store.channels.updateSettings(provider, input.expectedVersion, input.enabled, input.proxyUrl);
    this.deps.publish(change.events);
    try {
      if (input.forgetCredential) {
        await this.deps.credentials.remove(credentialTarget(provider));
        this.appIds.delete(provider);
      } else if (input.credential) {
        await this.deps.credentials.write(credentialTarget(provider), input.credential);
        if (provider === 'feishu') this.appIds.set(provider, input.credential.user);
      }
    } finally {
      await this.apply(change.record);
    }
    return this.overview();
  }

  private async loadAppId(): Promise<void> {
    const credential = await this.deps.credentials.read(credentialTarget('feishu')).catch(() => undefined);
    if (credential) this.appIds.set('feishu', credential.user);
  }

  private apply(settings: ChannelSettingsRecord): Promise<void> {
    const previous = this.applying.get(settings.provider) ?? Promise.resolve();
    const next = previous.then(() => this.restart(settings)).catch((error: Error) => this.deps.log(`${settings.provider} apply failed: ${error.message}`));
    this.applying.set(settings.provider, next);
    return next;
  }

  private async restart(settings: ChannelSettingsRecord): Promise<void> {
    const { provider } = settings;
    await this.hub.detach(provider);
    if (!settings.enabled) {
      // 停用后不在重新启用时补发积压的消息
      this.deps.store.outbox.failPending(provider, '渠道已停用');
      return;
    }
    const credential = await this.deps.credentials.read(credentialTarget(provider)).catch(() => undefined);
    if (!credential) return this.hub.reportError(provider, '没有找到凭据，请在设置里填写');
    if (provider === 'feishu') this.appIds.set(provider, credential.user);
    const { channels } = this.deps.store;
    const cursor: ChannelCursor = { get: (account) => channels.getCursor(provider, account), set: (account, value) => channels.setCursor(provider, account, value) };
    let adapter: ChannelAdapter;
    try {
      adapter = await this.deps.createAdapter(provider, credential, settings, cursor);
    } catch (error) {
      return this.hub.reportError(provider, `渠道启动失败：${(error as Error).message}`.slice(0, 300));
    }
    // 启动失败的原因已记在渠道状态上（hub.attach），界面会显示
    await this.hub.attach(adapter).catch(() => undefined);
  }

  listPairings(): PairingRecord[] {
    return this.deps.store.channels.listPairings();
  }

  /** 桌面确认配对：绑定账号并在那个单聊里回一条「绑定成功」。 */
  decidePairing(code: string, approve: boolean): void {
    const change = this.deps.store.channels.decidePairing(code, approve);
    this.deps.publish(change.events);
    if (!approve) return;
    const conversation = this.deps.store.channels.getConversation(change.record.conversationId);
    if (conversation) this.send(conversation, pairedCard());
  }

  listAccounts(): ChannelAccountRecord[] {
    return this.deps.store.channels.listAccounts();
  }

  /** 解绑后该账号的消息一律拒绝，已发出的卡片按钮也失效（动作执行前会重新核对账号状态）。允许重新配对 = 回到未绑定。 */
  setAccountStatus(accountId: string, expectedVersion: number, to: 'revoked' | 'unbound'): void {
    const account = this.deps.store.channels.getAccount(accountId);
    if (!account) throw new CodedError('not_found', '渠道账号不存在');
    if (to === 'unbound' && account.status !== 'revoked') throw new CodedError('bad_request', '只有已解绑的账号可以重新配对');
    this.deps.publish(this.deps.store.channels.setAccountStatus(accountId, expectedVersion, to).events);
  }

  /** 数据换过以后停用着的账号，他说这几个还是他的：绑回去；停用期间来过话的回一句。已经不在等的（刚在别处解绑了）不动。 */
  keepAccounts(accountIds: readonly string[]): void {
    const { store } = this.deps;
    const kept = store.restores.waitingAccounts().filter((a) => accountIds.includes(a.id));
    for (const a of kept) this.deps.publish(store.channels.setAccountStatus(a.id, a.version, 'active').events);
    const told = new Set(kept.filter((a) => a.told).map((a) => a.id));
    for (const conversation of store.channels.activeDirectConversations()) if (told.has(conversation.ownerAccountId ?? '')) this.send(conversation, keptCard());
  }

  listGroups(): ConversationRecord[] {
    return this.deps.store.channels.listGroups();
  }

  setGroupAllowed(conversationId: string, expectedVersion: number, allowed: boolean): void {
    const conversation = this.deps.store.channels.getConversation(conversationId);
    if (conversation?.kind !== 'group') throw new CodedError('not_found', '群聊不存在');
    const change = this.deps.store.channels.setConversation(conversationId, expectedVersion, {
      groupAllowed: allowed,
      defaultWorkspaceId: conversation.defaultWorkspaceId,
    });
    this.deps.publish(change.events);
  }
}

/** 只发一个单聊时发哪个：来源那个单聊；来源是群，同一渠道的单聊；否则最近用过的。targets 是可发的已绑定单聊。 */
export function pickPhone(targets: readonly ConversationRecord[], from: Pick<ConversationRecord, 'id' | 'provider'> | undefined): ConversationRecord | undefined {
  const recent = [...targets].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  return recent.find((c) => c.id === from?.id) ?? recent.find((c) => c.provider === from?.provider) ?? recent[0];
}
