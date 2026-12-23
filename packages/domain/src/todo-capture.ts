/**
 * 一句话记下、改待办（P5-01，「宿主先认」，规则见 plan.md「P5-00 数据契约」的零模型操作表）。
 * 只认整句就是那个形状的话（监督 12-18 复审定）：宁可多叫一次协调助手，也不存错的。
 * 认不出返回 null，认出了但时间说不准返回 'ambiguous'，两种都交给协调助手，不猜。
 * - 「提醒我」只在句首（前面只能是「请 / 帮我 / 麻烦」或一个时间说法）或句尾；问句、两句以上的不认。
 * - 「记」只认「记一下 / 记下 / 记个待办」。
 * - 时间说法只认贴着指令词的、在句子两头的；事里面夹着时间说法的说不准。只有「N 号」没月份的，只在贴着「提醒我」或句首时算日子。
 * - 标题只去掉指令词、时间说法、「提前 N 天」、单独成句的「很重要」和两头的标点，其余一个字不动。
 * - 时间说法后面紧跟「前、后、以内、起、到」这类的是期限或范围，不是提醒时刻：说不准（监督 12-18 第二轮）。
 * - 说了钟点不能丢：记一下、提前 N 天提醒的，那件事的时刻存成截止（dueAt），回执里写出来；只说了时段（「下午」「今晚」）的说不准。
 * - 群提醒只认「到时 / 到时候 / 届时」提醒（通知）大家，别的说法可能是要现在就通知，交协调助手。
 */
import { advanceOf, fuzzyTime, GLUED_ADVANCE, localDate, LOOKS_LIKE_ADVANCE, parseAdvance, parseTailAdvance, parseWhen, recurrenceText, whenSpans, whenText, type LocalDate, type Recurrence, type When, type WhenSpan } from './todo-time.js';

/** 「提醒我…」：一次性提醒（at）或周期提醒（rule）。plannedOn：「提前一天」时那件事本身是哪天。 */
export interface RemindCapture {
  kind: 'remind';
  title: string;
  at: Date | null;
  rule: Recurrence | null;
  plannedOn: LocalDate | null;
  /** 那件事本身的时刻（「下周一上午十点面试提前两天提醒我」的 12 月 21 日 10:00）；只说了日子的为 null。 */
  dueAt: Date | null;
  importance: 2 | 3;
  /** group：在群里说的，而且明说了要在群里提醒大家。 */
  notify: 'me' | 'group';
}

/** 「记一下…」：只记，不提醒；带了日子就是计划哪天做。 */
export interface NoteCapture {
  kind: 'note';
  title: string;
  plannedOn: LocalDate | null;
  /** 说了钟点时那件事的时刻（「记一下明天下午三点和客户开会」）。 */
  dueAt: Date | null;
  importance: 2 | 3;
}

export type Capture = RemindCapture | NoteCapture;

/** group：这句话是在群里说的（只有这时「通知大家」才算群提醒）。 */
export interface CaptureContext {
  group: boolean;
}

type Result = Capture | 'ambiguous' | null;

