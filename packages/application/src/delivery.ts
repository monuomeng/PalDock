import type { Card, DeliveryRecord, EphemeralEvent, FocusException, FocusMode, FocusState, FocusView, MatterClass, PersistentEvent, PreferenceRecord, QuietRule, StorePort } from '@paldock/contracts';
import { CodedError } from '@paldock/contracts';
import { activeHold, activeQuietRules, approvalView, effectiveFocus, focusActive, holdSummaryAt, interruptsLeft, lastEndedWindow, MAX_FOCUS_MS, mayInterrupt, quietRuleProblem, quietRulesText, skipEntries, taskRef, type DesktopPresence } from '@paldock/domain';
import { staleUserActions } from './user-actions.js';
import { awaitsUser, judgingReason } from './requirement-change.js';

/**
 * 提醒投递与免打扰（P4-02 / P4-09，规则见 docs/phases/p4-desktop-pet/plan.md「打扰与审批的统一规则」）。
 * - 每个事项一条投递记录：桌面来源的事项最多主动打断一次（系统通知 / 桌宠气泡），重启后不重弹；
 * - 免打扰期间要你决定的和结果都留在会话（单聊升级由 ChannelNotifier 看 quiet()），只有点名例外里的阻塞打断一次；
 * - 免打扰到点或手动结束时给一份摘要。
 * - 偏好里的通知规则（P5-04）：时段里按 effectiveFocus 合成的免打扰算，时段结束出一份摘要；「先别催」压住待办提醒，到期合成一条。
 * 外部会话发起的事项由渠道发回原会话，那一条就是那次打断，这里不再另弹。
 */
export interface DeliveryDeps {
  store: StorePort;
  publish(events: PersistentEvent[]): void;
  publishEphemeral(event: EphemeralEvent): void;
  log(message: string): void;
  presence(): DesktopPresence;
  /** 这个任务是哪个协调助手主会话提出的（点通知回到那个对话）。 */
  sessionOfTask(taskId: string): string | undefined;
  /** 不在电脑前时的出口：发到已绑定的单聊；没有可发的返回 false。 */
  toPhone(card: Card, subject: string): boolean;
  /**
   * 到点提醒的出口（P5，只打扰一个单聊）：来源那个单聊；来源是群发同一渠道的单聊；否则最近用过的。没有可发的返回 false。
   * 缺省时退回 toPhone。
   */
  toOnePhone?(card: Card, subject: string, origin: string | null): boolean;
  now?: () => Date;
  /** 检查免打扰是否到点的间隔（缺省 30 秒）。 */
  tickMs?: number;
  /** 没回的候选到期清掉（P5-04，tick 里一小时最多一次）。 */
  pruneCandidates?: () => void;
}

export interface FocusInput {
  minutes: number;
  mode: FocusMode;
  exceptions: ({ kind: 'all' } | { kind: 'workspace' | 'task'; id: string })[];
}

interface MatterInput {
  key: string;
  class: MatterClass;
  workspaceId: string;
  taskId: string | null;
  sessionId: string | null;
  title: string;
  body: string;
}

const clip = (text: string, n = 80) => (text.length > n ? `${text.slice(0, n)}…` : text);
const clock = (iso: string) => new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
/** 规则时段、「先别催」结束后多久内还补出摘要（之后的不出，压住的照旧在桌面看得到）。 */
const SUMMARY_LATE_MS = 12 * 3_600_000;
const PRUNE_EVERY_MS = 3_600_000;
const isReminder = (d: DeliveryRecord) => d.matterKey.startsWith('todo:') || d.matterKey.startsWith('todo-missed:') || d.matterKey.startsWith('hold-summary:');

export class DeliveryService {
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | undefined;
  private lastSummary: string | null = null;
  /** 已经看过的规则时段、「先别催」结束（看过没压住东西的也记，不每次 tick 再算；重启后清空，补出最多一次）。 */
  private readonly checked = new Set<string>();
  private lastPrune = 0;

