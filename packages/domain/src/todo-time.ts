/**
 * 待办的时间（P5-01、P5-03，规则见 docs/phases/p5-personal-assistant/plan.md「P5-00 数据契约」）。
 * - 宿主认的中文时间说法解析成绝对时刻；认不准的一律不猜，返回 'ambiguous'，交给协调助手问清楚。
 * - 周期只认四种：每天、每个工作日、每周某天、每月某号。
 * - 一律按本机时区算（Date 的本地取值），存的时候是 ISO UTC。
 */

/** 本机日期 YYYY-MM-DD。 */
export type LocalDate = string;

/** 周期规则（存在 todo_triggers.rule，JSON）。weekday：1 周一 … 7 周日。 */
export interface Recurrence {
  every: 'day' | 'workday' | 'week' | 'month';
  /** HH:MM（本机时间）。 */
  at: string;
  weekday?: number;
  monthday?: number;
}

/** 周期规则合不合契约（只认四种）：合的返回 null，不合的返回说明。工具交来的规则用它校验。 */
export function recurrenceProblem(rule: Recurrence): string | null {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(rule.at)) return 'at 写成 HH:MM（本机时间）';
  const weekly = rule.every === 'week';
  const monthly = rule.every === 'month';
  if (weekly !== (rule.weekday !== undefined)) return '只有每周的要写 weekday（1 周一 … 7 周日）';
  if (monthly !== (rule.monthday !== undefined)) return '只有每月的要写 monthday（1 到 31）';
  if (weekly && !(Number.isInteger(rule.weekday) && rule.weekday! >= 1 && rule.weekday! <= 7)) return 'weekday 是 1 到 7';
  if (monthly && !(Number.isInteger(rule.monthday) && rule.monthday! >= 1 && rule.monthday! <= 31)) return 'monthday 是 1 到 31';
  return null;
}

/**
 * 解析出的一个时间说法。dayOnly：只说了哪天、没说几点（按缺省 09:00）。
 * 只说了「今天」的，at 可能已经过了（几点说都算今天这一天）：要用时刻的地方（提醒、再提醒）自己挡掉。
 */
export type When = { kind: 'at'; at: Date; dayOnly: boolean } | { kind: 'recurring'; rule: Recurrence };

export interface WhenMatch {
  when: When;
  /** 时间说法在原文里的起止（取标题时去掉这一段）。 */
  start: number;
  end: number;
}

const CN_DIGITS: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const N = '[0-9零〇一二两三四五六七八九十]{1,3}';

/** 「十二」「二十」「三十一」「7」这类数字；认不出返回 NaN。 */
export function cnNumber(text: string): number {
  if (/^\d+$/.test(text)) return Number(text);
  const ten = text.indexOf('十');
  if (ten < 0) return text.length === 1 && text in CN_DIGITS ? CN_DIGITS[text]! : NaN;
  const head = text.slice(0, ten);
  const tail = text.slice(ten + 1);
  const tens = head === '' ? 1 : CN_DIGITS[head];
  const ones = tail === '' ? 0 : CN_DIGITS[tail];
  if (tens === undefined || ones === undefined || head.length > 1 || tail.length > 1) return NaN;
  return tens * 10 + ones;
}

const WEEKDAY: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7 };
const WEEKDAY_NAME = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];

/** 说法里带这些词就不猜（大概的时间、没定的时间）。 */
const FUZZY = /前后|左右|大概|大约|差不多|之前|以前|前几天|过几天|过阵子|过段时间|找时间|有空|回头|改天|最近|尽快|早点|晚点/;

/** 时段词（第一片待办和第二片通知规则认同一组，P5-04 有用例钉住）。 */
export const PERIOD_WORDS = ['早上', '早晨', '上午', '中午', '下午', '傍晚', '晚上', '夜里', '凌晨'] as const;
const PERIOD = `(?:${PERIOD_WORDS.join('|')})`;
/**
 * 「一点」不带半、分、钟，前面也不是时段或某天时，多半是「写短一点」的一点，不当钟点。
 * 前面是时段或某天（「下午一点」「明天一点」「周一一点」）照常当钟点。
 */