const TITLE_MAX = 200;
const POLITE = /^(?:请|帮我|麻烦你?)/;
const AT_THAT_TIME = '(?:到时(?:候)?|届时)';
const VERB = new RegExp(`(?:提醒我(?:一下|一声)?|${AT_THAT_TIME}(?:在群里)?(?:提醒|通知)大家)`);
const GROUP_VERB = /大家/;
/** 「…开会，到时提醒大家」：句尾跟着的群提醒。 */
const GROUP_TAIL = new RegExp(`(?:[，,]\\s*|并)${AT_THAT_TIME}(?:在群里)?(?:通知|提醒)大家$`);
/** 时间说法后面紧跟这些：是期限或范围（「周五前」「三点后」「明天起」「9 点到 10 点」），不是提醒时刻。 */
const RANGE_AFTER = /^\s*(?:之?前|之?后|以[前后内]|之内|内|起|开始|到|至)/;
/** 贴着「提醒我」、没月份的「N 号」后面只能跟这些才算日子（「提醒我一号会议室…」不算）：句尾、标点、空白、时段、钟点、一小张动词。宁可小。 */
const BARE_DAY_NEXT = /^(?:$|[\s，,。、：:]|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|凌晨|\d|[零〇一二两三四五六七八九十]+点|参加|提交|[要去交开有给把带买还发打写做看回和跟])/;
const NOTE = /^(?:请|帮我)?(?:记一下|记下|记个待办)[：:，,\s]*/;
/** 单独成句的「很重要」。 */
const IMPORTANT = /^(?:这件事|这事|这个)?(?:很|非常|特别)?重要(?:的)?$/;
const QUESTION = /[？?]|[吗呢么没][~～]*$/;
const END_PUNCT = /[。！!~～\s]+$/;
const EDGE = /^[\s，,、：:]+|[\s，,、：:]+$/g;
/** 标题不能拿虚词开头（「明天提醒我的那件事取消吧」剩下的「的那件事…」不是一件事）。 */
const BAD_HEAD = /^[的了过着吗呢么]/;

/**
 * 去掉认出的时间以后，标题以这些开头：多半是没认全的钟点（「４点」「25 点」「15 时」「4 点 30 开会」剩下的「30 开会」），不照记，请他说清。
 * 「三分钟演讲」「3 小时培训」「一点心意」不是。
 */
const N = '[0-9０-９零〇一二两三四五六七八九十]{1,3}';
const CLOCK_LEFT = new RegExp(`^(?!一点(?![半钟]))${N}\\s*(?:点(?!心)|[:：]\\s*[0-9０-９]|分(?![钟之享析店部])|刻|时(?![间候段代]))|^[0-5]\\d\\s*(?:$|[开去要交给吃打写做看买和跟叫起出回到])`);
/** 说过去的日子（解析器不认这几个词）；「昨天的报告」说的是东西，不是时间。 */
const PAST_DAY = /^(?:大前天|前天|昨天|昨日|昨晚|昨早)(?!的)/;
/** 指令词在前、在后都去掉，只剩时间和事。 */
const COMMAND_EDGE = new RegExp(`^(?:请|帮我|麻烦你?)*(?:${VERB.source}|记一下|记下|记个待办)[：:，,\\s]*|[，,\\s]*${VERB.source}$`, 'g');

const trimEdge = (t: string) => t.replace(EDGE, '');

/** 是问句，或者不止一句话。 */
function notACommand(text: string): boolean {
  return QUESTION.test(text) || /[。！!；;]/.test(text);
}

/** 一句话 → 要记的待办。 */
export function captureTodo(raw: string, now: Date, ctx: CaptureContext = { group: false }): Result {
  const text = raw.trim().replace(END_PUNCT, '');
  if (text === '' || notACommand(text)) return null;
  // 「记一下我的习惯：…」是偏好（P5-04 和待办谁先那张表），不是待办
  if (/^记一下我的习惯/.test(text)) return null;
  if (hasRange(text, now)) return 'ambiguous';
  const note = NOTE.exec(text);
  if (note) return noteOf(text.slice(note[0].length), now);
  return remindOf(text, now, ctx);
}

/** captureTodo 说不准的一句，是不是因为时间已经过去了：说的是昨天、前天，或者一个说得清、但已经过了的时刻。别的说不准都回 false。 */
export function saysPastTime(raw: string, now: Date): boolean {
  const text = raw.trim().replace(END_PUNCT, '').replace(COMMAND_EDGE, '');
  if (fuzzyTime(text)) return false;
  const past = PAST_DAY.exec(text);
  const spans = whenSpans(text, now).filter((sp) => !sp.bareDay);
  // 「昨天下午三点开会」：后面最多一处时间，紧贴着「昨天」
  if (past) return spans.length === 0 || (spans.length === 1 && text.slice(past[0].length, spans[0]!.start).trim() === '');
  return spans.length === 1 && spans[0]!.past && (spans[0]!.start === 0 || spans[0]!.end === text.length);
}

