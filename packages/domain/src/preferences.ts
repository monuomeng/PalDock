/**
 * 个人偏好的纯规则（P5-04，契约见 docs/phases/p5-personal-assistant/plan.md「P5-04 数据契约」）：
 * 一行化、此刻对某一轮生效的那几条（五级优先级、谁拿到哪些）、注入提示词的那一层、通知规则的时段和免打扰合成。
 * 存取、回执、投递由应用层做。审批、权限、命令判定都不读这里。
 */

import type { FocusState, HoldRule, PreferenceKind, PreferenceRecord, PreferenceRule, PreferenceScope, PreferenceTopic, QuietRule } from '@paldock/contracts';
import { atLocal, isoWeekday, PERIOD_WORDS } from './todo-time.js';

export const PREFERENCE_TEXT_MAX = 300;
export const PREFERENCE_QUOTE_MAX = 200;
/** 注入的那一层最多这么多字，超了从低级别往上丢。 */
export const PREFERENCE_LAYER_MAX = 1500;

/**
 * 压成一行：换行、制表、控制字符、行分隔符换成空格，连续空白并成一个；
 * 格式控制字符（零宽空格、方向控制符这一类，\p{Cf}）去掉，免得提示词和偏好页上的字被藏起来或显示反（监督 12-18 B3）。
 */
