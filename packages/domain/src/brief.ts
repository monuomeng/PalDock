import type { AssistantSettingsRecord, ProactivityLevel } from '@paldock/contracts';
import type { Health } from './inspection.js';
import { atLocal, localDate } from './todo-time.js';

/**
 * P5 第四片：每日简报和回到电脑时的那一份（契约见 /mnt/project-files/p5/slice4/contract-v2.md 第 2 节）。
 * 三个时机（早上、回到电脑、免打扰结束）共用一个快照形状、一个比较：快照只存编号和计数，不存任何正文；
 * 「变了什么」只从两份快照算，不另按时间筛事件。宿主拼、宿主写，不叫模型。
 */

/** 一个项目此刻的样子。列表都是编号（带类别前缀），不存标题。 */
export interface ProjectSnapshot {
  /** 最近 14 天结束的任务（最多 50 个）：`succeeded:<任务>@<结束时刻>` / `failed:<任务>@<结束时刻>`。 */
  ended: string[];
  /** 卡住的步骤（子任务编号）。 */
  blocked: string[];
  /** 等你的卡片（不算卡住的步骤）：`<类别>:<编号>`。 */
  cards: string[];
  health: Health | null;
  /** 最新提交；读不到为空（空的两边不比）。 */
  head: string | null;
  /** 最近的巡检命中（最多 50 条）：`<类别>:<编号>@<记下的时刻>`。 */
  hits: string[];
}

export interface PersonalSnapshot {
  /** 最近 14 天做完的待办：`<待办>@<做完的时刻>`。 */
  closed: string[];
  /** 等你确认的待办。 */
  confirm: string[];
  /** 最近 14 天错过的到点：`<待办>@<最近一次>`。 */
  missed: string[];
  /** 今天的次序（前几条，只为「今天先做」）。 */
  today: string[];
}

export interface Snapshot {
  v: 1;
  at: string;
  projects: Record<string, ProjectSnapshot>;
  personal: PersonalSnapshot;
}

export interface ProjectChanges {
  workspaceId: string;
  succeeded: string[];
  failed: string[];
  /** 新卡住的步骤、解开的步骤。 */
  blocked: string[];
  unblocked: string[];
  /** 新来的等你的卡片。 */
  cards: string[];
  health: { from: Health; to: Health } | null;
  /** 最新提交变了（宿主再数中间有几个）。 */
  head: { from: string; to: string } | null;
  /** 中间有几个提交（宿主数的；数不出为空，只说「有新提交」）。 */
  commits?: number | null;
  /** 新的命中，按类别。 */
  hits: Partial<Record<string, string[]>>;
}

export interface BriefChanges {
  /** 库里一份底都没有的第一份：变化从下一份开始列（监督审 5b877b5 N2）。 */
  first?: true;
  /** 和 first 一起：从备份恢复后的第一份（P6-02），底都是恢复之前的，不拿来比。 */
  restored?: true;
  /** 当天那一份带上：上一份当天那一份之后过了上限、没主动告诉你的几条。 */
  capped?: number;
  /** 当天那一份带上：上一次说「今天先到这」的那一份（编号），卡片第一节「昨天停在哪」按它现查（P5-10）。 */
  dayEnd?: string;
  projects: ProjectChanges[];
  closed: string[];
  confirm: string[];
  missed: string[];
}

/** 带时刻的条目（`…@<时刻>`）的时刻；不带的为 null。 */
const stampOf = (x: string) => {
  const at = x.lastIndexOf('@');
  return at < 0 ? null : x.slice(at + 1);
};
/** 去掉时刻，剩编号。 */
const idOf = (x: string) => {
  const at = x.lastIndexOf('@');
  return at < 0 ? x : x.slice(0, at);
};

/**
 * after 里有、before 里没有的。带时刻的条目还要晚于 since（底的时刻）：「最近 50 条」那几样，窗口里新的一条被删掉
 * （待办删了、改回没做完）时，窗口外更老的一条会补进来，它不是新的（监督审 5b877b5 N6）。
 */