/**
 * captureTodo 说不准的一句，是不是因为提前以后的时刻已经过去了（周三 10:00 说「提醒我周四复诊，提前一天」）：
 * 去掉句尾的提前量记得下来、那一刻还没到，往前推过以后却已经过了。别的说不准都回 false。
 */
export function advancePassed(raw: string, now: Date): boolean {
  const text = raw.trim().replace(END_PUNCT, '');
  // 「…，提前一天提醒我」：「提醒我」在句尾的，提前量在它前面（监督审 f71bda9 b）
  const verb = /提醒我(?:一下|一声)?$/.exec(text);
  const body = verb ? text.slice(0, verb.index) : text;
  const tail = parseTailAdvance(body);
  if (!tail || captureTodo(text, now) !== 'ambiguous') return false;
  const head = body.slice(0, tail.start) + (verb?.[0] ?? '');
  const plain = captureTodo(head, now);
  if (plain === null || plain === 'ambiguous' || plain.kind !== 'remind' || plain.at === null) return false;
  // 提前几分钟、几小时要那件事有钟点；没钟点的说不准不是这个原因
  if (tail.minutes) return whenSpans(head, now).some((sp) => sp.clock) && plain.at.getTime() - tail.minutes * 60_000 <= now.getTime();
  return advanceOf(plain.at, tail.days) <= now;
}

/** 「记一下 X」：时间只认句首或句尾的（不认只有「N 号」的），事里夹着时间说不准。 */
function noteOf(rest: string, now: Date): Result {
  const { body, importance } = splitImportant(rest);
  const spans = whenSpans(body, now).filter((sp) => !sp.bareDay);
  const edge = spans.filter((sp) => sp.start === 0 || sp.end === body.length);
  if (spans.length > edge.length || edge.length > 1) return 'ambiguous';
  const when = edge[0];
  if (when && (when.when === 'ambiguous' || fuzzyTime(body))) return 'ambiguous';
  const title = cut(body, when);
  if (!validTitle(title)) return null;
  if (when && CLOCK_LEFT.test(title)) return 'ambiguous';
  const at = when?.when as When | undefined;
  const dueAt = eventTime(when);
  if (dueAt === 'ambiguous') return dueAt;
  return { kind: 'note', title, plannedOn: at?.kind === 'at' ? localDate(at.at) : null, dueAt, importance };
}

/** 「，很重要」单独成句时标重要并去掉。 */
function splitImportant(text: string): { body: string; importance: 2 | 3 } {
  const m = /[，,]\s*([^，,]+)$/.exec(text);
  return m && IMPORTANT.test(m[1]!.trim()) ? { body: text.slice(0, m.index), importance: 3 } : { body: text, importance: 2 };
}

/** 去掉一段时间说法，剩下的去两头标点。 */
function cut(text: string, span: Pick<WhenSpan, 'start' | 'end'> | undefined): string {
  return trimEdge(span ? `${text.slice(0, span.start)}${text.slice(span.end)}` : text);
}

const validTitle = (t: string) => t !== '' && t.length <= TITLE_MAX && !BAD_HEAD.test(t) && !/提醒|通知大家/.test(t);

/** 有时间说法后面紧跟期限、范围的词；「三天后续工作」的「后续」也说不准。 */
const hasRange = (text: string, now: Date) =>
  whenSpans(text, now).some((sp) => RANGE_AFTER.test(text.slice(sp.end)) || (text[sp.end - 1] === '后' && text[sp.end] === '续'));

/** 只有「N 号」的那处后面跟的不在白名单里：不是日子（多半是「一号会议室」这种词）。 */
const notADay = (text: string, sp: WhenSpan) => sp.bareDay && !BARE_DAY_NEXT.test(text.slice(sp.end));