export const oneLine = (text: string): string =>
  text
    .replace(/\p{Cf}/gu, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * 这一轮是谁（宿主按 Run 身份定）：
 * personal 个人空间的协调助手；project 项目主对话的协调助手 / 单人助手；member 项目里的专业助手、审阅；
 * group 接着群的对话（不管在哪个空间，先判群）；none 代批席位、协调代判只读命令（决定 83）、宿主自动判定。
 */
export type PreferenceAudience = 'personal' | 'project' | 'member' | 'group' | 'none';

export interface PreferenceContext {
  audience: PreferenceAudience;
  /** 这一轮所在的工作区（个人空间的协调助手也传，用不上）。 */
  workspaceId: string | null;
  /** 这一轮所在的对话。 */
  sessionId: string | null;
}

/** 级别从高到低（本次要求和默认风格不存）。 */
const LEVEL: Record<PreferenceScope, number> = { session: 0, project: 1, long: 2 };
export const SCOPE_LABEL: Record<PreferenceScope, string> = { session: '会话', project: '项目', long: '长期' };

const expired = (p: PreferenceRecord, nowMs: number): boolean => p.validUntil !== null && Date.parse(p.validUntil) <= nowMs;

/** 这一条够不够得着这一轮：级别对得上这个对话、这个项目，种类是这一轮能拿的。 */
function reaches(p: PreferenceRecord, ctx: PreferenceContext): boolean {
  const own = p.scope === 'long' || (p.scope === 'project' ? p.workspaceId === ctx.workspaceId : p.sessionId === ctx.sessionId);
  if (!own) return false;
  const kinds: Record<PreferenceAudience, readonly PreferenceKind[]> = {
    personal: ['style', 'notify', 'project_rule', 'personal'],
    project: ['style', 'notify', 'project_rule'],
    member: ['project_rule'],
    group: ['style', 'project_rule'],
    none: [],
  };
  if (!kinds[ctx.audience].includes(p.kind)) return false;
  // 个人空间不拿各项目的 project 级；成员只拿项目和长期的项目规矩；群里那一轮拿这个对话自己的会话级（种类上面已限成风格和项目规矩）
  if (p.scope === 'project') return ctx.audience !== 'personal';
  if (p.scope === 'session') return ctx.audience !== 'member';
  return true;
}

/** 级别高的在前，同级后说的在前；同一毫秒存的两条比不出来（0），由调用方按存进去的先后定。 */
const byLevel = (a: PreferenceRecord, b: PreferenceRecord): number => LEVEL[a.scope] - LEVEL[b.scope] || b.createdAt.localeCompare(a.createdAt);

/** 后说的在前（偏好页选「全部」时每一级里的顺序，监督审 f35801d J11）；同一毫秒的按存进去的先后，后进来的在前（D1）。 */
export function newestFirst(list: readonly PreferenceRecord[]): PreferenceRecord[] {
  return list
    .map((p, order) => ({ p, order }))
    .sort((a, b) => b.p.createdAt.localeCompare(a.p.createdAt) || b.order - a.order)
    .map(({ p }) => p);
}

/**
 * 此刻对这一轮生效的偏好，级别从高到低（P1–P12）。暂停、候选、已替换、过期的都不算。
 * 通知规则不按主题折叠：宿主按时刻一条一条执行，在执行的每一条都列（「同主题一条」是存的时候的事，监督 12-18 A3）。
 * list 按存进去的先后排（仓库给的就是）：同级同一毫秒的，后进来的在前，不按随机的编号（监督 12-18 D1）。
 */
export function effectivePreferences(list: readonly PreferenceRecord[], ctx: PreferenceContext, now: Date): PreferenceRecord[] {
  const nowMs = now.getTime();
  return list
    .map((p, order) => ({ p, order }))
    .filter(({ p }) => p.status === 'active' && !expired(p, nowMs) && reaches(p, ctx))
    .sort((a, b) => byLevel(a.p, b.p) || b.order - a.order)
    .map(({ p }) => p);
}

const LAYER_TITLE = '你的偏好（级别从高到低，上面的为准；和用户这一轮说的冲突时以这一轮为准。使用者档案算长期里最早的一条，项目说明算项目级里最早的一条）：';

/** 续用会话里上次发过偏好、现在一条都不生效了（删了、暂停了、过期了）：发这一句，免得会话里还留着旧的照做。 */
export const PREFERENCES_CLEARED = '你的偏好：之前列给你的都不再生效，现在没有生效的偏好。';

/** 续用会话里清单变了重发时，标题下面加这一句（第一次发不加）。 */
export const PREFERENCES_REPLACED = '以这次列的为准，之前列给你的作废。';

/** 清单变了重发：标题行后面插「以这次列的为准」。 */
export const withReplacedNote = (layer: string): string => layer.replace('\n', `\n${PREFERENCES_REPLACED}\n`);

/** 在发出去的提示词里找偏好那一层用的两个标记（运行快照按它找上次发过什么）。 */
export const PREFERENCE_LAYER_MARKS = [LAYER_TITLE, PREFERENCES_CLEARED] as const;

/**
 * 从一次发出去的提示词全文里取出偏好那一层（去掉「以这次列的为准」那一句，好和这一轮的比）。
 * 发的是「都不再生效」为空串；两样都没有为 undefined。层和层之间空一行，偏好每条一行，所以取到下一个空行为止。
 */
export function layerFromSent(body: string): string | undefined {
  const at = body.lastIndexOf(LAYER_TITLE);
  if (at < 0) return body.includes(PREFERENCES_CLEARED) ? '' : undefined;
  const end = body.indexOf('\n\n', at);
  return body.slice(at, end < 0 ? undefined : end).replace(`\n${PREFERENCES_REPLACED}`, '');
}

/** 专业助手那一轮的标题（它没有「用户这一轮」，监督 12-18 B2）。 */
export const MEMBER_RULES_TITLE = '用户给这个项目定的规矩（做的时候照着来）：';
/** 审阅那一轮的标题：只作参考，免得拿「没照偏好做」打回、绕回返工循环（监督 12-18 B2）。 */
export const REVIEW_RULES_TITLE = '用户给这个项目定的规矩（只作参考，通不通过按验收依据判）：';

/** 注入的那一层和因为总长没列进去的那几条（偏好页、pref_list 要标出来，监督 12-18 B5）。 */
export interface LayerPlan {
  text: string;
  dropped: PreferenceRecord[];
}

/** 一条一行，行首标级别；超过 PREFERENCE_LAYER_MAX 字从低级别往上丢，末尾写另有几条。没有生效条目时 text 为空串。 */
export function layerPlan(effective: readonly PreferenceRecord[], title = LAYER_TITLE): LayerPlan {
  if (effective.length === 0) return { text: '', dropped: [] };
  const lines = effective.map((p) => `- [${SCOPE_LABEL[p.scope]}] ${oneLine(p.text)}`);
  let kept = lines.length;
  const size = (n: number) => title.length + lines.slice(0, n).reduce((s, l) => s + l.length + 1, 0);
  const tail = (n: number) => {
    const dropped = effective.slice(n);
    if (dropped.length === 0) return '';
    const what = dropped.every((p) => p.scope === 'long') ? '长期偏好' : '偏好';
    return `\n另有 ${dropped.length} 条${what}没列出，在偏好页看`;
  };
  while (kept > 0 && size(kept) + tail(kept).length > PREFERENCE_LAYER_MAX) kept -= 1;
  return { text: [title, ...lines.slice(0, kept)].join('\n') + tail(kept), dropped: effective.slice(kept) };
}

/** 注入 wakePrompt 的那一层（标题默认是协调助手的）；没有生效条目时为空串（这一层不出现）。 */
export const preferenceLayer = (effective: readonly PreferenceRecord[], title = LAYER_TITLE): string => layerPlan(effective, title).text;

/** 时段词的钟点（和第一片待办认同一组词）。夜里跨午夜。 */
export const QUIET_PERIODS: Record<(typeof PERIOD_WORDS)[number], { from: string; to: string }> = {
  早上: { from: '06:00', to: '09:00' },
  早晨: { from: '06:00', to: '09:00' },
  上午: { from: '09:00', to: '12:00' },
  中午: { from: '12:00', to: '14:00' },
  下午: { from: '14:00', to: '18:00' },
  傍晚: { from: '18:00', to: '19:00' },
  晚上: { from: '19:00', to: '23:00' },
  夜里: { from: '23:00', to: '07:00' },
  凌晨: { from: '00:00', to: '06:00' },
};

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** 通知规则（notify.quiet）对不对；对返回 null。 */
export function quietRuleProblem(rule: unknown): string | null {
  const r = rule as Partial<QuietRule> | null;
  if (!r || r.v !== 1) return '规则版本不对';
  if (!HHMM.test(r.from ?? '') || !HHMM.test(r.to ?? '')) return '钟点要写成 HH:MM';
  if (r.from === r.to) return '全天的规则不收，要一直安静就用桌面的免打扰';
  if (r.days !== 'every' && r.days !== 'workday') return '日子只认每天或工作日';
  if (r.tier !== 'quiet' && r.tier !== 'silent') return '档位只认安静工作或完全静音';
  if (r.except !== undefined) {
    if (r.tier !== 'quiet') return '完全静音没有例外';
    const ok = Array.isArray(r.except) && r.except.length >= 1 && r.except.length <= EXCEPT_MAX && r.except.every((e) => typeof e?.id === 'string' && e.id.length > 0 && e.id.length <= 100 && typeof e.label === 'string' && e.label.length <= 120);
    if (!ok) return '例外的项目不对';
  }
  return null;
}

/** 一条通知规则最多点名几个例外项目。 */
const EXCEPT_MAX = 5;

const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** 两条通知规则每天的钟点有没有重叠：跨午夜的拆成两段比；「工作日」和「每天」总有共同的日子，只比钟点。 */
export function quietOverlaps(a: QuietRule, b: QuietRule): boolean {
  const spans = (r: QuietRule): [number, number][] => {
    const [from, to] = [minutesOf(r.from), minutesOf(r.to)];
    return from < to ? [[from, to]] : [[from, 1440], [0, to]];
  };
  return spans(a).some(([s1, e1]) => spans(b).some(([s2, e2]) => s1 < e2 && s2 < e1));
}

/**
 * 新存一条通知规则时它顶掉哪些（「同一主题一条」是存的时候的事，监督 12-18 A3）：同一主题、同级同对象（同一个项目，或都是长期）、还生效的里，
 * notify.quiet 只顶时段重叠的（不重叠的都留），notify.hold 顶掉旧的 hold。没有主题的不顶。
 */
export function rulesReplacedBy(next: Pick<PreferenceRecord, 'scope' | 'workspaceId' | 'topic' | 'rule'>, active: readonly PreferenceRecord[], now: Date): PreferenceRecord[] {
  if (next.topic === null) return [];
  return active.filter(
    (p) =>
      p.status === 'active' &&
      // 已经到期的不算（状态还是 active，但早就不管事了；监督审 f35801d F1）
      !expired(p, now.getTime()) &&
      p.topic === next.topic &&
      p.scope === next.scope &&
      p.workspaceId === next.workspaceId &&
      (next.topic === 'notify.hold' || (quietRuleProblem(p.rule) === null && quietOverlaps(p.rule as QuietRule, next.rule as QuietRule))),
  );
}

/**
 * 存之前宿主按认出来的字段重新拼规则（不把模型或页面给的对象原样落库，监督 12-18 B4）。
 * 对返回 { rule }，不对返回 { problem }。
 */
export function ruleFor(topic: PreferenceTopic, rule: unknown): { rule: PreferenceRule } | { problem: string } {
  if (topic === 'notify.hold') {
    const r = rule as Partial<HoldRule> | null;
    return r?.v === 1 && r.what === 'reminders' ? { rule: { v: 1, what: 'reminders' } } : { problem: '「先别催」的规则不对' };
  }
  const problem = quietRuleProblem(rule);
  if (problem) return { problem };
  const { from, to, days, tier, except } = rule as QuietRule;
  return { rule: { v: 1, from, to, days, tier, ...(except ? { except: except.map(({ id, label }) => ({ id, label })) } : {}) } };
}

export interface QuietWindow {
  start: Date;
  end: Date;
}

const clockOf = (hhmm: string) => hhmm.split(':').map(Number) as [number, number];

/** 从 day 那天开始的那个时段（工作日规则只认周一到周五开始的；跨午夜的结束在第二天）。 */
function windowFrom(rule: QuietRule, day: Date): QuietWindow | null {
  if (rule.days === 'workday' && isoWeekday(day) > 5) return null;
  const [fh, fm] = clockOf(rule.from);
  const [th, tm] = clockOf(rule.to);
  const y = day.getFullYear();
  const m = day.getMonth();
  const d = day.getDate();
  return { start: atLocal(y, m, d, fh, fm), end: atLocal(y, m, d + (rule.to <= rule.from ? 1 : 0), th, tm) };
}

/** 往前几天里每天开始的时段，新的在前。 */
function recentWindows(rule: QuietRule, now: Date, days: number): QuietWindow[] {
  const out: QuietWindow[] = [];
  for (let i = 0; i <= days; i += 1) {
    const w = windowFrom(rule, atLocal(now.getFullYear(), now.getMonth(), now.getDate() - i));
    if (w && w.end > w.start) out.push(w);
  }
  return out;
}

/** now 落在哪个时段里（含开始、不含结束）；不在为 null。 */
export function quietWindowAt(rule: QuietRule, now: Date): QuietWindow | null {
  return recentWindows(rule, now, 1).find((w) => w.start <= now && now < w.end) ?? null;
}

/** 最近一个已经结束的时段（结束摘要用）；一周内没有为 null。 */
export function lastEndedWindow(rule: QuietRule, now: Date): QuietWindow | null {
  return recentWindows(rule, now, 8).find((w) => w.end <= now) ?? null;
}

export interface RuleFocus {
  pref: PreferenceRecord;
  window: QuietWindow;
}

/** 此刻在时段里、没被「这次先关掉」跳过的通知规则（long 管所有事项，project 只管那个项目）。 */
function quietNow(rules: readonly PreferenceRecord[], now: Date): RuleFocus[] {
  const nowMs = now.getTime();
  return rules.flatMap((pref) => {
    if (pref.status !== 'active' || pref.topic !== 'notify.quiet' || pref.scope === 'session' || expired(pref, nowMs)) return [];
    if (pref.skipUntil !== null && Date.parse(pref.skipUntil) > nowMs) return [];
    if (quietRuleProblem(pref.rule) !== null) return [];
    const window = quietWindowAt(pref.rule as QuietRule, now);
    return window ? [{ pref, window }] : [];
  });
}

/** 此刻在管事的每一条（桌面显示、「这次先关掉」用）：长期一条、每个项目一条，各按主题规则只留一条；长期的在前，其余按结束早晚。 */
export function activeQuietRules(rules: readonly PreferenceRecord[], now: Date): RuleFocus[] {
  const best = new Map<string, RuleFocus>();
  for (const hit of quietNow(rules, now)) {
    const key = hit.pref.scope === 'long' ? '' : (hit.pref.workspaceId ?? '');
    const had = best.get(key);
    // 并列（同级同一毫秒）时后进来的赢（监督 12-18 D1）
    if (!had || byLevel(hit.pref, had.pref) <= 0) best.set(key, hit);
  }
  return [...best.values()].sort((a, b) => LEVEL[b.pref.scope] - LEVEL[a.pref.scope] || a.window.end.getTime() - b.window.end.getTime());
}

export type EffectiveFocus = { state: FocusState; rule: RuleFocus | null } | undefined;

/** 规则合成的免打扰：quiet = 安静工作（所有项目卡住了、或者盯着的事要叫你，照样叫你；点名了例外的只有那几个项目），silent = 完全静音；到这个时段结束。 */
function ruleState(hit: RuleFocus): FocusState {
  const rule = hit.pref.rule as QuietRule;
  const silent = rule.tier === 'silent';
  const named = rule.except?.map((e) => ({ kind: 'workspace' as const, id: e.id, label: e.label }));
  return {
    mode: silent ? 'silent' : 'exceptions',
    until: hit.window.end.toISOString(),
    exceptions: silent ? [] : (named ?? [{ kind: 'all', id: '', label: '所有项目' }]),
    setAt: hit.window.start.toISOString(),
  };
}

/**
 * 一件事此刻按哪个免打扰算：手动免打扰在有效期内优先；否则取此刻对这个工作区生效的 notify.quiet
 * （这个项目的 project 级和 long 级，项目的赢；workspaceId 为空的事项只看 long）。都没有为 undefined。
 * mayInterrupt 不改，调用方先过这里。
 */
export function effectiveFocus(manual: FocusState | undefined, rules: readonly PreferenceRecord[], workspaceId: string | null, now: Date): EffectiveFocus {
  if (manual && Date.parse(manual.until) > now.getTime()) return { state: manual, rule: null };
  const hits = activeQuietRules(rules, now).filter((h) => h.pref.scope === 'long' || (workspaceId !== null && h.pref.workspaceId === workspaceId));
  const hit = hits.find((h) => h.pref.scope === 'project') ?? hits[0];
  return hit ? { state: ruleState(hit), rule: hit } : undefined;
}

/** 「这次先关掉」：此刻在管事的每一条各自跳到它自己这个时段结束。 */
export const skipEntries = (rules: readonly PreferenceRecord[], now: Date): { id: string; until: string }[] =>
  activeQuietRules(rules, now).map((h) => ({ id: h.pref.id, until: h.window.end.toISOString() }));

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/** 桌面显示的来由：一条时「按你的规则 09:00–12:00 安静工作」；几条时第一行长期那条（没有就最早结束的），下面「另有 项目 A 09:00–10:00 安静工作」一条一行。here：写进这个项目的对话，只管别的项目的只写几条。 */
export function quietRulesText(all: readonly RuleFocus[], projectName: (workspaceId: string) => string, here: string | null = null): string[] {
  const hits = here === null ? all : all.filter((h) => managesIn(h.pref, here));
  const far = all.length - hits.length;
  const describe = (h: RuleFocus) => `${hhmm(h.window.start)}–${hhmm(h.window.end)} ${(h.pref.rule as QuietRule).tier === 'silent' ? '完全静音' : '安静工作'}`;
  const lines = hits.map((h, i) => {
    const where = h.pref.scope === 'project' && h.pref.workspaceId ? `${projectName(h.pref.workspaceId)} ` : '';
    return i === 0 ? `按你的规则 ${where}${describe(h)}` : `另有 ${where}${describe(h)}`;
  });
  return far ? [...lines, lines.length ? `另有 ${far} 条只管别的项目的` : `有 ${far} 条只管别的项目的规则`] : lines;
}

/** 这条规则管不管这个项目的事（长期的都管，项目的只管它自己）。 */
export const managesIn = (p: Pick<PreferenceRecord, 'scope' | 'workspaceId'>, projectId: string): boolean => p.scope !== 'project' || p.workspaceId === projectId;

/**
 * 「先别催」到期后压住的提醒实际什么时候告诉你（回执用，监督审 3d2bb9b M1）：从 holdSummaryAt 起，那一刻有管得到它的通知时段
 * （长期的；项目的「先别催」再加那个项目的）在管，就推到那段结束，结束那一刻又有别的接着管就接着往后推。
 * by 是第一次推后时在管的那条。只按存的时候已有的规则算：以后再加的规则、手动免打扰算不到。
 */
export function holdTellAt(validUntil: string, rules: readonly PreferenceRecord[], workspaceId: string | null): { at: Date; by: PreferenceRecord | null } {
  let at = holdSummaryAt({ validUntil })!;
  let by: PreferenceRecord | null = null;
  // 一圈最多推几次：每天时段首尾相接也就几段，防止规则写错时死循环
  for (let i = 0; i < 8; i += 1) {
    const hits = quietNow(rules, at).filter((h) => h.pref.scope === 'long' || (workspaceId !== null && h.pref.workspaceId === workspaceId));
    if (hits.length === 0) break;
    by ??= hits[0]!.pref;
    at = new Date(Math.max(...hits.map((h) => h.window.end.getTime())));
  }
  return { at, by };
}

/** 此刻管这件事的「先别催」（长期的管所有事项，项目的只管那个项目）；没有为 undefined。只管待办提醒。 */
export function activeHold(rules: readonly PreferenceRecord[], workspaceId: string | null, now: Date): PreferenceRecord | undefined {
  const nowMs = now.getTime();
  return rules.find((p) => p.status === 'active' && p.topic === 'notify.hold' && !expired(p, nowMs) && (p.scope === 'long' || (workspaceId !== null && p.workspaceId === workspaceId)));
}

/** 到点的待办提醒会被压到什么时候：by 是在管的那条的说法（手动开的免打扰为 null）；until 为 null = 没有期限（「先别催」没说到几时）。 */
export interface ReminderHold {
  by: string | null;
  until: Date | null;
}

/**
 * 到点时（at）待办提醒会不会被免打扰（手动的、通知时段、先别催）压住、压到什么时候（设提醒的回执用）；不会压住为 null。
 * 和投递时同一套判断，只按此刻已有的规则算：一个管完了又有别的接着管就接着往后推。
 */
export function reminderHeldAt(at: Date, manual: FocusState | undefined, rules: readonly PreferenceRecord[], workspaceId: string | null): ReminderHold | null {
  let until = at;
  let by: string | null | undefined;
  // 一圈最多推几次：防止规则首尾相接时死循环
  for (let i = 0; i < 8; i += 1) {
    const hold = activeHold(rules, workspaceId, until);
    const focus = hold ? undefined : effectiveFocus(manual, rules, workspaceId, until);
    if (!hold && !focus) break;
    if (by === undefined) by = hold?.text ?? focus?.rule?.pref.text ?? null;
    const end = hold ? holdSummaryAt(hold) : new Date(focus!.state.until);
    if (end === null) return { by, until: null };
    until = end;
  }
  return by === undefined ? null : { by, until };
}

/**
 * 「先别催」到期后那一条合成提醒什么时候发：到期时刻；落在 23:00–09:00 之间的顺延到 09:00（「今天」到 00:00 的发在当天 09:00）。
 * 没有有效期的为 null（不会到期）。
 */
export function holdSummaryAt(pref: Pick<PreferenceRecord, 'validUntil'>): Date | null {
  if (pref.validUntil === null) return null;
  const end = new Date(pref.validUntil);
  const hour = end.getHours();
  if (hour >= 9 && hour < 23) return end;
  return atLocal(end.getFullYear(), end.getMonth(), end.getDate() + (hour >= 23 ? 1 : 0), 9, 0);
}
