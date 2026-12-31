import type { FocusView, MessageRecord, NewPreference, PersonalDataExport, PersistentEvent, PreferenceChannel, PreferencePage, PreferencePageAction, PreferencePageItem, PreferenceRecord, PreferenceScope, PreferenceToolArgs, QuietRule, QuietToolArgs, HoldRule, StorePort, WorkspaceRecord } from '@paldock/contracts';
import { CodedError } from '@paldock/contracts';
import { dayText, localDate, passedText, withLate, asksToForget, NOT_VERBATIM_CANDIDATE, NOT_VERBATIM_REFUSED, notAskedToForget, notVerbatimEdit, oneForgetPerRound, ownClauses, recordedDay, APPROVAL_NOTE, APPROVAL_WORDS, memoryOfCapture, newestFirst, runMachine, quoteAddsNothing, CANDIDATE_REFUSED, capturePreference, looksSecret, NOTIFY_WORDS, SECRET_RECEIPT, SECRET_WORDS, effectivePreferences, layerPlan, oneLine, PREFERENCE_LAYER_MAX, PREFERENCE_QUOTE_MAX, PREFERENCE_TEXT_MAX, preferenceReceipt, ruleFor, rulesReplacedBy, SCOPE_LABEL, quietRuleText, quietRuleTextIn, rulesToldIn, whenText, ruleDetail, validityText, type PreferenceCapture, type PreferenceContext, type PreferencePlace } from '@paldock/domain';
import type { MemoryService } from './memory-service.js';
import { clearPersonalData, exportPersonalData } from './personal-data.js';
import { personalSpaceOf } from './personal-space.js';
import { HOST_SOURCE } from './stop-service.js';
import { ASK_OWNER } from './todo-service.js';

/**
 * 个人偏好（P5-04，契约见 docs/phases/p5-personal-assistant/plan.md「P5-04 数据契约」）。
 * - 宿主先认（零模型）：你本人在桌面或单聊说的「记住…」「以后都…」「以后上午别打扰」，宿主直接存、直接回执；
 *   待办先认，这里只接待办没认的。「所有项目也用」把刚记下的私事改成所有地方都用。
 * - pref_save：模型记的。四条都成立才直接生效，否则只记候选；推断的候选带审批、权限、密码这类词的拒收。
 * 审批、权限都不读偏好；这里也不碰它们。
 */
export interface PreferenceDeps {
  store: StorePort;
  publish(events: PersistentEvent[]): void;
  now?: () => Date;
  log?: (message: string) => void;
  /** 个人数据清除之后（投递服务忘掉记着的「先别催」，L3）。 */
  personalCleared?: () => void;
  /** 项目记忆（P5-12）：项目里分不出种类的「记住…」改存这里；缺省或这台电脑用不了时照旧进偏好。 */
  memory?: () => MemoryService | undefined;
}

type Handled = { handled: false } | { handled: true; note: string };

interface ToolPreference {
  id: string;
  version: number;
  scope: string;
  kind: string;
  status: string;
  text: string;
  validUntil: string | null;
  notSent?: string;
}
const NOT_HANDLED: Handled = { handled: false };

/** 没回的候选留几天。 */
const CANDIDATE_DAYS = 7;

const KIND_TEXT = { style: '说话风格', notify: '通知规则', project_rule: '项目规矩', personal: '私事' } as const;
const CHANNEL_TEXT = { desk: '桌面', feishu: '飞书', telegram: 'Telegram' } as const;

/** 一轮最多记几条候选（监督审 f35801d E9）。 */
const CANDIDATES_PER_ROUND = 5;
/** 原话至少几个字才算对得上（一两个字的「以」「吧」哪句话里都有，监督审 f35801d E8）。 */
const QUOTE_MIN = 4;
const NOTIFY_REFUSED =
  '通知这类（别打扰、静音、先别催）由 PalDock 自己管，记成偏好也不会照着执行。每天固定的安静时段用 quiet_hours，接下来几小时的用 set_focus；今天先别催，请用户说「今天别催我」。';

/** pref_save 直接生效要的明确说法（触发这一轮的那条消息里得有）。 */
const EXPLICIT = /记住|以后|别再|不要再|每次都/;
const ALL_PROJECTS = /^所有项目(?:也|都)用[。！!]?$/;
const alreadyReceipt = (p: PreferenceRecord) => `这条已经记着了：「${p.text}」。偏好页能改、暂停或删。`;

/** 这一轮是在哪说的（网关按 Run 身份给）。 */
export interface PreferenceRound {
  runId: string;
  sessionId: string;
  workspaceId: string;
  personal: boolean;
  /** 你本人直接说的那句话（ownWordsRound 为真时）；不是为 undefined。 */
  ownWords: MessageRecord | undefined;
  /** 到这次调用为止执行器没用过自己的工具，PalDock 工具也只调过待办和偏好的（别的会读到任务输出）。 */
  onlyPaldockTools: boolean;
}

/**
 * 规则里点名的例外按现在的项目名给人看：改过名的写新名字，删掉的写「已删除的项目」（例外按编号管，存着的名字只是当时的）。
 * 只用于页面上的说法；存着的规则不改。
 */
function withCurrentNames(rule: QuietRule | HoldRule, nameOf: ReadonlyMap<string, string>): QuietRule | HoldRule {
  if (!('except' in rule) || !rule.except) return rule;
  return { ...rule, except: rule.except.map((e) => ({ id: e.id, label: nameOf.has(e.id) ? `项目「${nameOf.get(e.id)}」` : '已删除的项目' })) };
}

/** 存一条通知时段的结果：存下了哪条、顶掉了哪几条、有没有因为改成完全静音去掉例外；一模一样的不存，same 是现有的那条。 */
type SavedRule = { record: PreferenceRecord; overlapping: PreferenceRecord[]; droppedExcept: boolean } | { record: null; same: PreferenceRecord };

type QuietToolResult =
  | { applied: true; rules: { id: string; version: number; rule: string; scope: string; paused: boolean }[]; temporary: string }
  | { applied: true; id?: string; version?: number; receipt: string; note: string }
  | { applied: false; ask: string; note: string }
  | { applied: false; reason: string };

export class PreferenceService {
  private readonly now: () => Date;
  /** 每个对话最近一条「记下了私事」的回执（「所有项目也用」只认它是这个对话里最后一条助手或系统消息时）。 */
  private readonly lastPersonalReceipt = new Map<string, { messageId: number; prefId: string }>();

  /** 每个对话最近一次用工具删偏好的是哪一轮（一轮只删一条，独立审查第 3 条）。 */
  private readonly deletedIn = new Map<string, string>();