const AFTER_DAY = `(?<=(?:${PERIOD}|[天日号早晚]|(?:周|星期|礼拜)[一二三四五六日天1-7])\\s*)`;
const NOT_A_LITTLE = `(?:${AFTER_DAY}|(?!一点(?![半钟0-9零〇一二两三四五六七八九十])))`;
/**
 * 数字和单位之间可以有空格（「下午 4 点 半」）。分钟前面有空格时要带「分」才算：「4 点 3 个人开会」的 3 不是分钟。
 */
const CLOCK = `(?:(\\d{1,2})\\s*[:：]\\s*(\\d{2})|${NOT_A_LITTLE}(${N})\\s*点(?:\\s*(半)|(${N}\\s*分|\\s+${N}\\s*分|${N}))?(?:\\s*钟)?)`;
/** 「周 5」：空格后面只认数字，而且不是「周 3 点」「周 3 个人」；「这周 一起吃饭」不是周一。 */
const WEEK_GAP = '(?:\\s+(?=[1-7](?!\\s*[点:：个\\d])))?';
const WEEK_DAY = '[一二三四五六日天1-7]';
const DAY = [
  `(${N})\\s*月\\s*(${N})\\s*[日号]`,
  '大后天|后天|明天|明日|今天|今日',
  '今早|今晚|明早|明晚',
  // 「记一下周五」的「下」不是「下周」
  `(下下|(?<!一)下|这|本)?个?(?:周|星期|礼拜)${WEEK_GAP}(${WEEK_DAY})`,
  `(${N})\\s*天\\s*[之以]?后`,
  '月底',
  // 「3 号楼」「5 号线」不是日子
  `(${N})\\s*[号日](?![楼线床房门库位机])`,
].join('|');
const REPEAT = `每天|每日|每个工作日|工作日|每个?(?:周|星期|礼拜)${WEEK_GAP}(${WEEK_DAY})|每个?月\\s*(${N})\\s*[号日]`;
const RELATIVE = `(${N}|半)\\s*(个半)?个?\\s*(小时|钟头|分钟)\\s*[之以]?后`;
const ADVANCE = `(?:提前\\s*(${N})\\s*天|前一天)`;

/**
 * 一个时间说法：「N 小时后」，或周期、某天（可带时段、钟点）、只有时段或钟点。
 * 「N 小时后」放前面：后一种每段都可省，会先匹配到空串。
 */
const WHEN = new RegExp(`${RELATIVE}|(?:(${REPEAT})|(${DAY}))?\\s*(${PERIOD})?\\s*(${CLOCK})?`, 'g');

const pad = (n: number) => String(n).padStart(2, '0');
export const localDate = (d: Date): LocalDate => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/**
 * 本机时间的某天某时。夏令时跳过的时刻（02:30 不存在）挪到跳过以后的第一个整点（03:00）；
 * 重复的时刻（01:30 有两次）取第一次（Date 本身就这样取）。
 */
export function atLocal(y: number, m: number, d: number, h = 0, min = 0): Date {
  const at = new Date(y, m, d, h, min, 0, 0);
  if (at.getHours() === h && at.getMinutes() === min) return at;
  // 月、日越界（Date 自己进位）时钟点不会变，走到这里只会是夏令时的空档
  return new Date(at.getFullYear(), at.getMonth(), at.getDate(), at.getHours(), 0, 0, 0);
}
const dayStart = (d: Date) => atLocal(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d: Date, n: number) => atLocal(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes());
/** 周一 1 … 周日 7。 */
export const isoWeekday = (d: Date) => ((d.getDay() + 6) % 7) + 1;
const daysInMonth = (y: number, m: number) => new Date(y, m + 1, 0).getDate();

/** loose：没说时段的 7 到 12 点（不补零），上午、晚上都说得通。 */
type Clock = { h: number; m: number; loose?: true };
type Result<T> = T | 'ambiguous';
/** 说得清是哪个时刻，但已经过去了（「今天上午九点」，现在十点）。对外照旧算 'ambiguous'，另带一个记号。 */
type Past = 'past';

