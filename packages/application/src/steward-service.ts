import type {
  BoardRow,
  Card,
  InspectColumn,
  InspectionHitRecord,
  InspectionSourceRecord,
  InspectionWatch,
  MessageRecord,
  PersistentEvent,
  ProjectStageValue,
  ProjectSteward,
  RecentItem,
  RecentPage,
  RuleView,
  StewardBoard,
  StewardHead,
  StorePort,
  TodoSource,
  WaitingItem,
  WatchRuleKind,
  WatchRuleRecord,
  WatchRuleSource,
  WatchToolArgs,
  WorkspaceRecord,
} from '@paldock/contracts';
import { CodedError } from '@paldock/contracts';
import {
  callWhat,
  commitDays,
  externalText,
  handOverText,
  HEALTH_TEXT,
  HIT_KIND_TEXT,
  hostTodoTitle,
  isLocalDay,
  localDate,
  localCheckText,
  milestoneText,
  daysPast,
  dayText,
  oneLine,
  originKind,
  parseMilestoneFix,
  parseProjectPause,
  parseUnwatch,
  watchSentenceProject,
  parseWatchSentence,
  RECENT_DAYS,
  RECENT_NOTE,
  repoLink,
  LABEL_NOTE,
  LOCAL_CHECK_NOTE,
  RULE_SWITCH,
  ruleLine,
  ruleText,
  shortWhen,
  taskRef,
  STAGE_TEXT,
  stageText,
  tellWhat,
  passedText,
  withLate,
  type CommitLine,
  type RepoState,
  type Evidence,
  type LocalDate,
  type RepoRef,
} from '@paldock/domain';
import { CALL_KEY, INSPECT_KEY, type DeliveryService } from './delivery.js';
import { git } from './git.js';
import { repoStateOf } from './repo-state.js';
import type { InspectionService, TroubleKind } from './inspection-service.js';
import { ASK_OWNER } from './todo-service.js';
import { HOST_SOURCE } from './stop-service.js';

/**
 * P5 第三片项目管家其余宿主侧（清单 /mnt/project-files/p5/p5-slice3-steward-list.md，监督审 2026-12-22）：
 * 看板、项目页「近况」（阶段、健康和依据、里程碑、等跟进、带日期的近况）、关注规则、「记成待办」「交给助手看看」那段字、
 * 对话里「替我盯着…」五句说法（零模型），巡检命中和本地检查规则的投递（两档：叫你 / 告诉你）。不叫模型。
 * - 关注规则里 GitHub 那几类和巡检「看什么」的勾是同一个开关（记下的命中就是通知的命中）；本地那一类是规则独有的，上膛 / 卸掉。
 * - 「记成待办」的标题宿主写（只含类别和编号），外部标题只放 todo_origins，给模型的地方不读。
 */
export interface StewardDeps {
  store: StorePort;
  inspection: Pick<InspectionService, 'health' | 'configure'>;
  publish(events: PersistentEvent[]): void;
  log(message: string): void;
  /** 项目目录最近的提交，新的在前（最多 200 条）；读不到为 null。缺省跑 `git log`。 */
  commits?(rootPath: string): Promise<CommitLine[] | null>;
  /** 项目目录有没有没合完的（只读）；缺省见 repo-state.ts。 */
  repoState?(rootPath: string): Promise<RepoState>;
  /** 投递（接线后才有）：巡检命中、巡检出事、本地检查规则叫的交给它。 */
  delivery?: () => Pick<DeliveryService, 'watch' | 'acknowledge'> | undefined;
  /** 这个项目的看板、近况、规则变了（页面据此重画；只带项目号，不带外面来的字）。 */
  changed?(workspaceId: string): void;
  now?: () => Date;
}

type Handled = { handled: false } | { handled: true; note: string };
const NOT_HANDLED: Handled = { handled: false };
export type StewardResult = { ok: boolean; text: string };
/** project_watch 的返回：只有宿主写的字、你起的项目名和标签。 */
export type WatchToolResult =
  | { applied: true; receipt: string; note: string }
  | { applied: true; rules: { project: string; rule: string; paused: boolean }[] }
  | { applied: false; ask: string; note: string }
  | { applied: false; reason: string };

/** 本地那一类规则要叫他的一次（投递等接线）。 */
export interface WatchCall {
  ruleId: string;
  workspaceId: string;
  /** call：没过叫你；recovered：叫过以后通过了，说一次。 */
  tier: 'call' | 'recovered';
  text: string;
}

/** 叫他的那次检查是哪个任务、什么时候出的结果。 */
export interface LocalCheckRun {
  taskId: string;
  at: string;
}

const DAY_MS = 86_400_000;
/** 单聊卡片上按钮的有效期。 */
const WATCH_ACTION_TTL_MS = 3 * DAY_MS;
/** 桌面通知的正文（宿主写）：外部标题只在项目页看。 */
const SEE_PAGE = '到项目页「近况」看。';
const LOCAL_CALL_WHY = '你说过检查再失败就叫你。';
const LOCAL_RECOVERED_WHY = '上次没过叫过你。';
/** 项目页上加 GitHub 那几类规则、巡检没开时（说话那条路是 INSPECTION_OFF_TEXT）。 */
const PAGE_INSPECTION_OFF = '这个项目的巡检还没打开，先在上面打开。';
const TROUBLE_TEXT: Record<TroubleKind, string> = { failing: '这次没查成', recovered: '巡检恢复了', stopped: '巡检停了', token: '巡检的令牌用不了', offline: '' };
/** 一条命中投到哪一档（监督答复一）：Actions 失败和带了要叫你标签的叫你，恢复了走同一条路，别的告诉你。 */
const tierOf = (hit: InspectionHitRecord): 'call' | 'recovered' | 'tell' => (hit.kind === 'check_recovered' ? 'recovered' : hit.kind === 'check_failed' || hit.urgent ? 'call' : 'tell');
/** 命中在投递里的事项键（「知道了」要按它把投递也点上）。 */
const hitMatterKey = (hit: InspectionHitRecord) => `${tierOf(hit) === 'call' ? CALL_KEY : INSPECT_KEY}hit:${hit.id}`;
const COMMIT_MAX = 200;
/** git log 的结果每个项目在内存里留这么久（看板一开就是每个项目一次）。 */
const COMMIT_CACHE_MS = 30_000;

/** 一次 git 读取：什么时候开始的、结果。last：最近一次读完的（可能是上一次的）。boards：先拿了旧的给看板的项目，读完不一样要叫页面重画。 */
interface GitLook<T> {
  at: number;
  value: Promise<T>;
  last: { value: T } | undefined;
  boards: Set<string>;
}
/** 同时最多跑几个 git（看板第一次打开时每个项目一次，监督审 5c84ae5 b）。 */
const GIT_PARALLEL = 4;
const RECENT_LIMIT = 20;
/** 近况各来源最多取这么多条再合起来排。 */
const SOURCE_LIMIT = 500;

const STAGES: readonly ProjectStageValue[] = ['iterating', 'pre_release', 'released'];
const SOURCE_TEXT: Record<WatchRuleSource, string> = { desk: '你在桌面说的', feishu: '你在飞书说的', telegram: '你在 Telegram 说的', page: '你在这里加的' };
const RECENT_SOURCE_TEXT: Record<RecentItem['source'], string> = { github: '来自 GitHub', task: '任务事件', git: 'Git', local_check: '本地检查', you: '你改的' };

