import type { PersistentEvent } from './events.js';

/**
 * P5 第四片：简报、离开记录、免打扰开始时的快照、助手设置（迁移 071）。
 * 快照和变化是领域层的形状（domain/brief.ts），这里只当 JSON 存取：只有编号和计数，没有正文。
 * 这几张表只留 14 天，进个人数据的导出和清除，不进任何提示词、不发任何频道。
 */
export const BRIEF_KINDS = ['morning', 'return', 'focus_end'] as const;
export type BriefKindValue = (typeof BRIEF_KINDS)[number];
/** held：免打扰压着，还没给你看；shown：出过了。 */
export type BriefStatus = 'held' | 'shown';
/** 压着的为什么压着：免打扰、人不在电脑前、忙、当天上限（后两样第二包起用）。 */
export type BriefHeldBy = 'focus' | 'away' | 'busy' | 'cap';

export interface BriefRecord {
  id: string;
  kind: BriefKindValue;
  status: BriefStatus;
  /** 出过的为空。 */
  heldBy: BriefHeldBy | null;
  /** 出在哪个对话（个人空间的落点会话）；压着的还没定。 */
  sessionId: string | null;
  /** 比较的底和这一份的样子（domain Snapshot）。 */
  base: unknown;
  snapshot: unknown;
  /** domain BriefChanges。 */
  changes: unknown;
  createdAt: string;
  updatedAt: string;
  shownAt: string | null;
  /** 出了但没弹通知：empty 什么都没有的当天那一份，cap 过了当天上限。 */
  quiet: BriefQuiet | null;
}

export type BriefQuiet = 'empty' | 'cap';

export interface NewBrief {
  kind: BriefKindValue;
  status: BriefStatus;
  heldBy: BriefHeldBy | null;
  /** 出了但不弹通知的为什么（压着的为空）。 */
  quiet?: BriefQuiet | null;
  sessionId: string | null;
  base: unknown;
  snapshot: unknown;
  changes: unknown;
}

/** 别的时机并进一份简报：换底、换样子和变化；status 给了就改（压着的放出来），kind 给了就改（并进了当天那一份的键）。 */
export interface BriefMergePatch {
  base: unknown;
  snapshot: unknown;
  changes: unknown;
  status?: BriefStatus;
  sessionId?: string | null;
  kind?: BriefKindValue;
  /** 放出来时定的：不弹通知的为什么。 */
  quiet?: BriefQuiet | null;
}

export interface AwayPeriodRecord {
  id: string;
  startedAt: string;
  endedAt: string | null;
  snapshot: unknown;
}

export interface FocusSnapshotRecord {
  id: string;
  at: string;
  endedAt: string | null;
  snapshot: unknown;
}

export const ASSISTANT_STYLES = ['plain', 'brief', 'warm'] as const;
export type AssistantStyle = (typeof ASSISTANT_STYLES)[number];
export const PROACTIVITY_LEVELS = ['low', 'mid', 'high'] as const;
export type ProactivityLevel = (typeof PROACTIVITY_LEVELS)[number];

export interface AssistantSettingsRecord {
  /** 风格（包 4 起用）。 */
  style: AssistantStyle;
  /** 主动程度：只进宿主的调度（简报时机、上限、忙时间隔），不进提示词、不改免打扰和审批。 */
  proactivity: ProactivityLevel;
  /** 早上那一份的时刻 HH:MM。 */
  morningAt: string;
  /** 每日主动消息上限；空 = 按主动程度。 */
  dailyCap: number | null;
  updatedAt: string | null;
}

/** 简报卡片上的跳转（只跳，不在卡片上做事）；桌面按它换成页面地址。 */
export type BriefJump = 'approvals' | 'confirm_plans' | 'confirm_todos' | 'stuck' | 'today';

/** 巡检那一节里的一条 GitHub 命中：标题是外部的字，按编号现查，只在桌面卡片上显示，不进任何提示词。 */
export interface BriefHitLine {
  hitId: string;
  workspaceId: string;
  text: string;
  url: string | null;
}

/** 卡片上一条能点的（「今天先到这」的下一步）：去那条待办所在的对话，没有对话的去待办页；任务去任务页。 */
export type BriefLinkTarget = { kind: 'todos' } | { kind: 'chat'; workspaceId: string; sessionId: string } | { kind: 'task'; taskId: string };

export interface BriefLinkLine {
  text: string;
  to: BriefLinkTarget;
}

export interface BriefSection {
  /** yesterday：当天简报的第一节「昨天停在哪」；done / stuck / next：「今天先到这」那张卡的三栏。 */
  key: 'today' | 'missed' | 'waiting' | 'changes' | 'inspection' | 'yesterday' | 'done' | 'stuck' | 'next';
  head: string;
  lines: string[];
  hits?: BriefHitLine[];
  /** 能点的几条（排在 lines 后面）。 */
  links?: BriefLinkLine[];
  /** 这一节的按钮（简报每节各一个；回来那一份只在整张卡片上放一个）。 */
  jump?: { label: string; to: BriefJump };
}

