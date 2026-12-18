/**
 * 今天先做什么（P5-02，监督 12-18 复审定）：哪些进今天这一份、次序和依据都由宿主算，协调助手只把它写成话。
 * 次序：你置顶的，你排过的今日次序，三天内截止（含已过）的按截止先后，计划今天或计划日已过的，重要的，截止早的，计划日早的，建的先后。
 * 依据只写事实（置顶、截止哪天、标了重要、从哪天推过来的），不写「紧急」这类判断。
 */
import type { LocalDate } from './todo-time.js';

export interface OrderInput {
  id: string;
  dueAt: Date | null;
  plannedOn: LocalDate | null;
  importance: number;
  pinnedRank: number | null;
  /** day_plans 里今天的次序；没手动排过为 null。 */
  dayRank: number | null;
  createdAt: Date;
  /** 延期前的计划日（「从 12 月 17 日推过来的」）。 */
  postponedFrom?: LocalDate | null;
  /** 下次提醒的时刻（还会响的那条）；没有计划日时按它算哪天的事。 */
  nextRemind?: Date | null;
}

/** 判断进不进今天这一份要的字段。 */
export interface TodayCandidate {
  status: string;
  plannedOn: LocalDate | null;
  dueAt: Date | null;
  pinnedRank: number | null;
  dayRank: number | null;
  /** 下次提醒的时刻（还会响的那条），没有为 null。 */
  nextRemind: Date | null;
}

/** 这条是哪天的事：计划日；没有计划日就看下次提醒在哪天（「提醒我…」记下的都没有计划日）；都没有为 null。 */
function dayOf(t: { plannedOn: LocalDate | null; nextRemind?: Date | null }): number | null {
  if (t.plannedOn !== null) return dayIndex(t.plannedOn);
  return t.nextRemind ? localDay(t.nextRemind) : null;
}

/**
 * 进今天这一份的：状态是待办、进行中，或延期且计划日到了。是以后哪天的事（计划日在今天以后；没计划日的，下次提醒在今天以后）不列，
 * 除非置顶、今天排过、或截止在今天或已过。暂缓（延期没有计划日）的不列。没有计划日也没有还会响的提醒的照旧列。
 */
export function forToday(t: TodayCandidate, today: LocalDate): boolean {
  const active = t.status === 'todo' || t.status === 'doing' || (t.status === 'postponed' && t.plannedOn !== null && t.plannedOn <= today);
  if (!active) return false;
  const day = dayOf(t);
  if (day === null || day <= dayIndex(today)) return true;
  return t.pinnedRank !== null || t.dayRank !== null || (t.dueAt !== null && localDay(t.dueAt) <= dayIndex(today));
}

export interface Ordered {
  id: string;
  reasons: string[];
}

/** 截止在这么多天以内（含已过）的排在重要的前面。 */
const SOON_DAYS = 3;
const DAY_MS = 86_400_000;

const dayIndex = (d: LocalDate) => {
  const [y, m, day] = d.split('-').map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, day) / DAY_MS;
};
const localDay = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS;

/** 截止离今天几天（本机日期算，已过为负）。 */
const dueIn = (t: OrderInput, today: LocalDate) => (t.dueAt ? localDay(t.dueAt) - dayIndex(today) : null);

const byNullable = (a: number | null, b: number | null) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a - b);

export function orderTodos(items: OrderInput[], today: LocalDate): Ordered[] {
  const soon = (t: OrderInput) => {
    const d = dueIn(t, today);
    return d !== null && d <= SOON_DAYS;
  };
  // 计划今天或已过的；没计划日的，下次提醒在今天（或更早还没响）的也算
  const planned = (t: OrderInput) => {
    const day = dayOf(t);
    return day !== null && day <= dayIndex(today);
  };
  const sorted = [...items].sort(
    (a, b) =>
      byNullable(a.pinnedRank, b.pinnedRank) ||
      byNullable(a.dayRank, b.dayRank) ||
      Number(soon(b)) - Number(soon(a)) ||
      (soon(a) && soon(b) ? a.dueAt!.getTime() - b.dueAt!.getTime() : 0) ||
      Number(planned(b)) - Number(planned(a)) ||
      b.importance - a.importance ||
      byNullable(a.dueAt?.getTime() ?? null, b.dueAt?.getTime() ?? null) ||
      byNullable(a.plannedOn ? dayIndex(a.plannedOn) : null, b.plannedOn ? dayIndex(b.plannedOn) : null) ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      a.id.localeCompare(b.id),
  );
  return sorted.map((t) => ({ id: t.id, reasons: reasonsOf(t, today) }));
}

const DUE_WORDS: Record<number, string> = { 0: '今天截止', 1: '明天截止', 2: '后天截止' };

function reasonsOf(t: OrderInput, today: LocalDate): string[] {
  const out: string[] = [];
  if (t.pinnedRank !== null) out.push('你置顶的');
  if (t.dayRank !== null) out.push(`你排的今天第 ${t.dayRank} 件`);
  const d = dueIn(t, today);
  if (d !== null) out.push(d < 0 ? `已过截止 ${-d} 天` : (DUE_WORDS[d] ?? `${d} 天后截止`));
  if (t.importance >= 3) out.push('标了重要');
  if (t.plannedOn) {
    const p = dayIndex(t.plannedOn) - dayIndex(today);
    if (p === 0) out.push('计划今天做');
    else if (p < 0) out.push(`计划日已过 ${-p} 天`);
  } else if (t.nextRemind && localDay(t.nextRemind) === dayIndex(today)) {
    out.push(`今天 ${String(t.nextRemind.getHours()).padStart(2, '0')}:${String(t.nextRemind.getMinutes()).padStart(2, '0')} 提醒`);
  }
  if (t.postponedFrom) {
    const [, m, d] = t.postponedFrom.split('-').map(Number);
    out.push(`从 ${m} 月 ${d} 日推过来的`);
  }
  return out;
}