/** 时段加钟点算成 24 小时制；没说时段的 1 到 6 点分不清上下午，不猜。 */
function clockOf(period: string | undefined, raw: { hh: string | undefined; mm: string | undefined; ch: string | undefined; half: string | undefined; cm: string | undefined }): Result<Clock> | undefined {
  let h: number;
  let m = 0;
  let padded = false;
  if (raw.hh !== undefined) {
    h = Number(raw.hh);
    m = Number(raw.mm);
    padded = raw.hh.length === 2 && raw.hh.startsWith('0');
  } else if (raw.ch !== undefined) {
    h = cnNumber(raw.ch);
    m = raw.half ? 30 : raw.cm ? cnNumber(raw.cm.replace(/[\s分]/g, '')) : 0;
  } else return undefined;
  if (!(h >= 0 && h <= 24 && m >= 0 && m < 60)) return 'ambiguous';
  if (!period) {
    if (h >= 13 || h === 0 || padded) return h <= 23 ? { h, m } : 'ambiguous';
    if (h >= 7 && h <= 12) return { h, m, loose: true };
    return 'ambiguous';
  }
  if (h > 12) return ['下午', '傍晚', '晚上', '夜里'].includes(period) ? { h, m } : 'ambiguous';
  switch (period) {
    case '早上':
    case '早晨':
    case '上午':
      return h === 12 ? 'ambiguous' : { h, m };
    case '凌晨':
      return h <= 6 ? { h, m } : 'ambiguous';
    case '中午':
      return h === 12 || h === 11 ? { h, m } : h <= 2 ? { h: h + 12, m } : 'ambiguous';
    case '下午':
    case '傍晚':
      return h === 12 ? { h, m } : { h: h + 12, m };
    default:
      // 晚上、夜里：12 点说不清是今天还是明天的零点
      return h === 12 ? 'ambiguous' : h <= 4 ? 'ambiguous' : { h: h + 12, m };
  }
}

/** 只说了时段、没说钟点时的缺省钟点；凌晨不猜。 */
const PERIOD_DEFAULT: Record<string, Clock | 'ambiguous'> = {
  早上: { h: 9, m: 0 },
  早晨: { h: 9, m: 0 },
  上午: { h: 9, m: 0 },
  中午: { h: 12, m: 0 },
  下午: { h: 15, m: 0 },
  傍晚: { h: 18, m: 0 },
  晚上: { h: 20, m: 0 },
  夜里: { h: 20, m: 0 },
  凌晨: 'ambiguous',
};
const DAY_DEFAULT: Clock = { h: 9, m: 0 };

/** 某天的说法 → 那天 0 点；同一个说法有两种说得通的读法时 'ambiguous'。 */
function dayOf(g: string[], now: Date): Result<Date> | Past {
  const [whole, mon, mday, weekPrefix, week, plusDays, bareDay] = g;
  const today = dayStart(now);
  if (mon !== undefined) {
    const m = cnNumber(mon) - 1;
    const d = cnNumber(mday!);
    if (!(m >= 0 && m < 12 && d >= 1)) return 'ambiguous';
    let y = now.getFullYear();
    if (atLocal(y, m, d) < today) y += 1;
    return d <= daysInMonth(y, m) ? atLocal(y, m, d) : 'ambiguous';
  }
  const fixed: Record<string, number> = { 今天: 0, 今日: 0, 今早: 0, 今晚: 0, 明天: 1, 明日: 1, 明早: 1, 明晚: 1, 后天: 2, 大后天: 3 };
  if (whole! in fixed) return addDays(today, fixed[whole!]!);
  if (week !== undefined) {
    const target = WEEKDAY[week]!;
    const monday = addDays(today, 1 - isoWeekday(today));
    if (weekPrefix === '下') return addDays(monday, 7 + target - 1);
    if (weekPrefix === '下下') return addDays(monday, 14 + target - 1);
    if (weekPrefix === '这' || weekPrefix === '本') return target >= isoWeekday(today) ? addDays(monday, target - 1) : 'past';
    // 只说「周四」：今天就是周四时说不清是今天还是下周
    const ahead = (target - isoWeekday(today) + 7) % 7;
    return ahead === 0 ? 'ambiguous' : addDays(today, ahead);
  }
  if (plusDays !== undefined) {
    const n = cnNumber(plusDays);
    return n >= 1 && n <= 60 ? addDays(today, n) : 'ambiguous';
  }
  if (whole === '月底') return atLocal(today.getFullYear(), today.getMonth(), daysInMonth(today.getFullYear(), today.getMonth()));
  if (bareDay !== undefined) {
    const d = cnNumber(bareDay);
    if (!(d >= 1 && d <= 31)) return 'ambiguous';
    let y = today.getFullYear();
    let m = today.getMonth();
    if (d < today.getDate()) m += 1;
    if (m === 12) (m = 0), (y += 1);
    return d <= daysInMonth(y, m) ? atLocal(y, m, d) : 'ambiguous';
  }
  return 'ambiguous';
}

