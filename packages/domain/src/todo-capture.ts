/**
 * 一句话记下、改待办（P5-01，「宿主先认」，规则见 plan.md「P5-00 数据契约」的零模型操作表）。
 * 只认固定说法；认不出返回 null，认出了但时间说不准返回 'ambiguous'，两种都交给协调助手，不猜。
 */
import { advanceOf, localDate, parseAdvance, parseWhen, recurrenceText, whenText, type LocalDate, type Recurrence, type WhenMatch } from './todo-time.js';

/** 「提醒我…」：一次性提醒（at）或周期提醒（rule）。plannedOn：「提前一天」时那件事本身是哪天。 */
export interface RemindCapture {
  kind: 'remind';
  title: string;
  at: Date | null;
  rule: Recurrence | null;
  plannedOn: LocalDate | null;
  importance: 2 | 3;
  /** group：他明说了要在群里提醒大家。 */
  notify: 'me' | 'group';
}

/** 「记一下…」：只记，不提醒；带了日子就是计划哪天做。 */
export interface NoteCapture {
  kind: 'note';
  title: string;
  plannedOn: LocalDate | null;
  importance: 2 | 3;
}

export type Capture = RemindCapture | NoteCapture;

const TITLE_MAX = 200;
const REMIND = /(?:请|帮我)?提醒我(?:一下|一声)?/;
const REMIND_GROUP = /(?:到时(?:候)?)?(?:在群里|群里)?(?:提醒大家|通知大家|通知群里|在群里提醒)/;
const NOTE = /^(?:请|帮我)?(?:记一下|记下|记个|记住要|记得)/;
const IMPORTANT = /(?:这件事)?(?:很|非常)?重要(?:的)?/;
/** 去掉时间说法以后标题前后常剩下的连接词和标点。 */
const EDGE = /^[\s，,。：:、！!~～]+|[\s，,。：:、！!~～]+$/g;
const LEAD = /^(?:要|去|该|得|记得|的时候|时)+/;
const TAIL = /(?:的时候|时|一下)+$/;

/** 把原文里 [start, end) 这些段挖掉，拼出标题。 */
function titleOf(text: string, cuts: { start: number; end: number }[]): string {
  let out = '';
  let at = 0;
  for (const c of [...cuts].sort((a, b) => a.start - b.start)) {
    out += text.slice(at, c.start) + ' ';
    at = Math.max(at, c.end);
  }
  out += text.slice(at);
  return out.replace(/\s+/g, ' ').replace(EDGE, '').replace(LEAD, '').replace(TAIL, '').replace(EDGE, '').trim();
}

function spanOf(text: string, re: RegExp): { start: number; end: number } | null {
  const m = re.exec(text);
  return m && m[0] !== '' ? { start: m.index, end: m.index + m[0].length } : null;
}

/** 一句话 → 要记的待办；不是这两种说法返回 null，时间说不准返回 'ambiguous'。 */
export function captureTodo(raw: string, now: Date): Capture | 'ambiguous' | null {
  const text = raw.trim();
  const remind = spanOf(text, REMIND_GROUP) ?? spanOf(text, REMIND);
  const note = remind ? null : spanOf(text, NOTE);
  if (!remind && !note) return null;
  const notify = remind && REMIND_GROUP.test(text.slice(remind.start, remind.end)) ? 'group' : 'me';
  const cuts = [(remind ?? note)!];
  const important = spanOf(text, IMPORTANT);
  if (important) cuts.push(important);
  const advance = parseAdvance(text);
  if (advance) cuts.push(advance);
  const when = parseWhen(text, now);
  if (when === 'ambiguous') return 'ambiguous';
  if (when) cuts.push(when);
  const title = titleOf(text, cuts);
  if (title === '' || title.length > TITLE_MAX) return null;
  const importance = important ? 3 : 2;
  if (note) return { kind: 'note', title, plannedOn: when ? plannedOf(when) : null, importance };
  return remindOf(title, when, advance?.days ?? 0, now, notify, importance);
}

const plannedOf = (when: WhenMatch): LocalDate | null => (when.when.kind === 'at' ? localDate(when.when.at) : null);

function remindOf(title: string, when: WhenMatch | null, advanceDays: number, now: Date, notify: 'me' | 'group', importance: 2 | 3): RemindCapture | 'ambiguous' | null {
  // 「提醒我」没说时间：交给协调助手问
  if (!when) return null;
  if (when.when.kind === 'recurring') {
    // 「每周四提前一天」说不清是每周三还是只提前这一次
    return advanceDays ? 'ambiguous' : { kind: 'remind', title, at: null, rule: when.when.rule, plannedOn: null, importance, notify };
  }
  if (!advanceDays) return { kind: 'remind', title, at: when.when.at, rule: null, plannedOn: null, importance, notify };
  const at = advanceOf(when.when.at, advanceDays);
  // 提前以后已经过了：不猜是不是今天马上提醒
  if (at <= now) return 'ambiguous';
  return { kind: 'remind', title, at, rule: null, plannedOn: localDate(when.when.at), importance, notify };
}

