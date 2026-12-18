/**
 * 今天先做什么（P5-02）：次序和依据都由宿主算，协调助手只把它写成话。
 * 先你手动置顶的，再你排过的今日次序，再三天内截止（含已过）的按截止先后，再重要的，再截止、计划日早的，最后按建的先后。
 * 依据只写事实（置顶、截止哪天、标了重要），不写「紧急」这类判断。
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
  const sorted = [...items].sort(
    (a, b) =>
      byNullable(a.pinnedRank, b.pinnedRank) ||
      byNullable(a.dayRank, b.dayRank) ||
      Number(soon(b)) - Number(soon(a)) ||
      (soon(a) && soon(b) ? a.dueAt!.getTime() - b.dueAt!.getTime() : 0) ||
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
  }
  return out;
}