export const NO_PROJECTS = '还没有项目。到项目页「添加项目」。';
export const INSPECTION_OFF_TEXT = '这个项目的巡检还没打开，这句先没存。到项目页「巡检」打开以后再说一次，或者在那里直接勾。';
export const WATCH_NOT_SAVED = '这句没存成关注规则。现在认的说法见项目页「关注规则」。';
export const LOGIN_MISSING_TEXT = '巡检那块还没填你的 GitHub 用户名，这句先没存。填上以后再说一次，或者在那里直接勾。';
const NO_PROJECT = '没有这个项目。';
const RULE_GONE = '这条关注规则已经不在了。';

/** 勾上 / 取消对标签那一类说成加上 / 去掉（标签不是勾，是一个列表）。 */
const switchedOn = (kind: WatchRuleKind) => (kind === 'label' ? '也加上了' : '也勾上了');
/** 「〈项目〉先暂缓」：没有这个状态，只说真的能做的两件（监督 12-23：没有后果的不许写）。 */
const pauseText = (name: string) =>
  `项目现在没有「暂缓」这个状态，这句什么都没改。不想再被它提醒，可以说「不用盯${name}了」撤掉关注规则；巡检可以在项目页「巡检」那块点「关掉巡检」。`;
const switchedOff = (kind: WatchRuleKind) => (kind === 'label' ? '也去掉了' : '也取消了勾');
/** 这一类现在能不能报：「指派给我」要先填用户名（监督审 5c84ae5 U2）。 */
const needsLogin = (kind: WatchRuleKind, src: InspectionSourceRecord) => kind === 'assigned' && !src.login;
const isGithubKind = (kind: WatchRuleKind): kind is Exclude<WatchRuleKind, 'local_check'> => kind !== 'local_check';
const sameLabel = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** 这条 GitHub 规则对应的勾开没开着。 */
function switchIsOn(watch: InspectionWatch, kind: Exclude<WatchRuleKind, 'local_check'>, label: string | null): boolean {
  if (kind === 'actions') return watch.actions;
  if (kind === 'new_issue') return watch.issues;
  if (kind === 'assigned') return watch.assigned;
  return watch.urgentLabels.some((l) => sameLabel(l, label ?? ''));
}

/** 开或关这条 GitHub 规则对应的勾（标签类 = 加进或去掉要叫我的标签）。 */
function withSwitch(watch: InspectionWatch, kind: Exclude<WatchRuleKind, 'local_check'>, label: string | null, on: boolean): InspectionWatch {
  if (kind === 'actions') return { ...watch, actions: on };
  if (kind === 'new_issue') return { ...watch, issues: on };
  if (kind === 'assigned') return { ...watch, assigned: on };
  const rest = watch.urgentLabels.filter((l) => !sameLabel(l, label ?? ''));
  return { ...watch, urgentLabels: on ? [...rest, label ?? ''] : rest };
}

async function gitCommits(rootPath: string): Promise<CommitLine[] | null> {
  try {
    const out = await git(rootPath, ['log', `--max-count=${COMMIT_MAX}`, '--format=%H%x09%cI%x09%s'], 10_000);
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha = '', at = '', ...subject] = line.split('\t');
        return { sha, at: new Date(at).toISOString(), subject: subject.join(' ') };
      });
  } catch {
    return null;
  }
}

/** 翻页记号「时刻|键」拆开；没有「|」的整段当时刻（只翻到更早的时刻）。 */
function cursorOf(text: string): Pick<RecentItem, 'at' | 'key'> {
  const cut = text.indexOf('|');
  return cut > 0 ? { at: text.slice(0, cut), key: text.slice(cut + 1) } : { at: text, key: '' };
}

const refOf = (src: InspectionSourceRecord | null): RepoRef | null => (src ? { owner: src.owner, repo: src.repo } : null);
const kindWord = (hit: InspectionHitRecord) => (originKind(hit) === 'pr' ? 'PR' : 'issue');

/** 近况里一条命中的那句话（外部文字进库前已清过）；简报卡片的巡检那一节也用。只上桌面，不进提示词。 */
export function hitText(hit: InspectionHitRecord): string {
  const sha = hit.headSha ? `，提交 ${hit.headSha.slice(0, 7)}` : '';
  const base =
    hit.kind === 'new_issue' || hit.kind === 'new_pr'
      ? `${HIT_KIND_TEXT[hit.kind]} #${hit.number}：${hit.title}`
      : hit.kind === 'assigned'
        ? `指派给你：${kindWord(hit)} #${hit.number} ${hit.title}`
        : `${hit.branch ?? ''} ${HIT_KIND_TEXT[hit.kind]}，工作流 ${hit.workflow ?? ''}${sha}`;
  return hit.acknowledgedAt ? `${base}，你点了「知道了」` : base;
}

export class StewardService {
  private readonly now: () => Date;
  private readonly commitCache = new Map<string, GitLook<CommitLine[] | null>>();
  private readonly repoCache = new Map<string, GitLook<RepoState>>();
  private gitRunning = 0;
  private readonly gitWaiting: (() => void)[] = [];

