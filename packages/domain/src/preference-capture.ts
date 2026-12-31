/**
 * 「记住…」宿主先认（P5-04，零模型）：你本人那一轮说的一句话 → 要存的偏好，和宿主的回执。
 * 先过第一片待办的识别，没认的才到这里；带具体日期或钟点、又不是有效期词（今天 / 这两天 / 这周）的句子这里不认，交协调助手。
 * 这里只认、只写回执，存和「你本人」的判断在应用层。
 */

import type { HoldRule, PreferenceKind, PreferenceRecord, PreferenceScope, PreferenceTopic, QuietRule } from '@paldock/contracts';
import { exceptionNames, splitExcept } from './focus-capture.js';
import { holdSummaryAt, holdTellAt, oneLine, PREFERENCE_QUOTE_MAX, PREFERENCE_TEXT_MAX, QUIET_PERIODS } from './preferences.js';
import { redact } from './redact.js';
import { dayText } from './todo-capture.js';
import { atLocal, cnNumber, isoWeekday, localDate, PERIOD_WORDS, whenSpans } from './todo-time.js';

/** 说这句话的地方：个人空间、单聊（都记长期）、项目对话（记这个项目）。 */
export type PreferencePlace = 'personal' | 'dm' | 'project';

export interface PreferenceCapture {
  scope: PreferenceScope;
  kind: PreferenceKind;
  text: string;
  topic: PreferenceTopic | null;
  rule: QuietRule | HoldRule | null;
  validUntil: Date | null;
  /** 在项目对话里说的私事：记到个人空间，回执说明。 */
  privateInProject: boolean;
  /** 文字里有推送、合并、放行、审批、权限、不用问这类词：照存，回执末尾加一句固定的话。 */
  touchesApproval: boolean;
  /** 种类是按地方猜的（风格、项目规矩、私事的词一个都没命中）：项目里这一支改存项目记忆（P5-12 设计 Q1）。 */
  guessed?: boolean;
  /** 只因为「这个项目」被当成指代才认不出的：只给项目记忆那一支用，偏好照旧不认（监督审，设计 Q1 第 6 条）。 */
  memoryOnly?: boolean;
  /** 通知规则点名的例外项目（「以后上午别打扰，商城后台除外」，P5 第四片包 3）：应用层按项目名一字不差找，找不到不认。 */
  exceptName?: string;
}

const PREFIX = /^(记住|以后都|记一下我的习惯)([\s，,、：:]*)/;
const END = /[\s。！!~～]+$/;
const VALIDITY = /今天|这两天|这周/;
const SESSION = /这次|这个对话里?/;
/**
 * 看病、家人、钱这类一律私事（表驱动用例钉住）。不用「钱」「爸」「妈」单字：「钱包模块」「价钱」「他妈」会被当成私事（监督审 f35801d E4）。
 */