/**
 * 那件事本身的时刻：说了钟点的给出来；只说了时段的（「明天下午」）丢了说不准；只说了日子的为 null。
 * 用在只记日子的地方（记一下、提前 N 天提醒）。
 */
function eventTime(span: WhenSpan | undefined): Date | null | 'ambiguous' {
  const when = span?.when;
  if (!when || when === 'ambiguous' || when.kind !== 'at' || when.dayOnly) return null;
  return span!.clock ? when.at : 'ambiguous';
}

function remindOf(text: string, now: Date, ctx: CaptureContext): Result {
  let body = text;
  let group = false;
  const tail = GROUP_TAIL.exec(body);
  if (tail) (group = true), (body = body.slice(0, tail.index));
  const verb = VERB.exec(body);
  // 「周五下午三点开会，到时在群里提醒大家」：句尾的群提醒本身就是指令词
  if (!verb && !group) return null;
  if (verb && GROUP_VERB.test(verb[0])) group = true;
  // 「通知大家」只在群里说才算；单聊、桌面说的交给协调助手
  if (group && !ctx.group) return null;
  const before = (verb ? body.slice(0, verb.index) : body).replace(POLITE, '');
  const after = verb ? body.slice(verb.index + verb[0].length) : '';
  const parts = after.trim() === '' ? tailForm(before, now) : headForm(before, after, now);
  if (parts === null || parts === 'ambiguous') return parts;
  if (fuzzyTime(text)) return 'ambiguous';
  return remindCapture(parts, now, group ? 'group' : 'me');
}

interface RemindParts {
  title: string;
  span: WhenSpan;
  when: When | null;
  advanceDays: number;
  /** 句尾说的「提前 N 小时」（分钟）；要那件事有钟点才算得出。 */
  advanceMinutes?: number;
  importance: 2 | 3;
}

/** 「提醒我 [时间] [提前 N 天] 事 [，时间] [，很重要]」，或「时间 提醒我 事」。 */
function headForm(before: string, after: string, now: Date): RemindParts | 'ambiguous' | null {
  const lead = before.trim();
  // 「提醒我」前面只能是一个时间说法（礼貌词已去掉）
  let leadWhen: WhenSpan | undefined;
  if (lead !== '') {
    const spans = whenSpans(lead, now);
    if (spans.length !== 1 || spans[0]!.start !== 0 || spans[0]!.end !== lead.length) return null;
    leadWhen = spans[0];
  }
  const split = splitImportant(after);
  let { importance } = split;
  const { body } = split;
  // 「提醒我：明天交报告」「提醒我，明天…」：指令词后面的冒号、逗号放过
  let rest = body.replace(/^[\s：:，,]+/, '');
  const spans = whenSpans(rest, now);
  // 贴着「提醒我」的时间说法（「N 号」后面跟的在白名单里才算日子）
  const near = spans.find((sp) => sp.start === 0);
  if (near && notADay(rest, near)) return null;
  if (near) rest = rest.slice(near.end).trim();
  const advance = parseAdvance(rest);
  let advanceDays = 0;
  if (advance && advance.start === 0) (advanceDays = advance.days), (rest = rest.slice(advance.end).trim());
  // 句尾的提前量「…复诊，提前一天」「…开会，提前 2 小时」（监督 12-23）
  let advanceMinutes = 0;
  const tail = advanceDays ? null : parseTailAdvance(rest);
  if (tail) (advanceDays = tail.days), (advanceMinutes = tail.minutes), (rest = rest.slice(0, tail.start).trim());
  // 「…，很重要，提前半小时」：提前量摘掉以后再看一次「很重要」（谁先谁后都摘干净，第二次独立审查 B5）
  if (tail && importance === 2) ({ body: rest, importance } = splitImportant(rest));
  // 句尾的时间说法（「，明天」或贴在句尾）；只有「N 号」的不算
  const restSpans = whenSpans(rest, now);
  const last = restSpans.at(-1);
  const end = last && !last.bareDay && last.end === rest.length ? last : undefined;
  const inner = restSpans.filter((sp) => sp !== end && !sp.bareDay);
  const found = [leadWhen, near, end].filter((sp): sp is WhenSpan => sp !== undefined);
  if (inner.length > 0 || found.length > 1) return 'ambiguous';
  const parts = partsOf(cut(rest, end), found[0], advanceDays, importance);
  return parts && parts !== 'ambiguous' && advanceMinutes ? { ...parts, advanceMinutes } : parts;
}