/** 桌面对话里的一张简报卡片（简报和回来共用）：正文都是宿主按编号现查的。 */
export interface BriefView {
  id: string;
  /** day_end：「今天先到这」当场那张卡（不是简报，借同一种卡片）。 */
  kind: BriefKindValue | 'day_end';
  title: string;
  countsLine: string;
  /** 出的时刻（插进对话的位置）。 */
  at: string;
  /** 出了但没弹通知的为什么，给人看的一句；弹了的为空。 */
  quietText: string | null;
  sections: BriefSection[];
  /** 回来那一份：整张卡片只有一个按钮。 */
  jump: { label: string; to: BriefJump } | null;
}

export interface BriefExport {
  briefs: Pick<BriefRecord, 'id' | 'kind' | 'status' | 'changes' | 'createdAt' | 'shownAt'>[];
  awayPeriods: Pick<AwayPeriodRecord, 'id' | 'startedAt' | 'endedAt'>[];
}

/**
 * 「今天先到这」（P5-10 第二包，迁移 072）：一天一份，同一天再说一遍替换。items 只有编号（domain DayEndItems），
 * snapshot 是那一刻的快照，当下一份当天简报的底。只留 14 天，进个人数据的导出和清除，不进提示词、不发频道。
 */
export interface DayEndRecord {
  id: string;
  /** 本机日期 YYYY-MM-DD。 */
  day: string;
  saidAt: string;
  /** 说那句的对话（卡片插在那里）。 */
  sessionId: string;
  snapshot: unknown;
  items: { done: string[]; stuck: string[]; next: string[] };
}

export type DayEndExport = Pick<DayEndRecord, 'id' | 'day' | 'saidAt' | 'items'>[];

export interface BriefStorePort {
  /** 这个键（时机）出过、并过、压着了没有：出过就是那一份。 */
  byKey(key: string): BriefRecord | undefined;
  get(id: string): BriefRecord | undefined;
  /** 最近的一份（不管出没出）。 */
  latest(): BriefRecord | undefined;
  /** 压着的，先压的在前。 */
  held(): BriefRecord[];
  /** 出在这个对话里的几份（桌面卡片），先出的在前；只留 14 天，不分页。 */
  ofSession(sessionId: string): BriefRecord[];
  /** 新的一份，记下它的键；发 brief.changed。 */
  add(key: string, input: NewBrief): { record: BriefRecord; events: PersistentEvent[] };
  /** 别的时机并进这一份，记下新的键（为空不记；已经记着的不重记）。发 brief.changed。 */
  merge(id: string, key: string | null, patch: BriefMergePatch): { record: BriefRecord; events: PersistentEvent[] };
  /** 压着的几份并到 into 那一份后删掉，它们的键改指 into。 */
  absorb(into: string, ids: readonly string[]): void;
  /** 从备份恢复（P6-02）：没结束的离开、免打扰快照和压着的几份都删掉，不拿备份那时候的样子和现在比。 */
  dropOpen(): void;

  openAway(): AwayPeriodRecord | undefined;
  startAway(startedAt: string, snapshot: unknown): AwayPeriodRecord;
  endAway(id: string, endedAt: string): AwayPeriodRecord | undefined;
  removeAway(id: string): void;

  openFocus(): FocusSnapshotRecord | undefined;
  startFocus(at: string, snapshot: unknown): FocusSnapshotRecord;
  endFocus(id: string, endedAt: string): void;

  /** 库里最近的一份快照：简报的样子、离开时、免打扰开始时，取最新的那个。 */
  latestSnapshot(): { at: string; snapshot: unknown } | undefined;

  settings(): AssistantSettingsRecord;
  saveSettings(patch: Partial<Omit<AssistantSettingsRecord, 'updatedAt'>>): AssistantSettingsRecord;
  /** 桌面回报这一份真的弹到眼前了（记时刻，只记第一次）。 */
  markNotified(id: string): void;
  /** since 以后真的弹到眼前的简报几份（每日上限）。 */
  notifiedSince(since: string): number;
  /** 最近一份当天那一份（早上那一份）建的时刻；没有为空。 */
  lastMorningAt(): string | null;
  /** [from, to) 之间过了上限没弹的简报几份。 */
  cappedBetween(from: string, to: string): number;

  /** 记下这一天的「今天先到这」；这一天已经有一份就替换（编号不变）。发 day_end.saved。 */
  saveDayEnd(input: Omit<DayEndRecord, 'id'>): { record: DayEndRecord; replaced: boolean; events: PersistentEvent[] };
  dayEndOn(day: string): DayEndRecord | undefined;
  getDayEnd(id: string): DayEndRecord | undefined;
  /** day 以前（不含）最近的那一份。 */
  dayEndBefore(day: string): DayEndRecord | undefined;
  /** 说在这个对话里的几份，先说的在前。 */
  dayEndsOfSession(sessionId: string): DayEndRecord[];
  exportDayEnds(): DayEndExport;

  /** 删掉 before 以前出过的简报（连键）、结束了的离开记录和免打扰快照、说过的「今天先到这」，返回删了几行；压着的、还开着的不删。 */
  prune(before: string): number;
  exportRows(): BriefExport;
  /** 个人数据清除：简报、离开、免打扰快照、「今天先到这」四张表清空（设置留着），返回删了几行。 */
  removeAll(): number;
}
