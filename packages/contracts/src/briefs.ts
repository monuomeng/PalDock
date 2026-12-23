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

export interface BriefRecord {
  id: string;
  kind: BriefKindValue;
  status: BriefStatus;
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
}

export interface NewBrief {
  kind: BriefKindValue;
  status: BriefStatus;
  sessionId: string | null;
  base: unknown;
  snapshot: unknown;
  changes: unknown;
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

export interface AssistantSettingsRecord {
  /** 早上那一份的时刻 HH:MM。 */
  morningAt: string;
  updatedAt: string | null;
}

export interface BriefExport {
  briefs: Pick<BriefRecord, 'id' | 'kind' | 'status' | 'changes' | 'createdAt' | 'shownAt'>[];
  awayPeriods: Pick<AwayPeriodRecord, 'id' | 'startedAt' | 'endedAt'>[];
}

export interface BriefStorePort {
  /** 这个键（时机）出过、并过、压着了没有：出过就是那一份。 */
  byKey(key: string): BriefRecord | undefined;
  get(id: string): BriefRecord | undefined;
  /** 最近的一份（不管出没出）。 */
  latest(): BriefRecord | undefined;
  /** 压着的，先压的在前。 */
  held(): BriefRecord[];
  /** 新的一份，记下它的键；发 brief.changed。 */
  add(key: string, input: NewBrief): { record: BriefRecord; events: PersistentEvent[] };
  /**
   * 别的时机并进这一份：换底、换样子和变化，记下新的键（键已经记着的不重记）；
   * status 给了就改（压着的放出来）。发 brief.changed。
   */
  merge(id: string, key: string, patch: { base: unknown; snapshot: unknown; changes: unknown; status?: BriefStatus; sessionId?: string | null }): { record: BriefRecord; events: PersistentEvent[] };
  /** 压着的几份并到 into 那一份后删掉，它们的键改指 into。 */
  absorb(into: string, ids: readonly string[]): void;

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
  saveSettings(patch: Partial<Pick<AssistantSettingsRecord, 'morningAt'>>): AssistantSettingsRecord;

  /** 删掉 before 以前的简报（连键）、离开记录、免打扰快照，返回删了几行。 */
  prune(before: string): number;
  exportRows(): BriefExport;
  /** 个人数据清除：三张表清空（设置留着），返回删了几行。 */
  removeAll(): number;
}