/**
 * 提前量前面的引子，紧挨着提前量：「记得」贴着、隔开都算；「要 / 请 / 需要」前面要隔开才算
 * （「会议纪要」「发邀请」的末字不是引子，贴着写的「复诊要」照原样留在标题里）。
 */
const ADVANCE_LEAD = /(?:[，,；;、\s]*记得|[，,；;、\s]+(?:需要|要|请))$/;
/** 提前量前面那一小句是处置式（「把上线提前一天」「将发布提前一天」）：提前量是事情本身，不切。 */
const CONTENT_ADVANCE = /[把将]/;
const lastClause = (text: string) => text.split(/[，,；;、\s]/).at(-1) ?? '';

/** 「事和时间 [提前 N 天] 提醒我」：时间说法在前半句的头或尾。 */
function tailForm(before: string, now: Date): RemindParts | 'ambiguous' | null {
  let rest = trimEdge(before);
  const advance = parseAdvance(rest);
  let advanceDays = 0;
  let advanceMinutes = 0;
  if (advance && advance.end === rest.length && !CONTENT_ADVANCE.test(lastClause(rest.slice(0, advance.start)))) {
    advanceDays = advance.days;
    // 「…，记得提前一天提醒我」：引子「记得 / 要 / 请」连同前面的分隔一起去掉（监督审 98f82bb）
    rest = trimEdge(rest.slice(0, advance.start).replace(ADVANCE_LEAD, ''));
  }
  // 「…开会，提前半小时提醒我」：提前几小时、几分钟要有分隔才认（监督审 f71bda9 b）；贴着的照原样记
  const tail = advanceDays ? null : parseTailAdvance(rest);
  if (tail) (advanceDays = tail.days), (advanceMinutes = tail.minutes), (rest = trimEdge(rest.slice(0, tail.start)));
  const { body, importance } = splitImportant(rest);
  rest = body.trim();
  const spans = whenSpans(rest, now);
  const edge = spans.filter((sp) => sp.start === 0 || (sp.end === rest.length && !sp.bareDay));
  if (edge.some((sp) => notADay(rest, sp))) return null;
  const inner = spans.filter((sp) => !edge.includes(sp) && !sp.bareDay);
  if (inner.length > 0 || edge.length > 1) return 'ambiguous';
  const parts = partsOf(cut(rest, edge[0]), edge[0], advanceDays, importance);
  return parts && parts !== 'ambiguous' && advanceMinutes ? { ...parts, advanceMinutes } : parts;
}

function partsOf(title: string, span: WhenSpan | undefined, advanceDays: number, importance: 2 | 3): RemindParts | 'ambiguous' | null {
  // 「提醒我」没说时间：交给协调助手问
  if (!span) return null;
  if (span.when === 'ambiguous') return 'ambiguous';
  if (!validTitle(title)) return null;
  // 看着像提前量、却没认成（「提前一天半」）：不照记成标题，交给协调助手
  if (LOOKS_LIKE_ADVANCE.test(title)) return 'ambiguous';
  if (CLOCK_LEFT.test(title)) return 'ambiguous';
  return { title, span, when: span.when, advanceDays, importance };
}