  constructor(private readonly deps: DeliveryDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private get store() {
    return this.deps.store;
  }

  /** 重启前设的免打扰照常按点结束（到点了马上结束并给摘要）。 */
  start(): void {
    this.tick();
    this.timer = setInterval(() => this.tick(), this.deps.tickMs ?? 30_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  tick(): void {
    const state = this.store.focus.current();
    if (state && !focusActive(state, this.now().getTime())) this.finishManual();
    for (const [what, work] of [
      ['remind', () => this.remindStale()],
      ['rule summary', () => this.ruleSummaries()],
      ['hold summary', () => this.holdSummaries()],
      ['prune', () => this.prune()],
    ] as const) {
      try {
        work();
      } catch (error) {
        this.deps.log(`delivery ${what} failed: ${(error as Error).message}`);
      }
    }
  }

  /** 「需要你做」卡片等了 24 小时还没回：再打断一次，只一次（免打扰照旧）。连着外部聊天的由渠道在那个聊天里提醒。 */
  private remindStale(): void {
    for (const action of staleUserActions(this.store, this.now().getTime())) {
      const key = `action-24h:${action.id}`;
      if (this.store.focus.delivery(key) || this.store.channels.conversationOfMainSession(action.sessionId)) continue;
      this.consider({ key, class: 'decision', workspaceId: action.workspaceId, taskId: action.taskId, sessionId: action.sessionId, title: '还在等你做（已经 24 小时）', body: clip(action.title) });
    }
  }

  /** 免打扰在生效（手动的，或通知规则此刻管这个工作区的；不给工作区只看长期规则）：要你决定的事不升级到单聊。 */
  quiet(workspaceId: string | null = null): boolean {
    return focusActive(this.focusFor(workspaceId), this.now().getTime());
  }

  /** 这件事此刻按哪个免打扰算：手动的优先，否则偏好里此刻管这个工作区的通知规则。 */
  private focusFor(workspaceId: string | null): FocusState | undefined {
    return effectiveFocus(this.store.focus.current(), this.store.preferences.active(), workspaceId || null, this.now())?.state;
  }

  /** 桌面显示：手动的照旧；没有手动的、规则时段在管时按第一条规则显示，rules 写明来由（一条一行）。 */
  view(): FocusView {
    const now = this.now();
    const manual = this.store.focus.current();
    const hits = focusActive(manual, now.getTime()) ? [] : activeQuietRules(this.store.preferences.active(), now);
    const state = hits.length ? effectiveFocus(undefined, hits.map((h) => h.pref), hits[0]!.pref.workspaceId, now)?.state : manual;
    const active = focusActive(state, now.getTime());
    return {
      active,
      mode: active ? state.mode : null,
      until: active ? state.until : null,
      exceptions: active ? state.exceptions : [],
      rules: quietRulesText(hits, (id) => `项目「${this.store.tasks.getWorkspace(id)?.name ?? '已删除的项目'}」`),
      lastSummary: this.lastSummary,
    };
  }

  set(input: FocusInput): FocusView {
    this.deps.publish(this.store.focus.set(this.draft(input)).events);
    return this.view();
  }

  /** 按选项算出的免打扰（不保存）：设置首页的预览（AU-07）和 set 共用，保证预览说的就是保存后的。 */
  draft(input: FocusInput): Omit<FocusState, 'setAt'> {
    const ms = input.minutes * 60_000;
    if (!(ms > 0 && ms <= MAX_FOCUS_MS)) throw new CodedError('bad_request', '免打扰最长 24 小时');
    const exceptions = input.mode === 'silent' ? [] : input.exceptions.map((e) => this.exception(e));
    return { mode: input.mode, until: new Date(this.now().getTime() + ms).toISOString(), exceptions };
  }

  /**
   * 你结束免打扰（桌面按钮、设置、渠道命令）：手动的清掉并给摘要；规则时段在管的「这次先关掉」——
   * 此刻在管的每一条各自跳到它这个时段结束（别的项目的事也不再压着），第二天照常（P5-04）。
   */
  end(): FocusView {
    this.finishManual();
    const skips = skipEntries(this.store.preferences.active(), this.now());
    if (skips.length) this.deps.publish(this.store.preferences.skip(skips));
    return this.view();
  }

  /** 手动免打扰结束（你关的或到点）：清掉，给一份摘要（桌面一条、不在电脑前时也发到单聊）。 */
  private finishManual(): void {
    const change = this.store.focus.clear();
    const state = change.record;
    this.deps.publish(change.events);
    if (!state) return;
    const end = state.until < this.now().toISOString() ? state.until : this.now().toISOString();
    const summary = this.summarize(`免打扰 ${clock(state.setAt)}–${clock(end)} 结束。`, this.store.focus.touchedSince(state.setAt), state.setAt).text;
    this.store.focus.takeHeld();
    this.lastSummary = summary;
    this.interrupt({ key: `focus-summary:${state.setAt}`, class: 'result', workspaceId: '', taskId: null, sessionId: null, title: '免打扰结束', body: summary }, null, true);
  }

  /**
   * 规则时段结束的摘要（P5-04）：最近一个已经结束、结束不到 12 小时的时段，期间压住了东西才出，一个时段只出一次
   * （事项编号 focus-summary:rule:<偏好编号>:<时段开始>，投递记录挡重复）。长期的规则列所有事项，项目的只列那个项目的。
   */
  private ruleSummaries(): void {
    const now = this.now();
    for (const pref of this.store.preferences.active()) {
      if (pref.topic !== 'notify.quiet' || pref.scope === 'session' || quietRuleProblem(pref.rule) !== null) continue;
      const window = lastEndedWindow(pref.rule as QuietRule, now);
      if (!window || now.getTime() - window.end.getTime() > SUMMARY_LATE_MS) continue;
      const key = `focus-summary:rule:${pref.id}:${window.start.toISOString()}`;
      if (this.seen(key)) continue;
      // 时段中途才加的规则从加的那一刻算
      const from = pref.createdAt > window.start.toISOString() ? pref.createdAt : window.start.toISOString();
      const touched = this.store.focus.touchedSince(from).filter((d) => this.covers(pref, d));
      const where = pref.scope === 'project' ? `（项目「${this.store.tasks.getWorkspace(pref.workspaceId ?? '')?.name ?? '已删除的项目'}」）` : '';
      const summary = this.summarize(`按你的规则「${pref.text}」${where}，${clock(window.start.toISOString())}–${clock(window.end.toISOString())} 这段结束了。`, touched, from);
      if (summary.held === 0) continue;
      this.send(key, pref, '免打扰时段结束', summary.text);
    }
  }

  /**
   * 「先别催」到期（P5-04）：期间压住了待办提醒才出，合成一条，不逐条补弹；到期落在 23:00–09:00 的顺延到 09:00；
   * 那时有免打扰的照免打扰算（走 remind）。一条「先别催」只出一次。
   */
  private holdSummaries(): void {
    const now = this.now();
    for (const pref of this.store.preferences.active()) {
      if (pref.topic !== 'notify.hold' || pref.validUntil === null || Date.parse(pref.validUntil) > now.getTime()) continue;
      const due = holdSummaryAt(pref)!;
      if (now < due || now.getTime() - due.getTime() > SUMMARY_LATE_MS) continue;
      const key = `hold-summary:${pref.id}`;
      if (this.seen(key)) continue;
      const held = this.store.focus
        .touchedSince(pref.createdAt)
        .filter((d) => d.held && !d.acknowledgedAt && !d.resolvedAt && isReminder(d) && d.createdAt <= pref.validUntil! && this.covers(pref, d));
      if (!held.length) continue;
      const body = `「${pref.text}」到期了，这段时间压住的提醒 ${held.length} 条：${held.map((d) => d.title).join('；')}`;
      this.remind({ key, workspaceId: pref.workspaceId ?? '', sessionId: null, title: '先别催的提醒', body });
    }
  }

  /** 看过就记下（内存）；投递记录里已有的也算看过（重启后不重出）。 */
  private seen(key: string): boolean {
    if (this.checked.has(key)) return true;
    this.checked.add(key);
    return this.store.focus.delivery(key) !== undefined;
  }

  /** 长期的规则管所有事项，项目的只管那个项目的。 */
  private covers(pref: PreferenceRecord, d: DeliveryRecord): boolean {
    return pref.scope === 'long' || d.workspaceId === pref.workspaceId;
  }

  /** 规则时段的摘要：登记投递记录（挡重复），像手动免打扰结束一样发（不在电脑前时也发到单聊）。 */
  private send(key: string, pref: PreferenceRecord, title: string, body: string): void {
    const m: MatterInput = { key, class: 'result', workspaceId: pref.workspaceId ?? '', taskId: null, sessionId: null, title, body };
    this.store.focus.track({ matterKey: key, class: 'result', workspaceId: m.workspaceId, taskId: null, sessionId: null, title });
    this.lastSummary = body;
    this.interrupt(m, null, true);
  }

  /** 没回的候选到期清掉：一小时最多一次。 */
  private prune(): void {
    const nowMs = this.now().getTime();
    if (!this.deps.pruneCandidates || nowMs - this.lastPrune < PRUNE_EVERY_MS) return;
    this.lastPrune = nowMs;
    this.deps.pruneCandidates();
  }

  /** 「我知道了」：这一条之后静默，问题解决时仍更新同一条。 */
  acknowledge(matterKey: string): void {
    this.store.focus.acknowledge(matterKey);
  }

  private exception(input: FocusInput['exceptions'][number]): FocusException {
    if (input.kind === 'all') return { kind: 'all', id: '', label: '所有项目' };
    const { kind, id } = input;
    if (kind === 'workspace') {
      const w = this.store.tasks.getWorkspace(id);
      if (!w) throw new CodedError('not_found', '项目不存在');
      return { kind, id, label: `项目「${w.name}」` };
    }
    const t = this.store.tasks.getTask(id);
    if (!t) throw new CodedError('not_found', '任务不存在');
    return { kind, id, label: `任务「${t.title}」` };
  }

  // ---- 事件 → 事项 ----

  onEvents(events: PersistentEvent[]): void {
    for (const event of events) {
      try {
        this.onEvent(event);
      } catch (error) {
        this.deps.log(`delivery ${event.type} failed: ${(error as Error).message}`);
      }
    }
  }

  private onEvent(event: PersistentEvent): void {
    const { store } = this;
    switch (event.type) {
      case 'question.created': {
        const q = store.questions.get(event.aggregateId);
        const session = q && store.coordinator.getMainSession(q.sessionId);
        // 外部会话的问题由渠道发回原会话
        if (!q || !session || q.delivery !== 'desktop') return;
        // 系统通知和发到手机的提醒都不带敏感路径（AU-06 按渠道裁剪）：问题原文在桌面对话里看
        const body = q.items.some((i) => i.sensitive) ? `有 ${q.items.length} 项要你决定，其中有敏感路径：需到桌面确认` : clip(q.text);
        return this.consider({ key: `question:${q.id}`, class: 'decision', workspaceId: session.workspaceId, taskId: null, sessionId: q.sessionId, title: '协调助手在问你', body });
      }
      case 'question.closed':
        return store.focus.resolve(`question:${event.aggregateId}`);
      case 'user_action.changed': {
        // 「需要你做」卡片（E1 3.3.1）：和问题一样打断一次，免打扰照旧；卡片关了这一条就解决了
        const key = `action:${event.aggregateId}`;
        if (event.payload.status !== 'open') return store.focus.resolve(key), store.focus.resolve(`action-24h:${event.aggregateId}`);
        const action = store.userActions.get(event.aggregateId);
        // 连着外部聊天的对话：卡片由渠道发到那个聊天，那一条就是那次提醒
        if (!action || store.channels.conversationOfMainSession(action.sessionId)) return;
        return this.consider({ key, class: 'decision', workspaceId: action.workspaceId, taskId: action.taskId, sessionId: action.sessionId, title: '需要你做', body: clip(action.title) });
      }
      case 'mention.changed':
        return this.judging(event.aggregateId);
      case 'run.status_changed':
        // 交到了的 @ 那一轮失败、被叫停：宿主判不了，等你判定
        if (event.payload.to === 'failed' || event.payload.to === 'cancelled') for (const m of store.mentions.ofRun(event.aggregateId)) this.judging(m.id);
        return;
      case 'plan.proposed': {
        const plan = store.plans.getPlan(event.aggregateId);
        const task = plan && this.desktopTask(plan.taskId);
        // 简单计划会自动确认，属于「结果与进度」，不打断
        if (!plan || !task || plan.autoConfirmAt) return;
        return this.consider({ key: `plan:${plan.id}`, class: 'decision', workspaceId: task.workspaceId, taskId: task.id, sessionId: this.deps.sessionOfTask(task.id) ?? null, title: '计划等你确认', body: `任务 #${taskRef(task.id)}「${clip(task.title, 40)}」第 ${plan.revision} 版计划` });
      }
      case 'plan.status_changed':
        if (event.payload.to !== 'proposed') store.focus.resolve(`plan:${event.aggregateId}`);
        return;
      case 'subtask.status_changed': {
        const { to } = event.payload;
        const key = `blocker:${event.aggregateId}`;
        if (to === 'succeeded' || to === 'cancelled' || to === 'review') return store.focus.resolve(key);
        if (to !== 'blocked' && to !== 'failed') return;
        return this.blocker(event.aggregateId, to === 'failed' ? '失败' : '阻塞', event.payload.reason ?? null);
      }
      case 'gate.decided':
        // 和对话里的节点决定卡片同一套说法（decisionHead）：按结局写，原因原样带上；没写结局的按「卡住」
        if (event.payload.outcome === 'human') this.blocker(event.aggregateId, event.payload.kind === 'unmet' ? '没有达成，要你决定' : '卡住了，要你处理', event.payload.reason ?? null);
        return;
      case 'task.status_changed': {
        if (event.payload.to !== 'succeeded') return;
        const task = this.desktopTask(event.aggregateId);
        if (!task) return;
        return this.consider({ key: `done:${task.id}`, class: 'result', workspaceId: task.workspaceId, taskId: task.id, sessionId: this.deps.sessionOfTask(task.id) ?? null, title: '任务完成', body: `#${taskRef(task.id)}「${clip(task.title, 60)}」` });
      }
      case 'approval.decided': {
        // 免打扰期间过期的审批进结束摘要（有效期照旧，这是安全约束）
        if (event.payload.status !== 'expired') return;
        const approval = store.runs.getApproval(event.aggregateId);
        const run = approval && store.runs.getRun(approval.runId);
        const subtask = run && store.tasks.getSubtask(run.subtaskId);
        const task = subtask && store.tasks.getTask(subtask.taskId);
        if (!approval || !task || !this.quiet(task.workspaceId)) return;
        const key = `expired:${approval.id}`;
        // 免打扰结束的摘要可能发到手机：按通知裁剪（敏感路径不露）
        store.focus.track({ matterKey: key, class: 'decision', workspaceId: task.workspaceId, taskId: task.id, sessionId: null, title: clip(approvalView(approval, 'notification').change, 60) });
        store.focus.markHeld(key);
        store.focus.resolve(key);
        return;
      }
      default:
        return;
    }
  }

  /** 桌面建的任务（外部建的由渠道发回原会话；协调助手主会话的载体任务不算）。 */
  private desktopTask(taskId: string) {
    const task = this.store.tasks.getTask(taskId);
    return task && task.kind !== 'conversation' && !task.originConversationId ? task : undefined;
  }

  /** 等你判定的 @（AU-10）：和「需要你做」卡片同一套，打断一次，免打扰照旧；判了（或不用判了）这一条就解决了。 */
  private judging(mentionId: string): void {
    const key = `judge:${mentionId}`;
    const mention = this.store.mentions.get(mentionId);
    const task = mention && this.store.tasks.getTask(mention.taskId);
    if (!mention || !task || !awaitsUser(this.store, mention)) return this.store.focus.resolve(key);
    const body = `#${taskRef(task.id)}「${clip(task.title, 40)}」${judgingReason(this.store, mention)}`;
    this.consider({ key, class: 'decision', workspaceId: task.workspaceId, taskId: task.id, sessionId: this.deps.sessionOfTask(task.id) ?? null, title: '等你判定', body });
  }

  /** 同一个子任务的重复失败合并成一条，只打断一次。 */
  private blocker(subtaskId: string, what: string, reason: string | null): void {
    const subtask = this.store.tasks.getSubtask(subtaskId);
    const task = subtask && this.desktopTask(subtask.taskId);
    if (!subtask || !task) return;
    const body = `#${taskRef(task.id)}「${clip(task.title, 40)}」${what}${reason ? `：${clip(reason, 60)}` : ''}`;
    this.consider({ key: `blocker:${subtask.id}`, class: 'blocker', workspaceId: task.workspaceId, taskId: task.id, sessionId: this.deps.sessionOfTask(task.id) ?? null, title: '任务卡住了', body });
  }

  /**
   * 到点的待办提醒、错过事项汇总（P5-03，监督 12-18 定）：按结果类走免打扰（静默的进结束摘要）；只主动打扰一端：
   * 桌面在用（没锁屏、没空闲、界面开着）打扰桌面，否则发已绑定的单聊，没有可发的就留在桌面。quiet：只记下、不打扰。
   * 返回这次怎么处理的。
   */
  remind(m: Omit<MatterInput, 'class' | 'taskId'>, quiet = false, origin: string | null = null): 'desktop' | 'channel' | 'held' | 'quiet' | 'skipped' {
    const matter: MatterInput = { ...m, class: 'result', taskId: null };
    const record = this.store.focus.track({ matterKey: m.key, class: 'result', workspaceId: m.workspaceId, taskId: null, sessionId: m.sessionId, title: m.body });
    if (record.acknowledgedAt || record.resolvedAt || !interruptsLeft(record.interrupts, false)) return 'skipped';
    if (quiet) return 'quiet';
    // 「先别催」：待办提醒不主动打断，记下等到期合成一条（P5-04）
    if (activeHold(this.store.preferences.active(), m.workspaceId || null, this.now())) return this.store.focus.markHeld(m.key), 'held';
    const decision = mayInterrupt(this.focusFor(m.workspaceId), { class: 'result', workspaceId: m.workspaceId, taskId: null }, this.now().getTime());
    if (!decision.interrupt) return this.store.focus.markHeld(m.key), 'held';
    const presence = this.deps.presence();
    const away = presence.locked || presence.idle || !presence.uiRunning;
    const card: Card = { title: m.title, tone: 'info', lines: m.body.split('\n'), buttons: [] };
    const subject = `delivery:${m.key}`;
    if (away && (this.deps.toOnePhone ? this.deps.toOnePhone(card, subject, origin) : this.deps.toPhone(card, subject))) {
      this.store.focus.recordInterrupt(m.key, 'channel', decision.why);
      return 'channel';
    }
    this.store.focus.recordInterrupt(m.key, 'desktop', decision.why);
    this.deps.publishEphemeral({ type: 'delivery.interrupt', matterKey: m.key, title: m.title, body: m.body, why: decision.why, sessionId: m.sessionId, taskId: null, sensitive: presence.locked });
    return 'desktop';
  }

  private consider(m: MatterInput): void {
    const record = this.store.focus.track({ matterKey: m.key, class: m.class, workspaceId: m.workspaceId, taskId: m.taskId, sessionId: m.sessionId, title: m.body });
    if (record.acknowledgedAt || record.resolvedAt || !interruptsLeft(record.interrupts, false)) return;
    const decision = mayInterrupt(this.focusFor(m.workspaceId), { class: m.class, workspaceId: m.workspaceId, taskId: m.taskId }, this.now().getTime());
    if (!decision.interrupt) return this.store.focus.markHeld(m.key);
    this.interrupt(m, decision.why, false);
  }

  /**
   * 打断一次：桌面弹通知（窗口在前台时由桌面自己决定不弹）；
   * 不在电脑前时，免打扰例外和结束摘要按「平时的出口」发到已绑定的单聊（要你决定的照旧由渠道按升级规则发）。
   */
  private interrupt(m: MatterInput, why: string | null, untracked: boolean): void {
    const presence = this.deps.presence();
    const away = presence.locked || presence.idle || !presence.uiRunning;
    const outward = away && (why !== null || untracked);
    const sent = outward && this.deps.toPhone({ title: m.title, tone: m.class === 'blocker' ? 'warning' : 'info', lines: [...(why ? [`为什么现在提醒：${why}`] : []), ...m.body.split('\n')], buttons: [] }, `delivery:${m.key}`);
    if (!untracked) this.store.focus.recordInterrupt(m.key, sent ? 'channel' : 'desktop', why);
    this.deps.publishEphemeral({ type: 'delivery.interrupt', matterKey: m.key, title: m.title, body: m.body, why, sessionId: m.sessionId, taskId: m.taskId, sensitive: presence.locked });
  }

  /** 摘要：head 一行，下面按类列被压住的（打断过的你已经知道了；已解决的不再列）。held = 列出来的被压住的条数。 */
  private summarize(head: string, touched: DeliveryRecord[], fromIso: string): { text: string; held: number } {
    const list = (items: DeliveryRecord[]) => items.map((d) => d.title).join('；');
    const held = touched.filter((d) => d.held && !d.acknowledgedAt);
    const done = held.filter((d) => d.matterKey.startsWith('done:'));
    const expired = held.filter((d) => d.matterKey.startsWith('expired:'));
    const waiting = held.filter((d) => d.class === 'decision' && !d.resolvedAt && !d.matterKey.startsWith('expired:'));
    const blocked = held.filter((d) => d.class === 'blocker' && !d.resolvedAt);
    const reminders = held.filter(isReminder);
    // 只算这段期间因例外打断过的（why 会从上次留下来）
    const broke = touched.filter((d) => d.why !== null && d.lastInterruptAt !== null && d.lastInterruptAt >= fromIso);
    const lines = [head];
    if (done.length) lines.push(`完成了 ${done.length} 个任务：${list(done)}`);
    if (waiting.length) lines.push(`在等你 ${waiting.length} 件：${list(waiting)}（在原对话里直接回复就行）`);
    if (blocked.length) lines.push(`卡住了 ${blocked.length} 个：${list(blocked)}`);
    if (reminders.length) lines.push(`到点的提醒 ${reminders.length} 条：${list(reminders)}`);
    if (expired.length) lines.push(`期间过期 ${expired.length} 个审批（已自动拒绝，需要的话让协调助手重新发起）：${list(expired)}`);
    if (broke.length) lines.push(`例外打断了你 ${broke.length} 件事：${list(broke)}`);
    const shown = done.length + waiting.length + blocked.length + reminders.length + expired.length;
    if (lines.length === 1) lines.push('期间没有需要你知道的事。');
    return { text: lines.join('\n'), held: shown };
  }
}
