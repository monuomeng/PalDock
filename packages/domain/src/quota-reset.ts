import { epochIso, quotaUsedUp, type RuntimeErrorKind } from '@paldock/contracts';
import { atLocal, whenText } from './todo-time.js';

/**
 * 额度用完的报错里写的恢复时间（A2）：执行器没在事件里给时间戳时从原文找，各版本写法取并集。认得出的写法：
 * - resets 5pm、resets at 3:45 PM、limit resets 17:00
 * - resets Mon 12:00am
 * - resets Oct 3, 5pm、try again at Oct 3rd, 2026 3:45 PM
 * - resets in 2h 30m、try again in 3 hours 5 minutes
 * - usage limit reached|1760000000（秒或毫秒）
 * 后面括号里写了时区、又不是本机时区的不换算，当没写：原文在细节里照样看得到，写错时间比不写更误事。
 */
const LEAD = /\b(?:resets?|try again)\s+(?:(?:at|on)\s+)?/gi;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const CLOCK = '(\\d{1,2})(?::(\\d{2}))?\\s*([ap])\\.?m\\b\\.?|(\\d{1,2}):(\\d{2})';
const AT = new RegExp(
  `^(?:(${MONTHS.join('|')})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?,?\\s+(?:at\\s+)?|(${DAYS.join('|')})[a-z]*,?\\s+(?:at\\s+)?)?(?:${CLOCK})\\s*(?:\\(([^)]+)\\))?`,
  'i',
);
const IN = /^in\s+(?:(\d+)\s*d(?:ays?)?\b)?[,\s]*(?:(\d+)\s*h(?:(?:ou)?rs?)?\b)?[,\s]*(?:(\d+)\s*m(?:in(?:ute)?s?)?\b)?/i;
const EPOCH = /limit reached\s*\|\s*(\d{10,13})\b/i;

/** 报错是 said 那时说的：只写了钟点、星期的，取它之后的第一个。 */
export function quotaResetAt(text: string, said: Date): Date | undefined {
  const epoch = epochIso(Number(EPOCH.exec(text)?.[1]));
  if (epoch) return new Date(epoch);
  for (const lead of text.matchAll(LEAD)) {
    const rest = text.slice(lead.index + lead[0].length);
    const at = inOf(rest, said) ?? atOf(rest, said);
    if (at) return at;
  }
  return undefined;
}

function inOf(rest: string, said: Date): Date | undefined {
  const [, d, h, m] = IN.exec(rest) ?? [];
  if (!d && !h && !m) return undefined;
  return new Date(said.getTime() + ((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(m ?? 0)) * 60_000);
}

function atOf(rest: string, said: Date): Date | undefined {
  const match = AT.exec(rest);
  if (!match) return undefined;
  const [, month, day, year, week, h12, m12, half, h24, m24, zone] = match;
  if (zone && zone !== Intl.DateTimeFormat().resolvedOptions().timeZone) return undefined;
  const hour = h24 !== undefined ? Number(h24) : (Number(h12) % 12) + (half!.toLowerCase() === 'p' ? 12 : 0);
  const minute = Number(m24 ?? m12 ?? 0);
  if (hour > 23 || minute > 59 || (h12 !== undefined && (Number(h12) < 1 || Number(h12) > 12))) return undefined;
  const on = (y: number, m: number, d: number) => atLocal(y, m, d, hour, minute);
  if (month) {
    const m = MONTHS.indexOf(month.toLowerCase());
    const at = on(year ? Number(year) : said.getFullYear(), m, Number(day));
    // 没写年份、年底说的是年初：下一年
    return year || at >= said ? at : on(said.getFullYear() + 1, m, Number(day));
  }
  const ahead = week ? (DAYS.indexOf(week.toLowerCase()) - said.getDay() + 7) % 7 : 0;
  const at = on(said.getFullYear(), said.getMonth(), said.getDate() + ahead);
  return at > said ? at : on(said.getFullYear(), said.getMonth(), said.getDate() + ahead + (week ? 7 : 1));
}

/**
 * 原因里写额度的那半句（交给 REASON.runFailed 等）。套餐额度、余额、花费上限用完的说「额度用完了」，知道什么时候恢复就写出来；
 * 不是额度、或者分不清是额度还是一时太频繁的（只有 429 一类）返回 undefined，照旧按类别说。
 * at：报错是什么时候说的；resetsAt：执行器在事件里给的恢复时间，没有就从原文里找。
 */
export function quotaSaid(kind: RuntimeErrorKind, raw: string, { at = new Date(), resetsAt }: { at?: Date; resetsAt?: string | undefined } = {}): string | undefined {
  if (kind !== 'quota' || (!resetsAt && !quotaUsedUp(raw))) return undefined;
  const until = resetsAt ? new Date(resetsAt) : quotaResetAt(raw, at);
  return until ? `额度用完了，${whenText(until, at)} 恢复` : '额度用完了，执行器没说什么时候恢复';
}