function remindCapture(p: RemindParts, now: Date, notify: 'me' | 'group'): RemindCapture | 'ambiguous' {
  const { title, span, when, advanceDays, importance } = p;
  const base = { kind: 'remind' as const, title, importance, notify, dueAt: null };
  if (when!.kind === 'recurring') {
    // 「每周四提前一天」说不清是每周三还是只提前这一次
    return advanceDays || p.advanceMinutes ? 'ambiguous' : { ...base, at: null, rule: when!.rule, plannedOn: null };
  }
  if (p.advanceMinutes) {
    // 提前几小时：要那件事有钟点，从钟点往前推
    const dueAt = eventTime(span);
    if (!(dueAt instanceof Date)) return 'ambiguous';
    const at = new Date(dueAt.getTime() - p.advanceMinutes * 60_000);
    return at <= now ? 'ambiguous' : { ...base, at, rule: null, plannedOn: localDate(when!.at), dueAt };
  }
  // 只说了「今天」、缺省的 09:00 已过：不记一个已经过去的提醒时刻
  if (!advanceDays) return when!.at <= now ? 'ambiguous' : { ...base, at: when!.at, rule: null, plannedOn: null };
  const at = advanceOf(when!.at, advanceDays);
  // 提前以后已经过了：不猜是不是今天马上提醒
  if (at <= now) return 'ambiguous';
  // 「下周一上午十点面试提前两天提醒我」：十点不能丢，存成那件事的时刻
  const dueAt = eventTime(span);
  if (dueAt === 'ambiguous') return dueAt;
  return { ...base, at, rule: null, plannedOn: localDate(when!.at), dueAt };
}

/** 回执里只写日子：「12 月 18 日（周五）」。 */
export function dayText(day: LocalDate, now: Date): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return whenText(new Date(y, m - 1, d), now).replace(/\s*\d{2}:\d{2}$/, '');
}

/**
 * 宿主的回执（一条系统消息）：日期、时刻写绝对的，末尾一句「不对就直接说」（待办页的快速输入不带：页面上直接改）。
 * place：记在哪（「个人待办」「项目 X」），由调用方按工作区给。
 */
export function captureReceipt(c: Capture, place: string, now: Date, tail = '不对就直接说。'): string {
  const parts = [`记下了：${c.title}`];
  if (c.importance === 3) parts.push('标了重要');
  if (c.dueAt) parts.push(`${whenText(c.dueAt, now)} 的事`);
  else if (c.plannedOn) parts.push(`${dayText(c.plannedOn, now)}${c.kind === 'note' ? '做' : '的事'}`);
  if (c.kind === 'remind') {
    const who = c.notify === 'group' ? '到时在群里提醒大家' : '提醒你';
    parts.push(c.rule ? `${recurrenceText(c.rule)} ${who}` : `${whenText(c.at!, now)} ${who}`);
    if (c.rule?.every === 'month' && c.rule.monthday! > 28) parts.push(`没有 ${c.rule.monthday} 号的月份按当月最后一天`);
  } else if (c.plannedOn || c.dueAt) parts.push('没设提醒');
  // 没切、标题结尾像提前量（「复诊提前一天」）：说一句没当成提前提醒（第二次独立审查 B2）
  const glued = c.kind === 'remind' ? GLUED_ADVANCE.exec(c.title)?.[0] : undefined;
  const note = glued ? `「${glued.trim()}」记在标题里了，没有当成提前提醒；要提前提醒，中间加个逗号再说一遍。` : '';
  return `${parts.join('，')}（记在${place}）。${note}${tail}`;
}

/** 群里说的「提醒我」：群里只回时间不回事（时间读错了他看得见），事在单聊或桌面看。 */
export function groupPersonalReceipt(c: RemindCapture, now: Date): string {
  const when = c.rule ? recurrenceText(c.rule) : whenText(c.at!, now);
  return `记下了，${when} 在单聊或桌面提醒你，记在你的个人待办里。不对就直接说。`;
}

/** 对已有待办的固定说法（零模型操作表）。query：说的是哪一条，由调用方去对；对上两条以上不猜。 */
export type TodoCommand =
  | { op: 'done'; query: string }
  | { op: 'snooze'; query: string; at: Date }
  | { op: 'postpone'; query: string; to: LocalDate | null }
  /** 「今天先做文档」：把这一条排到今天最前（只改今日次序）。query 原样，调用方对不上时再去掉开头的「做」。 */
  | { op: 'first'; query: string }
  | { op: 'today' };