/** 周期说法 → 规则（钟点另算）。 */
function repeatOf(g: string[]): Omit<Recurrence, 'at'> | 'ambiguous' {
  const [whole, week, mday] = g;
  if (whole === '每天' || whole === '每日') return { every: 'day' };
  if (whole === '每个工作日' || whole === '工作日') return { every: 'workday' };
  if (week !== undefined) return { every: 'week', weekday: WEEKDAY[week]! };
  const d = cnNumber(mday!);
  // 29 到 31 号：没有那一天的月份按当月最后一天（回执里写明）
  return d >= 1 && d <= 31 ? { every: 'month', monthday: d } : 'ambiguous';
}

/**
 * 一处时间说法。bareDay：只有「N 号 / N 日」（没有月份、时段、钟点），在词里（「一号会议室」）也会碰上。
 * clock：说了钟点（「三点」「15:30」「10 分钟后」），只说时段（「下午」「今晚」）的不算。
 */
export interface WhenSpan {
  start: number;
  end: number;
  bareDay: boolean;
  clock: boolean;
  when: When | 'ambiguous';
  /** 'ambiguous' 里能确定是已经过去的时刻。 */
  past: boolean;
}

/** 一句话里所有的时间说法（前后的空白不算在内）。 */
export function whenSpans(text: string, now: Date): WhenSpan[] {
  const spans: WhenSpan[] = [];
  for (const m of text.matchAll(WHEN)) {
    const r = resolve(m, now);
    if (r === null) continue;
    const lead = m[0].length - m[0].trimStart().length;
    const start = m.index! + lead;
    spans.push({ start, end: start + m[0].trim().length, bareDay: m[13] !== undefined && m[0].trim() === m[7], clock: m[3] !== undefined || m[15] !== undefined, when: r === 'past' ? 'ambiguous' : r, past: r === 'past' });
  }
  return spans;
}

/** 这句话里有没有「大概」一类的词（有就不猜）。 */
export const fuzzyTime = (text: string): boolean => FUZZY.test(text);

/**
 * 在一句话里找时间说法。返回 null：没有时间说法；'ambiguous'：有但不能确定（大概的词、两个时间、过去的时刻、分不清上下午）。
 * 只认一个时间说法；「提前 N 天」由 captureTodo 另认。
 */
export function parseWhen(text: string, now: Date): WhenMatch | 'ambiguous' | null {
  const spans = whenSpans(text, now);
  const fuzzy = FUZZY.test(text) || spans.some((s) => s.when === 'ambiguous');
  if (spans.length === 0) return fuzzy ? 'ambiguous' : null;
  if (fuzzy || spans.length > 1) return 'ambiguous';
  const { when, start, end } = spans[0]!;
  return { when: when as When, start, end };
}