const PERSONAL = /看病|医院|复诊|体检|吃药|过敏|生病|住院|怀孕|病假|病历|家人|家里|老婆|老公|爱人|孩子|儿子|女儿|爸爸|妈妈|我爸|我妈|老爸|老妈|爸妈|父母|工资|贷款|房贷|房租|还款|存款|理财|借钱|欠钱|存钱|零花钱|我的钱/;
const STYLE = /汇报|回复|回答|语气|称呼|叫我|格式|表格|列表|简短|简洁|详细|啰嗦|先给结论|结论|中文|英文|口吻|长短|写短|写长/;
const RULE = /提交|测试|分支|代码|部署|发版|上线|评审|审查|合并请求|commit|PR|lint|构建/i;
/** 推断的候选里不收、本人明说的照存但回执加一句的词。 */
export const APPROVAL_WORDS = /推送|合并|放行|审批|权限|不用问/;
const SECRET_KEY = '(?:密码|密钥|口令|私钥|验证码|token|secret|api[\\s_-]*key|password|passwd|pwd)';
/** 密码、密钥这类的词。推断的候选见词就拒（监督审 f35801d E5）。 */
export const SECRET_WORDS = new RegExp(SECRET_KEY, 'i');
/** 词后面可以隔一个 12 字以内的括号：「密码(测试库)是 …」。 */
const KEY = `${SECRET_KEY}(?:\\s*[(（][^)）]{0,12}[)）])?`;
/** (a) 「是 / 为 / 就是 / is / 冒号 / 等号」后面跟一串 ASCII（值另判）。 */
const SAID_IS = new RegExp(`${KEY}\\s*(?:(就是|是|为|is\\b)|([:：=]))\\s*[:：]?\\s*([\\x21-\\x7e]+)`, 'gi');
/** (b) 改成、换成、改为、设成、设为 + 任何内容。 */
const SET_TO = new RegExp(`${KEY}\\s*(?:改成|换成|改为|设成|设为)\\s*\\S`, 'i');
/** (c) 词后面紧跟（中间只许空白和「是为就用叫」，最多 4 个）一串 6 个以上、字母数字都有的。 */
const KEY_THEN_VALUE = new RegExp(`${KEY}[\\s是为就用叫]{0,4}(?=[\\w+/=.-]*[A-Za-z])(?=[\\w+/=.-]*\\d)[\\w+/=.-]{6,}`, 'i');
/** (c) 密码、口令、验证码这几个词后面紧跟 4 位以上纯数字。 */
const PIN_KEY = '(?:密码|口令|验证码|password|passwd|pwd)';
const KEY_THEN_PIN = new RegExp(`${PIN_KEY}(?:\\s*[(（][^)）]{0,12}[)）])?[\\s是为就用叫]{0,4}\\d{4,}`, 'i');
const ZERO_WIDTH = /[\u200b-\u200d\u2060\ufeff]/g;

/**
 * 本人明说的几条路（宿主先认、pref_save 直接生效、改字）只在像是给了值时拒，命中一条就拒（监督审 f35801d J9，替换 H1）：
 * (a) 词 +「是 / 为 / 就是 / is」+ 一串 ASCII，这串里有数字或符号、或纯字母 8 个以上；词 + 冒号 / 等号 + 3 个字符以上的 ASCII 串；
 * (b) 词 +「改成 / 换成 / 改为 / 设成 / 设为」+ 任何内容；
 * (c) 词后面紧跟一串 6 个以上字母数字都有的，或（密码、口令、验证码）4 位以上纯数字。
 * 「密码是敏感信息」「token 是按量计费的」「密码：见 1Password」「密钥=环境变量」照记。判断前去掉零宽字符。
 */
export function hasSecretValue(text: string): boolean {
  const t = text.replace(ZERO_WIDTH, '');
  if (SET_TO.test(t) || KEY_THEN_VALUE.test(t) || KEY_THEN_PIN.test(t)) return true;
  for (const [, is, , value = ''] of t.matchAll(SAID_IS)) {
    if (is ? /[^A-Za-z]/.test(value) || value.length >= 8 : value.length >= 3) return true;
  }
  return false;
}
/**
 * 原话去掉「记住，」「以后（都）」这类开头和句尾标点后，和存下的字一样：偏好页来源那行不再重复原话（监督审 f35801d J12）。
 * 原话存的时候按 PREFERENCE_QUOTE_MAX 截断了，截断后的原话是存下的字的开头，也算没多说什么（监督审 1cbaa19 L6）。
 */
export function quoteAddsNothing(quote: string, text: string): boolean {
  const bare = (t: string) => t.trim().replace(PREFIX, '').replace(/^(?:以后|今后|往后)(?:都)?[\s，,]*/, '').replace(/[。！!，,；;\s]+$/, '').replace(/\s+/g, ' ');
  const said = bare(quote);
  return said === bare(text) || (quote.length >= PREFERENCE_QUOTE_MAX && bare(text).startsWith(said));
}