const TODAY = /^(?:我)?(?:今天|今日)?(?:我)?(?:该)?(?:先做什么|先干什么)[？?]?$|^今天(?:的)?(?:安排|次序)(?:是什么|呢)?[？?]?$/;
const DONE = [
  /^(.+?)(?:那件事?|这件事?|那个|这个)?(?:已经)?(?:做完|完成|搞定|弄完|办完)了[。！!]?$/,
  /^(?:完成|做完了?)[：:\s]+(.+?)[。！!]?$/,
  /^完成(?!了)(.+?)[。！!]?$/,
  // 「周报完成」「周报已完成」
  /^(.+?)(?:已经?)?(?:做完|完成|搞定|弄完|办完)[。！!]?$/,
];
const SNOOZE = /^(.+?)再提醒(?:我)?(?:一下|一次)?[。！!]?$/;
const POSTPONE = /^(?:把)?(.+?)(?:推到|改到|延到|挪到|放到)(.+?)(?:再做|做)?[。！!]?$/;
const PAUSE = /^(?:把)?(.+?)(?:先)?(?:暂缓|放一放|缓一缓|先不做)(?:吧)?[。！!]?$/;
const FIRST = /^(?:我)?今天(?:我)?先(.+?)(?:吧)?[。！!]?$/;

const cleanQuery = (q: string) => q.replace(EDGE, '').replace(/^(?:那件|这件|那个|这个)/, '').replace(/(?:那件事?|这件事?|那个|这个)$/, '').trim();

/** 认不出返回 null；时间说不准返回 'ambiguous'。 */
export function parseTodoCommand(raw: string, now: Date): TodoCommand | 'ambiguous' | null {
  const text = raw.trim();
  if (TODAY.test(text)) return { op: 'today' };
  // 问句（「任务完成了吗？」「测试跑完了没」）、不止一句的：不认
  if (notACommand(text.replace(END_PUNCT, ''))) return null;
  const snooze = SNOOZE.exec(text);
  if (snooze) {
    // 「复诊明早再提醒」：时间说法要正好在「再提醒」前面，前面剩下的是哪一条
    const head = snooze[1]!;
    const when = parseWhen(head, now);
    if (when === 'ambiguous') return when;
    if (when?.when.kind !== 'at' || when.end !== head.length) return null;
    // 「X 今天再提醒」到这时缺省的时刻已过：说不准，交协调助手（不能记一个过去的时刻，更不能立刻响）
    if (when.when.at <= now) return 'ambiguous';
    return withQuery({ op: 'snooze' as const, query: head.slice(0, when.start), at: when.when.at });
  }
  const postpone = POSTPONE.exec(text);
  if (postpone) {
    const when = parseWhen(postpone[2]!, now);
    if (when === 'ambiguous') return when;
    if (when?.when.kind !== 'at' || when.start !== 0 || when.end !== postpone[2]!.length) return null;
    // 推到某天的某个钟点、某个时段：只记日子会丢，交协调助手
    if (!when.when.dayOnly) return null;
    return withQuery({ op: 'postpone' as const, query: postpone[1]!, to: localDate(when.when.at) });
  }
  const pause = PAUSE.exec(text);
  if (pause) return withQuery({ op: 'postpone' as const, query: pause[1]!, to: null });
  for (const re of DONE) {
    const m = re.exec(text);
    if (m) return withQuery({ op: 'done' as const, query: m[1]! });
  }
  // 放在别的说法后面：「今天先把周报做完了」这类还是按原来的认
  const first = FIRST.exec(text);
  if (first) return withQuery({ op: 'first' as const, query: first[1]! });
  return null;
}

function withQuery<T extends { query: string }>(c: T): T | null {
  const query = cleanQuery(c.query);
  return query === '' || query.length > TITLE_MAX ? null : { ...c, query };
}
