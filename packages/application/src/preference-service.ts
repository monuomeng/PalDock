import type { MessageRecord, NewPreference, PersistentEvent, PreferenceChannel, PreferenceRecord, PreferenceScope, PreferenceToolArgs, StorePort } from '@paldock/contracts';
import { CodedError } from '@paldock/contracts';
import { APPROVAL_WORDS, CANDIDATE_REFUSED, capturePreference, hasSecretValue, NOTIFY_WORDS, SECRET_RECEIPT, SECRET_WORDS, effectivePreferences, layerPlan, oneLine, PREFERENCE_LAYER_MAX, PREFERENCE_QUOTE_MAX, PREFERENCE_TEXT_MAX, preferenceReceipt, ruleFor, rulesReplacedBy, SCOPE_LABEL, type PreferenceCapture, type PreferencePlace } from '@paldock/domain';
import { HOST_SOURCE } from './stop-service.js';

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

/** 一轮最多记几条候选（监督审 f35801d E9）。 */
const CANDIDATES_PER_ROUND = 5;
/** 原话至少几个字才算对得上（一两个字的「以」「吧」哪句话里都有，监督审 f35801d E8）。 */
const QUOTE_MIN = 4;
const NOTIFY_REFUSED =
  '通知这类（别打扰、静音、先别催）由 PalDock 自己认，记成偏好也不会照着执行。请用户照这几种说法说：以后上午别打扰 / 工作日中午别打扰 / 晚上十点以后完全静音 / 今天别催我；别的钟点到偏好页加一条通知时段。';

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

