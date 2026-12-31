import type { Card, DeliveryRecord, EphemeralEvent, FocusException, FocusMode, FocusState, FocusView, MatterClass, OutboxPort, PersistentEvent, PreferenceRecord, QuietRule, StorePort } from '@paldock/contracts';
import { CodedError } from '@paldock/contracts';
import { activeHold, activeQuietRules, approvalView, dailyCap, effectiveFocus, focusEndReceipt, managesIn, rulesToldIn, PROACTIVITY, startOfLocalDay, focusActive, holdSummaryAt, interruptsLeft, LATE_MS, momentText, lastEndedWindow, MAX_FOCUS_MS, mayInterrupt, quietRuleProblem, quietRulesText, skipEntries, taskRef, type DesktopPresence, type RuleFocus, type SkippedRules } from '@paldock/domain';
import { privateSession } from './landing-session.js';
import { isPersonalSpace } from './personal-space.js';
import { beforeRestore } from './restore-cutoff.js';
import { HOST_SOURCE } from './stop-service.js';
import { staleUserActions } from './user-actions.js';
import { awaitsUser, judgingReason } from './requirement-change.js';

/**
 * 提醒投递与免打扰（P4-02 / P4-09，规则见 docs/phases/p4-desktop-pet/plan.md「打扰与审批的统一规则」）。
 * - 每个事项一条投递记录：桌面来源的事项最多主动打断一次（系统通知 / 桌宠气泡），重启后不重弹；
 * - 免打扰期间要你决定的和结果都留在会话（单聊升级由 ChannelNotifier 按事项所在的项目看 quiet(工作区)），只有点名例外里的阻塞打断一次；
 * - 偏好里的通知规则（P5-04）：时段里按 effectiveFocus 合成的免打扰算；「先别催」压住待办提醒。
 * - 压住的事只告诉一次，在不再有任何免打扰（手动的、通知时段、先别催）管着它的那一刻，合成一份摘要（监督审 55ed1ba K1）；
 *   手动的结束时照旧总给一份，除非规则时段还在管、又没有放出来的事。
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
  /**
   * 巡检「叫你」那一档的出口（P5 第三片）：只发一个绑定的单聊，卡片按选中的那个单聊现拼（按钮的令牌属于那个单聊）。
   * 没有可发的返回 false。缺省时不发单聊，只打扰桌面。
   */
  toWatchPhone?(build: (conversationId: string) => Card, subject: string): boolean;
  /** 有没有桌面连着；缺省当有。 */
  listening?(): boolean;
  /** 往手机上发、还排着没发出去的（P6-05）：看有哪些主题，把确定没发出去的一条拿回来。缺省时不撤回。 */
  unsent?: Pick<OutboxPort, 'waiting' | 'takeBack' | 'unsure'>;
  /** 发给手机的这个主题还值得说吗（做完了、处理掉了就不说）；缺省都值得。 */
  wanted?: (subject: string) => boolean;
  now?: () => Date;
  /** 检查免打扰是否到点的间隔（缺省 30 秒）。 */
  tickMs?: number;
  /** 没回的候选到期清掉（P5-04，tick 里一小时最多一次）。 */
  pruneCandidates?: () => void;
  /** 免打扰可能开始或结束了（设了、你关了、到点、时段放出压住的事）：简报看一眼要不要存快照、出那一份（P5 第四片）。 */
  focusChanged?: () => void;
  /** 前台有全屏程序（只有 Windows 报，macOS 永远不忙；P5 第四片）。缺省不忙。 */
  busy?: () => boolean;
}

export interface FocusInput {
  minutes: number;
  mode: FocusMode;
  exceptions: ({ kind: 'all' } | { kind: 'workspace' | 'task'; id: string })[];
}

/**
 * 巡检和关注规则要告诉你的一件事（P5 第三片，监督答复一）：
 * - call「叫你」：标题「要叫你：…」，警示色，只打扰一端（桌面在用打扰桌面，不在就发一个单聊）；
 * - recovered「恢复了」：和失败走同一条路，普通色；
 * - tell「告诉你」、trouble「巡检出事」：只打扰桌面。
 * what 进投递记录和免打扰结束的摘要（摘要会经 set_focus 交给协调助手），body 是桌面通知的正文：两样都要宿主写，不带外部文字。
 */
export interface WatchMatter {
  /** 「叫你」那一档以 CALL_KEY 开头，别的几档以 INSPECT_KEY 开头。 */
  key: string;
  tier: 'call' | 'recovered' | 'tell' | 'trouble';
  workspaceId: string;
  what: string;
  body: string;
}

const WATCH_HEAD: Record<WatchMatter['tier'], string> = { call: '要叫你：', recovered: '恢复了：', tell: '巡检：', trouble: '巡检：' };
/** 「叫你」那一档的事项键前缀：摘要里单列一行，排最前。 */
export const CALL_KEY = 'call:';
/** 巡检别的几档（告诉你、恢复了、出事）的事项键前缀。 */
export const INSPECT_KEY = 'inspect:';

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
const PRUNE_EVERY_MS = 3_600_000;
/** 普通消息发出后等桌面回报多久（过了的回报不记）。 */
const SHOWN_WAIT_MS = 10 * 60_000;
/** 免打扰里照响的提醒，弹出来时写明的原因。 */
const RING_WHY = '你说过这条到点照响';
/** 简报的事项键前缀（桌面通知用 brief:<编号>）。 */
export const BRIEF_KEY = 'brief:';
/** 删掉或暂停的「先别催」留标题多久（放出来时写「「今天别催我」删掉了。」）。 */
const STOPPED_HOLD_KEEP_MS = 24 * 3_600_000;
/** 发到手机的消息的主题 = 这个 + 事项键。 */
const SUBJECT = 'delivery:';
/** 没发出去可以改在电脑上说的：到点提醒、错过的提醒、巡检、免打扰结束的摘要。 */
const TAKEN_BACK_KEYS = ['todo:', 'todo-missed:', CALL_KEY, INSPECT_KEY, 'focus-summary:'];
/** 「不确定手机上收到没有」说过了的记号；一次最多列几条；多久以前的不再说。 */
const UNSURE_KEY = 'unsure:';
const UNSURE_SHOWN = 3;
const UNSURE_KEEP_MS = 7 * 24 * 3_600_000;
const isReminder = (d: DeliveryRecord) => d.matterKey.startsWith('todo:') || d.matterKey.startsWith('todo-missed:');

