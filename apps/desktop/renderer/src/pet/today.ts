import type { TodoAction, TodoBoard, TodoBoardItem } from '@paldock/contracts';

/**
 * 桌宠气泡答「今天先做什么」（P5 第五片穿插，契约草稿第 12 节）：列宿主排好的次序和依据，不叫模型；
 * 每条能标完成或稍后提醒，走待办页同一个命令（todo.act），按钮和待办页的主按钮一样。
 */

/** 整句就是在问今天先做什么（去掉空格和句尾问号）；带别的事的照常发给协调助手。 */
export function asksToday(text: string): boolean {
  const t = text.trim().replace(/\s+/g, '').replace(/[?？]+$/, '');
  return /^(我)?今天(先|该|要|应该|得)?(做|干)(什么|啥|哪些|点什么|点啥)(好|呢|呀)?$/.test(t) || /^今天有(什么|啥|哪些)(要做的|事|待办)(吗|呢)?$/.test(t);
}

/** 气泡里最多列几条，多的去待办页看。 */
export const TODAY_SHOWN = 5;

export interface TodayRow {
  id: string;
  version: number;
  title: string;
  /** 为什么排这儿（宿主给的依据，用「、」连起来）；没有为空。 */
  why: string | null;
  /** 主按钮，和待办页一样：周期提醒今天还要响是「这次做了」，不在今天就没有。 */
  done: { action: TodoAction; label: string } | null;
}

export interface TodayAnswer {
  text: string;
  rows: TodayRow[];
}

function mainAction(t: TodoBoardItem): TodayRow['done'] {
  if (t.repeatText) return t.occurrenceToday ? { action: 'done_once', label: '这次做了' } : null;
  return { action: 'done', label: '完成' };
}

export function todayAnswer(board: TodoBoard): TodayAnswer {
  const rows = board.today.slice(0, TODAY_SHOWN).map((t) => ({ id: t.id, version: t.version, title: t.title, why: t.reasons.length ? t.reasons.join('、') : null, done: mainAction(t) }));
  const more = board.today.length - rows.length;
  const confirm = board.confirm.length ? `另有 ${board.confirm.length} 条等你确认做完了没有，在待办页。` : '';
  if (!rows.length) return { text: `今天没有排着的待办。${confirm}`, rows };
  const tail = [more > 0 ? `还有 ${more} 条在待办页。` : '', confirm].join('');
  return { text: `今天先做这几条，按 PalDock 排的次序：${tail ? `\n${tail}` : ''}`, rows };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** 稍后提醒：一小时后（本机时间，和待办页「1 小时后」同一种写法）。 */
export function hourLater(now: Date): string {
  const d = new Date(now.getTime() + 3_600_000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
