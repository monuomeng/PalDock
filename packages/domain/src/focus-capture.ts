/**
 * 说一句话改免打扰（P5 第四片包 3，零模型）：你本人那一轮、整条消息就是下面的句式时宿主自己认、自己回。
 * - 「接下来两小时别打扰」「这一个小时别打扰我」「接下来半小时完全静音」「两小时什么都别弹」
 * - 「到下午三点别打扰」「到 15:30 别打扰」（时间用待办的解析：分不清上下午的不猜，请他换说法）
 * - 上面任一句加「，商城后台出事除外」「，商城后台出问题除外」「，除了商城后台」：只有那个项目卡住了能叫你（完全静音的不认）
 * - 「现在可以打扰我」「结束免打扰」「关掉免打扰」
 * 句尾的标点和语气词去掉再认；一句话里还带别的事、带零宽或双向控制字符的都不认，交给协调助手。
 * 这里只认、只写回执；项目名对不对、存和「你本人」的判断在应用层。
 */

import type { FocusException, FocusMode } from '@paldock/contracts';
import { MAX_FOCUS_MS } from './focus.js';
import { oneLine } from './preferences.js';
import { cnNumber, localDate, parseWhen } from './todo-time.js';

export type FocusCapture =
  | { kind: 'end' }
  | { kind: 'set'; mode: FocusMode; minutes: number; until: Date; exceptName: string | null }
  /** 认出是要改免打扰，但时间不行（分不清、已经过了、超过 24 小时）：只回这一句，什么都不改。 */
  | { kind: 'unclear'; receipt: string };

const N = '[0-9零〇一二两三四五六七八九十]{1,3}';
const DONT = '(?:都)?(?:别|不要|不用)(?:来)?打扰(?:我)?';
const SILENT = '(?:都)?(?:完全静音|全部静音|什么都别弹|啥都别弹)';
const WHAT = `(?:(${DONT})|(${SILENT}))`;
/** 「接下来两小时」「这一个小时」「半小时」「一个半小时」「90 分钟」。 */
const FOR = new RegExp(`^(?:接下来|之后|未来|这)?(?:的)?\\s*(${N}|半)\\s*(个半)?个?(小时|钟头|分钟)(?:之?内|里)?\\s*[，,]?\\s*${WHAT}$`);
/** 「到下午三点」「到 15:30（为止）」。时间那一段交给待办的解析，整段都得是时间。 */
const UNTIL = new RegExp(`^到\\s*(.{1,20}?)\\s*(?:为止)?\\s*[，,]?\\s*${WHAT}$`);
const END = /^(?:现在)?可以打扰(?:我)?$|^(?:结束|关掉|关闭)(?:免打扰)$/;
/** 例外的项目名后面带的「出事」这类字，不算名字。 */
const TROUBLE = '(?:出事|(?:上线)?出问题|卡住了?|有事)?';
/** 点名的例外（逗号后面）：「商城后台出事除外」「商城后台出问题除外」「除了商城后台」「除了商城后台以外」「R 上线出问题除外」（README 一日验收的原话）。 */
const EXCEPT = new RegExp(`[，,]\\s*(?:除了\\s*(.+?)\\s*${TROUBLE}(?:以外|之外)?|(.+?)\\s*${TROUBLE}除外)$`);
const TRAIL = /[\s。！!~～]+$/;
const PARTICLES = /[了啦吧哦啊呀]+$/;
/** 零宽、双向控制字符：整句不认（监督契约第 7 节「易混字符」）。 */
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
/** 全角的字母数字标点：混在项目名里不认。 */
const FULL_WIDTH = /[\uff01-\uff5e]/;
/** 说了哪一天的（「明天上午十点」）：可以到第二天；没说的落到第二天时只认 12 小时以内（「到凌晨一点」在 23:00 说照认，「到下午三点」在 16:00 说不当成明天）。 */
const DAY_WORD = /今|明|后天|周|星期|礼拜|月|号|日/;
const LOOSE_CLOCK = new RegExp(`^(${N})\\s*点\\s*(半|(${N})\\s*分?)?$`);
const SAME_DAY_MS = 12 * 3_600_000;