/** WHEN 一次匹配的分组 → 时间。分组顺序见 WHEN 的拼法。 */
function resolve(m: RegExpMatchArray, now: Date): Result<When> | Past | null {
  const [, relN, relHalf, relUnit, repeat, rWeek, rMonthday, day, mon, mday, weekPrefix, week, plusDays, bareDay, period, clock, hh, mm, ch, half, cm] = m;
  // 空串、只有空白：不是时间说法
  if (relUnit === undefined && repeat === undefined && day === undefined && period === undefined && clock === undefined) return null;
  if (relUnit !== undefined) {
    if (relN === '半' && relHalf !== undefined) return 'ambiguous';
    const n = relN === '半' ? 0.5 : cnNumber(relN!) + (relHalf ? 0.5 : 0);
    const minutes = relUnit === '分钟' ? n : n * 60;
    if (!(minutes >= 1 && minutes <= 24 * 60) || !Number.isInteger(minutes)) return 'ambiguous';
    return { kind: 'at', at: new Date(now.getTime() + minutes * 60_000), dayOnly: false };
  }
  // 只有「早上」这种时段、或者是别的词里的「X 号」碰巧出现：没有天、没有钟点、没有时段的不算
  const periodName = period ?? (day === '今晚' || day === '明晚' ? '晚上' : day === '今早' || day === '明早' ? '早上' : undefined);
  const c = clockOf(periodName, { hh, mm, ch, half, cm });
  if (c === 'ambiguous') return 'ambiguous';
  const fallback = periodName ? PERIOD_DEFAULT[periodName]! : DAY_DEFAULT;
  if (c === undefined && fallback === 'ambiguous') return 'ambiguous';
  const at = (c ?? fallback) as Clock;
  if (repeat !== undefined) {
    const rule = repeatOf([repeat, rWeek!, rMonthday!]);
    return rule === 'ambiguous' ? rule : { kind: 'recurring', rule: { ...rule, at: `${pad(at.h)}:${pad(at.m)}` } };
  }
  let base: Date;
  if (day !== undefined) {
    const d = dayOf([day, mon!, mday!, weekPrefix!, week!, plusDays!, bareDay!], now);
    if (d === 'ambiguous' || d === 'past') return d;
    base = d;
  } else {
    // 只说了钟点或时段：今天的还没过就是今天；只说钟点的过了算明天，只说时段的过了不猜
    base = dayStart(now);
    const today = atLocal(base.getFullYear(), base.getMonth(), base.getDate(), at.h, at.m);
    if (today <= now) {
      if (c === undefined) return 'ambiguous';
      // 「8 点」：上午那次今天已过、晚上那次还没到，说不清是今晚还是明早；「12 点」中午以后说同样说不清
      if (c.loose && (at.h === 12 || atLocal(base.getFullYear(), base.getMonth(), base.getDate(), at.h + 12, at.m) > now)) return 'ambiguous';
      base = addDays(base, 1);
    }
  }
  const result = atLocal(base.getFullYear(), base.getMonth(), base.getDate(), at.h, at.m);
  // 说的是已经过去的时刻（今天上午九点，现在十点了）：不猜是不是说错了。
  // 只说了「今天」、没钟点也没时段的除外：说的是今天这一天（监督复审 44832f8）
  if (result <= now) {
    if (c === undefined) return !periodName && (day === '今天' || day === '今日') ? { kind: 'at', at: result, dayOnly: true } : 'ambiguous';
    return c.loose ? 'ambiguous' : 'past';
  }
  return { kind: 'at', at: result, dayOnly: c === undefined && !periodName };
}

/** 「提前一天」「提前 3 天」「前一天」：返回天数和位置；没有返回 null。 */
export function parseAdvance(text: string): { days: number; start: number; end: number } | null {
  const m = new RegExp(ADVANCE).exec(text);
  if (!m) return null;
  const days = m[1] === undefined ? 1 : cnNumber(m[1]);
  return days >= 1 && days <= 30 ? { days, start: m.index, end: m.index + m[0].length } : null;
}

