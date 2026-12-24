import type { BriefHitLine, BriefJump, BriefKindValue, BriefLinkLine, BriefQuiet, BriefRecord, BriefSection, BriefView, DayEndRecord, EphemeralEvent, InspectionHitRecord, PersistentEvent, StorePort } from '@paldock/contracts';
import {
  BRIEF_HIT_WORD,
  BRIEF_KEEP_DAYS,
  BRIEF_TITLE,
  briefHasNothing,
  briefCountsLine,
  changesEmpty,
  compareSnapshots,
  DAY_END_SHOW_DAYS,
  dayEndDay,
  dayEndStart,
  dayText,
  hasDayEndItems,
  FOCUS_END_KEY,
  HEALTH_TEXT,
  MERGE_MS,
  MORNING_KEY,
  morningKey,
  morningReached,
  olderOf,
  PROACTIVITY,
  localDate,
  RETURN_KEY,
  taskRef,
  waitingCards,
  type BriefChanges,
  type DayEndItems,
  type DesktopPresence,
  type Health,
  type ProjectSnapshot,
  type Snapshot,
} from '@paldock/domain';
import { BRIEF_KEY } from './delivery.js';
import { landingSession } from './landing-session.js';
import { personalSpaceOf } from './personal-space.js';
import { beforeRestore } from './restore-cutoff.js';
import { hitText } from './steward-service.js';

/**
 * 每日简报和回到电脑时的那一份（P5-07 / P5-08，契约 /mnt/project-files/p5/slice4/contract-v2.md 第 2、3 节）。
 * - 三个时机共用一个快照、一个比较：早上和上一份简报比，回到电脑和离开那一刻比，免打扰结束和开始那一刻比；
 *   退出 PalDock 算离开（退出时存一份只读库的快照）。
 * - 每个时机一个键，出过就不再出（重启也不重出）；和上一份隔不到 10 分钟的并进上一份（改那一份，不再弹）。
 * - 回到电脑时什么都没变：什么都不写、不弹。早上那一份每天一次，没变化也出（列今天先做、等你的）。
 * - 算「结果」类：免打扰压住（不弹，存成压着的），免打扰结束时和那一刻的变化合成一份出。
 * - 只在桌面：一份记在个人空间的落点会话上（桌面卡片），弹一次桌面通知；不进对话消息、不进提示词、不发频道。
 * 宿主拼，不叫模型。所有步骤排成一队一个个做（快照要读 git，是异步的）。
 */
export interface BriefDeps {
  store: StorePort;
  publish(events: PersistentEvent[]): void;
  publishEphemeral(event: EphemeralEvent): void;
  log(message: string): void;
  presence(): DesktopPresence;
  /** 结果类的事此刻会不会被免打扰压住（DeliveryService.holdsResult）。 */
  holdsResult(workspaceId: string): boolean;
  /** 前台有全屏程序（只有 Windows 报，macOS 永远不忙）。缺省不忙。 */
  busy?: () => boolean;
  /** 今天主动弹的普通消息到上限了没有（DeliveryService.capReached）。缺省没到。 */
  capReached?: () => boolean;
  /** [from, to) 之间过了上限没弹的普通消息（投递那边的，简报自己的另数）。 */
  cappedBetween?: (from: string, to: string) => number;
  /** 作为普通消息发出去（DeliveryService.ordinaryEvent：等桌面回报才算进上限）。缺省原样发。 */
  ordinaryEvent?: (event: Extract<EphemeralEvent, { type: 'delivery.interrupt' }>) => Extract<EphemeralEvent, { type: 'delivery.interrupt' }>;
  /** 项目健康（InspectionService.health）。 */
  health(workspaceId: string): Promise<Health | null>;
  /** 最新提交（StewardService.headCommit）。 */
  head(rootPath: string): Promise<string | null>;
  /** 两个提交之间有几个（StewardService.commitsBetween）。 */
  commitsBetween(rootPath: string, from: string, to: string): Promise<number | null>;
  /** 今天的次序（TodoService.todayIds）。 */
  todayIds(now: Date): string[];
  now?: () => Date;
  /** 看一眼时机的间隔（缺省 30 秒；启动后第一次也等这么久，桌面先把在不在电脑前报上来）。 */
  tickMs?: number;
}

const DAY_MS = 86_400_000;
const PRUNE_EVERY_MS = 3_600_000;
/** 快照里列最近几条（任务、命中），今天的次序列前几条。 */
const SNAPSHOT_LIMIT = 50;
const TODAY_SHOWN = 5;