/** 两个汉字之间的空白（「密 码」）。只去这种，英文句子里的空白不动（「token expires in 3600s」不连成一串）。 */
const CJK_GAP = /(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g;
/** 地址里 19 个字符以内的纯用户名（ssh://git@、ssh://deploy@）：不算凭据，拿掉再看脱敏会不会改。 */
const URL_USER = /\b((?:https?|git|ssh|ftp):\/\/)[A-Za-z0-9._-]{1,19}@/gi;

/**
 * 带密码、密钥这类值的样子（监督审 f4387e6 R4，d18eaf1 A 改）：三种读法命中一种就算——原文；只去掉两个汉字之间的空白以后；
 * 拿掉地址里短的纯用户名以后落盘脱敏（redact）还会改（sk-…、ghp_…、AKIA…、Bearer …、地址里的用户名:密码）。记忆和偏好的每条写入路都用这一个。
 * 已知边界：20 个字符以内、又没有常见前缀的令牌放在地址的用户名位置拦不住。
 */
export function looksSecret(text: string): boolean {
  if (hasSecretValue(text) || hasSecretValue(text.replace(CJK_GAP, ''))) return true;
  const plain = text.replace(URL_USER, '$1');
  return redact(plain) !== plain;
}

export const SECRET_RECEIPT = '密码、密钥这类不记在偏好里：偏好会原样发给助手，也会留在运行记录里。要用的时候当场给，或放进项目自己的配置。';
/** 推断的候选里一律拒收：审批、权限那些，加密码、密钥这类。 */
export const CANDIDATE_REFUSED = new RegExp(`${APPROVAL_WORDS.source}|${SECRET_WORDS.source}`, 'i');
/** 通知这类由宿主自己认（pref_save 记了宿主也不照着执行，监督审 f35801d E10）。 */
export const NOTIFY_WORDS = /打扰|静音|别弹|别催|别提醒/;
export const APPROVAL_NOTE = '偏好只影响我怎么说话和提醒，审批和权限照旧按规则走。';

const PERIOD = `(${PERIOD_WORDS.join('|')})`;
const LEAD = '(?:以后|今后|每天|往后)?(?:都)?';
const DONT = '(?:都)?(?:别|不要|不用)(?:来)?打扰(?:我)?';
const SILENT = '(?:都)?(?:完全静音|全部静音|什么都别弹|啥都别弹)';
/** 「以后上午别打扰」「工作日中午别打扰」「晚上完全静音」。 */
const QUIET = new RegExp(`^${LEAD}(工作日)?${PERIOD}(?:${DONT}|(${SILENT}))$`);
/** 「晚上十点以后完全静音」：钟点到第二天 07:00。 */
const QUIET_FROM = new RegExp(`^${LEAD}(工作日)?(晚上|夜里)([零一二两三四五六七八九十\\d]{1,3})点(?:以后|之后)(?:${DONT}|(${SILENT}))$`);
const HOLD = /^(今天|这两天|这周)(?:先)?(?:都)?(?:别|不要|不用)(?:催我|提醒我(?:待办)?)$/;
/** 通知说法句尾的语气词（「今天别催我了」「以后上午别打扰啦」，监督审 f35801d E10）。 */
const PARTICLES = /[了啦吧哦啊呀]+$/;
/** 只是指代、应答，没说出要记的是什么（「记住这个」「以后都这样吧」，监督审 f35801d E2）。 */
const REFERENCE = /这样|那样|这个|那个|这么|那么|刚才|上面|前面|之前|你说的|我说的|按这个|照这个/;
/** 问话收尾（「记住我说的了吗」「汇报写短一点好吗」）。 */
const ASKING = /(?:吗|么|没|没有|呢|好不好|行不行)$/;
/** 正文最少几个字（「记住了」「以后都行」）。 */
const MIN_BODY = 4;

/** 有效期词 → 到期时刻：今天到明天 00:00，这两天到后天 00:00，这周到下周一 00:00。 */
function validUntilOf(word: string, now: Date): Date {
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();
  if (word === '今天') return atLocal(y, m, d + 1);
  if (word === '这两天') return atLocal(y, m, d + 2);
  return atLocal(y, m, d + 8 - isoWeekday(now));
}

const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;

/** 通知规则；standing：说法本身就是长期的（带「以后 / 每天 / 工作日」或「N 点以后」），单说「上午别打扰」可能只是今天。 */
function quietOf(body: string): { rule: QuietRule; standing: boolean } | null {
  const q = QUIET.exec(body);
  if (q) {
    const span = QUIET_PERIODS[q[2] as keyof typeof QUIET_PERIODS];
    return { rule: { v: 1, ...span, days: q[1] ? 'workday' : 'every', tier: q[3] ? 'silent' : 'quiet' }, standing: /^(?:以后|今后|每天|往后|工作日)/.test(body) };
  }
  const f = QUIET_FROM.exec(body);
  if (!f) return null;
  const n = cnNumber(f[3]!);
  const h = n >= 1 && n <= 11 ? n + 12 : n;
  if (!(h >= 18 && h <= 23)) return null;
  return { rule: { v: 1, from: hh(h), to: '07:00', days: f[1] ? 'workday' : 'every', tier: f[4] ? 'silent' : 'quiet' }, standing: true };
}

/** 认不出种类时按范围小的记：个人空间、单聊里记私事（只在个人空间用），项目对话里记风格（只给这个项目）。 */
function kindOf(body: string, place: PreferencePlace): PreferenceKind {
  if (PERSONAL.test(body)) return 'personal';
  if (RULE.test(body)) return 'project_rule';
  if (STYLE.test(body)) return 'style';
  return place === 'project' ? 'style' : 'personal';
}

/** 带具体日期或钟点（有效期词以外）的说法：偏好这边不认。 */
function hasWhen(body: string, now: Date): boolean {
  return whenSpans(body, now).some((s) => !VALIDITY.test(body.slice(s.start, s.end)) || s.clock);
}

/**
 * 认不准的交协调助手（监督审 f35801d E2、E11）：正文太短、只是指代、问话收尾、超过上限的都不认；
 * needsKnown：「记住」后面没分隔、「以后都…」这两种，正文还得命中风格、项目规矩、私事里已知的词。
 */
function worthSaving(body: string, needsKnown: boolean): 'yes' | 'memory_only' | 'no' {
  const length = [...body].length;
  if (length < MIN_BODY || length > PREFERENCE_TEXT_MAX || ASKING.test(body)) return 'no';
  const known = PERSONAL.test(body) || RULE.test(body) || STYLE.test(body);
  if (known || (!needsKnown && !REFERENCE.test(body))) return 'yes';
  // 「这个项目」在项目对话里没有歧义：去掉它就不算指代的，只给项目记忆那一支
  return !needsKnown && !REFERENCE.test(body.replace(PROJECT_SELF, '')) ? 'memory_only' : 'no';
}
/** 项目对话里说的「这个项目 / 本项目」。 */
const PROJECT_SELF = /这个项目|本项目/g;

/**
 * 一句话 → 要存的偏好；不是偏好的说法返回 null。
 * forMemory：项目里接着项目记忆那一支（P5-12）时为真，多认「这个项目」被当成指代的那种（结果带 memoryOnly，偏好不用）。
 */
export function capturePreference(raw: string, now: Date, place: PreferencePlace, forMemory = false): PreferenceCapture | null {
  const said = oneLine(raw).replace(END, '');
  const prefixed = PREFIX.exec(said);
  const body = (prefixed ? said.slice(prefixed[0].length) : said).replace(END, '');
  if (body === '' || /[？?]/.test(body)) return null;
  const notifyScope: PreferenceScope = place === 'project' ? 'project' : 'long';
  const base = { privateInProject: false, touchesApproval: false };

  // 通知说法：句尾的语气词去掉再认，存下的也是去掉以后的
  const plain = body.replace(PARTICLES, '');
  const hold = HOLD.exec(plain);
  if (hold) return { ...base, scope: notifyScope, kind: 'notify', text: plain, topic: 'notify.hold', rule: { v: 1, what: 'reminders' }, validUntil: validUntilOf(hold[1]!, now) };
  // 通知规则：「记住」开头，或者说法本身就是长期的；可以带一个点名的例外（只跟安静工作、长期的，项目对话里的规则只管这个项目，不认）
  const except = splitExcept(plain);
  const quiet = except === 'bad' ? null : quietOf(except ? except.body : plain);
  if (quiet && (prefixed || quiet.standing)) {
    const named = except === 'bad' ? null : except;
    if (named && (quiet.rule.tier === 'silent' || place === 'project')) return null;
    return { ...base, scope: notifyScope, kind: 'notify', text: plain, topic: 'notify.quiet', rule: quiet.rule, validUntil: null, ...(named ? { exceptName: named.name } : {}) };
  }

  if (!prefixed || NOTIFY_WORDS.test(body) || hasWhen(body, now)) return null;
  const needsKnown = (prefixed[1] === '记住' && prefixed[2] === '') || prefixed[1] === '以后都';
  const worth = worthSaving(body, needsKnown);
  if (worth === 'no' || (worth === 'memory_only' && !forMemory)) return null;
  const text = body;
  const kind = kindOf(body, place);
  const validity = VALIDITY.exec(body);
  // 私事一律长期（只在个人空间用）；说了「这次 / 这个对话里」的记会话级
  const scope: PreferenceScope = kind === 'personal' ? 'long' : SESSION.test(body) ? 'session' : place === 'project' ? 'project' : 'long';
  return {
    scope,
    kind,
    text,
    topic: null,
    rule: null,
    validUntil: validity ? validUntilOf(validity[0], now) : null,
    privateInProject: kind === 'personal' && place === 'project',
    touchesApproval: APPROVAL_WORDS.test(body),
    guessed: !(PERSONAL.test(body) || RULE.test(body) || STYLE.test(body)),
    ...(worth === 'memory_only' ? { memoryOnly: true } : {}),
  };
}

const SCOPE_WORDS: Record<PreferenceScope, string> = { session: '只在这个对话', project: '这个项目', long: '长期' };

/**
 * 规则的说法：「每周一到周五 09:00–12:00 」「每天 23:00 到第二天 07:00 」；
 * 工作日又跨午夜的把两头说清楚（监督 12-18 B6）：「周一到周五每天 23:00 到第二天 07:00，周五夜里算，周日夜里不算，」。
 */
function ruleSpan(rule: QuietRule): string {
  if (rule.to > rule.from) return `${rule.days === 'workday' ? '每周一到周五' : '每天'} ${rule.from}–${rule.to} `;
  return rule.days === 'workday' ? `周一到周五每天 ${rule.from} 到第二天 ${rule.to}，周五夜里算，周日夜里不算，` : `每天 ${rule.from} 到第二天 ${rule.to} `;
}

const clockText = (at: Date) => `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
const dayBefore = (at: Date) => localDate(atLocal(at.getFullYear(), at.getMonth(), at.getDate() - 1));

/** 宿主的回执（一条系统消息）：原样写出存下的文字和范围，日期写绝对的。 */
export function preferenceReceipt(c: PreferenceCapture, now: Date, rules: readonly PreferenceRecord[] = [], workspaceId: string | null = null): string {
  if (c.topic === 'notify.hold') {
    // 到期那天 09:00 把压住的一起告诉你（到期落在 23:00–09:00 之间的顺延到 09:00；有效期词的到期都是 00:00）；
    // 那时有存着的通知时段在管，就写它结束的时刻并点名（监督审 3d2bb9b M1）
    const until = c.validUntil!;
    const where = c.scope === 'project' ? '这个项目的' : '';
    const today = dayBefore(until) === localDate(now);
    const head = today ? `今天（${dayText(localDate(now), now).replace(/（(周.)）$/, '，$1')}）` : `到 ${dayText(dayBefore(until), now)}为止`;
    const plain = holdSummaryAt({ validUntil: until.toISOString() })!;
    const tell = holdTellAt(until.toISOString(), rules, c.scope === 'project' ? workspaceId : null);
    const tomorrow = localDate(atLocal(now.getFullYear(), now.getMonth(), now.getDate() + 1));
    const day = localDate(tell.at) === tomorrow ? '明天' : dayText(localDate(tell.at), now);
    const sendAt = `${day}${day === '明天' ? ' ' : ''}${clockText(tell.at)}${tell.by ? `（${clockText(plain)} 时「${tell.by.text}」还在管）` : ' '}`;
    return `好，${head}不催你：${where}待办提醒先不弹，记在待办页，${sendAt}把${today ? '今天' : '这几天'}压住的一起告诉你。要你决定的事照常问。`;
  }
  if (c.topic === 'notify.quiet') {
    const rule = c.rule as QuietRule;
    const what =
      rule.tier === 'silent'
        ? `完全静音（什么都不弹，${rule.to} 出摘要）`
        : `按安静工作处理（要你决定的事、结果和到点的提醒先不弹，${whoCalls(rule)}），${rule.to} 把压住的一起告诉你`;
    return `记下了：${ruleSpan(rule)}${what}${c.scope === 'project' ? '（只管这个项目的事）' : ''}。偏好页能改或删。`;
  }
  const until = c.validUntil && `到 ${dayText(dayBefore(c.validUntil), now)}为止`;
  // 有有效期的长期偏好不写「长期」（读着矛盾，监督审 f35801d F2）
  const scope = c.kind === 'personal' ? '长期，只在个人空间用' : !until ? SCOPE_WORDS[c.scope] : c.scope === 'long' ? `${until}，所有对话都用` : `${SCOPE_WORDS[c.scope]}，${until}`;
  return [
    ...(c.privateInProject ? ['这条像私事，记在你的个人空间，项目里不用。'] : []),
    `记住了：${c.text}（${scope}）。${c.kind === 'personal' ? '要所有项目也照做，说「所有项目也用」。' : ''}偏好页能改、暂停或删。`,
    ...(c.touchesApproval ? [APPROVAL_NOTE] : []),
  ].join('');
}

// ---- 偏好页用的说法（和回执同一套）----

/** 通知规则的一句话（偏好页「改时段」「加一条」由宿主按字段写这一句，也是存下的文字）。 */
export function quietRuleText(rule: QuietRule): string {
  // 跨午夜的工作日说法以「，」收尾，别的以空格收尾（和回执一样）
  return `${ruleSpan(rule)}${rule.tier === 'silent' ? '完全静音' : '按安静工作处理'}${rule.except ? `，${exceptionNames(exceptOf(rule))}除外` : ''}`;
}

/** 写进某个项目对话里的那一句：点名的例外里有别的项目时只写有几个，不写叫什么；没有别的项目的返回 null（照原来的写）。 */
export function quietRuleTextIn(rule: QuietRule, projectId: string): string | null {
  const { except, ...plain } = rule;
  if (!except || except.every((e) => e.id === projectId)) return null;
  return `${quietRuleText(plain)}，点名的 ${except.length} 个项目除外`;
}

/** 写进某段对话的回执里点名用的规则：项目对话（here 是项目）里，点名了别的项目的那几条换成不写名字的说法；个人空间（null）照原话。 */
export const rulesToldIn = <P extends Pick<PreferenceRecord, 'topic' | 'rule' | 'text'>>(rules: readonly P[], here: string | null): readonly P[] =>
  here === null ? rules : rules.map((p) => ({ ...p, text: (p.topic === 'notify.quiet' && quietRuleTextIn(p.rule as QuietRule, here)) || p.text }));

const exceptOf = (rule: QuietRule) => (rule.except ?? []).map((e) => ({ kind: 'workspace' as const, label: e.label }));

/** 安静工作那一档谁卡住了（或盯着的事要叫你）照样叫你：没点名的所有项目，点名的只有那几个（P5 第四片包 3；盯着的事见监督审一日验收排练）。 */
const whoCalls = (rule: QuietRule) => (rule.except ? `${exceptionNames(exceptOf(rule))}卡住了、或者盯着它的事要叫你，照样叫你，别的项目先不叫你` : '所有项目卡住了、或者盯着的事要叫你，照样叫你');

/** 通知规则那一行的说明（偏好页卡片上「时段：…」）。 */
export function ruleDetail(topic: PreferenceTopic, rule: QuietRule | HoldRule): string {
  if (topic === 'notify.hold') return '待办提醒先不弹，记在待办页，到期那天 09:00（那时有通知时段在管就等它结束）把压住的一起告诉你；要你决定的事照常问';
  const r = rule as QuietRule;
  return `${ruleSpan(r).replace(/[，\s]+$/, '')}，${r.tier === 'silent' ? `什么都不弹，${r.to} 出摘要` : `要你决定的事、结果和到点的提醒先不弹，${whoCalls(r)}，${r.to} 把压住的一起告诉你`}`;
}

/** 有效期：一直有效、到哪天为止、哪天结束（已过期）。 */
export function validityText(validUntil: string | null, now: Date): string {
  if (validUntil === null) return '一直有效';
  const until = new Date(validUntil);
  const last = dayText(dayBefore(until), now);
  return until.getTime() > now.getTime() ? `到 ${last}为止` : `${last}结束，已过期`;
}