// 句尾的提前量（审 9cca468、第二次独立审查 B2）：最后一小句整个就是提前量才切。那一小句前面要有分隔（逗号、分号、顿号、空格、换行；顿号见监督审 f71bda9），
// 可带「记得 / 要 / 请」；没有分隔、贴在标题结尾的（「复诊提前一天」「把会议提前 2 小时」）不切，照原样记，回执另说一句
const SEP = '[，,；;、\\s]';
const ADVANCE_UNIT = `(?:提前\\s*(${N})\\s*天|前一天|提前\\s*(${N}|半)\\s*个?\\s*(?:小时|钟头)|提前\\s*(${N})\\s*分钟)`;
const ADVANCE_CLAUSE = new RegExp(`${SEP}+(?:记得|要|请)?\\s*${ADVANCE_UNIT}[。！!]?$`);
/** 提前量里会出现的字：数量、单位、「半 / 多 / 左右 / 点 / 一会儿」。 */
const QTY = '[\\s0-9０-９.．零〇一二两三四五六七八九十百半多个点会儿刻钟小时头分天周星期礼拜月左右]';
// 「…，提前一天告诉我 / 说一声」也是在说提前量
const LOOSE_END = '(?:说一?声|说|告诉我|叫我|通知我)?[。！!）)哦吧啊呀呢]*$';
/** 「早 N 天」「头一天」：不当「前一天」认。 */
const EARLY_DAY = '早\\s*[0-9零〇一二两三四五六七八九十]*\\s*天|头一?天';
/**
 * 单独成一小句、看着像提前量却没认成的（「，提前一周」「，提前一天半」「，小王说要提前两天」「（提前一天）」）：说不准，不照记成标题。
 * 那一小句里「提前」前面有别的词时，要跟着「记得 / 要 / 请」才算（「，把上线提前一天」是内容）。按行看（m）：一行的行尾也算（审 6828c19）。
 */
export const LOOKS_LIKE_ADVANCE = new RegExp(`(?:^|[，,；;\\s（(])(?:[^，,；;\\s（(]*(?:记得|要|请))?(?:提前|${EARLY_DAY})${QTY}*${LOOSE_END}`, 'm');
/** 没有分隔、贴在标题（或其中一行）结尾、像提前量的那几个字（回执里说「记在标题里了」）。 */
export const GLUED_ADVANCE = new RegExp(`(?:提前${QTY}*[天时钟分周期拜月]|${EARLY_DAY})$`, 'm');

/** 句尾的提前量「，提前一天」「，记得提前 2 小时」「；提前 10 分钟」：返回天数或分钟数和起点；没有返回 null。 */
export function parseTailAdvance(text: string): { days: number; minutes: number; start: number } | null {
  const m = ADVANCE_CLAUSE.exec(text);
  if (!m) return null;
  const [, days, hours, mins] = m;
  if (hours !== undefined || mins !== undefined) {
    const minutes = hours === '半' ? 30 : hours !== undefined ? cnNumber(hours) * 60 : cnNumber(mins!);
    return minutes >= (hours !== undefined ? 30 : 5) && minutes <= 24 * 60 ? { days: 0, minutes, start: m.index } : null;
  }
  const n = days === undefined ? 1 : cnNumber(days);
  return n >= 1 && n <= 30 ? { days: n, minutes: 0, start: m.index } : null;
}

/** 提前 days 天的那天 09:00。 */
export const advanceOf = (at: Date, days: number): Date => atLocal(at.getFullYear(), at.getMonth(), at.getDate() - days, DAY_DEFAULT.h, DAY_DEFAULT.m);

/**
 * 改期以后一次性提醒的时刻：钟点照旧，日子跟着走。提醒本来就早于计划日的（提前一天提醒）照样提前那么多天，
 * 提前到已经过去的就放在新的那天；其余的都在新的那天。from 是原来的计划日，没有就只看新的那天。
 */
export function movedReminder(at: Date, from: LocalDate | null, to: LocalDate, now: Date): Date {
  const noon = (day: LocalDate) => {
    const [y, m, d] = day.split('-').map(Number) as [number, number, number];
    return Date.UTC(y, m - 1, d, 12);
  };
  const [y, m, d] = to.split('-').map(Number) as [number, number, number];
  const on = (days: number) => atLocal(y, m - 1, d - days, at.getHours(), at.getMinutes());
  const ahead = from === null ? 0 : Math.round((noon(from) - noon(localDate(at))) / 86_400_000);
  const early = ahead > 0 ? on(ahead) : null;
  return early && early > now ? early : on(0);
}