const pad = (n: number) => String(n).padStart(2, '0');
const ASK_AGAIN = '说「到下午三点别打扰」或「到 15:00 别打扰」。';

/** 去掉句尾的标点和语气词（「接下来两小时别打扰我了。」）。 */
function plainOf(raw: string): string {
  return oneLine(raw).replace(TRAIL, '').replace(PARTICLES, '').replace(TRAIL, '');
}

/** 例外的项目名：去掉以后的主句和名字；名字里有全角字符的不认（交协调助手）。 */
export function splitExcept(text: string): { body: string; name: string } | null | 'bad' {
  const m = EXCEPT.exec(text);
  if (!m) return null;
  const name = (m[1] ?? m[2] ?? '').trim();
  if (!name || FULL_WIDTH.test(name)) return 'bad';
  return { body: text.slice(0, m.index).trim(), name };
}

/** 时间认不准时请他换说法：只说了「三点」这种的，把两个可能都写出来。 */
function unclearClock(said: string): string {
  const m = LOOSE_CLOCK.exec(said);
  const h = m ? cnNumber(m[1]!) : NaN;
  if (h >= 1 && h <= 12) {
    const min = m![2] === '半' ? 30 : m![3] ? cnNumber(m![3]) : 0;
    return `「${said}」我分不清是 ${pad(h)}:${pad(min)} 还是 ${pad(h + 12)}:${pad(min)}，免打扰没改。${ASK_AGAIN}`;
  }
  return `「${said}」我认不准是哪个时刻（也可能已经过了），免打扰没改。${ASK_AGAIN}`;
}

/** 一句话 → 改免打扰；不是这些句式返回 null（交给后面的宿主识别或协调助手）。 */
export function captureFocus(raw: string, now: Date): FocusCapture | null {
  if (INVISIBLE.test(raw)) return null;
  const said = plainOf(raw);
  if (END.test(said)) return { kind: 'end' };
  const except = splitExcept(said);
  if (except === 'bad') return null;
  const body = except ? except.body : said;
  const exceptName = except ? except.name : null;
  const f = FOR.exec(body);
  if (f) {
    const n = f[1] === '半' ? 0.5 : cnNumber(f[1]!) + (f[2] ? 0.5 : 0);
    if (f[1] === '半' && f[2]) return null;
    const minutes = f[3] === '分钟' ? n : n * 60;
    return Number.isInteger(minutes) ? setOf(minutes, !!f[5], exceptName, now) : null;
  }
  const u = UNTIL.exec(body);
  if (!u) return null;
  const when = u[1]!.trim();
  const parsed = parseWhen(when, now);
  if (parsed === 'ambiguous') return { kind: 'unclear', receipt: unclearClock(when) };
  if (!parsed || parsed.when.kind !== 'at' || parsed.when.dayOnly || parsed.start !== 0 || parsed.end !== when.length) return null;
  const ms = parsed.when.at.getTime() - now.getTime();
  if (!DAY_WORD.test(when) && localDate(parsed.when.at) !== localDate(now) && ms > SAME_DAY_MS) return { kind: 'unclear', receipt: `「${when}」今天已经过了，免打扰没改。要到明天就说「到明天${when}别打扰」。` };
  // 按整分钟存（向上取，到点那一分钟不会提前结束）
  return setOf(Math.ceil(ms / 60_000), !!u[3], exceptName, now);
}