  constructor(private readonly deps: PreferenceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private get store() {
    return this.deps.store;
  }

  // ---- 宿主先认 ----

  /**
   * 你在对话里说的一句话（已存成消息）。外部 MCP 客户端的话（source）、任务群里的话（taskId）、群里的话都不认。
   * by：desktop / feishu / telegram。
   */
  intercept(sessionId: string, text: string, source: string | null, by: string, taskId: string | null, messageId: number, said?: Date): Handled {
    if (source !== null || taskId !== null) return NOT_HANDLED;
    const session = this.store.coordinator.getMainSession(sessionId);
    const here = session && session.lane === 'chat' ? this.store.tasks.getWorkspace(session.workspaceId) : undefined;
    if (!here) return NOT_HANDLED;
    const conversation = by === 'desktop' ? undefined : this.store.channels.conversationOfMainSession(sessionId);
    if (by !== 'desktop' && conversation?.kind !== 'dm') return NOT_HANDLED;
    // 先跑纯规则，认出来要接了再查在不在等（每句话都会走到这里，监督审 e33f6b9 H4）
    const all = ALL_PROJECTS.test(text.trim());
    const place: PreferencePlace = here.kind === 'personal' ? 'personal' : by === 'desktop' ? 'project' : 'dm';
    // 接了群的对话这一版不读不写项目记忆，照第二片原样（监督审 V16）
    const grouped = (conversation ?? this.store.channels.conversationOfMainSession(sessionId))?.kind === 'group';
    const memory = here.kind === 'project' && !grouped ? this.deps.memory?.() : undefined;
    const memoryOn = memory?.offersTools(here.id) === true;
    const captured = all ? null : capturePreference(text, said ?? this.now(), place, memoryOn);
    if (!all && !captured) return NOT_HANDLED;
    const capture = captured && this.withExcept(captured);
    if (captured && !capture) return NOT_HANDLED;
    // 这个对话里有等你用话回答的（审批问题、需要你做的卡片、开工会的问题）：这句多半是在回答它，不截走（监督审 f35801d E3）
    if (this.store.attention.waitingSessions().includes(sessionId)) return NOT_HANDLED;
    if (!capture) return this.allProjects(sessionId);
    const say = (receipt: string) => this.reply(sessionId, withLate(receipt, said, this.now()));
    // 过后才收到的「今天别催我」：管的是他说的那天，已经过完的不记
    if (said && capture.validUntil && capture.validUntil <= this.now()) {
      this.reply(sessionId, passedText(text, said, dayText(localDate(new Date(capture.validUntil.getTime() - 1)), this.now()), this.now()));
      return { handled: true, note: '宿主没记：说的那天已经过了' };
    }
    if (looksSecret(capture.text)) {
      say(SECRET_RECEIPT);
      return { handled: true, note: '宿主没记：带密码、密钥这类值的不记在偏好里' };
    }
    const channel: PreferenceChannel = by === 'feishu' || by === 'telegram' ? by : 'desk';
    // 项目里分不出种类的那一支改存项目记忆（设计 Q1；待办、通知规则、偏好的词表都已经先认过）
    const toMemory = memoryOn ? memoryOfCapture(capture, place) : null;
    if (toMemory) return { handled: true, note: memory!.hostRemember(here.id, sessionId, toMemory.text, toMemory.kind, channel, messageId) };
    if (capture.memoryOnly) return NOT_HANDLED;
    const input: NewPreference = { ...this.fromCapture(capture, here.id, sessionId), source: 'own_words', channel, sourceQuote: text.trim().slice(0, PREFERENCE_QUOTE_MAX), sourceMessageId: messageId };
    // 同一句说两遍：同级同对象已有一样的生效偏好，不另记（监督审 e33f6b9 H2）
    const same = this.alreadyActive(input);
    if (same) {
      say(alreadyReceipt(same));
      return { handled: true, note: '宿主没另记：一样的偏好已经生效' };
    }
    // 通知规则：同级同对象时段重叠的旧规则（hold 是旧的 hold）由这条顶掉，回执点名
    const replaced = rulesReplacedBy({ scope: input.scope, workspaceId: input.workspaceId ?? null, topic: input.topic ?? null, rule: input.rule ?? null }, this.store.preferences.active(), this.now());
    const record = replaced.length > 0 ? this.supersedeWith(replaced, input) : this.create(input);
    this.store.audit.append('host', replaced.length > 0 ? 'pref.update' : 'pref.add', record.id, 'ok');
    // 写进项目对话的，规则里点名的别的项目不写叫什么
    const toldIn = here.kind === 'personal' ? null : here.id;
    const named = replaced.length > 0 ? `原来的${rulesToldIn(replaced, toldIn).map((p) => `「${p.text}」`).join('、')}不再算了，以这条为准。` : '';
    const receipt = say(preferenceReceipt(capture, this.now(), rulesToldIn(this.store.preferences.active(), toldIn), here.id) + named);
    if (record.kind === 'personal') this.lastPersonalReceipt.set(sessionId, { messageId: receipt, prefId: record.id });
    return { handled: true, note: '宿主记下了偏好' };
  }

  /**
   * 通知规则点名的例外（P5 第四片包 3）：项目名要和现有项目一字不差且唯一，换成编号存进规则；对不上返回 null（整句交协调助手）。
   */
  private withExcept(capture: PreferenceCapture): PreferenceCapture | null {
    if (capture.exceptName === undefined) return capture;
    const named = this.store.tasks.listWorkspaces().filter((w) => w.kind === 'project' && w.name === capture.exceptName);
    if (named.length !== 1) return null;
    const except = [{ id: named[0]!.id, label: `项目「${named[0]!.name}」` }];
    return { ...capture, rule: { ...(capture.rule as QuietRule), except } };
  }

  /** 「所有项目也用」：刚记下的那条私事改成所有地方都用（新的一条顶掉旧的）。三条都成立才认，否则交协调助手。 */
  private allProjects(sessionId: string): Handled {
    const last = this.lastPersonalReceipt.get(sessionId);
    if (!last) return NOT_HANDLED;
    const before = this.store.coordinator.recentMessages(sessionId, 10).filter((m) => m.role !== 'user').at(-1);
    if (before?.id !== last.messageId) return NOT_HANDLED;
    const old = this.store.preferences.get(last.prefId);
    if (!old || old.status !== 'active' || old.kind !== 'personal') return NOT_HANDLED;
    // 改种类走「新的一条顶掉旧的」，原话和来源跟着新的走（监督 12-18 B7）
    const record = this.supersedeWith([old], { ...this.copy(old), kind: 'style' });
    this.lastPersonalReceipt.delete(sessionId);
    this.store.audit.append('host', 'pref.update', record.id, 'ok');
    this.reply(sessionId, `好，「${record.text}」所有项目也照做了（长期）。偏好页能改、暂停或删。`);
    return { handled: true, note: '宿主把这条偏好改成所有项目都用' };
  }

  // ---- 工具 ----

  /**
   * pref_save：直接生效要同时满足——你本人那一轮；到这次调用为止执行器没用过自己的工具；那条消息里有明确说法；
   * quote 是那条消息里逐字出现的原文；正文对得上他原话里完整的分句（存的是宿主从原话里切出来的那一段，独立审查第 3 条）。
   * 少一条就只记候选（这一轮结束后宿主在对话里列出来，确认在偏好页点）。
   */
  toolSave(args: PreferenceToolArgs<'pref_save'>, round: PreferenceRound): { saved: 'active' | 'candidate'; id: string; note: string } {
    const said = round.ownWords?.body ?? '';
    const quote = args.quote.trim();
    const explicit = round.ownWords !== undefined && round.onlyPaldockTools && EXPLICIT.test(said) && [...quote].length >= QUOTE_MIN && said.includes(quote);
    const own = explicit ? ownClauses(said, args.text) : null;
    const direct = own !== null;
    const kind = args.kind ?? (round.personal ? 'personal' : 'style');
    const scope: PreferenceScope = kind === 'personal' ? 'long' : (args.scope ?? (round.personal ? 'long' : 'project'));
    if (scope === 'project' && round.personal) throw new CodedError('bad_request', '个人空间里没有项目级，记长期或这个对话');
    const text = oneLine(own ?? args.text);
    if (NOTIFY_WORDS.test(text)) throw new CodedError('bad_request', NOTIFY_REFUSED);
    // 本人明说的只拒带了值的（原话也查，它会原样存下）；推断的见词就拒（监督审 e33f6b9 H1）
    if (looksSecret(text) || looksSecret(quote)) throw new CodedError('bad_request', SECRET_RECEIPT);
    if (explicit && !direct && (SECRET_WORDS.test(text) || CANDIDATE_REFUSED.test(text))) throw new CodedError('bad_request', NOT_VERBATIM_REFUSED);
    if (!direct && SECRET_WORDS.test(text)) throw new CodedError('bad_request', SECRET_RECEIPT);
    const base: NewPreference = {
      scope,
      kind,
      text,
      status: direct ? 'active' : 'candidate',
      source: direct ? 'own_words' : 'inferred',
      workspaceId: scope === 'long' ? null : round.workspaceId,
      sessionId: scope === 'session' ? round.sessionId : null,
      channel: round.ownWords?.channel ?? (round.ownWords ? 'desk' : null),
      sourceQuote: quote.slice(0, PREFERENCE_QUOTE_MAX),
      sourceMessageId: direct ? round.ownWords!.id : null,
      sourceRunId: round.runId,
    };
    if (!direct) {
      if (CANDIDATE_REFUSED.test(text)) throw new CodedError('bad_request', '这类只能由用户本人明说');
      const same = this.sameAs(base);
      if (same) return { saved: same.status === 'active' ? 'active' : 'candidate', id: same.id, note: '已经有一条一样的，没有另记' };
      const mine = this.store.preferences.all().filter((p) => p.status === 'candidate' && p.sourceRunId === round.runId).length;
      if (mine >= CANDIDATES_PER_ROUND) throw new CodedError('bad_request', `这一轮候选已经 ${CANDIDATES_PER_ROUND} 条，挑要紧的`);
      const record = this.create(base);
      this.store.audit.append('assistant', 'pref.add', record.id, 'candidate');
      return { saved: 'candidate', id: record.id, note: explicit ? NOT_VERBATIM_CANDIDATE : '记成候选，这一轮结束后 PalDock 会在对话里列出来，用户在偏好页确认' };
    }
    this.dropReworded(round.runId, quote);
    const same = args.replaces ? undefined : this.alreadyActive(base);
    if (same) {
      this.reply(round.sessionId, alreadyReceipt(same));
      return { saved: 'active', id: same.id, note: '一样的已经生效，没有另记；回执 PalDock 发了，不用再复述' };
    }
    const replaced = args.replaces ? this.replaceable(args.replaces, round) : undefined;
    const record = replaced ? this.supersedeWith([replaced], base) : this.create(base);
    this.store.audit.append('assistant', replaced ? 'pref.update' : 'pref.add', record.id, 'ok');
    const capture: PreferenceCapture = { scope, kind, text, topic: null, rule: null, validUntil: null, privateInProject: kind === 'personal' && !round.personal, touchesApproval: APPROVAL_WORDS.test(text) };
    const receipt = this.reply(round.sessionId, preferenceReceipt(capture, this.now()));
    if (kind === 'personal') this.lastPersonalReceipt.set(round.sessionId, { messageId: receipt, prefId: record.id });
    return { saved: 'active', id: record.id, note: '已生效，回执 PalDock 发了，不用再复述' };
  }

  /** 同一轮里先换了说法（记成候选）、又用原话记成了：撤掉引的是同一处原话的那条候选。 */
  private dropReworded(runId: string, quote: string): void {
    const reworded = this.store.preferences.candidatesOf([runId]).findLast((p) => p.sourceQuote && (p.sourceQuote.includes(quote) || quote.includes(p.sourceQuote)));
    if (reworded) this.deps.publish(this.store.preferences.remove(reworded.id).events);
  }

  /**
   * pref_list（个人空间）：生效、暂停、候选的，新的在前。
   * 生效的里因为总长超过上限、这一轮没列给助手的，标 notSent（监督 12-18 B5：看得见，不当它在起作用）。
   */
  toolList(round: Pick<PreferenceRound, 'workspaceId' | 'sessionId'>): { preferences: ToolPreference[] } {
    const effective = effectivePreferences(this.store.preferences.active(), { audience: 'personal', ...round }, this.now());
    const unsent = new Set(layerPlan(effective).dropped.map((p) => p.id));
    return {
      preferences: this.store.preferences
        .all()
        .filter((p) => p.status !== 'superseded')
        .map((p) => ({
          id: p.id,
          version: p.version,
          scope: SCOPE_LABEL[p.scope],
          kind: p.kind,
          status: p.status,
          text: p.text,
          validUntil: p.validUntil,
          ...(unsent.has(p.id) ? { notSent: `偏好合起来超过 ${PREFERENCE_LAYER_MAX} 字，这条没发给助手` } : {}),
        })),
    };
  }

  /**
   * pref_update（个人空间）：只有你本人那一轮、执行器没用过自己的工具时才改。
   * 四个动作都核对版本，都由宿主发回执点名那一条（监督审 f35801d E7）；通知规则不用工具改字（偏好页改时段）。
   * 删：他那句话里要有删除的说法，一轮只删一条，回执带哪天记的和类别、不带正文；改字：新的文字要是他原话里完整的分句。
   * 暂停、恢复不加这道门：反着做就回来了，只看是不是他亲口说的那一轮（监督 12-23，有意的）。
   */
  toolUpdate(args: PreferenceToolArgs<'pref_update'>, round: PreferenceRound): { applied: boolean; note: string } {
    if (round.ownWords === undefined || !round.onlyPaldockTools) return { applied: false, note: '只有用户这一轮亲口说了才改；请他在偏好页改，或直接说' };
    const old = this.store.preferences.get(args.id);
    if (!old) throw new CodedError('not_found', '这条偏好已经不在了');
    if (old.version !== args.version) throw new CodedError('conflict', '这条偏好刚被改过，先 pref_list 再看');
    const done = (receipt: string) => {
      this.reply(round.sessionId, receipt);
      return { applied: true, note: '回执 PalDock 发了，不用再复述' };
    };
    if (args.action === 'delete') {
      if (!asksToForget(round.ownWords.body)) return { applied: false, note: notAskedToForget('偏好页') };
      if (this.deletedIn.get(round.sessionId) === round.runId) return { applied: false, note: oneForgetPerRound('偏好页') };
      this.deletedIn.set(round.sessionId, round.runId);
      this.deps.publish(this.store.preferences.remove(old.id).events);
      this.store.audit.append('assistant', 'pref.delete', old.id, 'ok');
      return done(`删了 1 条偏好（${recordedDay(old.createdAt)}${KIND_TEXT[old.kind]}）。删了找不回来，要的话再说一遍。`);
    }
    if (args.action === 'edit') {
      if (!args.text) throw new CodedError('bad_request', 'edit 要给新的文字');
      if (old.topic !== null) throw new CodedError('bad_request', '通知规则不用 pref_update 改字：时段用 quiet_hours 改，或请用户到偏好页改');
      this.editable(old);
      const own = ownClauses(round.ownWords.body, args.text, true);
      const text = oneLine(own ?? args.text);
      if (NOTIFY_WORDS.test(text)) throw new CodedError('bad_request', NOTIFY_REFUSED);
      if (looksSecret(text) || looksSecret(round.ownWords.body)) throw new CodedError('bad_request', SECRET_RECEIPT);
      if (own === null) return { applied: false, note: notVerbatimEdit('偏好页') };
      if (text === old.text) return done(`没有改动：「${old.text}」。`);
      if (this.alreadyActive({ ...this.copy(old), text }, old.id)) throw new CodedError('bad_request', '已经有一条一样的了');
      const record = this.supersedeWith([old], { ...this.copy(old), text, source: 'own_words', sourceMessageId: round.ownWords.id, sourceQuote: round.ownWords.body.slice(0, PREFERENCE_QUOTE_MAX) });
      this.store.audit.append('assistant', 'pref.update', record.id, 'ok');
      return done(`改好了：「${record.text}」（原来是「${old.text}」）。偏好页能改、暂停或删。`);
    }
    const pause = args.action === 'pause';
    if (old.status !== (pause ? 'active' : 'paused')) throw new CodedError('bad_request', pause ? '只有生效的能暂停' : '只有暂停的能恢复');
    const { record, named } = this.setPaused(old, pause);
    this.store.audit.append('assistant', 'pref.update', record.id, 'ok');
    return done(pause ? `暂停了：「${old.text}」。在偏好页或说一声能恢复。` : `恢复了：「${old.text}」。${named}`);
  }

  // ---- 成批删（监督 12-18 B8：仓库不发事件，这里发出去、记审计，审计只有条数）----

  /** 没回的候选 7 天后自动删（投递服务的 tick 调）。 */
  pruneCandidates(): number {
    const { count, events } = this.store.preferences.pruneCandidates(new Date(this.now().getTime() - CANDIDATE_DAYS * 86_400_000).toISOString());
    if (count === 0) return 0;
    this.deps.publish(events);
    this.store.audit.append('host', 'pref.prune', 'preferences', `count:${count}`);
    return count;
  }

  /** 清除个人数据里偏好那一份（两次确认在界面上做）。 */
  clearAll(): number {
    const { count, events } = this.store.preferences.removeAll();
    this.deps.publish(events);
    this.store.audit.append('user', 'pref.clear', 'preferences', `count:${count}`);
    return count;
  }

  /**
   * 一轮里助手记了新候选：这一轮结束后在这个对话发一条只在桌面的系统消息，列出这一轮的候选（最多 5 条）；
   * 确认在偏好页点（监督审 f35801d：第二片不在对话里一条条问）。
   */
  onEvents(events: PersistentEvent[]): void {
    for (const event of events) {
      if (event.type !== 'run.status_changed' || !runMachine.isTerminal(event.payload.to)) continue;
      try {
        this.noteCandidates(event.aggregateId);
      } catch (error) {
        this.deps.log?.(`preference candidates note failed: ${(error as Error).message}`);
      }
    }
  }

  private noteCandidates(runId: string): void {
    const sessionId = this.store.runs.getRun(runId)?.sessionId;
    if (!sessionId || !this.store.coordinator.getMainSession(sessionId)) return;
    const found = this.store.preferences.candidatesOf([runId]);
    if (!found.length) return;
    const nameOf = new Map(this.store.tasks.listWorkspaces().map((w) => [w.id, w.name]));
    const shown = found.slice(0, CANDIDATES_PER_ROUND).map((p, i) => `${i + 1}. ${p.text}（${this.whereOf(p, nameOf)}）`);
    const text = `这一轮我从你的说法里猜了 ${found.length} 条习惯，记成候选：${shown.join(' ')}。你确认了才算，没确认的 7 天后自动删，到偏好页确认。`;
    this.deps.publish(this.store.messages.append(sessionId, 'system', text, null, null, null, 'paldock').events);
  }

  /** 偏好页底部「个人数据」：导出一份（全部行，审计只记条数）。 */
  exportPersonal(): PersonalDataExport {
    return exportPersonalData(this.store, this.now());
  }

  /** 偏好页底部「个人数据」：清除所有偏好和个人空间的待办（页面那边两次确认）。 */
  clearPersonal(): { receipt: string } {
    this.lastPersonalReceipt.clear();
    const result = clearPersonalData(this.store, this.deps.publish);
    this.deps.personalCleared?.();
    return result;
  }

  // ---- 偏好页（你本人点的；版式监督 12-18 G1–G8）----

  /**
   * 偏好页：按 生效 / 暂停 / 候选 / 已替换 / 已过期 分组。filter 选了个人空间或某个项目时，「生效」只列那里主对话实际拿到的
   * （effectivePreferences，顺序也照它），其余生效的放 notHere；「没发给助手」按所选的地方算，选「全部」时按每条自己的归属算。
   */
  page(filter: string): PreferencePage {
    const now = this.now();
    const personal = personalSpaceOf(this.store);
    const workspaces = this.store.tasks.listWorkspaces();
    const projects = workspaces.filter((w) => w.kind === 'project');
    const nameOf = new Map(workspaces.map((w) => [w.id, w.name]));
    const all = this.store.preferences.all();
    const active = this.store.preferences.active();
    const live = active.filter((p) => !this.expired(p));
    const layers = new Map<string, Set<string>>();
    /** 这个地方这一层没发出去的那几条。 */
    const unsentAt = (ctx: PreferenceContext): Set<string> => {
      const key = `${ctx.audience}|${ctx.workspaceId}|${ctx.sessionId}`;
      let unsent = layers.get(key);
      if (!unsent) layers.set(key, (unsent = new Set(layerPlan(effectivePreferences(active, ctx, now)).dropped.map((p) => p.id))));
      return unsent;
    };
    const place = filter === 'all' ? undefined : filter === 'personal' ? personal : projects.find((w) => w.id === filter);
    const here: PreferenceContext | undefined = place && { audience: place.kind === 'personal' ? 'personal' : 'project', workspaceId: place.id, sessionId: null };
    const item = (p: PreferenceRecord): PreferencePageItem => this.pageItem(p, now, nameOf, !!(p.status === 'active' && !this.expired(p) && unsentAt(here ?? this.homeOf(p, personal?.id ?? null)).has(p.id)), all);
    const reached = here ? effectivePreferences(active, here, now) : newestFirst(live);
    const reachedIds = new Set(reached.map((p) => p.id));
    return {
      filter: place ? filter : 'all',
      places: [...(personal ? [{ id: 'personal', name: '个人空间' }] : []), ...projects.map((w) => ({ id: w.id, name: w.name }))],
      active: reached.map(item),
      notHere: here ? live.filter((p) => !reachedIds.has(p.id)).map(item) : [],
      paused: all.filter((p) => p.status === 'paused').map(item),
      candidates: all.filter((p) => p.status === 'candidate').map(item),
      superseded: all.filter((p) => p.status === 'superseded').map(item),
      expired: active.filter((p) => this.expired(p)).map(item),
    };
  }

  /** 偏好页上的按钮：暂停、恢复、删、候选确认 / 不要、私事「所有项目也用」。返回回执（页面底部显示）。 */
  act(id: string, expectedVersion: number, action: PreferencePageAction): { receipt: string } {
    const old = this.store.preferences.get(id);
    if (!old) throw new CodedError('not_found', '这条偏好已经不在了');
    if (old.version !== expectedVersion) throw new CodedError('conflict', '这条偏好刚被改过，页面已刷新，再点一次');
    const audit = (what: string, target = old.id) => this.store.audit.append('user', what, target, 'ok');
    switch (action) {
      case 'delete':
      case 'reject':
        this.deps.publish(this.store.preferences.remove(old.id).events);
        audit(action === 'reject' ? 'pref.reject' : 'pref.delete');
        return { receipt: action === 'reject' ? `不记「${old.text}」。` : `删了「${old.text}」。删了找不回来。` };
      case 'pause':
      case 'resume': {
        const from = action === 'pause' ? 'active' : 'paused';
        if (old.status !== from) throw new CodedError('bad_request', action === 'pause' ? '只有生效的能暂停' : '只有暂停的能恢复');
        const { record, named } = this.setPaused(old, action === 'pause');
        audit('pref.update', record.id);
        return { receipt: action === 'pause' ? `「${old.text}」暂停了，恢复前不发给助手、也不管通知。` : `「${old.text}」恢复了。${named}` };
      }
      case 'confirm': {
        if (old.status !== 'candidate') throw new CodedError('bad_request', '这条已经不是候选了');
        // 已经有一条一样的生效：候选删掉，不出两条一样的（监督审 f35801d J2a）
        const same = this.alreadyActive(this.copy(old), old.id);
        if (same) {
          this.deps.publish(this.store.preferences.remove(old.id).events);
          audit('pref.reject');
          return { receipt: alreadyReceipt(same) };
        }
        this.deps.publish(this.store.preferences.update(old.id, old.version, { status: 'active', source: 'confirmed' }).events);
        audit('pref.confirm');
        return { receipt: `记住了「${old.text}」（${this.whereOf(old, new Map(this.store.tasks.listWorkspaces().map((w) => [w.id, w.name])))}）。` };
      }
      case 'all_projects': {
        if (old.kind !== 'personal' || old.status !== 'active') throw new CodedError('bad_request', '只有生效的私事能改成所有项目也用');
        const record = this.supersedeWith([old], { ...this.copy(old), kind: 'style' });
        audit('pref.update', record.id);
        return { receipt: `好，「${record.text}」所有项目也照做了（长期）。` };
      }
    }
  }

  /** 偏好页改字：新的一条顶掉旧的（来源记成偏好页）。通知规则走 rule()。 */
  editText(id: string, expectedVersion: number, text: string): { receipt: string } {
    const old = this.store.preferences.get(id);
    if (!old) throw new CodedError('not_found', '这条偏好已经不在了');
    if (old.version !== expectedVersion) throw new CodedError('conflict', '这条偏好刚被改过，页面已刷新，再改一次');
    if (old.topic !== null) throw new CodedError('bad_request', '通知规则改时段，不改字');
    this.editable(old);
    const next = oneLine(text);
    if (NOTIFY_WORDS.test(next)) throw new CodedError('bad_request', '别打扰、静音这类请加一条通知时段');
    if (looksSecret(next)) throw new CodedError('bad_request', SECRET_RECEIPT);
    if (next === old.text) return { receipt: '没有改动。' };
    if (this.alreadyActive({ ...this.copy(old), text: next }, old.id)) throw new CodedError('bad_request', '已经有一条一样的了');
    const record = this.supersedeWith([old], { ...this.copy(old), status: old.status === 'paused' ? 'paused' : 'active', text: next, source: 'settings', channel: null, sourceQuote: null, sourceMessageId: null });
    this.store.audit.append('user', 'pref.update', record.id, 'ok');
    return { receipt: `改好了：「${record.text}」（原来是「${old.text}」）。${APPROVAL_WORDS.test(next) ? APPROVAL_NOTE : ''}` };
  }

  /**
   * 改时段（带 id：新的一条顶掉那条）或加一条通知时段（workspaceId 空 = 长期，否则那个项目）。
   * 说法由宿主按字段写；同级同对象时段重叠的别的规则也一起顶掉，回执点名（和你在对话里说的一样）。
   */
  rule(input: { id?: string | undefined; expectedVersion?: number | undefined; workspaceId?: string | null | undefined; from: string; to: string; days: QuietRule['days']; tier: QuietRule['tier'] }): { receipt: string } {
    const old = input.id ? this.store.preferences.get(input.id) : undefined;
    if (input.id && !old) throw new CodedError('not_found', '这条偏好已经不在了');
    if (old && old.version !== input.expectedVersion) throw new CodedError('conflict', '这条偏好刚被改过，页面已刷新，再改一次');
    const saved = this.saveRule({ ...input, old, workspaceId: old ? old.workspaceId : (input.workspaceId ?? null) }, { source: 'settings' });
    if (!saved.record) return { receipt: saved.same.id === old?.id ? '没有改动。' : `这条已经有了：${saved.same.text}。` };
    this.store.audit.append('user', old ? 'pref.update' : 'pref.add', saved.record.id, 'ok');
    return { receipt: this.savedText(saved, old !== undefined, (p) => p.text) };
  }

  /**
   * 存一条通知时段（偏好页和 quiet_hours 共用）：old 是改哪一条；except 不给就是点名的例外照旧（改成完全静音的不带）。
   * 和生效的一模一样的不存（same）；时段重叠的顶掉（overlapping）。
   */
  private saveRule(
    input: { old: PreferenceRecord | undefined; workspaceId: string | null; from: string; to: string; days: QuietRule['days']; tier: QuietRule['tier']; except?: QuietRule['except'] },
    from: Pick<NewPreference, 'source' | 'channel' | 'sourceQuote' | 'sourceMessageId' | 'sourceRunId'>,
  ): SavedRule {
    const { old, workspaceId } = input;
    const oldExcept = old?.topic === 'notify.quiet' ? (old.rule as QuietRule | null)?.except : undefined;
    const except = input.tier === 'quiet' ? (input.except ?? oldExcept) : input.except;
    const built = ruleFor('notify.quiet', { v: 1, from: input.from, to: input.to, days: input.days, tier: input.tier, ...(except?.length ? { except } : {}) });
    if ('problem' in built) throw new CodedError('bad_request', built.problem);
    const rule = built.rule as QuietRule;
    if (old && (old.topic !== 'notify.quiet' || (old.status !== 'active' && old.status !== 'paused'))) throw new CodedError('bad_request', '只有生效或暂停的通知时段能改');
    if (workspaceId !== null && this.store.tasks.getWorkspace(workspaceId)?.kind !== 'project') throw new CodedError('bad_request', '通知时段只能加在长期或某个项目上');
    const scope: PreferenceScope = workspaceId === null ? 'long' : 'project';
    const same = (p: PreferenceRecord) => JSON.stringify(p.rule) === JSON.stringify(rule);
    if (old && same(old)) return { record: null, same: old };
    const twin = this.store.preferences.active().find((p) => p.topic === 'notify.quiet' && p.scope === scope && p.workspaceId === workspaceId && p.id !== old?.id && same(p) && !this.expired(p));
    if (twin) return { record: null, same: twin };
    // 暂停着的改完还是暂停，暂停时不顶任何规则；恢复时才按新存一条算（监督审 f35801d J1）
    const paused = old?.status === 'paused';
    const next: NewPreference = { scope, kind: 'notify', topic: 'notify.quiet', rule, text: quietRuleText(rule), status: paused ? 'paused' : 'active', workspaceId, ...from };
    const overlapping = paused ? [] : this.overlappingRules(next, old?.id);
    const olds = [...(old ? [old] : []), ...overlapping];
    const record = olds.length ? this.supersedeWith(olds, next) : this.create(next);
    return { record, overlapping, droppedExcept: oldExcept !== undefined && input.tier === 'silent' };
  }

  /** 存好以后的回执。textOf：每一条怎么写（项目对话里别的项目的名字不写出来）。 */
  private savedText({ record, overlapping, droppedExcept }: SavedRule & { record: PreferenceRecord }, edited: boolean, textOf: (p: PreferenceRecord) => string, everywhere = ''): string {
    const where = record.workspaceId ? `（只管项目「${this.store.tasks.getWorkspace(record.workspaceId)!.name}」的事）` : everywhere;
    const named = overlapping.length ? `原来的${overlapping.map((p) => `「${textOf(p)}」`).join('、')}和它时段重叠，不再算了。` : '';
    const dropped = droppedExcept ? '完全静音没有例外，原来点名的项目不再单独叫你。' : '';
    return `${edited ? '改好了' : '加好了'}：${textOf(record)}${where}。${named}${dropped}`;
  }

  /**
   * quiet_hours（协调助手的工具，主对话那一轮）：每天固定的安静时段，列、加、改、暂停、恢复、删。增删改只认你本人那一轮、没读过外部内容的
   * （和 set_focus 同一个条件），宿主发回执，固定的和临时的（focus）两样都写，临时的不动。只碰通知时段，别的编号一律当没有。
   * 个人空间管长期的和各项目的；项目对话管这个项目的，管所有项目的要他说清（scope: all）才动。mayLook：这一轮能不能列。
   */
  toolQuiet(args: QuietToolArgs, round: PreferenceRound, { mayLook, focus }: { mayLook: boolean; focus: FocusView | undefined }): QuietToolResult {
    const project = round.personal ? null : (this.store.tasks.getWorkspace(round.workspaceId) ?? null);
    const all = this.store.preferences.all().filter((p) => p.topic === 'notify.quiet' && (p.status === 'active' || p.status === 'paused') && !this.expired(p) && (!project || p.workspaceId === null || p.workspaceId === project.id));
    const textOf = (p: PreferenceRecord) => this.quietText(p, project);
    // 免打扰来自固定时段的（rules 有字）不算临时的
    const temporary = focus?.active && !focus.rules.length && focus.until ? `临时免打扰：开着，到 ${whenText(new Date(focus.until), this.now())}，没动。` : '临时免打扰：现在没开。';
    if (args.action === 'list') {
      if (!mayLook) throw new CodedError('unauthorized', '这一轮不是用户本人说的，不列他的安静时段；他要看，请他自己在对话里说或看偏好页');
      const names = new Map(this.store.tasks.listWorkspaces().map((w) => [w.id, w.name]));
      return { applied: true, rules: all.map((p) => ({ id: p.id, version: p.version, rule: textOf(p), scope: p.workspaceId ? `只管项目「${names.get(p.workspaceId) ?? '已删除的项目'}」` : '所有项目都算', paused: p.status === 'paused' })), temporary };
    }
    const words = round.onlyPaldockTools ? round.ownWords : undefined;
    if (!words) return { applied: false, ask: '要改每天固定的安静时段吗？从几点到几点？', note: ASK_OWNER };
    const failed = (reason: string): QuietToolResult => ({ applied: false, reason: `没改：${reason}` });
    if (!project && args.scope === 'this_project') return failed('个人空间里没有「这个项目」；只管某个项目的，请他到那个项目的对话里说。');
    if (args.action !== 'set' && args.id === undefined) return failed('要写是哪一条：先 list 拿编号和版本。');
    const old = args.id === undefined ? undefined : all.find((p) => p.id === args.id);
    if (args.id !== undefined && !old) return failed('没有这条时段。');
    if (old && old.version !== args.version) return failed('版本对不上，这条可能刚被改过：先 list 再看。');
    if (old?.workspaceId && args.scope === 'all') return failed('这条只管一个项目，改不成管所有项目的：另加一条管所有项目的，再删掉这条。');
    if (project && old && !old.workspaceId && args.scope !== 'all') return { applied: false, ask: `「${textOf(old)}」管的是所有项目，不只这个。要一起改吗？`, note: `${ASK_OWNER}他说要，scope 填 all。` };
    // record 是办完以后的那条（改时段会换成新的一条，编号跟着变）；删掉的不给
    const done = (what: string, target: string, receipt: string, record?: PreferenceRecord): QuietToolResult => {
      this.store.audit.append('assistant', what, target, 'ok');
      const text = `${receipt}${temporary}`;
      this.reply(round.sessionId, text);
      return { applied: true, ...(record ? { id: record.id, version: record.version } : {}), receipt: text, note: 'PalDock 已经发了回执，不用再说一遍' };
    };
    if (args.action === 'remove') {
      const text = textOf(old!);
      this.deps.publish(this.store.preferences.remove(old!.id).events);
      return done('pref.delete', old!.id, `删了：${text}。要的话再说一遍。`);
    }
    if (args.action !== 'set') {
      const pause = args.action === 'pause';
      if (old!.status !== (pause ? 'active' : 'paused')) return failed(pause ? '这条已经暂停着了。' : '这条没有暂停，正在管着。');
      const { record, overlapping } = this.setPaused(old!, pause);
      const named = overlapping.length ? `原来的${overlapping.map((p) => `「${textOf(p)}」`).join('、')}和它时段重叠，不再算了。` : '';
      return done('pref.update', record.id, pause ? `暂停了：${textOf(record)}。说一声就恢复。` : `恢复了：${textOf(record)}。${named}`, record);
    }
    return this.setQuiet(args, old, words, round, project, { failed, done });
  }

  private setQuiet(
    { from, to, days, tier, exceptProjects, scope }: QuietToolArgs,
    old: PreferenceRecord | undefined,
    words: MessageRecord,
    round: PreferenceRound,
    project: WorkspaceRecord | null,
    { failed, done }: { failed(reason: string): QuietToolResult; done(what: string, target: string, receipt: string, record?: PreferenceRecord): QuietToolResult },
  ): QuietToolResult {
    const was = old?.rule as QuietRule | undefined;
    const hours = { from: from ?? was?.from, to: to ?? was?.to, days: days ?? was?.days ?? 'every', tier: tier ?? was?.tier ?? 'quiet' } as const;
    if (!hours.from || !hours.to) return failed('要写从几点到几点。');
    const named = exceptProjects?.map((name) => ({ name, found: this.store.tasks.listWorkspaces().filter((w) => w.kind === 'project' && w.name === name) }));
    const wrong = named?.find((n) => n.found.length !== 1);
    if (wrong) return failed(wrong.found.length ? `有 ${wrong.found.length} 个叫「${wrong.name}」的项目，分不清是哪一个。` : `没有叫「${wrong.name}」的项目，先问他是哪一个，不要自己挑。`);
    const except = named?.map(({ found: [w] }) => ({ id: w!.id, label: `项目「${w!.name}」` }));
    const built = ruleFor('notify.quiet', { v: 1, ...hours, ...(except?.length ? { except } : {}) });
    if ('problem' in built) return failed(`${built.problem}。`);
    if (project && !old && !scope) return { applied: false, ask: `「${quietRuleText(built.rule as QuietRule)}」只管这个项目，还是所有项目都算？`, note: `${ASK_OWNER}只管这个项目 scope 填 this_project，所有项目都算填 all。` };
    const workspaceId = old ? old.workspaceId : project && scope === 'this_project' ? project.id : null;
    if (workspaceId && except?.length) return failed('只管一个项目的时段没有例外可点。');
    const saved = this.saveRule(
      { old, workspaceId, from: hours.from, to: hours.to, days: hours.days, tier: hours.tier, ...(except ? { except } : {}) },
      { source: 'own_words', channel: words.channel ?? 'desk', sourceMessageId: words.id, sourceQuote: looksSecret(words.body) ? null : words.body.slice(0, PREFERENCE_QUOTE_MAX), sourceRunId: round.runId },
    );
    // 例外是他这一轮点的名字，照写；以前点的，在项目对话里不写别的项目叫什么
    const textOf = (p: PreferenceRecord) => (except?.length && p.id === saved.record?.id ? p.text : this.quietText(p, project));
    if (!saved.record) return failed(saved.same.id === old?.id ? '和现在的一样。' : `已经有一条一样的了：${textOf(saved.same)}。`);
    const paused = saved.record.status === 'paused' ? '这条还暂停着，要它管用就说恢复。' : '';
    return done(old ? 'pref.update' : 'pref.add', saved.record.id, this.savedText(saved, old !== undefined, textOf, '（所有项目都算）') + paused, saved.record);
  }

  /** 时段那一句。项目对话里，管所有项目的那几条点名的例外只写有几个，不写别的项目叫什么。 */
  private quietText(p: PreferenceRecord, project: WorkspaceRecord | null): string {
    const rule = withCurrentNames(p.rule as QuietRule, new Map(this.store.tasks.listWorkspaces().map((w) => [w.id, w.name]))) as QuietRule;
    return (project && quietRuleTextIn(rule, project.id)) ?? quietRuleText(rule);
  }

  /** 一条在哪一层发给助手（选「全部」时算「没发给助手」用）：长期和私事按个人空间，项目级按那个项目，会话级按那个对话。 */
  private homeOf(p: PreferenceRecord, personalId: string | null): PreferenceContext {
    if (p.scope === 'session' && p.sessionId) {
      const session = this.store.coordinator.getMainSession(p.sessionId);
      const group = this.store.channels.conversationOfMainSession(p.sessionId)?.kind === 'group';
      const kind = session && this.store.tasks.getWorkspace(session.workspaceId)?.kind;
      return { audience: group ? 'group' : kind === 'personal' ? 'personal' : 'project', workspaceId: session?.workspaceId ?? null, sessionId: p.sessionId };
    }
    if (p.scope === 'project') return { audience: 'project', workspaceId: p.workspaceId, sessionId: null };
    return { audience: 'personal', workspaceId: personalId, sessionId: null };
  }

  private whereOf(p: PreferenceRecord, nameOf: ReadonlyMap<string, string>): string {
    if (p.kind === 'personal') return '只在个人空间用';
    if (p.scope === 'long') return '所有项目和个人空间';
    if (p.scope === 'project') return `项目「${nameOf.get(p.workspaceId ?? '') ?? '已删除的项目'}」`;
    return `对话「${(p.sessionId && this.store.coordinator.getMainSession(p.sessionId)?.title) || '已删除的对话'}」`;
  }

  private pageItem(p: PreferenceRecord, now: Date, nameOf: ReadonlyMap<string, string>, notSent: boolean, all: readonly PreferenceRecord[]): PreferencePageItem {
    const expired = this.expired(p);
    const replacedBy = p.supersededBy ? (all.find((q) => q.id === p.supersededBy)?.text ?? null) : null;
    const how = p.source === 'own_words' ? (p.sourceRunId ? '助手按你这句话记的' : '你说的') : p.source === 'settings' ? '你在偏好页加的' : p.source === 'confirmed' ? '你确认过的候选' : '助手从你的说法里猜的';
    const where = this.whereOf(p, nameOf);
    const daysLeft = Math.max(0, CANDIDATE_DAYS - Math.floor((now.getTime() - Date.parse(p.createdAt)) / 86_400_000));
    return {
      id: p.id,
      version: p.version,
      scope: p.scope,
      kind: p.kind,
      status: p.status,
      scopeText: SCOPE_LABEL[p.scope],
      kindText: KIND_TEXT[p.kind],
      text: p.text,
      where,
      source: {
        quote: p.sourceQuote && !quoteAddsNothing(p.sourceQuote, p.text) ? p.sourceQuote : null,
        how,
        channelText: p.channel ? CHANNEL_TEXT[p.channel] : null,
        at: p.createdAt,
        sessionId: p.sourceMessageId !== null ? (this.store.messages.get(p.sourceMessageId)?.sessionId ?? null) : null,
        messageId: p.sourceMessageId,
      },
      validity: validityText(p.validUntil, now),
      topic: p.topic,
      rule: p.rule,
      ruleText: p.topic && p.rule ? ruleDetail(p.topic, withCurrentNames(p.rule, nameOf)) : null,
      notSent,
      replacedBy,
      candidate: p.status === 'candidate' ? { becomes: where, daysLeft } : null,
      canAllProjects: p.kind === 'personal' && p.status === 'active' && !expired,
      canEditText: p.topic === null && (p.status === 'active' || p.status === 'paused') && !expired,
      expired,
    };
  }

  // ---- 内部 ----

  private fromCapture(c: PreferenceCapture, workspaceId: string, sessionId: string): NewPreference {
    return {
      scope: c.scope,
      kind: c.kind,
      text: c.text,
      status: 'active',
      source: 'own_words',
      topic: c.topic,
      rule: c.rule,
      workspaceId: c.scope === 'long' ? null : workspaceId,
      sessionId: c.scope === 'session' ? sessionId : null,
      validUntil: c.validUntil?.toISOString() ?? null,
    };
  }

  /** 同级同对象里文字一样的候选或生效偏好（候选不重复记，监督审 f35801d E9）。 */
  private sameAs(input: NewPreference): PreferenceRecord | undefined {
    return this.store.preferences
      .all()
      .find((p) => (p.status === 'candidate' || p.status === 'active') && p.scope === input.scope && p.workspaceId === (input.workspaceId ?? null) && p.sessionId === (input.sessionId ?? null) && oneLine(p.text) === input.text);
  }

  /** 同级同对象、文字一样、还生效的那条（不另记，监督审 e33f6b9 H2；改字、确认候选也查，f35801d J2）。except：不算它自己。 */
  private alreadyActive(input: NewPreference, except?: string): PreferenceRecord | undefined {
    return this.store.preferences
      .active()
      .find((p) => p.id !== except && p.scope === input.scope && p.workspaceId === (input.workspaceId ?? null) && p.sessionId === (input.sessionId ?? null) && oneLine(p.text) === input.text && !this.expired(p));
  }

  /** 能改字的：生效、暂停的，没过期；候选先确认（监督审 f35801d J3）。 */
  private editable(p: PreferenceRecord): void {
    if (p.status === 'candidate') throw new CodedError('bad_request', '候选先确认，再改字');
    if (!(p.status === 'active' || p.status === 'paused') || this.expired(p)) throw new CodedError('bad_request', '已替换、已过期的不能改');
  }

  /** 同级同对象时段重叠、还生效的别的通知时段（存一条新的时被它顶掉）。 */
  private overlappingRules(next: Pick<NewPreference, 'scope' | 'workspaceId' | 'topic' | 'rule'>, except?: string): PreferenceRecord[] {
    return rulesReplacedBy({ scope: next.scope, workspaceId: next.workspaceId ?? null, topic: next.topic ?? null, rule: next.rule ?? null }, this.store.preferences.active(), this.now()).filter((p) => p.id !== except);
  }

  /**
   * 暂停 / 恢复（偏好页和 pref_update 共用）。「先别催」不能暂停（不要了就删）。
   * 恢复一条通知时段按新存一条算：重叠的生效规则被顶掉，named 是回执里点名那句（监督审 f35801d J1）。
   */
  private setPaused(old: PreferenceRecord, pause: boolean): { record: PreferenceRecord; overlapping: PreferenceRecord[]; named: string } {
    if (pause && old.topic === 'notify.hold') throw new CodedError('bad_request', '「先别催」不能暂停，不要了就删');
    const overlapping = !pause && old.topic === 'notify.quiet' ? this.overlappingRules(old, old.id) : [];
    if (overlapping.length === 0) {
      const change = this.store.preferences.update(old.id, old.version, { status: pause ? 'paused' : 'active' });
      this.deps.publish(change.events);
      return { record: change.record, overlapping, named: '' };
    }
    const record = this.supersedeWith([old, ...overlapping], { ...this.copy(old), status: 'active' });
    return { record, overlapping, named: `原来的${overlapping.map((p) => `「${p.text}」`).join('、')}和它时段重叠，不再算了。` };
  }

  private expired(p: PreferenceRecord): boolean {
    return p.validUntil !== null && Date.parse(p.validUntil) <= this.now().getTime();
  }

  /** 改口要顶掉的那条：这一轮够得着的、还生效的；通知规则不行（只由用户那几种说法或偏好页改，监督审 f35801d E6）。 */
  private replaceable(id: string, round: PreferenceRound): PreferenceRecord {
    const old = this.store.preferences.get(id);
    if (old?.topic) throw new CodedError('bad_request', '通知规则不能用 pref_save 顶掉：时段用 quiet_hours 改，或请用户到偏好页改');
    const reachable = old && (old.scope === 'long' || (old.scope === 'project' ? old.workspaceId === round.workspaceId : old.sessionId === round.sessionId));
    if (!old || !reachable || (old.status !== 'active' && old.status !== 'paused')) throw new CodedError('not_found', `没有能改的偏好 ${id}`);
    if (old.kind === 'personal' && !round.personal) throw new CodedError('not_found', `没有能改的偏好 ${id}`);
    return old;
  }

  private copy(p: PreferenceRecord): NewPreference {
    return { scope: p.scope, kind: p.kind, text: p.text, status: 'active', source: p.source === 'inferred' ? 'confirmed' : p.source, workspaceId: p.workspaceId, sessionId: p.sessionId, topic: p.topic, rule: p.rule, channel: p.channel, sourceQuote: p.sourceQuote, sourceMessageId: p.sourceMessageId, validUntil: p.validUntil };
  }

  /**
   * 存之前宿主自己再过一遍（监督 12-18 B3、B4）：文字压成一行，空的、超长的拒掉；规则按认出来的字段重新拼，不把给进来的对象原样落库。
   * 所有写入都走这里（create / supersedeWith）。
   */
  private clean(input: NewPreference): NewPreference {
    const text = oneLine(input.text);
    if (!text) throw new CodedError('bad_request', '偏好的文字是空的');
    if ([...text].length > PREFERENCE_TEXT_MAX) throw new CodedError('bad_request', `偏好最多 ${PREFERENCE_TEXT_MAX} 字`);
    if (!input.topic) return { ...input, text, topic: null, rule: null };
    const built = ruleFor(input.topic, input.rule);
    if ('problem' in built) throw new CodedError('bad_request', built.problem);
    return { ...input, text, rule: built.rule };
  }

  private create(input: NewPreference, extra: Partial<NewPreference> = {}): PreferenceRecord {
    const change = this.store.preferences.create(this.clean({ ...input, ...extra }));
    this.deps.publish(change.events);
    return change.record;
  }

  private supersedeWith(olds: readonly Pick<PreferenceRecord, 'id' | 'version'>[], input: NewPreference): PreferenceRecord {
    const change = this.store.preferences.supersede(olds, this.clean(input));
    this.deps.publish(change.events);
    return change.record;
  }

  /**
   * 宿主的回执（系统消息），返回消息编号。对话接着群时只留在桌面、不转到群（监督审 f35801d E1）：
   * 能走到这里的只有你在桌面上那一轮（群里那一轮宿主不认，也没有偏好工具），群里的人没看到那句话。接着单聊的照旧转。
   */
  private reply(sessionId: string, text: string): number {
    const deskOnly = this.store.channels.conversationOfMainSession(sessionId)?.kind === 'group';
    const change = deskOnly ? this.store.messages.append(sessionId, 'system', text, null, null, null, 'paldock') : this.store.messages.append(sessionId, 'system', text, null, null, HOST_SOURCE);
    this.deps.publish(change.events);
    return change.record.id;
  }
}