export class PreferenceService {
  private readonly now: () => Date;
  /** 每个对话最近一条「记下了私事」的回执（「所有项目也用」只认它是这个对话里最后一条助手或系统消息时）。 */
  private readonly lastPersonalReceipt = new Map<string, { messageId: number; prefId: string }>();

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
  intercept(sessionId: string, text: string, source: string | null, by: string, taskId: string | null, messageId: number): Handled {
    if (source !== null || taskId !== null) return NOT_HANDLED;
    const session = this.store.coordinator.getMainSession(sessionId);
    const here = session && session.lane === 'chat' ? this.store.tasks.getWorkspace(session.workspaceId) : undefined;
    if (!here) return NOT_HANDLED;
    const conversation = by === 'desktop' ? undefined : this.store.channels.conversationOfMainSession(sessionId);
    if (by !== 'desktop' && conversation?.kind !== 'dm') return NOT_HANDLED;
    // 先跑纯规则，认出来要接了再查在不在等（每句话都会走到这里，监督审 e33f6b9 H4）
    const all = ALL_PROJECTS.test(text.trim());
    const place: PreferencePlace = here.kind === 'personal' ? 'personal' : by === 'desktop' ? 'project' : 'dm';
    const capture = all ? null : capturePreference(text, this.now(), place);
    if (!all && !capture) return NOT_HANDLED;
    // 这个对话里有等你用话回答的（审批问题、需要你做的卡片、开工会的问题）：这句多半是在回答它，不截走（监督审 f35801d E3）
    if (this.store.attention.waitingSessions().includes(sessionId)) return NOT_HANDLED;
    if (!capture) return this.allProjects(sessionId);
    if (hasSecretValue(capture.text)) {
      this.reply(sessionId, SECRET_RECEIPT);
      return { handled: true, note: '宿主没记：带密码、密钥这类值的不记在偏好里' };
    }
    const channel: PreferenceChannel = by === 'feishu' || by === 'telegram' ? by : 'desk';
    const input: NewPreference = { ...this.fromCapture(capture, here.id, sessionId), source: 'own_words', channel, sourceQuote: text.trim().slice(0, PREFERENCE_QUOTE_MAX), sourceMessageId: messageId };
    // 同一句说两遍：同级同对象已有一样的生效偏好，不另记（监督审 e33f6b9 H2）
    const same = this.alreadyActive(input);
    if (same) {
      this.reply(sessionId, alreadyReceipt(same));
      return { handled: true, note: '宿主没另记：一样的偏好已经生效' };
    }
    // 通知规则：同级同对象时段重叠的旧规则（hold 是旧的 hold）由这条顶掉，回执点名
    const replaced = rulesReplacedBy({ scope: input.scope, workspaceId: input.workspaceId ?? null, topic: input.topic ?? null, rule: input.rule ?? null }, this.store.preferences.active(), this.now());
    const record = replaced.length > 0 ? this.supersedeWith(replaced, input) : this.create(input);
    this.store.audit.append('host', replaced.length > 0 ? 'pref.update' : 'pref.add', record.id, 'ok');
    const named = replaced.length > 0 ? `原来的${replaced.map((p) => `「${p.text}」`).join('、')}不再算了，以这条为准。` : '';
    const receipt = this.reply(sessionId, preferenceReceipt(capture, this.now()) + named);
    if (record.kind === 'personal') this.lastPersonalReceipt.set(sessionId, { messageId: receipt, prefId: record.id });
    return { handled: true, note: '宿主记下了偏好' };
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
   * quote 是那条消息里逐字出现的原文。少一条就只记候选（交付总结时一起问）。
   */
  toolSave(args: PreferenceToolArgs<'pref_save'>, round: PreferenceRound): { saved: 'active' | 'candidate'; id: string; note: string } {
    const said = round.ownWords?.body ?? '';
    const quote = args.quote.trim();
    const direct = round.ownWords !== undefined && round.onlyPaldockTools && EXPLICIT.test(said) && [...quote].length >= QUOTE_MIN && said.includes(quote);
    const kind = args.kind ?? (round.personal ? 'personal' : 'style');
    const scope: PreferenceScope = kind === 'personal' ? 'long' : (args.scope ?? (round.personal ? 'long' : 'project'));
    if (scope === 'project' && round.personal) throw new CodedError('bad_request', '个人空间里没有项目级，记长期或这个对话');
    const text = oneLine(args.text);
    if (NOTIFY_WORDS.test(text)) throw new CodedError('bad_request', NOTIFY_REFUSED);
    // 本人明说的只拒带了值的（原话也查，它会原样存下）；推断的见词就拒（监督审 e33f6b9 H1）
    if (direct ? hasSecretValue(text) || hasSecretValue(quote) : SECRET_WORDS.test(text)) throw new CodedError('bad_request', SECRET_RECEIPT);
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
      return { saved: 'candidate', id: record.id, note: '记成候选，交付总结时一起问用户' };
    }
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
      this.deps.publish(this.store.preferences.remove(old.id).events);
      this.store.audit.append('assistant', 'pref.delete', old.id, 'ok');
      return done(`删了：「${old.text}」。删了找不回来，要的话再说一遍。`);
    }
    if (args.action === 'edit') {
      if (!args.text) throw new CodedError('bad_request', 'edit 要给新的文字');
      if (old.topic !== null) throw new CodedError('bad_request', '通知规则不用工具改字：请用户照说法重说一遍，或到偏好页改时段');
      const editable = (old.status === 'active' || old.status === 'paused' || old.status === 'candidate') && !this.expired(old);
      if (!editable) throw new CodedError('bad_request', '已替换、已过期的不能改；要的话按新的一条记');
      const text = oneLine(args.text);
      if (NOTIFY_WORDS.test(text)) throw new CodedError('bad_request', NOTIFY_REFUSED);
      if (hasSecretValue(text) || hasSecretValue(round.ownWords.body)) throw new CodedError('bad_request', SECRET_RECEIPT);
      const record = this.supersedeWith([old], { ...this.copy(old), text, source: 'own_words', sourceMessageId: round.ownWords.id, sourceQuote: round.ownWords.body.slice(0, PREFERENCE_QUOTE_MAX) });
      this.store.audit.append('assistant', 'pref.update', record.id, 'ok');
      return done(`改好了：「${record.text}」（原来是「${old.text}」）。偏好页能改、暂停或删。`);
    }
    const status = args.action === 'pause' ? 'paused' : 'active';
    if (old.status === 'candidate' || old.status === 'superseded') throw new CodedError('bad_request', '候选和已替换的不能暂停或恢复');
    this.deps.publish(this.store.preferences.update(old.id, old.version, { status }).events);
    this.store.audit.append('assistant', 'pref.update', old.id, 'ok');
    return done(status === 'paused' ? `暂停了：「${old.text}」。在偏好页或说一声能恢复。` : `恢复了：「${old.text}」。`);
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

  /** 同级同对象、文字一样、还生效的那条（本人明说的路不另记，监督审 e33f6b9 H2）。 */
  private alreadyActive(input: NewPreference): PreferenceRecord | undefined {
    return this.store.preferences
      .active()
      .find((p) => p.scope === input.scope && p.workspaceId === (input.workspaceId ?? null) && p.sessionId === (input.sessionId ?? null) && oneLine(p.text) === input.text && !this.expired(p));
  }

  private expired(p: PreferenceRecord): boolean {
    return p.validUntil !== null && Date.parse(p.validUntil) <= this.now().getTime();
  }

  /** 改口要顶掉的那条：这一轮够得着的、还生效的；通知规则不行（只由用户那几种说法或偏好页改，监督审 f35801d E6）。 */
  private replaceable(id: string, round: PreferenceRound): PreferenceRecord {
    const old = this.store.preferences.get(id);
    if (old?.topic) throw new CodedError('bad_request', '通知规则不能用 pref_save 顶掉：请用户照说法重说一遍，或到偏好页改时段');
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