const added = (before: readonly string[], after: readonly string[], since: string | null = null) => {
  const old = new Set(before);
  return after.filter((x) => !old.has(x) && (since === null || (stampOf(x) ?? since) >= since));
};

/** 快照里的卡片哪些算「等你的」：通知只是告诉你一声，不等你（卡片键是 `<类别>:<编号>`）。 */
export const waitingCards = (cards: readonly string[]): string[] => cards.filter((c) => !c.startsWith('notice:'));

/** 待处理的条目分成卡住的步骤（同一步只算一次）和卡片（`<类别>:<编号>`）：简报「等你的」一节和「今天先做什么」末尾那句同一套。 */
export function attentionWaits(items: readonly { stuck: boolean; subtaskId: string | null; kind: string; itemId: string }[]): { blocked: string[]; cards: string[] } {
  return {
    blocked: [...new Set(items.filter((a) => a.stuck && a.subtaskId).map((a) => a.subtaskId!))],
    cards: items.filter((a) => !a.stuck).map((a) => `${a.kind}:${a.itemId}`),
  };
}

/** 「另有 N 件等你决定」的 N：卡住的步骤加等你的卡片（通知不算）。 */
export const projectWaits = (waits: { blocked: readonly string[]; cards: readonly string[] }): number => waits.blocked.length + waitingCards(waits.cards).length;

const byKind = (ids: readonly string[], prefix: string) => ids.filter((x) => x.startsWith(`${prefix}:`)).map((x) => idOf(x.slice(prefix.length + 1)));

/**
 * 两份快照之间变了什么。只比两边都有的项目（新加的项目整份算新的不合适，删掉的项目没东西可说）：
 * 新加的项目这一份不列，下一份起照常比。
 */
export function compareSnapshots(before: Snapshot, after: Snapshot): BriefChanges {
  const projects: ProjectChanges[] = [];
  for (const [workspaceId, now] of Object.entries(after.projects)) {
    const was = before.projects[workspaceId];
    if (!was) continue;
    const ended = added(was.ended, now.ended, before.at);
    const hits: Partial<Record<string, string[]>> = {};
    for (const hit of added(was.hits, now.hits, before.at)) {
      const cut = hit.indexOf(':');
      (hits[hit.slice(0, cut)] ??= []).push(idOf(hit.slice(cut + 1)));
    }
    const change: ProjectChanges = {
      workspaceId,
      succeeded: byKind(ended, 'succeeded'),
      failed: byKind(ended, 'failed'),
      blocked: added(was.blocked, now.blocked),
      unblocked: added(now.blocked, was.blocked),
      cards: waitingCards(added(was.cards, now.cards)),
      health: was.health && now.health && was.health !== now.health ? { from: was.health, to: now.health } : null,
      head: was.head && now.head && was.head !== now.head ? { from: was.head, to: now.head } : null,
      hits,
    };
    if (!projectQuiet(change)) projects.push(change);
  }
  return {
    projects,
    closed: added(before.personal.closed, after.personal.closed, before.at).map(idOf),
    confirm: added(before.personal.confirm, after.personal.confirm),
    missed: added(before.personal.missed, after.personal.missed),
  };
}

const projectQuiet = (c: ProjectChanges) =>
  !c.succeeded.length && !c.failed.length && !c.blocked.length && !c.unblocked.length && !c.cards.length && !c.health && !c.head && !Object.keys(c.hits).length;

/** 什么都没变（回到电脑时这样就什么都不出）。 */
export const changesEmpty = (c: BriefChanges): boolean => !c.first && !c.capped && !c.projects.length && !c.closed.length && !c.confirm.length && !c.missed.length;

/** 两份简报并在一起时用更早的那份做底。 */
export const olderOf = (a: Snapshot, b: Snapshot): Snapshot => (a.at <= b.at ? a : b);

// ---- 时机 ----