/** 卡片上的跳转按钮（只跳转，契约第 2 节）。 */
const JUMP = {
  approvals: { label: '去看待批的', to: 'approvals' },
  confirmPlans: { label: '去看等你确认的', to: 'confirm_plans' },
  confirmTodos: { label: '去看等你确认的', to: 'confirm_todos' },
  stuck: { label: '去看卡住的任务', to: 'stuck' },
  today: { label: '看今天的次序', to: 'today' },
} as const satisfies Record<string, { label: string; to: BriefJump }>;

const QUIET_TEXT: Record<BriefQuiet, string> = { cap: '过了今天的主动消息上限，这一份没弹通知。', empty: '没有新的变化，这一份没弹通知。' };

const isPresent = (p: DesktopPresence) => p.uiRunning && !p.locked && !p.idle;
const asSnapshot = (value: unknown): Snapshot => value as Snapshot;
const unique = <T>(items: T[]) => [...new Set(items)];

export class BriefService {
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | undefined;
  private queue: Promise<void> = Promise.resolve();
  private lastPrune = 0;

  constructor(private readonly deps: BriefDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private get store() {
    return this.deps.store;
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? 30_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** 排进队里一个个做；出错只记日志。返回这一步做完的时刻（测试等它）。 */
  private enqueue(what: string, work: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(work).catch((error: unknown) => this.deps.log(`brief ${what} failed: ${(error as Error).message}`));
    return this.queue;
  }

  /** 定时看一眼：免打扰开始或结束了没有；人在电脑前时，离开记录该收了没有、早上那一份到了没有；一小时清一次过期的。 */
  tick(): Promise<void> {
    return this.enqueue('tick', async () => {
      await this.checkFocus();
      if (isPresent(this.deps.presence())) await this.arrived();
      this.prune();
    });
  }

  /** 在不在电脑前变了（桌面报上来的）：离开就记一条，回来就看离开期间变了什么、早上那一份到了没有。 */
  presenceChanged(presence: DesktopPresence): Promise<void> {
    const at = this.now().toISOString();
    return this.enqueue('presence', async () => {
      if (!isPresent(presence)) return this.leave(at, true);
      await this.arrived();
    });
  }

  /**
   * 人在电脑前：先看当天那一份（夜里锁屏、早上解锁时，标题按当天那一份算，回来那一份并进去），再收离开记录，
   * 最后把人不在时压着的放出来（免打扰在人不在时结束的，监督审 5b877b5 N1）。前面哪一步出了，压着的已经跟着放了。
   */
  private async arrived(): Promise<void> {
    await this.checkFocus();
    await this.morning();
    await this.back();
    await this.release();
  }

  /** 压着的（免打扰已经不管了、人也在、不忙或者忙着也攒够了一个间隔）合成一份出：底取最早的，和此刻比。 */
  private async release(): Promise<void> {
    const personal = this.personalId();
    const held = this.store.briefs.held();
    if (!personal || !held.length || this.holdReason(personal, held) !== null) return;
    const base = held.map((b) => asSnapshot(b.base)).reduce(olderOf);
    const after = await this.snapshot(true, base.at);
    this.store.briefs.absorb(held[0]!.id, held.map((b) => b.id));
    this.show(this.mergeInto(held[0]!, null, base, after, null, 'shown'));
  }

  /** 免打扰可能开始或结束了（DeliveryService 设了、关了、到点了）。 */
  focusChanged(): Promise<void> {
    return this.enqueue('focus', () => this.checkFocus());
  }

  /** 退出 PalDock 算离开：存一份只读库的快照（不读 git），下次启动、人在电脑前时照回到电脑出。 */
  quit(): Promise<void> {
    const at = this.now().toISOString();
    return this.enqueue('quit', () => this.leave(at, false));
  }

  // ---- 时机 ----

  private async leave(at: string, full: boolean): Promise<void> {
    if (!this.personalId() || this.store.briefs.openAway()) return;
    this.store.briefs.startAway(at, await this.snapshot(full));
  }

  private async back(): Promise<void> {
    const away = this.store.briefs.openAway();
    if (!away) return;
    const now = this.now();
    this.store.briefs.endAway(away.id, now.toISOString());
    // 离开不够久（中低档 30 分钟、高档 15 分钟；锁屏又解锁、空闲来回跳也落在这里）：不比，不留
    if (now.getTime() - Date.parse(away.startedAt) < this.level().awayMinMs) return this.store.briefs.removeAway(away.id);
    const base = asSnapshot(away.snapshot);
    const after = await this.snapshot(true, base.at);
    const changes = await this.compare(base, after);
    if (changesEmpty(changes)) return this.store.briefs.removeAway(away.id);
    this.deliver('return', `${RETURN_KEY}${away.id}`, base, after, changes);
  }

  /**
   * 早上那一份：今天第一次在电脑前、过了设的时刻；和上一份简报比（没有简报就和库里最近的快照比，PalDock 关着的那段也算进去）。
   * 从备份恢复过的（P6-02）：恢复那一刻已经过了当天早上，当天不出；恢复之前的快照不当底，恢复后的第一份不列变化。
   */
  private async morning(): Promise<void> {
    const now = this.now();
    const key = morningKey(now);
    const { morningAt } = this.store.briefs.settings();
    if (!this.personalId() || !morningReached(now, morningAt) || this.store.briefs.byKey(key)) return;
    const restoredAt = this.store.restores.lastAt();
    const restored = restoredAt === null ? null : new Date(restoredAt);
    if (restored && morningKey(restored) === key && morningReached(restored, morningAt)) return;
    const previous = this.usable(this.store.briefs.latest()?.snapshot) ?? this.usable(this.store.briefs.latestSnapshot()?.snapshot);
    // 上一次说「今天先到这」以后还没出过当天那一份：那一刻是底（比别的底新时），卡片第一节「昨天停在哪」（3 天以内的）
    const ended = this.dayEndToShow(now);
    const stopped = this.usable(ended?.snapshot);
    const last = stopped && (!previous || asSnapshot(stopped).at > asSnapshot(previous).at) ? stopped : previous;
    const after = await this.snapshot(true, last ? asSnapshot(last).at : null);
    // 第一次（库里一份快照都没有）：拿此刻当底，正文照实说变化从下一份开始列，只列今天先做和等你的
    const base = last ? asSnapshot(last) : after;
    const changes = await this.compare(base, after);
    if (!last) changes.first = true;
    if (!last && restored) changes.restored = true;
    // 三栏都空的那一份不带那一节，也不让「什么都没有」变成有
    if (ended && hasDayEndItems(ended.items)) changes.dayEnd = ended.id;
    const capped = this.cappedSinceLastMorning(now);
    if (capped) changes.capped = capped;
    this.deliver('morning', key, base, after, changes);
  }

  /** 能当底的快照：恢复那一刻之前拍的不算（备份那时候的样子和现在比没有意义）。 */
  private usable(snapshot: unknown): unknown {
    return snapshot && !beforeRestore(this.store, asSnapshot(snapshot).at) ? snapshot : undefined;
  }

  /**
   * 出简报这一天（05:00 翻页）以前说的最近一份「今天先到这」，3 天以内的；那一份那天以后还没出过当天那一份才带。
   * 今天（含过了半夜、简报出之前）说的留给下一份。
   */
  private dayEndToShow(now: Date): DayEndRecord | undefined {
    const ended = this.store.briefs.dayEndBefore(dayEndDay(now));
    if (!ended || now.getTime() - Date.parse(ended.saidAt) > DAY_END_SHOW_DAYS * DAY_MS) return undefined;
    const lastMorning = this.store.briefs.lastMorningAt();
    return lastMorning && dayEndDay(new Date(lastMorning)) > ended.day ? undefined : ended;
  }

  /**
   * 「今天先到这」（P5-10）：那一刻存一份快照，当下一份当天简报的底；不记离开（人接着用电脑不会出「你回来了」）。
   * 快照要读 git，排进队里做；返回做完的时刻（测试等它）。条目只有编号，由 DayEndService 收好传进来。
   */
  recordDayEnd(sessionId: string, day: string, items: DayEndItems, at: Date, settled: (error?: Error) => void): Promise<void> {
    return this.enqueue('day end', async () => {
      try {
        const change = this.store.briefs.saveDayEnd({ day, saidAt: at.toISOString(), sessionId, snapshot: await this.snapshot(true), items });
        this.deps.publish(change.events);
      } catch (error) {
        settled(error as Error);
        throw error;
      }
      settled();
    });
  }

  /**
   * 免打扰（管个人空间的：手动的，或长期的规则时段）开始那一刻存一份快照；结束时和它比，压着的几份并进来一起出。
   * 状态都在库里（重启后照样接上）。
   */
  private async checkFocus(): Promise<void> {
    const personal = this.personalId();
    if (!personal) return;
    const held = this.deps.holdsResult(personal);
    const open = this.store.briefs.openFocus();
    if (held && !open) {
      this.store.briefs.startFocus(this.now().toISOString(), await this.snapshot(true));
      return;
    }
    if (held || !open) return;
    this.store.briefs.endFocus(open.id, this.now().toISOString());
    // 早上那一份也到点了：先出它，免打扰结束这一份并进去，弹窗和页面写的都是「今天的简报」（P6-05）
    if (isPresent(this.deps.presence())) await this.morning();
    const waiting = this.store.briefs.held();
    const base = waiting.map((b) => asSnapshot(b.base)).reduce(olderOf, asSnapshot(open.snapshot));
    const after = await this.snapshot(true, base.at);
    const changes = await this.compare(base, after);
    if (!waiting.length && changesEmpty(changes)) return;
    this.deliver(waiting[0]?.kind ?? 'focus_end', `${FOCUS_END_KEY}${open.id}`, base, after, changes);
  }

  /**
   * 出一份：这个键出过就不出；免打扰压着、或者人不在电脑前（免打扰在人不在时结束），存成压着的（已经有压着的就并进去），
   * 不弹；和上一份隔不到 10 分钟就并进上一份，不再弹；否则新出一份、弹一次桌面通知。
   */
  private deliver(kind: BriefKindValue, key: string, base: Snapshot, after: Snapshot, changes: BriefChanges): void {
    const personal = this.personalId();
    if (!personal || this.store.briefs.byKey(key)) return;
    const held = this.store.briefs.held();
    // 主动程度「低」：只有当天那一份；回到电脑、免打扰结束不单出（压着的照样跟着放）
    if (kind !== 'morning' && !held.length && !this.level().returns) return;
    const heldBy = this.holdReason(personal, held);
    if (heldBy) {
      if (!held.length) return this.deps.publish(this.store.briefs.add(key, { kind, status: 'held', heldBy, sessionId: null, base, snapshot: after, changes }).events);
      return void this.mergeInto(held[0]!, key, base, after, changes);
    }
    // 压着的并成一份放出来
    if (held.length) {
      this.store.briefs.absorb(held[0]!.id, held.map((b) => b.id));
      return this.show(this.mergeInto(held[0]!, key, base, after, changes, 'shown'));
    }
    const last = this.store.briefs.latest();
    if (last?.status === 'shown' && this.usable(last.snapshot) && this.now().getTime() - Date.parse(last.shownAt ?? last.createdAt) < MERGE_MS) return void this.mergeInto(last, key, base, after, changes);
    const sessionId = landingSession(this.store, personal, this.deps.publish).sessionId;
    const change = this.store.briefs.add(key, { kind, status: 'shown', heldBy: null, quiet: this.quietOf(kind, changes, after), sessionId, base, snapshot: after, changes });
    this.deps.publish(change.events);
    this.show(change.record);
  }

  /**
   * 这一份此刻要不要压着：免打扰管着、人不在电脑前、忙（前台全屏）。忙着的已经压了一个间隔（按主动程度）就放，
   * 合成一份出（「忙」只攒普通消息，攒够一个间隔照样告诉你一次）。
   */
  private holdReason(personal: string, held: readonly BriefRecord[]): 'focus' | 'away' | 'busy' | null {
    if (this.deps.holdsResult(personal)) return 'focus';
    if (!isPresent(this.deps.presence())) return 'away';
    if (!this.deps.busy?.()) {
      this.busySince = null;
      return null;
    }
    // 间隔从开始因为忙而压着的那一刻算（之前因为免打扰、人不在压着的不算进去，监督审 a7aa93f S1）
    const nowMs = this.now().getTime();
    this.busySince ??= nowMs;
    return held.length && nowMs - this.busySince >= this.level().busyMs ? null : 'busy';
  }

  /** 开始因为忙而压着简报的时刻（不忙了清掉；重启后从头算）。 */
  private busySince: number | null = null;

  /**
   * 出了不弹的为什么：什么都没有的当天那一份不弹、不算上限（监督审 5b877b5 S1）；过了当天上限的不弹，
   * 当天那一份不受上限管（监督审 a7aa93f M1）。
   */
  private quietOf(kind: BriefKindValue, changes: BriefChanges, after: Snapshot): 'empty' | 'cap' | null {
    if (briefHasNothing(changes, after)) return 'empty';
    return kind !== 'morning' && this.deps.capReached?.() ? 'cap' : null;
  }

  /**
   * 上一份当天那一份之后到此刻过了上限、没主动告诉你的（投递那边的和简报的）：当天那一份末尾说一句。
   * 不按日历的昨天（隔一天没在电脑前的也接得上，监督审 a7aa93f M3）；一份都没有时看最近 14 天。
   */
  private cappedSinceLastMorning(now: Date): number {
    const since = this.store.briefs.lastMorningAt() ?? new Date(now.getTime() - BRIEF_KEEP_DAYS * DAY_MS).toISOString();
    const restoredAt = this.store.restores.lastAt();
    const from = restoredAt !== null && restoredAt > since ? restoredAt : since;
    const to = now.toISOString();
    return this.store.briefs.cappedBetween(from, to) + (this.deps.cappedBetween?.(from, to) ?? 0);
  }

  private level() {
    return PROACTIVITY[this.store.briefs.settings().proactivity];
  }

  /**
   * 并进 into：底取两份里更早的，变化按新的底重算（提交数沿用算过的；底还是第一份那个时，照旧算第一份）。
   * 并进来的是当天那一份的键，这一份就按当天那一份算（标题「今天的简报」，监督审 5b877b5 N3）。key 为空：只放出来，不记新键。
   */
  private mergeInto(into: BriefRecord, key: string | null, base: Snapshot, after: Snapshot, incoming: BriefChanges | null, status?: 'shown'): BriefRecord {
    const old = into.changes as BriefChanges;
    const merged = olderOf(asSnapshot(into.base), base);
    const changes = this.withCommits(compareSnapshots(merged, after), incoming ? [old, incoming] : [old]);
    if (old.first && merged === into.base) changes.first = true;
    if (changes.first && old.restored) changes.restored = true;
    const capped = Math.max(old.capped ?? 0, incoming?.capped ?? 0);
    if (capped) changes.capped = capped;
    const dayEnd = old.dayEnd ?? incoming?.dayEnd;
    if (dayEnd) changes.dayEnd = dayEnd;
    const sessionId = status === 'shown' && into.sessionId === null ? landingSession(this.store, this.personalId()!, this.deps.publish).sessionId : undefined;
    const kind = key?.startsWith(MORNING_KEY) ? 'morning' : undefined;
    const quiet = status === 'shown' ? { quiet: this.quietOf(kind ?? into.kind, changes, after) } : {};
    const change = this.store.briefs.merge(into.id, key, { base: merged, snapshot: after, changes, ...(status ? { status } : {}), ...(sessionId ? { sessionId } : {}), ...(kind ? { kind } : {}), ...quiet });
    this.deps.publish(change.events);
    return change.record;
  }

  /** 弹一次桌面通知（正文只有计数）；不弹的（什么都没有、过了上限）不弹。 */
  private show(brief: BriefRecord): void {
    if (brief.quiet) return;
    const event = {
      type: 'delivery.interrupt' as const,
      matterKey: `${BRIEF_KEY}${brief.id}`,
      title: BRIEF_TITLE[brief.kind],
      body: briefCountsLine(brief.changes as BriefChanges, asSnapshot(brief.snapshot)),
      why: null,
      sessionId: brief.sessionId,
      taskId: null,
      sensitive: this.deps.presence().locked,
    };
    // 普通消息：桌面真的弹到眼前了才算进每日上限
    this.deps.publishEphemeral(this.deps.ordinaryEvent ? this.deps.ordinaryEvent(event) : event);
  }

  // ---- 快照和比较 ----

  /**
   * 此刻的样子：每个代码项目（不算个人空间）的结束的任务、卡住的步骤、等你的卡片、健康、最新提交、巡检命中；
   * 个人的做完的待办、等你确认的、错过的到点、今天的次序。full = false 时不读 git 和健康（退出时用，空的两边不比）。
   * from：要和哪一刻的底比（结束的任务、做完的待办、错过的到点从那一刻看起）。
   */
  async snapshot(full: boolean, from: string | null = null): Promise<Snapshot> {
    const now = this.now();
    // 一般看最近 14 天；和更早的底比时（离开超过 14 天）从底那一刻看起，期间的都算得进来
    const recent = new Date(now.getTime() - BRIEF_KEEP_DAYS * DAY_MS).toISOString();
    const since = from !== null && from < recent ? from : recent;
    const attention = this.store.attention.list();
    const workspaces = this.store.tasks.listWorkspaces().filter((w) => w.kind === 'project');
    const entries = await Promise.all(
      workspaces.map(async (w): Promise<[string, ProjectSnapshot]> => {
        const mine = attention.filter((a) => a.workspaceId === w.id);
        const [health, head] = full ? await Promise.all([this.deps.health(w.id), this.deps.head(w.rootPath)]) : [null, null];
        return [
          w.id,
          {
            ended: this.store.inspection.endedTasksSince(w.id, since, SNAPSHOT_LIMIT).map((t) => `${t.status}:${t.taskId}@${t.at}`),
            blocked: unique(mine.filter((a) => a.stuck && a.subtaskId).map((a) => a.subtaskId!)),
            cards: mine.filter((a) => !a.stuck).map((a) => `${a.kind}:${a.itemId}`),
            health,
            head,
            hits: this.store.inspection.hits(w.id, SNAPSHOT_LIMIT).map((h) => `${h.kind}:${h.id}@${h.createdAt}`),
          },
        ];
      }),
    );
    const todos = this.store.todos;
    return {
      v: 1,
      at: now.toISOString(),
      projects: Object.fromEntries(entries),
      personal: {
        closed: todos.closedSince(since, 200).filter((t) => t.status === 'done').map((t) => `${t.id}@${t.doneAt}`),
        confirm: todos.allOpen().filter((t) => t.status === 'waiting_confirm').map((t) => t.id),
        missed: todos.missedSince(since).map((m) => `${m.todoId}@${m.lastAt}`),
        today: this.deps.todayIds(now).slice(0, TODAY_SHOWN),
      },
    };
  }

  /** 比较，再数一数最新提交之间有几个（读 git；数不出就只说有新提交）。 */
  private async compare(base: Snapshot, after: Snapshot): Promise<BriefChanges> {
    const changes = compareSnapshots(base, after);
    await Promise.all(
      changes.projects.map(async (p) => {
        const w = p.head && this.store.tasks.getWorkspace(p.workspaceId);
        if (w && p.head) p.commits = await this.deps.commitsBetween(w.rootPath, p.head.from, p.head.to);
      }),
    );
    return changes;
  }

  /** 重算的变化里沿用已经数过的提交数（同一个底和顶的）。 */
  private withCommits(changes: BriefChanges, known: readonly BriefChanges[]): BriefChanges {
    for (const p of changes.projects) {
      if (!p.head) continue;
      const same = known.flatMap((k) => k.projects).find((k) => k.workspaceId === p.workspaceId && k.head?.from === p.head!.from && k.head.to === p.head!.to);
      p.commits = same?.commits ?? null;
    }
    return changes;
  }

  // ---- 给桌面看 ----

  /** 出在这个对话里的几份简报的卡片，先出的在前。 */
  cards(sessionId: string): BriefView[] {
    const briefs = this.store.briefs.ofSession(sessionId).map((b) => this.cardOf(b));
    const ends = this.store.briefs.dayEndsOfSession(sessionId).map((d) => this.dayEndCard(d));
    return ends.length ? [...briefs, ...ends].sort((a, b) => a.at.localeCompare(b.at)) : briefs;
  }

  /** 一份出过的简报的卡片；压着的、没有的为空。 */
  view(id: string): BriefView | null {
    const brief = this.store.briefs.get(id);
    return brief?.status === 'shown' ? this.cardOf(brief) : null;
  }

  /**
   * 一份简报的卡片（契约第 2 节）：今天先做、错过的提醒、等你的、各项目的变化、巡检，没有内容的那一节不出。
   * 任务、待办、项目按编号现查（删掉的写「已删除」）；巡检那一节的 GitHub 标题也是现查，只上这张卡片，不进任何提示词。
   * 按钮只跳转：简报每节各一个，回来那一份整张卡片只挑一个（按 待批、等你确认、卡住、今天的次序 挑第一个成立的）。
   */
  private cardOf(brief: BriefRecord): BriefView {
    const changes = brief.changes as BriefChanges;
    const now = asSnapshot(brief.snapshot);
    const base = asSnapshot(brief.base);
    const task = (taskId: string) => `#${taskRef(taskId)}「${this.store.tasks.getTask(taskId)?.title ?? '已删除的任务'}」`;
    const todo = (todoId: string) => `「${this.store.todos.get(todoId.split('@')[0]!)?.title ?? '已删除的待办'}」`;
    const projectName = (workspaceId: string) => this.store.tasks.getWorkspace(workspaceId)?.name ?? '已删除的项目';
    const sections: BriefSection[] = [];

    const ended = changes.dayEnd ? this.store.briefs.getDayEnd(changes.dayEnd) : undefined;
    if (ended) sections.push(this.yesterdaySection(ended, new Date(brief.shownAt ?? brief.createdAt)));

    if (now.personal.today.length) sections.push({ key: 'today', head: '今天先做', lines: now.personal.today.map((t, i) => `${i + 1}. ${todo(t)}`) });

    if (changes.missed.length) {
      const counts = new Map(this.store.todos.missedSince(base.at, now.at).map((m) => [m.todoId, m.count]));
      const lines = changes.missed.map((t) => {
        const n = counts.get(t.split('@')[0]!);
        return `${todo(t)}${n && n > 1 ? ` 错过 ${n} 次` : ''}`;
      });
      sections.push({ key: 'missed', head: '错过的提醒', lines });
    }

    const cards = Object.values(now.projects).flatMap((p) => waitingCards(p.cards));
    const approvals = cards.filter((c) => c.startsWith('approval:')).length;
    const plans = cards.filter((c) => c.startsWith('plan:') || c.startsWith('kickoff:')).length;
    const others = cards.length - approvals - plans;
    const stuck = Object.values(now.projects).reduce((n, p) => n + p.blocked.length, 0);
    const confirmTodos = now.personal.confirm;
    const waits = [
      approvals ? `等你批 ${approvals} 件` : '',
      plans ? `等你确认的计划 ${plans} 个` : '',
      others ? `等你定 ${others} 件` : '',
      stuck ? `${stuck} 步卡住了` : '',
      ...confirmTodos.map((t) => `等你确认做完了没有：${todo(t)}`),
    ].filter(Boolean);
    const jumps = [
      approvals ? JUMP.approvals : null,
      plans ? JUMP.confirmPlans : confirmTodos.length ? JUMP.confirmTodos : null,
      stuck ? JUMP.stuck : null,
      now.personal.today.length ? JUMP.today : null,
    ].filter((j): j is NonNullable<typeof j> => j !== null);
    if (waits.length) sections.push({ key: 'waiting', head: '等你的', lines: waits });

    const changed = changes.projects
      .map((p) => {
        const parts = [
          p.succeeded.length ? `完成了 ${p.succeeded.map(task).join('、')}` : '',
          p.failed.length ? `没做成 ${p.failed.map(task).join('、')}` : '',
          p.blocked.length ? `新卡住 ${p.blocked.length} 步` : '',
          p.unblocked.length ? `解开了 ${p.unblocked.length} 步` : '',
          p.cards.length ? `新来 ${p.cards.length} 件等你的` : '',
          p.health ? `健康 ${HEALTH_TEXT[p.health.from]}→${HEALTH_TEXT[p.health.to]}` : '',
          p.head ? (typeof p.commits === 'number' ? `${p.commits} 个新提交` : '有新提交') : '',
        ].filter(Boolean);
        return parts.length ? `${projectName(p.workspaceId)}：${parts.join('，')}` : '';
      })
      .filter(Boolean);
    if (changes.closed.length) changed.push(`待办：做完了 ${changes.closed.map(todo).join('、')}`);
    if (changed.length) sections.push({ key: 'changes', head: '各项目的变化', lines: changed });

    const inspected = changes.projects.filter((p) => Object.keys(p.hits).length);
    if (inspected.length) {
      const lines: string[] = [];
      const hits: BriefHitLine[] = [];
      for (const p of inspected) {
        const parts: string[] = [];
        for (const [kind, ids] of Object.entries(p.hits)) {
          const found = (ids ?? []).map((id) => this.store.inspection.hit(id)).filter((h): h is InspectionHitRecord => h !== null);
          const numbers = found.filter((h) => h.number !== null).map((h) => `#${h.number}`);
          parts.push(numbers.length && (kind === 'new_issue' || kind === 'new_pr' || kind === 'assigned') ? `${BRIEF_HIT_WORD[kind] ?? kind} ${numbers.join('、')}` : `${BRIEF_HIT_WORD[kind] ?? kind} ${ids?.length ?? 0}`);
          for (const h of found) hits.push({ hitId: h.id, workspaceId: p.workspaceId, text: hitText(h), url: h.url });
        }
        lines.push(`${projectName(p.workspaceId)}：${parts.join('，')}`);
      }
      sections.push({ key: 'inspection', head: '巡检', lines, hits });
    }

    // 简报每节各一个按钮；回来那一份整张卡片只挑一个
    const single = brief.kind === 'return';
    if (!single) {
      for (const s of sections) {
        const jump = s.key === 'today' ? JUMP.today : s.key === 'waiting' ? jumps.find((j) => j !== JUMP.today) : undefined;
        if (jump) s.jump = jump;
      }
    }
    return {
      id: brief.id,
      kind: brief.kind,
      title: BRIEF_TITLE[brief.kind],
      countsLine: briefCountsLine(changes, now),
      at: brief.shownAt ?? brief.createdAt,
      quietText: brief.quiet ? QUIET_TEXT[brief.quiet] : null,
      sections,
      jump: single ? (jumps[0] ?? null) : null,
    };
  }

  // ---- 「今天先到这」（P5-10） ----

  /** 当场那张卡：已完成 / 卡在哪 / 下一步，按此刻的样子现查（编号指的东西删了写「已删除」）。 */
  private dayEndCard(ended: DayEndRecord): BriefView {
    const { done, stuck, next } = this.dayEndLines(ended);
    const sections: BriefSection[] = [];
    if (done.length) sections.push({ key: 'done', head: '已完成', lines: done });
    if (stuck.length) sections.push({ key: 'stuck', head: '卡在哪', lines: stuck });
    if (next.length) sections.push({ key: 'next', head: '下一步', lines: [], links: next });
    const { items } = ended;
    return {
      id: ended.id,
      kind: 'day_end',
      title: '今天先到这',
      countsLine: `做完 ${items.done.length} 件 · 卡着 ${items.stuck.length} 件 · 下一步 ${items.next.length} 件`,
      at: ended.saidAt,
      quietText: sections.length ? null : '今天没有记下的事。',
      sections,
      jump: null,
    };
  }

  /** 当天简报的第一节：上次停在哪（做完的只说件数；卡着的、下一步按此刻的样子）。 */
  private yesterdaySection(ended: DayEndRecord, shownAt: Date): BriefSection {
    const { stuck, next } = this.dayEndLines(ended);
    const yesterday = localDate(dayEndStart(dayEndDay(shownAt), -1));
    const head = ended.day === yesterday ? '昨天停在哪' : `${dayText(ended.day, shownAt)}停在哪`;
    const lines = [ended.items.done.length ? `做完了 ${ended.items.done.length} 件` : '', ...stuck].filter(Boolean);
    return { key: 'yesterday', head, lines, ...(next.length ? { links: next } : {}) };
  }

  /** 条目按编号现查成字：处理过的、做完的标出来。 */
  private dayEndLines(ended: DayEndRecord): { done: string[]; stuck: string[]; next: BriefLinkLine[] } {
    const attention = this.store.attention.list();
    const pending = new Set(attention.map((a) => (a.stuck ? `blocked:${a.subtaskId}` : `${a.kind}:${a.itemId}`)));
    const todoOf = (id: string) => this.store.todos.get(id);
    const todoName = (id: string) => `「${todoOf(id)?.title ?? '已删除的待办'}」`;
    const taskName = (id: string) => `#${taskRef(id)}「${this.store.tasks.getTask(id)?.title ?? '已删除的任务'}」`;
    const split = (item: string) => {
      const [kind, rest = ''] = [item.slice(0, item.indexOf(':')), item.slice(item.indexOf(':') + 1)];
      const [id, taskId = ''] = rest.split('@');
      return { kind, id: id!, taskId };
    };
    const done = ended.items.done.map((item) => {
      const { kind, id } = split(item);
      return kind === 'task' ? taskName(id) : todoName(id);
    });
    const stuck = ended.items.stuck.map((item) => {
      const { kind, id, taskId } = split(item);
      const todo = todoOf(id);
      if (kind === 'confirm') return `等你确认做完了没有：${todoName(id)}${todo?.status === 'waiting_confirm' ? '' : '（已经处理了）'}`;
      if (kind === 'others') return `在等${todo?.waitingOn ?? '别人'}：${todoName(id)}${todo?.status === 'waiting_others' ? '' : '（不再等了）'}`;
      if (kind === 'approval') return `等你批：${taskName(taskId)}${pending.has(`approval:${id}`) ? '' : '（已经处理了）'}`;
      if (kind === 'blocked') return `有一步卡住了：${taskName(taskId)}${pending.has(`blocked:${id}`) ? '' : '（已经不卡了）'}`;
      return `没做成：${taskName(id)}${this.store.tasks.getTask(id)?.status === 'failed' ? '' : '（之后又动过了）'}`;
    });
    const next = ended.items.next.map((item): BriefLinkLine => {
      const { kind, id } = split(item);
      const todo = todoOf(id);
      const closed = todo && (todo.status === 'done' || todo.status === 'cancelled') ? `（${todo.status === 'done' ? '做完了' : '取消了'}）` : '';
      const text = kind === 'step' && todo?.nextStep && !closed ? `${todoName(id)}：${todo.nextStep}` : kind === 'step' ? `${todoName(id)}${closed}` : `明天先做：${todoName(id)}${closed}`;
      const conversation = todo?.originConversationId;
      return { text, to: todo && conversation ? { kind: 'chat', workspaceId: todo.workspaceId, sessionId: conversation } : { kind: 'todos' } };
    });
    return { done, stuck, next };
  }

  // ---- 清理 ----

  /** 简报、离开记录、免打扰快照、「今天先到这」只留 14 天：一小时最多清一次。 */
  private prune(): void {
    const nowMs = this.now().getTime();
    if (nowMs - this.lastPrune < PRUNE_EVERY_MS) return;
    this.lastPrune = nowMs;
    this.store.briefs.prune(new Date(nowMs - BRIEF_KEEP_DAYS * DAY_MS).toISOString());
  }

  private personalId(): string | undefined {
    return personalSpaceOf(this.store)?.id;
  }
}