function setOf(minutes: number, silent: boolean, exceptName: string | null, now: Date): FocusCapture | null {
  // 完全静音又点名例外：说法自相矛盾，交给协调助手问
  if (silent && exceptName) return null;
  if (minutes < 1) return null;
  if (minutes * 60_000 > MAX_FOCUS_MS) return { kind: 'unclear', receipt: '免打扰最长 24 小时，没改。说短一点，比如「接下来两小时别打扰」。' };
  return { kind: 'set', mode: silent ? 'silent' : 'exceptions', minutes, until: new Date(now.getTime() + minutes * 60_000), exceptName };
}

// ---- 回执（宿主写，固定的字；对话里说的和协调助手 set_focus 设的同一套）----

const TAIL = '要你决定的事照常等你，到期照旧。要提前结束就说「现在可以打扰我」，或点左栏「结束免打扰」。';

/** 「到 15:00」；到第二天的写「到明天 01:00」。 */
export function untilText(until: Date, now: Date): string {
  const clock = `${pad(until.getHours())}:${pad(until.getMinutes())}`;
  return localDate(until) === localDate(now) ? `到 ${clock}` : `到明天 ${clock}`;
}

/** 例外给人看的名字：项目写「商城后台」（带书名号），任务照原样「任务「…」」。 */
export const exceptionNames = (exceptions: readonly Pick<FocusException, 'kind' | 'label'>[]): string =>
  exceptions.map((e) => (e.kind === 'workspace' ? e.label.replace(/^项目/, '') : e.label)).join('、');

/** 设好以后的回执：安静工作（所有项目卡住了、盯着的事要叫你照样叫你）、点名例外、完全静音；带例外的又一个例外都没有的等于完全静音。 */
export function focusSetReceipt(state: { mode: FocusMode; until: string; exceptions: readonly Pick<FocusException, 'kind' | 'label'>[] }, now: Date): string {
  const until = untilText(new Date(state.until), now);
  if (state.mode === 'silent') return `好，${until} 完全静音：什么都不叫你，结束时把压住的一起告诉你。${TAIL}`;
  if (state.exceptions.some((e) => e.kind === 'all')) return `好，${until} 别打扰：要你决定的事、结果和到点的提醒先不弹，所有项目卡住了、或者盯着的事要叫你，照样叫你。${TAIL}`;
  if (!state.exceptions.length) return `好，${until} 别打扰：什么都不叫你，结束时把压住的一起告诉你。${TAIL}`;
  return `好，${until} 别打扰：只有${exceptionNames(state.exceptions)}卡住了、或者盯着它的事要叫你，才叫你，别的项目先不叫你；要你决定的事、结果和到点的提醒先不弹。${TAIL}`;
}

/** 规则时段这次先关掉了的那一句（宿主认的结束和协调助手 set_focus(0) 都用）。 */
export const rulesSkippedText = ({ texts, far }: SkippedRules): string =>
  `${texts.length ? `按你的规则${texts.map((t) => `「${t}」`).join('、')}，${far ? `另有 ${far} 条只管别的项目的，` : ''}` : `有 ${far} 条只管别的项目的规则，`}这次先关掉了，下一个时段照常。`;

/** 这次先关掉的规则：texts 是写得出来的说法；far 是写进项目对话时，只管别的项目、只写有几条的。 */
export interface SkippedRules {
  texts: readonly string[];
  far: number;
}

/**
 * 结束以后的回执：有摘要的照摘要，没有的说一句；这一下把通知规则的时段「这次先关掉」了的，点名那几条，说只是这一次
 * （监督审 29ac31e M2）。skipped：那几条规则。
 */
export function focusEndReceipt(wasActive: boolean, summary: string | null, stillActive: readonly string[], skipped: SkippedRules = { texts: [], far: 0 }): string {
  if (!wasActive) return '现在没有免打扰，不用结束。';
  if (stillActive.length) return `手动的免打扰结束了，${stillActive.join('；')}还在管。`;
  const rules = skipped.texts.length + skipped.far ? rulesSkippedText(skipped) : '';
  if (summary) return rules ? `${summary}\n${rules}` : summary;
  return rules || '好，免打扰结束了，期间没有压住的事。';
}