/**
 * 主动程度（P5-09）：只进宿主的调度。低：只有当天那一份；高：离开 15 分钟就算。
 * cap：每日主动消息上限的缺省（设置里填了上限就按填的）；busyMs：忙的时候多久合成一条。
 */
export const PROACTIVITY: Record<ProactivityLevel, { returns: boolean; awayMinMs: number; cap: number; busyMs: number }> = {
  low: { returns: false, awayMinMs: 30 * 60_000, cap: 4, busyMs: 60 * 60_000 },
  mid: { returns: true, awayMinMs: 30 * 60_000, cap: 8, busyMs: 30 * 60_000 },
  high: { returns: true, awayMinMs: 15 * 60_000, cap: 12, busyMs: 15 * 60_000 },
};

export const dailyCap = (s: Pick<AssistantSettingsRecord, 'proactivity' | 'dailyCap'>): number => s.dailyCap ?? PROACTIVITY[s.proactivity].cap;

/** 本机这一天的零点（每日上限按它清零；夏令时切换那天也是本机日期的零点）。 */
export const startOfLocalDay = (now: Date): Date => atLocal(now.getFullYear(), now.getMonth(), now.getDate());

/** 和上一份隔不到这么久，并进上一份（改那一份，不再弹）。 */
export const MERGE_MS = 10 * 60_000;
/** 简报、离开记录、免打扰开始时的快照只留这么多天（和日志一样）。 */
export const BRIEF_KEEP_DAYS = 14;
export const DEFAULT_MORNING_AT = '08:30';

export const MORNING_KEY = 'morning:';
export const RETURN_KEY = 'return:';
export const FOCUS_END_KEY = 'focus-end:';

/** 早上那一份的键：本机日期（夏令时切换那天也按本机日期，一天一份）。 */
export const morningKey = (now: Date): string => `${MORNING_KEY}${localDate(now)}`;

/** HH:MM（00:00–23:59），别的为 null。 */
export function morningTimeProblem(text: string): string | null {
  const m = /^(\d{2}):(\d{2})$/.exec(text);
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? null : '早上的时间写成 HH:MM，例如 08:30';
}

/** 今天早上那一刻到了没有（本机时间；夏令时跳过的时刻按跳过以后的第一个整点）。 */
export function morningReached(now: Date, morningAt: string): boolean {
  const [h, min] = morningAt.split(':').map(Number) as [number, number];
  return now >= atLocal(now.getFullYear(), now.getMonth(), now.getDate(), h, min);
}

// ---- 给人看的一行（桌面通知的正文） ----

export type BriefKind = 'morning' | 'return' | 'focus_end';

/** 早上那一份不一定在早上看到（14:00 才到电脑前），叫「今天的简报」（监督审 5b877b5 N3）。 */
export const BRIEF_TITLE: Record<BriefKind, string> = { morning: '今天的简报', return: '你回来了', focus_end: '免打扰结束后的简报' };

/** 命中类别的叫法（通知的一行和桌面卡片共用）。 */
export const BRIEF_HIT_WORD: Record<string, string> = { new_issue: '新 issue', new_pr: '新 PR', assigned: '指派给你', check_failed: 'Actions 失败', check_recovered: 'Actions 恢复' };

/**
 * 一行只有计数（桌面通知的正文、投递记录的标题）：变了的在前，再是此刻等你的和今天先做几条。
 * 不带任何标题、仓库里的字。
 */
/** 此刻等你的件数：等你批 / 等你定的卡片、卡住的步骤、等你确认的待办。 */
const waitingCount = (now: Snapshot) => Object.values(now.projects).reduce((n, p) => n + projectWaits(p), 0) + now.personal.confirm.length;

/** 什么都没有：没变化、没「昨天停在哪」、没等你的、今天没排待办、也不是第一份（这样的当天那一份照记下，不弹通知，不算进上限）。 */
export const briefHasNothing = (changes: BriefChanges, now: Snapshot): boolean =>
  changesEmpty(changes) && changes.dayEnd === undefined && waitingCount(now) === 0 && now.personal.today.length === 0;