  constructor(private readonly deps: StewardDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private get store() {
    return this.deps.store;
  }

  /** 做成了的改动：告诉页面这个项目变了。 */
  private touched<T extends StewardResult>(workspaceId: string, result: T): T {
    this.deps.changed?.(workspaceId);
    return result;
  }

  // ---- 看板和项目页 ----

  /**
   * 看板：每个项目一行（不列个人空间），阻塞、有风险、等跟进多的在前，再按名字。
   * 不等 git（Windows 上起一个进程就要几十毫秒，一个项目三个）：提交和合并冲突先用上次读到的，读完变了经 changed 叫页面重画；从来没读过的才等。
   */
  async board(): Promise<StewardBoard> {
    const projects = this.projects();
    const rows: BoardRow[] = await Promise.all(projects.map(async (w) => ({ ...(await this.head(w, true)), waiting: this.waiting(w.id).length, inspect: this.inspectColumn(w.id) })));
    const rank = (r: BoardRow) => (r.health === 'blocked' ? 0 : r.health === 'risk' ? 1 : 2);
    rows.sort((a, b) => rank(a) - rank(b) || b.waiting - a.waiting || a.name.localeCompare(b.name, 'zh-CN'));
    const count = (h: string) => rows.filter((r) => r.health === h).length;
    const parts = [`${rows.length} 个项目`, count('blocked') ? `${count('blocked')} 个阻塞` : '', count('risk') ? `${count('risk')} 个有风险` : ''].filter(Boolean);
    return { rows, summary: parts.join(' · '), empty: rows.length === 0 ? NO_PROJECTS : null };
  }

  /** 项目页「近况」「等跟进」「关注规则」；近况一页 20 条，「更早的」把上一页的 next 当 before 传回来（只列最近 30 天）。 */
  async project(workspaceId: string, page: { before?: string; limit?: number } = {}): Promise<ProjectSteward | null> {
    const w = this.projectOf(workspaceId);
    if (!w) return null;
    return { ...(await this.head(w)), waiting: this.waiting(w.id), recent: await this.recent(w, page.before ?? null, page.limit ?? RECENT_LIMIT), rules: this.rules(w.id) };
  }

  /** 最新一次提交（给巡检服务算健康用，和近况共用一次 git 调用）。 */
  async headCommit(rootPath: string, board?: string): Promise<{ sha: string; at: string } | null> {
    const first = (await this.commits(rootPath, board))?.[0];
    return first ? { sha: first.sha, at: first.at } : null;
  }

  /**
   * from 之后到 to 有几个提交（简报用，和近况共用一次 git 调用）：最近 COMMIT_MAX 个里找不到 from、读不到 git 为 null。
   */
  async commitsBetween(rootPath: string, from: string, to: string): Promise<number | null> {
    const shas = (await this.commits(rootPath))?.map((c) => c.sha);
    const end = shas?.indexOf(to) ?? -1;
    const start = shas?.indexOf(from) ?? -1;
    return end >= 0 && start > end ? start - end : null;
  }

  /** 改阶段：只能他改（接线时只接桌面）；记 audit_log，近况里出一条。 */
  setStage(workspaceId: string, stage: ProjectStageValue): StewardResult {
    if (!this.projectOf(workspaceId)) return { ok: false, text: NO_PROJECT };
    if (!STAGES.includes(stage)) return { ok: false, text: '阶段只有迭代、待上线、已上线三种。' };
    this.store.transaction(() => {
      this.store.inspection.setStage(workspaceId, stage);
      this.store.audit.append('user', 'project.stage', workspaceId, stage);
    });
    return this.touched(workspaceId, { ok: true, text: stage === 'released' ? '阶段改成「已上线」了。还没有发布证据，看板上写「待确认上线」。' : `阶段改成「${STAGE_TEXT[stage]}」了。` });
  }

  /** 改下一个里程碑：名字 1 到 120 字、日期是本机日期；两个都空 = 清掉。记 audit_log。 */
  setMilestone(workspaceId: string, title: string | null, on: string | null): StewardResult {
    if (!this.projectOf(workspaceId)) return { ok: false, text: NO_PROJECT };
    const name = title === null ? null : oneLine(title);
    if (name === null && on === null) {
      this.store.transaction(() => {
        this.store.inspection.setMilestone(workspaceId, null, null);
        this.store.audit.append('user', 'project.milestone', workspaceId, '');
      });
      return this.touched(workspaceId, { ok: true, text: '下一个里程碑清掉了。' });
    }
    if (name === null || [...name].length < 1 || [...name].length > 120) return { ok: false, text: '里程碑的名字要 1 到 120 个字。' };
    // 桌面上是日期选择框：没选就说选一个（审 6dc39c6 小的 3）
    if (on === null) return { ok: false, text: '里程碑要选一个日期。' };
    if (!isLocalDay(on)) return { ok: false, text: '里程碑的日期要写成 YYYY-MM-DD，并且有这一天。' };
    this.store.transaction(() => {
      this.store.inspection.setMilestone(workspaceId, name, on);
      this.store.audit.append('user', 'project.milestone', workspaceId, `${on} ${name}`);
    });
    return this.touched(workspaceId, { ok: true, text: `下一个里程碑：${milestoneText(name, on, this.now())}。` });
  }

  // ---- 命中 ----

  /**
   * 点「知道了」：「指派给你」那类这个编号的都点上（等跟进里不再列）；别的照巡检的规矩（检查线还红着就不再说）。
   * 待办那类等跟进没有「知道了」，只有「去待办 ›」。
   */
  acknowledge(hitId: string): StewardResult {
    const hit = this.store.inspection.hit(hitId);
    if (!hit) return { ok: false, text: '这条命中已经不在了。' };
    // 投递那件也点上：免打扰结束的摘要里不再列
    this.deps.delivery?.()?.acknowledge(hitMatterKey(hit));
    if (hit.assignedToMe && hit.number !== null && hit.kind !== 'check_failed' && hit.kind !== 'check_recovered') {
      this.store.inspection.acknowledgeAssigned(hit.workspaceId, hit.number);
      return this.touched(hit.workspaceId, { ok: true, text: '知道了，这条不再列在等跟进里。' });
    }
    this.store.inspection.acknowledgeHit(hitId);
    return this.touched(hit.workspaceId, { ok: true, text: hit.kind === 'check_failed' ? '知道了，这条线还红着就不再说，恢复了说一次。' : '知道了。' });
  }

  /**
   * 「记成待办」：建在命中所属的项目里，标题宿主写（只含类别和编号），外部标题只放 todo_origins。
   * source 按他在哪点的写；同一条命中只建一条。
   */
  hitToTodo(hitId: string, source: TodoSource): StewardResult & { todoId?: string } {
    const hit = this.store.inspection.hit(hitId);
    if (!hit) return { ok: false, text: '这条命中已经不在了。' };
    if (hit.kind === 'check_recovered') return { ok: false, text: '恢复了的不用记成待办。' };
    const done = this.store.transaction(() => {
      const had = this.store.inspection.originOfHit(hitId);
      if (had) return { todoId: had.todoId, title: null, events: [] as PersistentEvent[] };
      const ref = refOf(this.store.inspection.source(hit.workspaceId));
      const title = hostTodoTitle(hit, ref);
      const change = this.store.todos.create({ workspaceId: hit.workspaceId, title, source }, null);
      this.store.inspection.addTodoOrigin({
        todoId: change.record.id,
        hitId,
        kind: originKind(hit),
        number: hit.number,
        url: hit.url && ref ? repoLink(hit.url, ref) : null,
        title: hit.title,
      });
      this.store.audit.append('user', 'todo.add', change.record.id, 'from_hit');
      return { todoId: change.record.id, title, events: change.events };
    });
    this.deps.publish(done.events);
    if (done.title === null) return this.touched(hit.workspaceId, { ok: true, todoId: done.todoId, text: '这条已经记成待办了。' });
    return this.touched(hit.workspaceId, { ok: true, todoId: done.todoId, text: `记成待办了：「${done.title}」，在「${this.store.tasks.getWorkspace(hit.workspaceId)?.name ?? ''}」的待办里。` });
  }

  /**
   * 「交给助手看看」：只拼字，不开轮次（纸面第 8 节）。line 是对话里你的那一行（宿主写，不带外部标题），
   * prompt 是交给协调助手的那一段（外部文字放在「来自 GitHub 的资料」里）。
   */
  handOver(hitId: string): { workspaceId: string; line: string; prompt: string } | null {
    const hit = this.store.inspection.hit(hitId);
    const ref = hit && refOf(this.store.inspection.source(hit.workspaceId));
    if (!hit || !ref) return null;
    const what = originKind(hit) === 'check' ? HIT_KIND_TEXT[hit.kind] : `${HIT_KIND_TEXT[hit.kind]} #${hit.number}`;
    return { workspaceId: hit.workspaceId, line: `交给助手看看：${what}（${ref.owner}/${ref.repo}）`, prompt: handOverText(hit, ref) };
  }

  // ---- 关注规则 ----

  rules(workspaceId: string): RuleView[] {
    const src = this.store.inspection.source(workspaceId);
    return this.store.inspection.rules(workspaceId).map((r) => ({
      id: r.id,
      kind: r.kind,
      label: r.label,
      text: ruleLine(r.kind, r.label),
      sourceText: `${SOURCE_TEXT[r.source]} · ${localDate(new Date(r.createdAt)).slice(5)}`,
      paused: this.pausedOf(r, src),
    }));
  }

  /**
   * 加一条规则（对话里认出来的、项目页「加一条」的）。GitHub 那几类 = 开同一个勾并记下来源；
   * 巡检没打开时不存、照实回，不替他打开巡检。本地那一类存下时上膛。同一类已经有了不重复建。
   */
  addRule(workspaceId: string, kind: WatchRuleKind, label: string | null, source: WatchRuleSource, messageId: number | null = null): StewardResult {
    const w = this.projectOf(workspaceId);
    if (!w) return { ok: false, text: NO_PROJECT };
    const cleanLabel = kind === 'label' ? externalText(label ?? '') : null;
    if (kind === 'label' && !cleanLabel) return { ok: false, text: '标签是空的。' };
    const src = this.store.inspection.source(workspaceId);
    if (isGithubKind(kind) && !src?.enabled) return { ok: false, text: source === 'page' ? PAGE_INSPECTION_OFF : INSPECTION_OFF_TEXT };
    if (src && needsLogin(kind, src)) return { ok: false, text: LOGIN_MISSING_TEXT };
    const { rule, created } = this.store.transaction(() => {
      if (isGithubKind(kind)) this.deps.inspection.configure(workspaceId, { watch: withSwitch(src!.watch, kind, cleanLabel, true) });
      const added = this.store.inspection.addRule({ workspaceId, kind, label: cleanLabel, source, sourceMessageId: messageId });
      // 本地那一类原来暂停着：接着盯，重新上膛
      if (!added.created && kind === 'local_check' && added.rule.paused) this.store.inspection.updateRule(added.rule.id, { paused: false, armed: true });
      if (added.created) this.store.audit.append('user', 'watch_rule.add', added.rule.id, kind);
      return added;
    });
    const head = created ? '记下了' : '这条关注规则已经有了';
    const what = `${head}：「${w.name}」${ruleText(kind, rule.label)}`;
    if (kind === 'label') return this.touched(workspaceId, { ok: true, text: `${what}的。${LABEL_NOTE}巡检那块的「${RULE_SWITCH.label}」是同一个开关，现在加上了。` });
    const tail = isGithubKind(kind) ? `巡检那块的「${RULE_SWITCH[kind]}」是同一个开关，现在勾着。` : LOCAL_CHECK_NOTE;
    return this.touched(workspaceId, { ok: true, text: `${what}。${tail}` });
  }

  /** 暂停或接着盯。GitHub 那几类 = 关或开对应的勾（接着盯要巡检开着）；本地那一类接着盯时重新上膛。 */
  pauseRule(id: string, paused: boolean): StewardResult {
    const rule = this.store.inspection.rule(id);
    const w = rule && this.projectOf(rule.workspaceId);
    if (!rule || !w) return { ok: false, text: RULE_GONE };
    const what = `「${w.name}」${ruleText(rule.kind, rule.label)}`;
    if (!isGithubKind(rule.kind)) {
      this.store.inspection.updateRule(id, paused ? { paused: true } : { paused: false, armed: true });
      return this.touched(rule.workspaceId, { ok: true, text: paused ? `暂停了：${what}。` : `接着盯：${what}。` });
    }
    const src = this.store.inspection.source(rule.workspaceId);
    if (!paused && !src?.enabled) return { ok: false, text: '这个项目的巡检还没打开。到项目页「巡检」打开以后再接着盯。' };
    if (!paused && src && needsLogin(rule.kind, src)) return { ok: false, text: '巡检那块还没填你的 GitHub 用户名。填上以后再接着盯。' };
    if (src) this.deps.inspection.configure(rule.workspaceId, { watch: withSwitch(src.watch, rule.kind, rule.label, !paused) });
    const box = `巡检那块的「${RULE_SWITCH[rule.kind]}」`;
    return this.touched(rule.workspaceId, { ok: true, text: paused ? `暂停了：${what}。${box}${switchedOff(rule.kind)}。` : `接着盯：${what}。${box}${switchedOn(rule.kind)}。` });
  }

  /** 删掉。GitHub 那几类同时关掉对应的勾。 */
  removeRule(id: string): StewardResult {
    const rule = this.store.inspection.rule(id);
    const w = rule && this.projectOf(rule.workspaceId);
    if (!rule || !w) return { ok: false, text: RULE_GONE };
    const kind = rule.kind;
    const src = this.store.inspection.source(rule.workspaceId);
    this.store.transaction(() => {
      if (isGithubKind(kind) && src) this.deps.inspection.configure(rule.workspaceId, { watch: withSwitch(src.watch, kind, rule.label, false) });
      this.store.inspection.removeRule(id);
      this.store.audit.append('user', 'watch_rule.remove', id, kind);
    });
    const tail = isGithubKind(kind) && src ? `巡检那块的「${RULE_SWITCH[kind]}」${switchedOff(kind)}。` : '';
    return this.touched(rule.workspaceId, { ok: true, text: `删了：「${w.name}」${ruleText(kind, rule.label)}。${tail}` });
  }

  /**
   * 这个项目记下了一次检查结果：本地那一类没暂停的规则，上着膛、没过就叫一次并卸掉，通过了再上膛。
   * 连着失败只叫一次；叫过以后通过了说一次「恢复了」（和 Actions 那一类一样），没叫过的通过不说。只产出清单（投递等接线）。
   */
  localCheckRecorded(workspaceId: string, exitCode: number, run: LocalCheckRun | null = null): WatchCall[] {
    const w = this.projectOf(workspaceId);
    if (!w) return [];
    return this.store.transaction(() => {
      const calls: WatchCall[] = [];
      for (const rule of this.store.inspection.localRules(workspaceId)) {
        if (exitCode === 0) {
          if (rule.armed) continue;
          this.store.inspection.updateRule(rule.id, { armed: true });
          calls.push({ ruleId: rule.id, workspaceId, tier: 'recovered', text: `「${w.name}」本地检查通过了。${LOCAL_RECOVERED_WHY}` });
          continue;
        }
        if (!rule.armed) continue;
        this.store.inspection.updateRule(rule.id, { armed: false });
        calls.push({ ruleId: rule.id, workspaceId, tier: 'call', text: `${this.localFailedWhat(w, exitCode, run)}。${LOCAL_CALL_WHY}` });
      }
      return calls;
    });
  }

  // ---- 投递（监督答复一、二：交给投递的标题正文全部宿主写，外部文字只在桌面卡片、单聊卡片、项目页） ----

  /**
   * 一轮巡检的命中：「叫你」的（Actions 失败、带了要叫你的标签）和「恢复了」的每条单独一件，只打扰一端；
   * 「告诉你」的（新 issue、新 PR、指派给你）一轮合成一件，只打扰桌面。
   */
  hitsFound(workspaceId: string, hits: readonly InspectionHitRecord[]): void {
    const w = this.projectOf(workspaceId);
    const delivery = this.deps.delivery?.();
    if (!w || !delivery || hits.length === 0) return;
    const ref = refOf(this.store.inspection.source(workspaceId));
    const body = `${ref ? `仓库 ${ref.owner}/${ref.repo}。` : ''}${SEE_PAGE}`;
    const tells = hits.filter((h) => tierOf(h) === 'tell');
    for (const hit of hits) {
      const tier = tierOf(hit);
      if (tier === 'tell') continue;
      delivery.watch({ key: hitMatterKey(hit), tier, workspaceId, what: callWhat(hit, w.name), body }, (conversationId) => this.phoneCard(hit, w, ref, conversationId));
    }
    if (tells.length > 0) delivery.watch({ key: `${INSPECT_KEY}round:${workspaceId}:${tells[0]!.roundAt}`, tier: 'tell', workspaceId, what: tellWhat(tells, w.name), body });
  }

  /** 巡检出事（第一次失败、恢复、读不到停了、令牌用不了）：一件一条，只打扰桌面。原因只进桌面通知的正文，不进摘要。 */
  inspectionTrouble(workspaceId: string, kind: TroubleKind, reason: string): void {
    const w = this.projectOf(workspaceId);
    const delivery = this.deps.delivery?.();
    if (!w || !delivery) return;
    const at = this.now().toISOString();
    // 网断了不是哪个项目的事：不点项目名
    if (kind === 'offline') return void delivery.watch({ key: `${INSPECT_KEY}offline:${at}`, tier: 'trouble', workspaceId, what: '连不上 GitHub，巡检先等着', body: `${reason}多半是网络断了，通了自己接着查。` });
    const key = `${INSPECT_KEY}trouble:${workspaceId}:${kind}:${at}`;
    // 标题已经说了「巡检停了」，正文不再重复
    const body = reason.replace(/^巡检停了：/, '') || SEE_PAGE;
    delivery.watch({ key, tier: 'trouble', workspaceId, what: `「${w.name}」${TROUBLE_TEXT[kind]}`, body });
  }

  /** 记下了一条运行结果（run.result_collected）：有检查退出码的交给本地那一类规则，要叫的交给投递。 */
  onEvents(events: readonly PersistentEvent[]): void {
    for (const event of events) {
      if (event.type !== 'run.result_collected') continue;
      const exitCode = this.store.runs.getResult(event.aggregateId)?.checkExitCode;
      const run = exitCode === null || exitCode === undefined ? undefined : this.store.runs.getRun(event.aggregateId);
      const subtask = run && this.store.tasks.getSubtask(run.subtaskId);
      const task = subtask && this.store.tasks.getTask(subtask.taskId);
      const at = this.store.runs.getResult(event.aggregateId)?.collectedAt ?? this.now().toISOString();
      if (task) this.localCheckFinished(task.workspaceId, exitCode!, { taskId: task.id, at });
    }
  }

  /** 本地检查有了结果：规则要叫的每条一件「叫你」（没有外部文字，单聊卡片也只有宿主的话）。 */
  localCheckFinished(workspaceId: string, exitCode: number, run: LocalCheckRun | null = null): void {
    this.deps.changed?.(workspaceId);
    const calls = this.localCheckRecorded(workspaceId, exitCode, run);
    const delivery = this.deps.delivery?.();
    const w = this.projectOf(workspaceId);
    if (!delivery || !w) return;
    const at = this.now().toISOString();
    for (const call of calls) {
      if (call.tier === 'recovered') {
        // 恢复了：走结果类（免打扰时压进摘要的巡检那一行，不打断）
        const what = `「${w.name}」本地检查`;
        const card: Card = { title: `恢复了：${what}`, tone: 'info', lines: [LOCAL_RECOVERED_WHY], buttons: [] };
        delivery.watch({ key: `${INSPECT_KEY}local:${call.ruleId}:${at}`, tier: 'recovered', workspaceId, what, body: LOCAL_RECOVERED_WHY }, () => card);
        continue;
      }
      const what = this.localFailedWhat(w, exitCode, run);
      // 标题已经说了哪个项目、退出码几、哪个任务、几点，正文只留为什么叫他
      const card: Card = { title: `要叫你：${what}`, tone: 'warning', lines: [LOCAL_CALL_WHY], buttons: [] };
      delivery.watch({ key: `${CALL_KEY}rule:${call.ruleId}:${at}`, tier: 'call', workspaceId, what, body: LOCAL_CALL_WHY }, () => card);
    }
  }

  /** 「「R」本地检查没过（退出码 1，任务 #a1b2c3，14:05）」：任务编号是任务页上的那个，时刻是那次检查出结果的本机时间。 */
  private localFailedWhat(w: WorkspaceRecord, exitCode: number, run: LocalCheckRun | null): string {
    const where = run ? `，任务 #${taskRef(run.taskId)}，${shortWhen(run.at, this.now())}` : '';
    return `「${w.name}」本地检查没过（退出码 ${exitCode}${where}）`;
  }

  /**
   * 发到单聊的卡片（只进 outbox，不进对话）：宿主的标题，外部那一行（清过、截到 120 字）标「来自 GitHub」。
   * 按钮只有「知道了」「记成待办」「去 GitHub ›」（不给「交给助手看看」，手机上点了就花一次模型）；恢复了的不给「记成待办」，
   * 网址没过 repoLink 的不给「去 GitHub ›」。每个按钮各自一个目标，点了一个不作废别的。
   */
  private phoneCard(hit: InspectionHitRecord, w: WorkspaceRecord, ref: RepoRef | null, conversationId: string): Card {
    const tier = tierOf(hit);
    const button = (label: string, kind: 'watch_ack' | 'watch_todo' | 'watch_link', style: 'primary' | 'default' = 'default') => ({
      label,
      style,
      token: this.store.channels.createAction({ conversationId, kind, targetId: `${kind}:${hit.id}@${conversationId}`, payload: hit.id, ttlMs: WATCH_ACTION_TTL_MS }).token,
    });
    const link = ref && hit.url ? repoLink(hit.url, ref) : null;
    return {
      title: `${tier === 'recovered' ? '恢复了：' : '要叫你：'}${callWhat(hit, w.name)}`,
      tone: tier === 'recovered' ? 'info' : 'warning',
      lines: [...(ref ? [`仓库 ${ref.owner}/${ref.repo}`] : []), `${hitText(hit)}（来自 GitHub，截到 120 字）`],
      buttons: [
        button('知道了', 'watch_ack', 'primary'),
        ...(tier === 'recovered' ? [] : [button('记成待办', 'watch_todo')]),
        ...(link ? [button('去 GitHub ›', 'watch_link')] : []),
      ],
    };
  }

  /** 单聊卡片上的「去 GitHub ›」：回这条命中的网址（点的时候再核一次是这个仓库的）。 */
  hitLink(hitId: string): string | null {
    const hit = this.store.inspection.hit(hitId);
    const ref = hit && refOf(this.store.inspection.source(hit.workspaceId));
    return hit?.url && ref ? repoLink(hit.url, ref) : null;
  }

  /**
   * 对话里的「替我盯着…」（零模型）：谁说的才算和待办拦截同一套（外部客户端、任务群里的话不认；群里别人的话到不了这里）。
   * 整句对上五句之一、项目名和已有项目完全一样（或省略，用这段对话所在的项目；个人空间里省略不认）才存，回执原样写存下的。
   * 以「替我盯着」开头但没认出来的交给协调助手（project_watch）；接着群的对话里没有那个工具，宿主回一行说明就答完。
   * 另外认 README 一日验收的三句：「不用盯〈项目〉了」（「别盯〈项目〉了」一样）「（刚才）〈项目〉的上线日期记错了，是〈日子〉」「〈项目〉先暂缓」（直说办不成；
   * 名字对上待办的在待办那边先认了）。项目名一字不差且唯一，否则交协调助手。
   */
  intercept(sessionId: string, text: string, source: string | null, by: string, taskId: string | null, messageId: number, said?: Date): Handled {
    if (source !== null || taskId !== null) return NOT_HANDLED;
    const session = this.store.coordinator.getMainSession(sessionId);
    const here = session && this.store.tasks.getWorkspace(session.workspaceId);
    if (!here) return NOT_HANDLED;
    // 对话接着群、这句是在桌面上说的：回执只留在桌面（和待办拦截一样）
    const deskOnly = by === 'desktop' && this.store.channels.conversationOfMainSession(sessionId)?.kind === 'group';
    const other = this.interceptOther(sessionId, text, deskOnly, said);
    if (other) return other;
    const parsed = parseWatchSentence(text);
    if (parsed === 'other') return NOT_HANDLED;
    const target = parsed && this.targetOf(parsed.project, here);
    if (!parsed || !target) {
      // 宿主没认出来的交给协调助手，它有 project_watch。接着群的对话里没有这个工具：点到已有项目名的由宿主直说没存，
      // 免得它只会说「好的」（监督 12-23）；整条不是一句、没点到已有项目名的照旧交给它
      const group = this.store.channels.conversationOfMainSession(sessionId)?.kind === 'group';
      if (!group || !this.namedProject(watchSentenceProject(text) ?? undefined)) return NOT_HANDLED;
      this.reply(sessionId, withLate(WATCH_NOT_SAVED, said, this.now()), deskOnly);
      return { handled: true, note: '宿主回了关注规则没存' };
    }
    const from: WatchRuleSource = by === 'feishu' || by === 'telegram' ? by : 'desk';
    const result = this.addRule(target.id, parsed.kind, parsed.label, from, messageId);
    this.reply(sessionId, withLate(result.text, said, this.now()), deskOnly);
    return { handled: true, note: result.ok ? '宿主记下了关注规则' : '宿主回了关注规则没存的原因' };
  }

  /**
   * project_watch（协调助手的工具）：建、撤只认你本人那一轮（ownWords 是那句话，不是本人那一轮为空），办成了宿主在对话里发回执；
   * 没办成的返回 applied: false，带要问你的 ask 或原因 reason。项目名一字不差且唯一才算，相近的不替你挑。
   * hereOnly：不是你本人的话、也不是任务事件开的那一轮，只碰得到这个对话所在的项目；点了别的名字一律按同一句拒，不说有没有这个项目。
   */
  toolWatch({ action, project, kind, label }: WatchToolArgs, { sessionId, workspaceId, ownWords, hereOnly }: { sessionId: string; workspaceId: string; ownWords: MessageRecord | undefined; hereOnly: boolean }): WatchToolResult {
    const here = this.projectOf(workspaceId);
    if (hereOnly && (!here || (project !== undefined && project !== here.name))) {
      throw new CodedError('unauthorized', `这一轮不是用户本人说的，${here ? '只能看这个对话所在的项目，也不说别的项目的情况' : '不说他盯着哪些项目'}；要看或要改，请他自己在对话里说`);
    }
    const target = hereOnly || project === undefined ? here : this.namedProject(project);
    if (action === 'list') {
      if (project !== undefined && !target) return { applied: false, reason: this.unknownProject(project) };
      const of = project === undefined && !here ? this.projects() : [target!];
      return { applied: true, rules: of.flatMap((w) => this.rules(w.id).map((r) => ({ project: w.name, rule: r.text, paused: r.paused }))) };
    }
    const failed = action === 'add' ? '没盯上' : '没撤掉';
    if (!target) return { applied: false, reason: `${failed}：${project === undefined ? `没说是哪个项目。${this.projectNames()}` : this.unknownProject(project)}` };
    if (action === 'add') {
      if (!kind) throw new CodedError('bad_request', 'add 要写 kind');
      if ((kind === 'label') !== (label !== undefined)) throw new CodedError('bad_request', 'kind 是 label 时才写 label，也必须写');
      if (!ownWords) return { applied: false, ask: `要盯着「${target.name}」，${ruleText(kind, label ?? null)}吗？`, note: ASK_OWNER };
      const from: WatchRuleSource = ownWords.channel === 'feishu' || ownWords.channel === 'telegram' ? ownWords.channel : 'desk';
      const result = this.addRule(target.id, kind, label ?? null, from, ownWords.id);
      if (!result.ok) return { applied: false, reason: `没盯上：${result.text}` };
      return this.told(sessionId, result.text);
    }
    if (label !== undefined && kind !== 'label') throw new CodedError('bad_request', 'kind 是 label 时才写 label');
    const wanted = label === undefined ? undefined : externalText(label);
    const rules = this.store.inspection.rules(target.id).filter((r) => (!kind || r.kind === kind) && (wanted === undefined || r.label === wanted));
    const what = kind ? `「${ruleText(kind, label ?? null)}」这条` : '';
    if (!rules.length) return { applied: false, reason: `「${target.name}」现在没有${what || '任何'}关注规则，什么都没改。` };
    if (!ownWords) return { applied: false, ask: `要不盯「${target.name}」了吗？会撤掉：${rules.map((r) => ruleText(r.kind, r.label)).join('；')}。`, note: ASK_OWNER };
    return this.told(sessionId, this.unwatchAll(target, rules));
  }

  /** 办成了：宿主在对话里发回执，返回同一句。 */
  private told(sessionId: string, receipt: string): WatchToolResult {
    this.reply(sessionId, receipt, false);
    return { applied: true, receipt, note: 'PalDock 已经发了回执，不用再说一遍' };
  }

  /** 项目名对不上：列出现有的名字，让助手问你，不替你挑。 */
  private unknownProject(name: string): string {
    const same = this.projects().filter((w) => w.name === name).length;
    if (same > 1) return `有 ${same} 个叫「${name}」的项目，分不清是哪一个。先给其中一个改名。`;
    return `没有叫「${name}」的项目。${this.projectNames()}有相近的也要先问他是不是那一个，不要自己挑。`;
  }

  private projectNames(): string {
    const names = this.projects().map((w) => `「${w.name}」`);
    return names.length ? `现有项目：${names.join('、')}。` : '现在还没有项目。';
  }

  /** 「不用盯〈项目〉了」「〈项目〉的上线日期记错了，是〈日子〉」；不是这两句、项目对不上返回 null。 */
  private interceptOther(sessionId: string, text: string, deskOnly: boolean, sent?: Date): Handled | null {
    const now = this.now();
    const unwatch = parseUnwatch(text);
    const fix = unwatch ? null : parseMilestoneFix(text, sent ?? now);
    const pause = unwatch || fix ? null : parseProjectPause(text);
    const target = this.namedProject((unwatch ?? fix ?? pause)?.project);
    if (!target) return null;
    // 过后才收到的「是明天」：按他发的那天算，已经过去的不改（写明年月日的，过去的也照他说的记）
    if (sent && fix?.on && fix.on < localDate(now) && parseMilestoneFix(text, now)?.on !== fix.on) {
      this.reply(sessionId, passedText(text, sent, dayText(fix.on, now), now), deskOnly);
      return { handled: true, note: '宿主没改里程碑：说的日子已经过了' };
    }
    const answer = unwatch ? this.unwatchAll(target) : fix ? this.fixMilestone(target, fix.on, fix.said, fix.passed) : pauseText(target.name);
    this.reply(sessionId, withLate(answer, sent, now), deskOnly);
    return { handled: true, note: unwatch ? '宿主撤了关注规则' : fix ? '宿主回了改里程碑日子的结果' : '宿主说了项目没有暂缓这个状态' };
  }

  /** 名字一字不差、只有一个的项目。 */
  private namedProject(name: string | undefined): WorkspaceRecord | null {
    if (name === undefined) return null;
    const same = this.projects().filter((w) => w.name === name);
    return same.length === 1 ? same[0]! : null;
  }

  /** 撤掉这个项目的全部关注规则（GitHub 那几类同时取消对应的勾），回执列出撤了哪几条、怎么恢复。 */
  private unwatchAll(w: WorkspaceRecord, rules = this.store.inspection.rules(w.id)): string {
    if (!rules.length) return `「${w.name}」现在没有关注规则，什么都没改。`;
    const src = this.store.inspection.source(w.id);
    const lines = rules.map((r) => `${ruleText(r.kind, r.label)}${isGithubKind(r.kind) && src ? `（巡检那块的「${RULE_SWITCH[r.kind]}」${switchedOff(r.kind)}）` : ''}`);
    for (const r of rules) this.removeRule(r.id);
    return `不盯「${w.name}」了，撤掉 ${rules.length} 条：${lines.join('；')}。要恢复就再说一遍「替我盯着${w.name}，…」，或者到项目页「关注规则」加。`;
  }

  /** 改下一个里程碑的日子（名字不变）；日子认不准、没有里程碑：照实说没改。 */
  private fixMilestone(w: WorkspaceRecord, on: LocalDate | null, said: string, passed?: LocalDate): string {
    const status = this.store.inspection.status(w.id);
    if (!status?.milestoneTitle || !status.milestoneOn) return `「${w.name}」还没有里程碑，什么都没改。到项目页加一个里程碑以后再说。`;
    if (passed) {
      const [y, m, d] = passed.split('-').map(Number) as [number, number, number];
      return `${m} 月 ${d} 日已经过去了，是今年的还是明年的？「${w.name}」的里程碑没改，带上年份再说一遍（例如「${y + 1} 年 ${m} 月 ${d} 日」）。`;
    }
    if (on === null) return `「${said}」我认不准是哪一天，「${w.name}」的里程碑没改。说成「12 月 28 日」「下周一」这样的日子。`;
    const now = this.now();
    if (on === status.milestoneOn) return `「${w.name}」的里程碑「${status.milestoneTitle}」本来就是 ${dayText(on, now)}，没改。`;
    const result = this.setMilestone(w.id, status.milestoneTitle, on);
    return result.ok ? `改好了：「${w.name}」的里程碑「${status.milestoneTitle}」从 ${dayText(status.milestoneOn, now)} 改到 ${dayText(on, now)}。` : `${result.text}里程碑没改。`;
  }

  // ---- 里面的 ----

  private projects(): WorkspaceRecord[] {
    return this.store.tasks.listWorkspaces().filter((w) => w.kind !== 'personal');
  }

  private projectOf(workspaceId: string): WorkspaceRecord | null {
    const w = this.store.tasks.getWorkspace(workspaceId);
    return w && w.kind !== 'personal' ? w : null;
  }

  /** 说的项目名：和已有项目的名字完全一样（同名的不止一个不认）；省略时用对话所在的项目，个人空间里省略不认。 */
  private targetOf(name: string | null, here: WorkspaceRecord): WorkspaceRecord | null {
    if (name === null) return here.kind === 'personal' ? null : here;
    const same = this.projects().filter((w) => w.name === name);
    return same.length === 1 ? same[0]! : null;
  }

  private reply(sessionId: string, text: string, deskOnly: boolean): void {
    const change = deskOnly ? this.store.messages.append(sessionId, 'system', text, null, null, null, 'paldock') : this.store.messages.append(sessionId, 'system', text, null, null, HOST_SOURCE);
    this.deps.publish(change.events);
  }

  /** 项目目录有没有没合完的（给巡检服务算健康用）：和提交记录一样在内存里留 30 秒、占同一组 git 位子。 */
  repoState(rootPath: string, board?: string): Promise<RepoState> {
    return this.look(this.repoCache, rootPath, () => (this.deps.repoState ?? repoStateOf)(rootPath), { readable: false, conflicts: [], inProgress: null }, board);
  }

  private commits(rootPath: string, board?: string): Promise<CommitLine[] | null> {
    return this.look(this.commitCache, rootPath, () => (this.deps.commits ?? gitCommits)(rootPath), null, board);
  }

  /**
   * 30 秒内读过的不再读。board（看板在看的项目）：有上次读完的就先给它，不等；读完不一样再叫这个项目重画。
   * 读不出来的算 failed。
   */
  private look<T>(cache: Map<string, GitLook<T>>, rootPath: string, read: () => Promise<T>, failed: T, board: string | undefined): Promise<T> {
    const at = this.now().getTime();
    let look = cache.get(rootPath);
    if (!look || at - look.at >= COMMIT_CACHE_MS) {
      const last = look?.last;
      const inSlot = () => this.gitSlot(read).catch(() => failed);
      // Windows 上起进程那一下整个服务都停着：看板不等它的话，先让这次的回答发出去
      const value = board !== undefined && last ? new Promise<void>((resolve) => setImmediate(resolve)).then(inSlot) : inSlot();
      const started: GitLook<T> = { at, value, last, boards: new Set() };
      void value.then((fresh) => {
        started.last = { value: fresh };
        if (last && JSON.stringify(last.value) !== JSON.stringify(fresh)) for (const id of started.boards) this.deps.changed?.(id);
        started.boards.clear();
      });
      cache.set(rootPath, started);
      look = started;
    }
    if (board === undefined || !look.last) return look.value;
    look.boards.add(board);
    return Promise.resolve(look.last.value);
  }

  /** 同时最多 GIT_PARALLEL 个；跑完的那个把位子直接交给排着的下一个。 */
  private async gitSlot<T>(job: () => Promise<T>): Promise<T> {
    if (this.gitRunning < GIT_PARALLEL) this.gitRunning++;
    else await new Promise<void>((resolve) => this.gitWaiting.push(resolve));
    try {
      return await job();
    } finally {
      const next = this.gitWaiting.shift();
      if (next) next();
      else this.gitRunning--;
    }
  }

  private async head(w: WorkspaceRecord, onBoard = false): Promise<StewardHead> {
    const now = this.now();
    const status = this.store.inspection.status(w.id);
    const stage = status?.stage ?? 'iterating';
    const view = await this.deps.inspection.health(w.id, onBoard);
    const title = status?.milestoneTitle ?? null;
    const on = status?.milestoneOn ?? null;
    return {
      workspaceId: w.id,
      name: w.name,
      stage,
      stageText: stageText(stage, false),
      stageNote: stage === 'released' ? '没有发布证据' : null,
      health: view.health,
      healthText: HEALTH_TEXT[view.health],
      basis: view.basis ? { kind: view.basis.kind, at: view.basis.at, atText: shortWhen(view.basis.at, now), text: this.basisText(view.basis), ref: view.basis.ref } : null,
      recovered: view.recovered,
      milestone: title && on ? { title, on, text: milestoneText(title, on, now), daysPast: daysPast(on, now) } : null,
    };
  }

  private basisText(e: Evidence): string {
    if (e.kind === 'commit') return `提交 ${e.text}`;
    if (e.kind === 'stage') return `你把阶段改成「${STAGE_TEXT[e.text as ProjectStageValue] ?? e.text}」`;
    if (e.kind === 'check') return `Actions：${e.text}`;
    return e.text;
  }

  /** 等跟进：等你确认、等别人的待办（只有「去待办 ›」），指派给你、没点知道了、还开着的命中；按起的时刻排。 */
  private waiting(workspaceId: string): WaitingItem[] {
    const now = this.now();
    const todos: WaitingItem[] = this.store.todos
      .openOf(workspaceId)
      .filter((t) => t.status === 'waiting_confirm' || t.status === 'waiting_others')
      .map((t) => {
        const origin = this.store.inspection.todoOrigin(t.id);
        return {
          kind: t.status === 'waiting_confirm' ? 'todo_confirm' : 'todo_others',
          todoId: t.id,
          label: t.status === 'waiting_confirm' ? '等你确认' : '等别人',
          since: t.updatedAt,
          sinceText: shortWhen(t.updatedAt, now),
          text: origin?.title ?? t.title,
          waitingOn: t.waitingOn,
          fromGithub: origin !== null,
        };
      });
    const src = this.store.inspection.source(workspaceId);
    // 巡检现在没在查（关着、读不到已停、令牌读不到或不能用、上次没查成）：条目照列，带上记号（监督审 5c84ae5 U5）
    const notChecking = !src?.enabled || src.lastResult === 'token_missing' || src.lastResult === 'unauthorized' || src.lastResult === 'failed';
    const hits: WaitingItem[] = this.store.inspection.waitingHits(workspaceId).map((h) => ({
      kind: 'assigned',
      hitId: h.id,
      label: '指派给你（来自 GitHub）',
      since: h.createdAt,
      sinceText: shortWhen(h.createdAt, now),
      text: `${kindWord(h)} #${h.number} ${h.title}`,
      url: h.url,
      fromGithub: true,
      notChecking,
    }));
    return [...todos, ...hits].sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
  }

  /** 看板巡检那一列，也是项目页「巡检」块的状态行（纸面第 9 节：恢复那次算一条，写「恢复」，24 小时后回「〈时刻〉 无新」）。 */
  inspectColumn(workspaceId: string): InspectColumn {
    const now = this.now();
    const src = this.store.inspection.source(workspaceId);
    if (!src) return { state: 'none', text: '没接' };
    if (!src.enabled) return src.lastResult === 'not_found' ? { state: 'stopped', text: '读不到，已停' } : { state: 'off', text: '关着' };
    if (src.lastResult === 'token_missing') return { state: 'token_missing', text: '令牌读不到' };
    if (src.lastResult === 'unauthorized') return { state: 'unauthorized', text: '令牌不能用' };
    if (src.limitedUntil && Date.parse(src.limitedUntil) > now.getTime()) return { state: 'limited', text: `限了次数，${shortWhen(src.limitedUntil, now)} 恢复` };
    if (src.lastResult === 'failed') return { state: 'failed', text: '上次没查成' };
    if (!src.lastCheckedAt) return { state: 'pending', text: '第一次查排在后面' };
    const at = shortWhen(src.lastCheckedAt, now);
    // 查成了、但有一部分没看全（Actions 没读到、更新太多）
    const part = src.lastResult === 'ok' && src.lastReason ? `（${src.lastReason}）` : '';
    const recent = this.store.inspection.hitsSince(workspaceId, new Date(now.getTime() - DAY_MS).toISOString(), SOURCE_LIMIT);
    const round = recent.filter((h) => h.roundAt === src.lastCheckedAt && h.kind !== 'check_recovered');
    if (round.length > 0) return { state: 'hits', text: `${at} ${round.length} 条${part}` };
    // 「恢复」只在盯着的检查线现在都不红、那次恢复之后没再失败时写（监督审 5c84ae5 U3）；recent 是新的在前
    const recovered = recent.findIndex((h) => h.kind === 'check_recovered');
    const watched = new Set(src.defaultBranch ? [src.defaultBranch, ...src.branches] : []);
    const red = this.store.inspection.lines(workspaceId).some((l) => l.state === 'red' && watched.has(l.branch));
    if (recovered >= 0 && !red && !recent.slice(0, recovered).some((h) => h.kind === 'check_failed')) return { state: 'recovered', text: `${shortWhen(recent[recovered]!.roundAt, now)} 恢复${part}` };
    return { state: 'quiet', text: `${at} 无新${part}` };
  }

  /** GitHub 那几类的暂停看勾（巡检关着也算暂停）；本地那一类看规则自己的。 */
  private pausedOf(rule: WatchRuleRecord, src: InspectionSourceRecord | null): boolean {
    if (!isGithubKind(rule.kind)) return rule.paused;
    return !src?.enabled || needsLogin(rule.kind, src) || !switchIsOn(src.watch, rule.kind, rule.label);
  }

  /** 带日期的近况：命中、做成和没做成的任务、本地检查、按天合起来的提交、他改的阶段和里程碑；只列最近 30 天。 */
  private async recent(w: WorkspaceRecord, before: string | null, limit: number): Promise<RecentPage> {
    const now = this.now();
    const since = new Date(now.getTime() - RECENT_DAYS * DAY_MS).toISOString();
    const item = (at: string, key: string, text: string, source: RecentItem['source'], ref: string | null, hit?: RecentItem['hit']): RecentItem => ({
      at,
      key: `${source}:${key}`,
      atText: shortWhen(at, now),
      text,
      source,
      sourceText: RECENT_SOURCE_TEXT[source],
      ref,
      ...(hit ? { hit } : {}),
    });
    const actions = (h: InspectionHitRecord) => (h.kind === 'check_recovered' ? undefined : { url: h.url, acknowledged: h.acknowledgedAt !== null, todo: false });
    const all: RecentItem[] = [
      // 同一轮的几条按条目编号从大到小排（键里编号补齐在前；运行失败、恢复那几类没有编号，排在同一轮有编号的后面）（监督答复第六节）
      ...this.store.inspection.hitsSince(w.id, since, SOURCE_LIMIT).map((h) => item(h.createdAt, `${String(h.number ?? 0).padStart(12, '0')}:${h.id}`, hitText(h), 'github', h.id, actions(h))),
      ...this.store.inspection
        .endedTasksSince(w.id, since, SOURCE_LIMIT)
        .map((t) => item(t.at, t.taskId, `任务「${externalText(t.title)}」${t.status === 'succeeded' ? '完成' : '没做成'}`, 'task', t.taskId)),
      ...this.store.inspection.checksSince(w.id, since, SOURCE_LIMIT).map((c) => item(c.at, c.runId, localCheckText(c.exitCode), 'local_check', c.runId)),
      ...commitDays(((await this.commits(w.rootPath)) ?? []).filter((c) => c.at >= since)).map((d) => item(d.at, d.day, d.text, 'git', d.sha)),
      ...this.store.audit
        .ofTarget('user', ['project.stage', 'project.milestone'], w.id, since, SOURCE_LIMIT)
        .map((a) => item(a.at, String(a.id).padStart(12, '0'), this.changeText(a.action, a.result), 'you', null)),
    ];
    // 先按时刻、同一时刻再按键排（新的在前）；翻页记号是最后一条的「时刻 + 键」，同一时刻的几条也分得开（监督审 5c84ae5 U4）
    const order = (a: Pick<RecentItem, 'at' | 'key'>, b: Pick<RecentItem, 'at' | 'key'>) => Date.parse(b.at) - Date.parse(a.at) || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0);
    const cursor = before === null ? null : cursorOf(before);
    const older = all.sort(order).filter((i) => cursor === null || order(cursor, i) < 0);
    // 记成过待办的（todo_origins 里有）：那一行写「已记成待办」、不再给按钮（审 6dc39c6 U2）；只查这一页的
    const items = older.slice(0, limit).map((i) => (i.hit && i.ref && this.store.inspection.originOfHit(i.ref) ? { ...i, hit: { ...i.hit, todo: true } } : i));
    const last = items.at(-1);
    const more = older.length > limit;
    return { items, more, next: more && last ? `${last.at}|${last.key}` : null, note: RECENT_NOTE };
  }

  private changeText(action: string, result: string): string {
    if (action === 'project.stage') return `你把阶段改成「${STAGE_TEXT[result as ProjectStageValue] ?? result}」`;
    if (!result) return '你清掉了下一个里程碑';
    return `你把下一个里程碑改成「${result.slice(5, 10)} ${result.slice(11)}」`;
  }
}