/** 回执里只写日子：「12 月 18 日（周五）」。 */
export function dayText(day: LocalDate, now: Date): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return whenText(new Date(y, m - 1, d), now).replace(/\s*\d{2}:\d{2}$/, '');
}

/**
 * 宿主的回执（一条系统消息）：日期、时刻写绝对的，末尾一句「不对就直接说」。
 * place：记在哪（「个人待办」「项目 X」），由调用方按工作区给。
 */
export function captureReceipt(c: Capture, place: string, now: Date): string {
  const parts = [`记下了：${c.title}`];
  if (c.importance === 3) parts.push('标了重要');
  if (c.plannedOn) parts.push(`${dayText(c.plannedOn, now)}${c.kind === 'note' ? '做' : '的事'}`);
  if (c.kind === 'remind') {
    const who = c.notify === 'group' ? '到时在群里提醒大家' : '提醒你';
    parts.push(c.rule ? `${recurrenceText(c.rule)} ${who}` : `${whenText(c.at!, now)} ${who}`);
    if (c.rule?.every === 'month' && c.rule.monthday! > 28) parts.push(`没有 ${c.rule.monthday} 号的月份按当月最后一天`);
  }
  return `${parts.join('，')}（记在${place}）。不对就直接说。`;
}

/** 对已有待办的固定说法（零模型操作表）。query：说的是哪一条，由调用方去对；对上两条以上不猜。 */
export type TodoCommand =
  | { op: 'done'; query: string }
  | { op: 'snooze'; query: string; at: Date }
  | { op: 'postpone'; query: string; to: LocalDate | null }
  | { op: 'today' };

const TODAY = /^(?:今天|今日)?(?:我)?(?:先做什么|该先做什么|先干什么)[？?]?$|^今天(?:的)?(?:安排|次序)(?:是什么|呢)?[？?]?$/;
const DONE = [/^(.+?)(?:那件事?|这件事?|那个|这个)?(?:已经)?(?:做完|完成|搞定|弄完|办完)了[。！!]?$/, /^(?:完成|做完了?)[：:\s]+(.+?)[。！!]?$/, /^完成(?!了)(.+?)[。！!]?$/];
const SNOOZE = /^(.+?)再提醒(?:我)?(?:一下|一次)?[。！!]?$/;
const POSTPONE = /^(?:把)?(.+?)(?:推到|改到|延到|挪到|放到)(.+?)(?:再做|做)?[。！!]?$/;
const PAUSE = /^(?:把)?(.+?)(?:先)?(?:暂缓|放一放|缓一缓|先不做)(?:吧)?[。！!]?$/;

const cleanQuery = (q: string) => q.replace(EDGE, '').replace(/^(?:那件|这件|那个|这个)/, '').replace(/(?:那件事?|这件事?|那个|这个)$/, '').trim();

/** 认不出返回 null；时间说不准返回 'ambiguous'。 */
export function parseTodoCommand(raw: string, now: Date): TodoCommand | 'ambiguous' | null {
  const text = raw.trim();
  if (TODAY.test(text)) return { op: 'today' };
  const snooze = SNOOZE.exec(text);
  if (snooze) {
    // 「复诊明早再提醒」：时间说法要正好在「再提醒」前面，前面剩下的是哪一条
    const head = snooze[1]!;
    const when = parseWhen(head, now);
    if (when === 'ambiguous') return when;
    if (when?.when.kind !== 'at' || when.end !== head.length) return null;
    return withQuery({ op: 'snooze' as const, query: head.slice(0, when.start), at: when.when.at });
  }
  const postpone = POSTPONE.exec(text);
  if (postpone) {
    const when = parseWhen(postpone[2]!, now);
    if (when === 'ambiguous') return when;
    if (when?.when.kind !== 'at' || when.start !== 0 || when.end !== postpone[2]!.length) return null;
    return withQuery({ op: 'postpone' as const, query: postpone[1]!, to: localDate(when.when.at) });
  }
  const pause = PAUSE.exec(text);
  if (pause) return withQuery({ op: 'postpone' as const, query: pause[1]!, to: null });
  for (const re of DONE) {
    const m = re.exec(text);
    if (m) return withQuery({ op: 'done' as const, query: m[1]! });
  }
  return null;
}

function withQuery<T extends { query: string }>(c: T): T | null {
  const query = cleanQuery(c.query);
  return query === '' || query.length > TITLE_MAX ? null : { ...c, query };
}