const viewKey = (v: FocusView) => JSON.stringify([v.active, v.mode, v.until, v.rules]);

/** 一份摘要的标题行：最后结束的那个免打扰；from 起算「例外打断了你几件事」。 */
interface Ending {
  key: string;
  title: string;
  head: string;
  /** 「例外打断了你几件事」从这时算起；null：不写那一行（「先别催」那类、找不到结束的那类，L2）。 */
  from: string | null;
}

/** 告诉他的那一份：text 是全文；here 是写进项目对话的那一份，elsewhere 是没写进去的别处的件数。 */
interface Told {
  text: string;
  here: string;
  elsewhere: number;
}

export class DeliveryService {
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | undefined;
  private lastSummary: string | null = null;
  /** 上次告诉桌面的显示（K4）；启动时没有，第一次 tick 只记下。 */
  private shown: string | undefined;
  /** 上一次看哪些压住的事可以放（tick）的时刻：比它早结束的免打扰放不出这一次的事，不能当标题（L2）。 */
  private checkedAt: number | undefined;
  /** 上次看到还在管的「先别催」；删掉、暂停了的标题（K2）。 */
  private holds = new Map<string, PreferenceRecord>();
  private readonly stoppedHolds = new Map<string, Ending & Pick<PreferenceRecord, 'scope' | 'workspaceId'> & { at: number }>();
  private lastPrune = 0;
  /** 桌面报过人在不在（没报过的时候当成在，不能据此把手机上的撤回来）。 */
  private reported = false;
  /** 免打扰结束的摘要里，当时在电脑上就能读到正文的（没锁屏）；重启后不记得，当作没读到。 */
  private readonly readable = new Set<string>();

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
    for (const [what, work] of [
      ['take back', () => this.takeBack()],
      ['unsure', () => this.tellUnsure()],
      ['release', () => this.releaseDue()],
      ['remind', () => this.remindStale()],
      ['prune', () => this.prune()],
      ['busy', () => this.releaseBusy()],
      ['announce', () => this.announce()],
    ] as const) {
      try {
        work();
      } catch (error) {
        this.deps.log(`delivery ${what} failed: ${(error as Error).message}`);
      }
    }
  }

  /** 桌面报了人在不在：在的话，手机上还没发出去的改在电脑上说。 */
  presenceChanged(): void {
    this.reported = true;
    try {
      this.takeBack();
      this.tellUnsure();
      this.sayHere();
    } catch (error) {
      this.deps.log(`delivery take back failed: ${(error as Error).message}`);
    }
  }

  /**
   * 断网时排在手机那边、确定没发出去的提醒和巡检（P6-05）：免打扰已经在管的，撤回来压着，进结束时的摘要；
   * 人已经在电脑前的，撤回来在电脑上说一次，写明是几点的。免打扰结束那份摘要当时电脑上也弹过（interrupt）：
   * 那时没锁屏、读得到正文的只撤手机的；锁着屏的弹出来只有一句「有一件事需要你」，要带正文再说。
   * 要你决定的不撤：电脑上一直都在，处理掉了就不发（ChannelNotifier.wanted）。
   */
  private takeBack(): void {
    const { unsent } = this.deps;
    if (!unsent) return;
    const here = this.here();
    for (const key of TAKEN_BACK_KEYS.flatMap((prefix) => unsent.waiting(`${SUBJECT}${prefix}`)).map((s) => s.slice(SUBJECT.length))) {
      const record = this.store.focus.delivery(key);
      const hold = record !== undefined && this.heldNow(record);
      if (!hold && !here) continue;
      // 摘要没有记录：他又开了免打扰就先留着，结束了再说
      if (!record && this.quiet()) continue;
      this.store.transaction(() => {
        const item = unsent.takeBack(`${SUBJECT}${key}`);
        if (!item || this.readable.has(key)) return;
        if (record) {
          this.store.focus.takeBack(key);
          if (hold) return this.store.focus.markHeld(key);
          this.store.focus.recordInterrupt(key, 'desktop', record.why);
        }
        const [now, sent] = [this.now(), new Date(item.createdAt)];
        // 巡检发到手机的卡片可以带外部文字，电脑上只写宿主记下的那一句
        const body = record && !isReminder(record) ? record.title : item.card.lines.join('\n');
        const late = now.getTime() - sent.getTime() < LATE_MS ? '' : `\n（${momentText(sent, now)} 的，手机上没发出去）`;
        this.deps.publishEphemeral({ type: 'delivery.interrupt', matterKey: key, title: item.card.title, body: `${body}${late}`, why: record?.why ?? null, sessionId: record?.sessionId ?? null, taskId: record?.taskId ?? null, sensitive: false });
      });
    }
  }

  /**
   * 发给手机、不确定到了没有的提醒：人在电脑前时说一次，几条合成一句，不重发（P6-05）。
   * 说过没有记在投递记录里（UNSURE_KEY + outbox 编号），重启也不重说；只有提醒这样，别的在设置的渠道那一块里列着。
   */
  private tellUnsure(): void {
    const { unsent } = this.deps;
    if (!unsent || !this.here()) return;
    const fresh = unsent.unsure(UNSURE_KEEP_MS).filter(({ id, subject, createdAt }) => {
      if (!subject?.startsWith(`${SUBJECT}todo`) || beforeRestore(this.store, createdAt) || this.store.focus.delivery(`${UNSURE_KEY}${id}`)) return false;
      const record = this.store.focus.delivery(subject.slice(SUBJECT.length));
      return record !== undefined && !record.acknowledgedAt && !record.resolvedAt && !this.heldNow(record) && (this.deps.wanted?.(subject) ?? true);
    });
    if (fresh.length === 0) return;
    const now = this.now();
    const what = fresh.map(({ createdAt, card, subject }) => `${momentText(new Date(createdAt), now)} ${subject!.startsWith(`${SUBJECT}todo:`) ? clip(card.lines[0] ?? card.title, 40) : card.title}`);
    this.store.transaction(() => {
      for (const { id } of fresh) {
        this.store.focus.track({ matterKey: `${UNSURE_KEY}${id}`, class: 'result', workspaceId: '', taskId: null, sessionId: null, title: '不确定手机上收到没有的提醒' });
        this.store.focus.recordInterrupt(`${UNSURE_KEY}${id}`, 'desktop', null);
        this.store.focus.resolve(`${UNSURE_KEY}${id}`);
      }
    });
    const rest = what.length > UNSURE_SHOWN ? `；还有 ${what.length - UNSURE_SHOWN} 条` : '';
    this.deps.publishEphemeral({ type: 'delivery.interrupt', matterKey: `${UNSURE_KEY}${fresh.at(-1)!.id}`, title: '不确定手机上收到没有', body: `有 ${what.length} 条提醒不确定手机上收到没有：${what.slice(0, UNSURE_SHOWN).join('；')}${rest}`, why: null, sessionId: null, taskId: null, sensitive: false });
  }

  /** 等他在电脑前时说的那一句。 */
  private waitingHere?: { key: string; title: string; body: string } | undefined;

  /** 只在电脑上说一次：人已经在就现在说，不在就等桌面报他在了再说；免打扰时不弹，也不往手机发（正文在对话里都有）。 */
  tellHere(what: { key: string; title: string; body: string }): void {
    this.waitingHere = what;
    this.sayHere();
  }

  /** 桌面刚连上时也调一次：它报在不在常常比连上早，那时说了没人听见。 */
  sayHere(): void {
    const what = this.waitingHere;
    if (!what || !this.here() || this.deps.listening?.() === false) return;
    this.waitingHere = undefined;
    this.store.focus.track({ matterKey: what.key, class: 'result', workspaceId: '', taskId: null, sessionId: null, title: what.body });
    if (!mayInterrupt(this.focusFor(''), { class: 'result', workspaceId: '', taskId: null }, this.now().getTime()).interrupt) return void this.store.focus.resolve(what.key);
    this.store.focus.recordInterrupt(what.key, 'desktop', null);
    this.store.focus.resolve(what.key);
    this.deps.publishEphemeral({ type: 'delivery.interrupt', matterKey: what.key, title: what.title, body: what.body, why: null, sessionId: null, taskId: null, sensitive: false });
  }

  /** 人就在电脑前（桌面报过才算）。 */
  private here(): boolean {
    const presence = this.deps.presence();
    return this.reported && presence.uiRunning && !presence.locked && !presence.idle;
  }

  /** 这条提醒、巡检此刻有没有免打扰（手动的、通知时段、先别催）管着，和投递时同一个判断。 */
  private heldNow(d: DeliveryRecord): boolean {
    if (isReminder(d) && activeHold(this.store.preferences.active(), d.workspaceId || null, this.now())) return true;
    return !mayInterrupt(this.focusFor(d.workspaceId), { class: d.class, workspaceId: d.workspaceId, taskId: d.taskId, watchCall: d.matterKey.startsWith(CALL_KEY) }, this.now().getTime()).interrupt;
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
      rules: this.rulesText(hits),
      lastSummary: this.lastSummary,
    };
  }

  private rulesText(hits: readonly RuleFocus[], here: string | null = null): string[] {
    return quietRulesText(hits, (id) => `项目「${this.store.tasks.getWorkspace(id)?.name ?? '已删除的项目'}」`, here);
  }

  /** 此刻在管的通知规则（你亲口说结束时「这次先关掉」的就是这几条，回执点名，P5 第四片包 3）。here：写进哪个项目的对话。 */
  private rulesInForce(here: string | null): SkippedRules {
    const rules = activeQuietRules(this.store.preferences.active(), this.now()).map((h) => h.pref);
    const told = here === null ? rules : rules.filter((p) => managesIn(p, here));
    return { texts: rulesToldIn(told, here).map((p) => p.text), far: rules.length - told.length };
  }

  set(input: FocusInput): FocusView {
    this.deps.publish(this.store.focus.set(this.draft(input)).events);
    const view = this.remember();
    this.deps.focusChanged?.();
    return view;
  }

  /** 结果类的事此刻会不会被免打扰压住（简报按个人空间问，P5 第四片）。 */
  holdsResult(workspaceId: string): boolean {
    return !mayInterrupt(this.focusFor(workspaceId), { class: 'result', workspaceId, taskId: null }, this.now().getTime()).interrupt;
  }

  /**
   * 桌面（左栏、设置首页、桌宠、托盘）跟着变（监督审 55ed1ba K4）：算出来的显示和上次告诉桌面的不一样，就记一个 focus.changed，
   * 桌面收到后重查。tick（时段开始、结束）、规则改了（preference.changed）、你关掉之后都看一次。
   */
  private announce(): void {
    const view = this.view();
    const key = viewKey(view);
    if (key === this.shown) return;
    const first = this.shown === undefined;
    this.shown = key;
    if (!first) this.deps.publish([this.store.focus.announce(view.active, view.until)]);
  }

  /** 手动的设了 / 清了：仓库已经发了 focus.changed，只记下现在的显示，不再另发。 */
  private remember(): FocusView {
    const view = this.view();
    this.shown = viewKey(view);
    return view;
  }

  /** 按选项算出的免打扰（不保存）：设置首页的预览（AU-07）和 set 共用，保证预览说的就是保存后的。 */
  draft(input: FocusInput): Omit<FocusState, 'setAt'> {
    const ms = input.minutes * 60_000;
    if (!(ms > 0 && ms <= MAX_FOCUS_MS)) throw new CodedError('bad_request', '免打扰最长 24 小时');
    const exceptions = input.mode === 'silent' ? [] : input.exceptions.map((e) => this.exception(e));
    return { mode: input.mode, until: new Date(this.now().getTime() + ms).toISOString(), exceptions };
  }

  /**
   * 你结束免打扰（桌面按钮、设置、托盘、渠道命令）：手动的清掉；规则时段在管的「这次先关掉」——此刻在管的每一条各自跳到
   * 它这个时段结束，第二天照常（P5-04）。压住的、现在没有别的免打扰管着的事当场合成一份告诉你，原时段结束时不再出（K1）。
   * skipRules = false：只结束手动的，规则时段照管（助手的 set_focus(0) 不是你这一轮亲口说的，K6）。
   */
  end(skipRules = true): FocusView {
    return this.finish(skipRules, null).view;
  }

  /**
   * 在一段对话里结束（宿主认的「结束免打扰」、协调助手的 set_focus(0)）：返回写进那段对话的说法。个人空间里照原样写全；
   * 项目对话里只写这个项目的，别的项目的和个人的只写几件、几条，全文另放一份到个人空间的对话（通知那份他正看着窗口时不弹，不能只靠它）。
   */
  endIn(workspaceId: string | null, skipRules = true): { active: boolean; summary: string | null; rules: string[]; skipped: SkippedRules } {
    const here = workspaceId === null || isPersonalSpace(this.store, workspaceId) ? null : workspaceId;
    const [skipped, full] = [here, null].map((where) => (skipRules ? this.rulesInForce(where) : { texts: [], far: 0 })) as [SkippedRules, SkippedRules];
    const { view, told } = this.finish(skipRules, here);
    if (here !== null && told?.elsewhere) {
      const session = privateSession(this.store, this.deps.publish);
      const body = `你在项目「${this.store.tasks.getWorkspace(here)?.name ?? ''}」的对话里结束了免打扰，全文在这里：\n${focusEndReceipt(true, told.text, [], full)}`;
      // 只留在桌面上的这段对话里：手机那边走通知那份
      if (session) this.deps.publish(this.store.messages.append(session.sessionId, 'system', body, null, null, null, HOST_SOURCE).events);
    }
    const hits = view.active ? activeQuietRules(this.store.preferences.active(), this.now()) : [];
    return { active: view.active, summary: here === null ? view.lastSummary : (told?.here ?? null), rules: here === null ? view.rules : this.rulesText(hits, here), skipped };
  }

  private finish(skipRules: boolean, here: string | null): { view: FocusView; told: Told | null } {
    const manual = this.finishManual();
    const now = this.now();
    const hits = skipRules ? activeQuietRules(this.store.preferences.active(), now) : [];
    if (hits.length) this.deps.publish(this.store.preferences.skip(skipEntries(hits.map((h) => h.pref), now)));
    const from = hits.length ? new Date(Math.min(...hits.map((h) => h.window.start.getTime()))).toISOString() : now.toISOString();
    const ending = manual ?? { key: `focus-summary:off:${now.toISOString()}`, title: '免打扰结束', head: '你关掉了免打扰。', from };
    // 手动的照旧总给一份（期间没事也说一句），除非规则还在管（只结束手动的那种）；只关了规则的，有放出来的才出
    const told = this.tell(this.releasable(), ending, manual !== undefined && activeQuietRules(this.store.preferences.active(), now).length === 0, here);
    this.announce();
    this.deps.focusChanged?.();
    // 这一下真的结束了什么：返回这一下的摘要，没出摘要就是空的，不拿上一次的（监督审 1cbaa19 L4）
    return { view: manual || hits.length ? { ...this.view(), lastSummary: told?.text ?? null } : this.view(), told };
  }

  /**
   * 每次 tick：手动的到点就结束；压住了、现在不再被任何免打扰管着的事合成一份告诉你，只清这几条（K1）。
   * 手动的到点时规则还在管、又没有放出来的事：不弹「免打扰结束」。
   */
  private releaseDue(): void {
    const state = this.store.focus.current();
    const manual = state && !focusActive(state, this.now().getTime()) ? this.finishManual() : undefined;
    const released = this.releasable();
    if (manual) this.tell(released, manual, activeQuietRules(this.store.preferences.active(), this.now()).length === 0);
    else if (released.length) this.tell(released, this.endingOf(released));
    this.checkedAt = this.now().getTime();
    if (manual || released.length) this.deps.focusChanged?.();
  }

  /** 手动免打扰结束（你关的或到点）：清掉，返回摘要的标题行（不发）。 */
  private finishManual(): Ending | undefined {
    const change = this.store.focus.clear();
    const state = change.record;
    this.deps.publish(change.events);
    if (!state) return undefined;
    this.remember();
    const end = state.until < this.now().toISOString() ? state.until : this.now().toISOString();
    return { key: `focus-summary:${state.setAt}`, title: '免打扰结束', head: `免打扰 ${clock(state.setAt)}–${clock(end)} 结束。`, from: state.setAt };
  }

  /** 压住了、此刻不再被任何免打扰（手动的、通知时段、先别催）管着的事：和投递时同一个判断（K1）。 */
  private releasable(): DeliveryRecord[] {
    const now = this.now();
    const manual = this.store.focus.current();
    const prefs = this.store.preferences.active();
    this.noteStoppedHolds(prefs, now);
    return this.store.focus.held().filter((d) => {
      const workspaceId = d.workspaceId || null;
      if (isReminder(d) && (activeHold(prefs, workspaceId, now) || this.nightHold(prefs, d, now))) return false;
      return mayInterrupt(effectiveFocus(manual, prefs, workspaceId, now)?.state, { class: d.class, workspaceId: d.workspaceId, taskId: d.taskId }, now.getTime()).interrupt;
    });
  }

  /** 「先别催」到期落在 23:00–09:00：到期前压住的那几条等到 09:00（K2）；到期以后新到点的提醒不受影响。 */
  private nightHold(prefs: readonly PreferenceRecord[], d: DeliveryRecord, now: Date): boolean {
    return prefs.some((p) => p.topic === 'notify.hold' && p.validUntil !== null && Date.parse(p.validUntil) <= now.getTime() && now < holdSummaryAt(p)! && d.createdAt <= p.validUntil && this.covers(p, d));
  }

  /**
   * 记下在管的「先别催」；上次还在、这次被删掉或暂停了的，留一个标题（「「今天别催我」删掉了。」），放出来时用（K2）。
   * 被新的顶掉的不留：它压住的跟新的一起放。重启后这份记录没了，标题退回一般的说法。
   */
  private noteStoppedHolds(prefs: readonly PreferenceRecord[], now: Date): void {
    const live = new Map(prefs.filter((p) => p.topic === 'notify.hold' && activeHold([p], p.workspaceId, now)).map((p) => [p.id, p]));
    for (const [id, p] of this.holds) {
      if (live.has(id)) continue;
      const status = this.store.preferences.get(id)?.status;
      const how = status === undefined ? '删掉了' : status === 'paused' ? '暂停了' : null;
      if (how) this.stoppedHolds.set(id, { at: now.getTime(), key: `focus-summary:hold:${id}`, title: '先别催的提醒', head: `「${p.text}」${how}。`, from: null, scope: p.scope, workspaceId: p.workspaceId });
    }
    this.holds = live;
    for (const [id, s] of this.stoppedHolds) if (now.getTime() - s.at > STOPPED_HOLD_KEEP_MS) this.stoppedHolds.delete(id);
  }

  /**
   * 放出来的这几件最后是被哪个免打扰放的：管着它们的通知时段（最近结束的那段）、到期的「先别催」（夜里到期按 09:00）、
   * 删掉或暂停的「先别催」里，结束得最晚的那个。一个结束能当标题，要它结束的时刻不早于它管的那几件里最早一件的记录时间，
   * 也不早于上一次 tick（那时还没放出来，说明不是它放的）；「先别催」只对提醒算（L2）。找不到时用一句什么时候都真的话。
   * 每份摘要的事项编号带放出的时刻，不和前一份重（L1：外部聊天里同一个编号是改那张卡片）。
   */
  private endingOf(released: readonly DeliveryRecord[]): Ending {
    const now = this.now();
    const stamp = now.toISOString();
    const candidates: { at: number; ending: Ending; covered: DeliveryRecord[]; stopped?: string }[] = [];
    const add = (at: number, ending: Ending, p: Pick<PreferenceRecord, 'scope' | 'workspaceId'>, onlyReminders: boolean, stopped?: string) => {
      const covered = released.filter((d) => this.covers(p, d) && (!onlyReminders || isReminder(d)));
      if (covered.length) candidates.push({ at, ending, covered, ...(stopped ? { stopped } : {}) });
    };
    for (const [id, s] of this.stoppedHolds) add(s.at, { key: `focus-summary:hold:${id}:${stamp}`, title: s.title, head: s.head, from: null }, s, true, id);
    for (const p of this.store.preferences.active()) {
      if (p.topic === 'notify.quiet' && p.scope !== 'session' && quietRuleProblem(p.rule) === null) {
        const w = lastEndedWindow(p.rule as QuietRule, now);
        const where = p.scope === 'project' ? `（项目「${this.store.tasks.getWorkspace(p.workspaceId ?? '')?.name ?? '已删除的项目'}」）` : '';
        if (w) add(w.end.getTime(), { key: `focus-summary:rule:${p.id}:${stamp}`, title: '免打扰时段结束', head: `按你的规则「${p.text}」${where}，${clock(w.start.toISOString())}–${clock(w.end.toISOString())} 这段结束了。`, from: w.start.toISOString() }, p, false);
      } else if (p.topic === 'notify.hold' && p.validUntil !== null && Date.parse(p.validUntil) <= now.getTime()) {
        add(holdSummaryAt(p)!.getTime(), { key: `focus-summary:hold:${p.id}:${stamp}`, title: '先别催的提醒', head: `「${p.text}」到期了。`, from: null }, p, true);
      }
    }
    const fits = candidates.filter((c) => c.at <= now.getTime() && (this.checkedAt === undefined || c.at > this.checkedAt) && c.covered.every((d) => Date.parse(d.createdAt) <= c.at));
    const last = fits.sort((a, b) => b.at - a.at)[0];
    if (last?.stopped) this.stoppedHolds.delete(last.stopped);
    return last?.ending ?? { key: `focus-summary:held:${stamp}`, title: '压住的事', head: '这几件之前压住了，现在没有免打扰管着：', from: null };
  }

  /** 长期的管所有事项，项目的只管那个项目的。 */
  private covers(pref: Pick<PreferenceRecord, 'scope' | 'workspaceId'>, d: DeliveryRecord): boolean {
    return pref.scope === 'long' || d.workspaceId === pref.workspaceId;
  }

  /**
   * 把放出来的这几件合成一份告诉你（桌面一条、不在电脑前时也发到单聊），只清这几条的标记；返回发出去的摘要。
   * 列不出东西（放出来的都已经解决了）时不出，always 时照旧出一份（手动免打扰结束的老行为）。
   */
  private tell(released: readonly DeliveryRecord[], ending: Ending, always = false, here: string | null = null): Told | null {
    this.store.focus.release(released.map((d) => d.matterKey));
    const summary = this.summarize(ending.head, released, ending.from);
    if (summary.held === 0 && !always) return null;
    this.lastSummary = summary.text;
    this.interrupt({ key: ending.key, class: 'result', workspaceId: '', taskId: null, sessionId: null, title: ending.title, body: summary.text }, null, true);
    return { text: summary.text, ...(here === null ? { here: summary.text, elsewhere: 0 } : this.toldIn(here, ending, released)) };
  }

  /** 写进这个项目对话的那一份：只列这个项目的，别处的只数件数。 */
  private toldIn(here: string, ending: Ending, released: readonly DeliveryRecord[]): Pick<Told, 'here' | 'elsewhere'> {
    const mine = this.summarize(ending.head, released, ending.from, (d) => d.workspaceId === here);
    const elsewhere = this.summarize(ending.head, released, ending.from, (d) => d.workspaceId !== here).listed;
    if (!elsewhere) return { here: mine.text, elsewhere };
    const rest = `别的项目的和个人的${mine.listed ? '还' : ''}有 ${elsewhere} 件，全文在个人空间的对话里。`;
    return { here: mine.listed ? `${mine.text}\n${rest}` : `${ending.head}\n这个项目没有压住的事；${rest}`, elsewhere };
  }

  // ---- 普通消息：忙时攒着、每日上限（P5 第四片，契约 contract-v2.md 第 3 节） ----

  /**
   * 普通消息（结果类、只打扰桌面的那一档：任务完成、巡检「告诉你」）这一次能不能弹：忙就攒着，过了当天上限就不弹。
   * 要你决定的、卡住的、「叫你」的、到点提醒、免打扰结束的摘要都不走这里。
   */
  private ordinaryGate(): 'busy' | 'cap' | null {
    if (this.deps.busy?.()) return 'busy';
    return this.capReached() ? 'cap' : null;
  }

  /**
   * 今天真的弹到你眼前的普通消息（桌面回报的：投递这边的、简报的）到上限了没有；按本机日期的零点清零。
   * 窗口在前台没弹的、锁屏时弹的、桌面没连上的都没有回报，不算（监督审 a7aa93f M1）。
   */
  capReached(): boolean {
    return this.shownToday() >= dailyCap(this.store.briefs.settings());
  }

  private shownToday(): number {
    const since = startOfLocalDay(this.now()).toISOString();
    return this.store.focus.ordinarySince(since) + this.store.briefs.notifiedSince(since);
  }

  /** 这一条要是弹到眼前了就用掉今天最后一个名额：正文末尾说一句（S3），不然后面安静下来分不清是没事还是被压了。 */
  lastSlotNote(): string {
    const cap = dailyCap(this.store.briefs.settings());
    return this.shownToday() === cap - 1 ? `\n今天主动告诉你的到上限了（${cap} 条），后面的不再弹，在对话和页面里看。` : '';
  }

  /** 服务自己发出去、标了普通消息、还在等桌面回报的键（发出时刻）；回报只认这些（重启后清空，晚到的回报不记）。 */
  private readonly awaitingShown = new Map<string, number>();

  /** 作为普通消息发出去：记下等回报，标上 ordinary，正文末尾按需说一句名额用完了。简报那边也走这里。 */
  ordinaryEvent(event: Extract<EphemeralEvent, { type: 'delivery.interrupt' }>): Extract<EphemeralEvent, { type: 'delivery.interrupt' }> {
    const nowMs = this.now().getTime();
    for (const [key, at] of this.awaitingShown) if (nowMs - at > SHOWN_WAIT_MS) this.awaitingShown.delete(key);
    this.awaitingShown.set(event.matterKey, nowMs);
    return { ...event, body: `${event.body}${this.lastSlotNote()}`, ordinary: true };
  }

  /** 桌面回报：这一条真的弹到眼前了（没锁屏、窗口不在前台）。只认等着回报的键；简报记到简报上，别的记到投递记录上。 */
  noteShown(matterKey: string): void {
    if (!this.awaitingShown.delete(matterKey)) return;
    if (matterKey.startsWith(BRIEF_KEY)) this.store.briefs.markNotified(matterKey.slice(BRIEF_KEY.length));
    else this.store.focus.markOrdinary(matterKey);
  }

  /** [from, to) 之间过了上限没弹的（简报那边的另数）。 */
  cappedBetween(from: string, to: string): number {
    return this.store.focus.cappedBetween(from, to);
  }

  /**
   * 忙时攒着的：不忙了马上放，还忙着就按主动程度的间隔（低 60、中 30、高 15 分钟）放一次，合成一条「刚才你在忙」。
   * 人不在电脑前（锁屏、空闲）时不放，继续攒着，回来以后第一次 tick 放（监督审 a7aa93f M4）。
   * 放的时候又被免打扰管着的交给免打扰（进结束的摘要）；合成的那一条也算一条普通消息，过了上限就不弹、不建，只把那几件记成过了上限。
   * 只打扰桌面。
   */
  private releaseBusy(): void {
    const held = this.store.focus.heldBusy();
    if (!held.length) return;
    const now = this.now();
    const presence = this.deps.presence();
    if (presence.locked || presence.idle || !presence.uiRunning) return;
    if (this.deps.busy?.() && now.getTime() - Date.parse(held[0]!.updatedAt) < PROACTIVITY[this.store.briefs.settings().proactivity].busyMs) return;
    this.store.focus.releaseOrdinary(held.map((d) => d.matterKey));
    const free = held.filter((d) => {
      const ok = mayInterrupt(this.focusFor(d.workspaceId), { class: d.class, workspaceId: d.workspaceId, taskId: d.taskId }, now.getTime()).interrupt;
      if (!ok) this.store.focus.markHeld(d.matterKey);
      return ok;
    });
    if (!free.length) return;
    // 过了上限：只把那几件记成过了上限（合成的那一行不建，不多数一条，M2）
    if (this.capReached()) return free.forEach((d) => this.store.focus.holdOrdinary(d.matterKey, 'cap'));
    const key = `busy:${held[0]!.updatedAt}`;
    const body = `刚才你在忙，有 ${free.length} 件事：${free.map((d) => d.title).join('；')}`;
    // 这一行只用来挡重复和计数：标题只写件数，正文只在事件里（S4）
    this.store.focus.track({ matterKey: key, class: 'result', workspaceId: '', taskId: null, sessionId: null, title: `忙时攒的 ${free.length} 件` });
    this.store.focus.recordInterrupt(key, 'desktop', null);
    this.deps.publishEphemeral(this.ordinaryEvent({ type: 'delivery.interrupt', matterKey: key, title: '刚才你在忙', body, why: null, sessionId: null, taskId: null, sensitive: presence.locked }));
  }

  /** 没回的候选到期清掉：一小时最多一次。 */
  private prune(): void {
    const nowMs = this.now().getTime();
    if (!this.deps.pruneCandidates || nowMs - this.lastPrune < PRUNE_EVERY_MS) return;
    this.lastPrune = nowMs;
    this.deps.pruneCandidates();
  }

  /** 个人数据清除了：记着的「先别催」和它们的标题都不留（L3）。 */
  forgetHolds(): void {
    this.holds.clear();
    this.stoppedHolds.clear();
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
      case 'preference.changed':
        // 在时段里说了 / 改了 / 暂停了 / 删了一条规则：桌面跟着变（K4）
        return this.announce();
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
   * ring：他说过这条到点照响，免打扰和「先别催」都不压它（规则本身不动）。返回这次怎么处理的。
   */
  remind(m: Omit<MatterInput, 'class' | 'taskId'>, quiet = false, origin: string | null = null, ring = false): 'desktop' | 'channel' | 'held' | 'quiet' | 'skipped' {
    const matter: MatterInput = { ...m, class: 'result', taskId: null };
    const record = this.store.focus.track({ matterKey: m.key, class: 'result', workspaceId: m.workspaceId, taskId: null, sessionId: m.sessionId, title: m.body });
    if (record.acknowledgedAt || record.resolvedAt || !interruptsLeft(record.interrupts, false)) return 'skipped';
    if (quiet) return 'quiet';
    // 「先别催」：待办提醒不主动打断，记下，它不再管时（到期、删掉、暂停）和别的压住的一起告诉你（P5-04 K2）
    const hold = activeHold(this.store.preferences.active(), m.workspaceId || null, this.now());
    if (hold && !ring) return this.holds.set(hold.id, hold), this.store.focus.markHeld(m.key), 'held';
    const free = mayInterrupt(this.focusFor(m.workspaceId), { class: 'result', workspaceId: m.workspaceId, taskId: null }, this.now().getTime());
    const decision = ring ? { interrupt: true as const, why: hold || !free.interrupt ? RING_WHY : null } : free;
    if (!decision.interrupt) return this.store.focus.markHeld(m.key), 'held';
    const presence = this.deps.presence();
    const away = presence.locked || presence.idle || !presence.uiRunning;
    const card: Card = { title: m.title, tone: 'info', lines: m.body.split('\n'), buttons: [] };
    const subject = `${SUBJECT}${m.key}`;
    if (away && (this.deps.toOnePhone ? this.deps.toOnePhone(card, subject, origin) : this.deps.toPhone(card, subject))) {
      this.store.focus.recordInterrupt(m.key, 'channel', decision.why);
      return 'channel';
    }
    this.store.focus.recordInterrupt(m.key, 'desktop', decision.why);
    this.deps.publishEphemeral({ type: 'delivery.interrupt', matterKey: m.key, title: m.title, body: m.body, why: decision.why, sessionId: m.sessionId, taskId: null, sensitive: presence.locked });
    return 'desktop';
  }

  /**
   * 巡检和关注规则的一件事（P5 第三片）：按结果类走免打扰（压住的进结束摘要，「叫你」的排最前）；
   * 「叫你」那一档在免打扰的例外点到的项目里照样打断（监督审一日验收排练），别的不破免打扰；
   * 「叫你」「恢复了」只打扰一端，人不在电脑前发一个单聊（phoneCard 按那个单聊拼，可以带外部文字，只进出口不进对话）；
   * 「告诉你」「出事」只打扰桌面。返回这次怎么处理的。
   */
  watch(m: WatchMatter, phoneCard?: (conversationId: string) => Card): 'desktop' | 'channel' | 'held' | 'skipped' {
    // 摘要里「叫你」的单列一行（行头已经说了是要叫你的），恢复了的在巡检那一行里，要带上「恢复了」
    const recorded = m.tier === 'recovered' ? `${WATCH_HEAD.recovered}${m.what}` : m.what;
    const record = this.store.focus.track({ matterKey: m.key, class: 'result', workspaceId: m.workspaceId, taskId: null, sessionId: null, title: recorded });
    if (record.acknowledgedAt || record.resolvedAt || !interruptsLeft(record.interrupts, false)) return 'skipped';
    const decision = mayInterrupt(this.focusFor(m.workspaceId), { class: 'result', workspaceId: m.workspaceId, taskId: null, watchCall: m.tier === 'call' }, this.now().getTime());
    if (!decision.interrupt) return this.store.focus.markHeld(m.key), 'held';
    const presence = this.deps.presence();
    const away = presence.locked || presence.idle || !presence.uiRunning;
    const outward = (m.tier === 'call' || m.tier === 'recovered') && phoneCard && this.deps.toWatchPhone;
    if (away && outward && this.deps.toWatchPhone!(phoneCard!, `${SUBJECT}${m.key}`)) {
      this.store.focus.recordInterrupt(m.key, 'channel', decision.why);
      return 'channel';
    }
    // 「告诉你」那一档是普通消息：忙时攒着，过了当天上限不弹（P5 第四片）
    const gate = m.tier === 'tell' ? this.ordinaryGate() : null;
    if (gate) return this.store.focus.holdOrdinary(m.key, gate), 'held';
    this.store.focus.recordInterrupt(m.key, 'desktop', decision.why);
    const title = `${WATCH_HEAD[m.tier]}${m.what}`;
    const event = { type: 'delivery.interrupt' as const, matterKey: m.key, title, body: m.body, why: decision.why, sessionId: null, taskId: null, sensitive: presence.locked };
    this.deps.publishEphemeral(m.tier === 'tell' ? this.ordinaryEvent(event) : event);
    return 'desktop';
  }

  private consider(m: MatterInput): void {
    const record = this.store.focus.track({ matterKey: m.key, class: m.class, workspaceId: m.workspaceId, taskId: m.taskId, sessionId: m.sessionId, title: m.body });
    if (record.acknowledgedAt || record.resolvedAt || !interruptsLeft(record.interrupts, false)) return;
    const decision = mayInterrupt(this.focusFor(m.workspaceId), { class: m.class, workspaceId: m.workspaceId, taskId: m.taskId }, this.now().getTime());
    if (!decision.interrupt) return this.store.focus.markHeld(m.key);
    // 结果类（任务完成）是普通消息：忙时攒着，过了当天上限不弹（P5 第四片）；要你决定的、卡住的照旧
    const gate = m.class === 'result' ? this.ordinaryGate() : null;
    if (gate) return this.store.focus.holdOrdinary(m.key, gate);
    this.interrupt(m, decision.why, false, m.class === 'result');
  }

  /**
   * 打断一次：桌面弹通知（窗口在前台时由桌面自己决定不弹）；
   * 不在电脑前时，免打扰例外和结束摘要按「平时的出口」发到已绑定的单聊（要你决定的照旧由渠道按升级规则发）。
   */
  private interrupt(m: MatterInput, why: string | null, untracked: boolean, ordinary = false): void {
    const presence = this.deps.presence();
    const away = presence.locked || presence.idle || !presence.uiRunning;
    const outward = away && (why !== null || untracked);
    const sent = outward && this.deps.toPhone({ title: m.title, tone: m.class === 'blocker' ? 'warning' : 'info', lines: [...(why ? [`为什么现在提醒：${why}`] : []), ...m.body.split('\n')], buttons: [] }, `${SUBJECT}${m.key}`);
    if (sent && untracked && presence.uiRunning && !presence.locked) this.readable.add(m.key);
    if (!untracked) this.store.focus.recordInterrupt(m.key, sent ? 'channel' : 'desktop', why);
    const event = { type: 'delivery.interrupt' as const, matterKey: m.key, title: m.title, body: m.body, why, sessionId: m.sessionId, taskId: m.taskId, sensitive: presence.locked };
    // 发到单聊的不是桌面上的普通消息
    this.deps.publishEphemeral(ordinary && !sent ? this.ordinaryEvent(event) : event);
  }

  /** 摘要：head 一行，下面按类列放出来的（已知悉的、已解决的不再列）。held = 列出来的压住的条数，listed 再算上例外打断过的（同一件只算一次）；only：只列哪些。 */
  private summarize(head: string, released: readonly DeliveryRecord[], fromIso: string | null, only: (d: DeliveryRecord) => boolean = () => true): { text: string; held: number; listed: number } {
    const list = (items: DeliveryRecord[]) => items.map((d) => d.title).join('；');
    const held = released.filter((d) => !d.acknowledgedAt && only(d));
    const done = held.filter((d) => d.matterKey.startsWith('done:'));
    const expired = held.filter((d) => d.matterKey.startsWith('expired:'));
    const waiting = held.filter((d) => d.class === 'decision' && !d.resolvedAt && !d.matterKey.startsWith('expired:'));
    const blocked = held.filter((d) => d.class === 'blocker' && !d.resolvedAt);
    const reminders = held.filter((d) => isReminder(d) && !d.resolvedAt);
    const calls = held.filter((d) => d.matterKey.startsWith(CALL_KEY) && !d.resolvedAt);
    const inspected = held.filter((d) => d.matterKey.startsWith(INSPECT_KEY) && !d.resolvedAt);
    // 只算这段期间因例外打断过的（why 会从上次留下来）
    const broke = fromIso === null ? [] : this.store.focus.touchedSince(fromIso).filter((d) => d.why !== null && d.lastInterruptAt !== null && d.lastInterruptAt >= fromIso && only(d));
    const lines = [head];
    if (calls.length) lines.push(`要叫你 ${calls.length} 件：${list(calls)}`);
    if (done.length) lines.push(`完成了 ${done.length} 个任务：${list(done)}`);
    if (waiting.length) lines.push(`在等你 ${waiting.length} 件：${list(waiting)}（在原对话里直接回复就行）`);
    if (blocked.length) lines.push(`卡住了 ${blocked.length} 个：${list(blocked)}`);
    if (reminders.length) lines.push(`到点的提醒 ${reminders.length} 条：${list(reminders)}`);
    if (expired.length) lines.push(`期间过期 ${expired.length} 个审批（已自动拒绝，需要的话让协调助手重新发起）：${list(expired)}`);
    if (inspected.length) lines.push(`巡检 ${inspected.length} 条：${list(inspected)}`);
    if (broke.length) lines.push(`例外打断了你 ${broke.length} 件事：${list(broke)}`);
    const shown = [calls, done, waiting, blocked, reminders, expired, inspected].flat();
    if (lines.length === 1) lines.push('期间没有需要你知道的事。');
    return { text: lines.join('\n'), held: shown.length, listed: new Set([...shown, ...broke].map((d) => d.matterKey)).size };
  }
}