const [atH, atM] = [(r: Recurrence) => Number(r.at.slice(0, 2)), (r: Recurrence) => Number(r.at.slice(3, 5))];

/** 周期规则在 after 之后（不含）的下一次；超出 activeTo 返回 null。activeFrom / activeTo 是本机日期。 */
export function nextFire(rule: Recurrence, after: Date, activeFrom: LocalDate | null = null, activeTo: LocalDate | null = null): Date | null {
  let day = dayStart(after);
  if (activeFrom && localDate(day) < activeFrom) {
    const [y, m, d] = activeFrom.split('-').map(Number) as [number, number, number];
    day = atLocal(y, m - 1, d);
  }
  // 最多看 400 天（四种周期一年里一定有）
  for (let i = 0; i < 400; i++, day = addDays(day, 1)) {
    if (activeTo && localDate(day) > activeTo) return null;
    const fire = atLocal(day.getFullYear(), day.getMonth(), day.getDate(), atH(rule), atM(rule));
    if (fire <= after) continue;
    const wd = isoWeekday(day);
    if (rule.every === 'day') return fire;
    if (rule.every === 'workday' && wd <= 5) return fire;
    if (rule.every === 'week' && wd === rule.weekday) return fire;
    if (rule.every === 'month' && day.getDate() === Math.min(rule.monthday!, daysInMonth(day.getFullYear(), day.getMonth()))) return fire;
  }
  return null;
}

/** 存着的下一次原来是当地哪一天：由规则的钟点和这个时刻的 UTC 钟点倒推当时的时差（取 -11 到 +13 之间的那个）。 */
function plannedDay(rule: Recurrence, next: Date): { y: number; m: number; d: number } {
  let offset = atH(rule) * 60 + atM(rule) - (next.getUTCHours() * 60 + next.getUTCMinutes());
  if (offset <= -11 * 60) offset += 24 * 60;
  if (offset > 13 * 60) offset -= 24 * 60;
  const local = new Date(next.getTime() + offset * 60_000);
  return { y: local.getUTCFullYear(), m: local.getUTCMonth(), d: local.getUTCDate() };
}

/**
 * 换时区以后，周期提醒存着的下一次按现在的时区重算：哪一天不变，钟点按新时区的当地时间；没换时区原样返回。
 * 认「哪一天」而不是从现在起找下一次：响过的、说了「今天不提醒」的那天不会再响一次。算出来已经过了的照常当到点处理。
 */
export function rezoned(rule: Recurrence, next: Date, activeFrom: LocalDate | null = null, activeTo: LocalDate | null = null): Date {
  const fits = nextFire(rule, new Date(next.getTime() - 1), activeFrom, activeTo);
  if (fits?.getTime() === next.getTime()) return next;
  const { y, m, d } = plannedDay(rule, next);
  return nextFire(rule, new Date(dayStart(atLocal(y, m, d)).getTime() - 1), activeFrom, activeTo) ?? next;
}

/** 错过的提醒最多补多久以内的（关机、睡眠）。 */
export const CATCH_UP_MS = 12 * 3600_000;

export interface TriggerState {
  kind: 'once' | 'recurring';
  rule: Recurrence | null;
  activeFrom: LocalDate | null;
  activeTo: LocalDate | null;
  /** 下一次要响的时刻（稍后提醒已经算进来了）。 */
  nextFireAt: Date | null;
}

/**
 * 到点了该怎么办（P5-03）：到点没响的只补最近一次，而且只补 12 小时以内的；更早的跳过（missed）。
 * 返回这次要响的时刻（没有为 null）、有没有跳过、跳过的是哪一次（latest：最近一次本该响的时刻，没到点为 null）、
 * 下一次的时刻（once 响过或跳过以后为 null）。
 */