export function briefCountsLine(changes: BriefChanges, now: Snapshot): string {
  const sum = (pick: (p: ProjectChanges) => number) => changes.projects.reduce((n, p) => n + pick(p), 0);
  const hitCount = new Map<string, number>();
  for (const p of changes.projects) for (const [kind, ids] of Object.entries(p.hits)) hitCount.set(kind, (hitCount.get(kind) ?? 0) + (ids?.length ?? 0));
  const waiting = waitingCount(now);
  const parts = [
    sum((p) => p.succeeded.length) && `完成了 ${sum((p) => p.succeeded.length)} 个任务`,
    sum((p) => p.failed.length) && `${sum((p) => p.failed.length)} 个任务没做成`,
    sum((p) => p.blocked.length) && `新卡住 ${sum((p) => p.blocked.length)} 步`,
    sum((p) => (p.health ? 1 : 0)) && `${sum((p) => (p.health ? 1 : 0))} 个项目健康变了`,
    sum((p) => (p.head ? 1 : 0)) && `${sum((p) => (p.head ? 1 : 0))} 个项目有新提交`,
    ...[...hitCount].map(([kind, n]) => `${BRIEF_HIT_WORD[kind] ?? kind} ${n} 条`),
    changes.closed.length && `做完 ${changes.closed.length} 条待办`,
    changes.missed.length && `错过 ${changes.missed.length} 次提醒`,
    waiting && `${waiting} 件等你`,
    now.personal.today.length && `今天先做 ${now.personal.today.length} 条`,
  ].filter((x): x is string => typeof x === 'string');
  if (changes.capped) parts.push(`之前有 ${changes.capped} 条过了每日上限，没主动告诉你，在对话和页面里`);
  if (changes.first) return `${changes.restored ? '数据换过以后的第一份' : '这是第一份简报'}，变化从下一份开始列${parts.length ? `；${parts.join('，')}` : ''}。`;
  return parts.length ? `${parts.join('，')}。` : '没有新的变化，今天也没有排着的待办。';
}

// ---- 风格（P5-09，第四片包 4）----

const STYLE_TAIL = '这只管你怎么说话：该问的照问，审批和权限照旧按规则走。用户这一轮另有要求、或偏好里另有说话风格的，以那个为准。';

/** 风格那一段（宿主写的固定字，监督审过稿）：只按枚举值选，设置里的任何文字都进不了提示词。「平常」没有这一段。 */
export const STYLE_PARAGRAPH = {
  brief: `说话风格（用户在设置里选了「简短直接」）：先给结论，能一两句说完的就一两句；不寒暄、不客套，不复述用户的话；三条以上才用列表。要他决定的事、风险、没做完或没验证的地方不能省。${STYLE_TAIL}`,
  warm: `说话风格（用户在设置里选了「亲切一点」）：语气温和，像熟悉的同事，可以带一句简短的问候或体谅的话；不夸张，不用表情符号，事情本身照样说清楚、说准确。坏消息照直说，不绕弯，不奉承。${STYLE_TAIL}`,
} as const;

/** 风格那一段和改回平常那一句共有的开头（从运行快照里找上次发没发过）。 */
export const STYLE_MARK = '说话风格（用户在设置里';

/** 改回「平常」以后，续用的会话里上次发过风格那一段：这一轮末尾说一次不再用（监督审 e7cd2ec N2）。 */
export const STYLE_RESET = `${STYLE_MARK}改回了「平常」）：前面几轮里说话风格的要求不再用，照你平常的方式说。`;

/** 协调助手那一轮末尾的风格段；「平常」和库里读到的不认识的值都没有（按「平常」）。 */
export function styleParagraph(style: unknown): string | undefined {
  return style === 'brief' || style === 'warm' ? STYLE_PARAGRAPH[style] : undefined;
}