export function dueFire(t: TriggerState, now: Date): { fire: Date | null; missed: boolean; latest: Date | null; next: Date | null } {
  if (!t.nextFireAt || t.nextFireAt > now) return { fire: null, missed: false, latest: null, next: t.nextFireAt };
  let latest = t.nextFireAt;
  if (t.kind === 'recurring' && t.rule) {
    for (let n = nextFire(t.rule, latest, t.activeFrom, t.activeTo); n && n <= now; n = nextFire(t.rule, latest, t.activeFrom, t.activeTo)) latest = n;
  }
  const inTime = now.getTime() - latest.getTime() <= CATCH_UP_MS;
  const next = t.kind === 'recurring' && t.rule ? nextFire(t.rule, now, t.activeFrom, t.activeTo) : null;
  return { fire: inTime ? latest : null, missed: !inTime, latest, next };
}

/** 晚了多久以上，要写明原来是几点的。 */
export const LATE_MS = 5 * 60_000;

/** 写在一句话里的时刻：当天的只写钟点，别的日子带上日期。 */
export const momentText = (at: Date, now: Date): string => (localDate(at) === localDate(now) ? `${pad(at.getHours())}:${pad(at.getMinutes())}` : whenText(at, now));

/** 从手机来、过了一阵才收到的话，回执里和交给协调助手时都写明这一句；没晚的是空的。 */
export const lateNote = (said: Date | undefined, now: Date): string => (said && now.getTime() - said.getTime() >= LATE_MS ? `这条是 ${momentText(said, now)} 发的，${momentText(now, now)} 才收到` : '');

/** 宿主的回执末尾补上晚到的那一句。 */
export function withLate(text: string, said: Date | undefined, now: Date): string {
  const late = lateNote(said, now);
  return late ? `${text}\n（${late}）` : text;
}

/** 按发的时候算，说的时间已经过去了：不建、不设，说清楚是哪句、说的是几点。 */
export const passedText = (text: string, said: Date, at: string, now: Date): string =>
  `「${text.trim().replace(/\s+/g, ' ').slice(0, 40)}」是 ${momentText(said, now)} 发的，${momentText(now, now)} 才收到，说的 ${at} 已经过了，没有照做。还要的话再说一个时间。`;

/** 回执里的时刻：「12 月 18 日（周四）09:00」；跨年时带年份。 */
export function whenText(at: Date, now: Date): string {
  const year = at.getFullYear() === now.getFullYear() ? '' : `${at.getFullYear()} 年 `;
  return `${year}${at.getMonth() + 1} 月 ${at.getDate()} 日（${WEEKDAY_NAME[isoWeekday(at)]}）${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

const LOCAL_MINUTE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/;

/**
 * 本机时间的写法「YYYY-MM-DD HH:MM」（待办工具和协调助手用，不带时区）→ 时刻。写法不对、没有这一天返回 null。
 * 夏令时：跳过的那一段往后推到整点，重复的那一段算第一次（和 todo-time 别处一样）。
 */
export function parseLocalMinute(text: string): Date | null {
  const m = LOCAL_MINUTE.exec(text);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo - 1) || h > 23 || mi > 59) return null;
  return atLocal(y, mo - 1, d, h, mi);
}

/** 时刻 → 本机时间的写法「YYYY-MM-DD HH:MM」。 */
export const localMinute = (at: Date): string => `${localDate(at)} ${pad(at.getHours())}:${pad(at.getMinutes())}`;

/** 给协调助手的「现在」：「2026-12-18（周五）14:30，本机时间」。 */
export const nowText = (now: Date): string => `${localDate(now)}（${WEEKDAY_NAME[isoWeekday(now)]}）${pad(now.getHours())}:${pad(now.getMinutes())}，本机时间`;

/** 回执里的周期：「每个工作日 09:00」「每周四 20:00」「每月 5 号 09:00」。 */
export function recurrenceText(rule: Recurrence): string {
  const head = rule.every === 'day' ? '每天' : rule.every === 'workday' ? '每个工作日' : rule.every === 'week' ? `每${WEEKDAY_NAME[rule.weekday!]}` : `每月 ${rule.monthday} 号`;
  return `${head} ${rule.at}`;
}
