import type { InspectionHitRecord, InspectionLineRecord, InspectionSourcePatch, InspectionSourceRecord, InspectionWatch, NewInspectionHit, SeenRecord, StorePort } from '@paldock/contracts';
import {
  externalText,
  healthOf,
  headShaOf,
  ISSUE_PAGES,
  issueHits,
  latestCounted,
  lineStep,
  localCheckText,
  localMinute,
  MAX_BRANCHES,
  MIN_INTERVAL_MINUTES,
  NO_ORIGIN,
  NOT_GITHUB,
  parseGithubRemote,
  RECOVERED_BASIS_MS,
  REPO_UNREADABLE_TEXT,
  repoTrouble,
  repoLink,
  requestsPerRound,
  UNAUTH_HOURLY_BUDGET,
  unauthInterval,
  type Evidence,
  type HealthView,
  type IssueHit,
  type RepoRef,
  type RepoState,
  type RunSnap,
} from '@paldock/domain';
import { git } from './git.js';
import { repoStateOf } from './repo-state.js';
import type { GithubReader, Permit, ReadFail, ReadResult } from './github-reader.js';
import { waitAtMost } from './util.js';

/**
 * P5 第三片项目管家：定时巡检（宿主这一侧，不叫模型；规则见 domain/inspection.ts，监督审 X1–X14）。
 * - 默认关，按项目他自己打开（X1）；地址只认 github.com（X2）；关着的项目一次请求都不发。
 * - 打开时取一次默认分支（X5），紧接着查一次当底子，不出命中（X8）。
 * - 到点才查：不带令牌的项目共用每小时 40 次，间隔随项目数拉长（X6）；每个请求发之前要许可、当场记数，
 *   所有查询（定时、打开、查一次）排一队一次跑一个（Y3）；限了次数停到恢复时刻，不算故障、不通知。
 * - 打底时刻和 since 用 GitHub 响应的 Date 头（Y4）。
 * - 电脑睡醒、PalDock 重开以后只查一次，不补错过的（X7：到没到点只看上次查的时刻）。
 * - 命中只记下并交给 onHits（一次一批，X9）；不建任务、不建待办（X10）。卡片、飞书和界面等他看过图再接。
 * - 查失败第一次和恢复各说一次；读不到停了、令牌读不到或不能用也各说一次（onTrouble）。
 */
export type TroubleKind = 'failing' | 'recovered' | 'stopped' | 'token' | 'offline';

export interface InspectionDeps {
  store: StorePort;
  reader: Pick<GithubReader, 'repo' | 'issues' | 'runs'>;
  /** 项目目录 origin 的地址；读不到为 null。缺省跑 `git remote get-url origin`。 */
  remoteOf?(rootPath: string): Promise<string | null>;
  /** 凭据库里那一项的令牌；没有为 null。 */
  token(credential: string): Promise<string | null>;
  /** 项目目录最新一次提交（健康的证据）；读不到为 null。缺省跑 `git log -1`。board：看板在看的项目，可以先给上次读到的（见 StewardService.look）。 */
  lastCommit?(rootPath: string, board?: string): Promise<{ sha: string; at: string } | null>;
  /** 项目目录有没有没合完的（健康的证据，只读）。缺省见 repo-state.ts。 */
  repoState?(rootPath: string, board?: string): Promise<RepoState>;
  /** 一次巡检的命中（底子那次不叫）。 */
  onHits?(workspaceId: string, hits: InspectionHitRecord[]): void;
  /**
   * 要说一次的事：failing 查失败（连着失败不再说）、recovered 之后第一次查成、stopped 读不到巡检停了、
   * token 令牌读不到或不能用（停到他换令牌）；offline 连不上 GitHub（一次断网只说一次，不管有几个项目，通了也不另说）。
   */
  onTrouble?(workspaceId: string, what: TroubleKind, reason: string): void;
  /** 这个项目的巡检状态、设置或命中变了（页面据此重画；只带项目号）。 */
  changed?(workspaceId: string): void;
  log(message: string): void;
  now?: () => Date;
  /** 看有没有到点的间隔（缺省 60 秒）。 */
  tickMs?: number;
}

/** 下一次 issue 的 since 往前多留一点，接缝处的条目靠见过的编号去重。 */
const SINCE_OVERLAP_MS = 60_000;
const HOUR_MS = 3_600_000;
const STOP_MS = 10_000;
/** 连不上多久才说一句。 */
const OFFLINE_SAY_MS = 10 * 60_000;
const BRANCH = /^[A-Za-z0-9._/-]{1,100}$/;

const NOT_FOUND_TEXT = '读不到：仓库是私有的，或者地址不对。要接私有仓库，就在 GitHub 上建一个只读令牌，只给这个仓库（Issues 只读、Pull requests 只读、Actions 只读）。';
const STOPPED_TEXT = '巡检停了：读不到，仓库可能改成私有的了，或者地址不对。';
const TOKEN_MISSING_TEXT = '令牌读不到：系统凭据库里没有这一项了。换一个令牌，或者删掉令牌改成不带令牌查。这次没有查。';
const UNAUTHORIZED_TEXT = '令牌不能用（GitHub 回了 401）。巡检先停着，换一个令牌以后再查。';
const FIRST_DONE = '第一次查过了，以后有新的才告诉你。';
const CONFIGURE_REBASE_TEXT = '改好了。下一次查时，以前就有的条目被指派给你不单独报，新来的照常告诉你。';
const BUDGET_TEXT = `这一小时不带令牌的 ${UNAUTH_HOURLY_BUDGET} 次快用完了，过一会儿再查。`;
const BUDGET_REASON = `这一小时不带令牌的 ${UNAUTH_HOURLY_BUDGET} 次快用完了`;
const BRANCH_TEXT = '这一版分支名只认英文字母、数字和 . _ / -。';
/** 打开没成（没存、没开）：要他自己再点（Z4）。 */
const notEnabled = (reason: string) => `巡检没打开：${reason.replace(/。$/, '')}。过一会儿再点一次。`;
const FIRST_DEFERRED = '巡检打开了。这一小时的次数快用完了，第一次查排在后面，查完才开始报新的。';
/** 这一次当场没查成（Z4：不说「上次」）。 */
const thisTime = (reason: string) => `这次没查成：${reason.replace(/。$/, '')}。`;
/** 三类 issue 开关有没有一个开着。 */
const watchesIssues = (w: InspectionWatch) => w.issues || w.prs || w.assigned;

const limitedText = (until: string) => `GitHub 限了次数，${localMinute(new Date(until)).slice(11)} 恢复。`;
const lineKey = (branch: string, workflowId: number) => `check:${branch}:${workflowId}`;
const before = (a: string | null, at: Date) => a !== null && at.getTime() < Date.parse(a);
/** 上次查的时刻在将来：他把电脑的钟往回拨了。那次记的时刻（上次查、限到几点）都不作数。 */
const setBack = (s: InspectionSourceRecord, now: Date) => before(s.lastCheckedAt, now);
const limitedNow = (s: InspectionSourceRecord, now: Date) => before(s.limitedUntil, now) && !setBack(s, now);

/** 巡检成了、但有一部分没看全时的短句（存进 lastReason，看板和项目页的状态行带上）。 */
const ACTIONS_UNREAD = 'Actions 没读到';
const ISSUES_CUT = `更新超过 ${ISSUE_PAGES * 100} 条，没看全`;

/** note：这一轮有一部分没看全，说给他听的整句（没有为空串）。 */
type Round = { ok: true; note: string; hits: InspectionHitRecord[]; counts: { issues: number; prs: number; failed: number } } | { ok: false; text: string };
/** 这种没读到要算一次故障（限次数、次数用完不算；令牌另说）。 */
const isTrouble = (r: ReadFail) => (r.kind === 'failed' && !r.offline) || r.kind === 'not_found';
type Auth = { token: string | null } | { missing: true };

async function originOf(rootPath: string): Promise<string | null> {
  try {
    return (await git(rootPath, ['remote', 'get-url', 'origin'], 10_000)).trim() || null;
  } catch {
    return null;
  }
}

async function headOf(rootPath: string): Promise<{ sha: string; at: string } | null> {
  try {
    const [sha, at] = (await git(rootPath, ['log', '-1', '--format=%H%x09%cI'], 10_000)).trim().split('\t');
    return sha && at ? { sha, at: new Date(at).toISOString() } : null;
  } catch {
    return null;
  }
}

/** 一条 issue 命中进库的样子：外部文字清过、链接核过。 */
function issueRecord(hit: IssueHit, ref: RepoRef): NewInspectionHit {
  const { item } = hit;
  return {
    kind: hit.kind,
    stableKey: `${item.isPr ? 'pr' : 'issue'}:${item.number}`,
    number: item.number,
    title: externalText(item.title),
    labels: item.labels.map(externalText),
    branch: null,
    workflow: null,
    url: repoLink(item.url, ref),
    urgent: hit.urgent,
    assignedToMe: hit.assignedToMe,
    headSha: null,
  };
}

function checkRecord(run: RunSnap, say: 'failed' | 'recovered', ref: RepoRef): NewInspectionHit {
  return {
    kind: say === 'failed' ? 'check_failed' : 'check_recovered',
    stableKey: lineKey(run.branch, run.workflowId),
    number: run.id,
    title: say === 'failed' ? 'Actions 运行失败' : 'Actions 运行恢复了',
    labels: [],
    branch: externalText(run.branch),
    workflow: externalText(run.workflowName),
    url: repoLink(run.url, ref),
    urgent: false,
    assignedToMe: false,
    headSha: headShaOf(run.headSha),
  };
}

export class InspectionService {
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | undefined;
  /** 所有查询排的那一队：一次只跑一个（Y3）。 */
  private queue: Promise<unknown> = Promise.resolve();
  private ticking = false;
  /**
   * 每个项目上次看到的没合完（since 头一次看到的时刻，cleared 头一次看到它没了的时刻）：只为算「恢复了」那一条，
   * 存在内存里，重开 PalDock 就忘了（冲突还在的照样是阻塞，只是起始时刻从重开后算）。
   */
  private repoTroubles = new Map<string, { since: string; doneText: string; cleared: string | null }>();
  private stopping = false;
  /** 连不上 GitHub：从什么时候起，说过没有。连上一次就清掉；重启后重新算。 */
  private offline: { since: number; said: boolean } | undefined;

  constructor(private readonly deps: InspectionDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private get store() {
    return this.deps.store;
  }

  /** 先看一次到没到点（重开以后只查一次），之后按间隔看。 */
  start(): void {
    this.stopping = false;
    this.store.inspection.pruneRequests(new Date(this.now().getTime() - 24 * HOUR_MS).toISOString());
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? 60_000);
    this.timer.unref?.();
  }

  /** 不再开始新的，手上的不等。 */
  stopTimers(): void {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 不再开始新的；等正在跑的这一轮（最多 10 秒），之后才能关库（Y5）。 */
  async stop(ms = STOP_MS): Promise<void> {
    this.stopTimers();
    await waitAtMost(this.queue, ms);
  }

  /** 打开巡检：认地址（认不出不发请求）→ 取一次默认分支 → 查一次当底子。 */
  enable(workspaceId: string, options: { login?: string | null } = {}): Promise<{ ok: boolean; text: string }> {
    return this.serial(async () => {
      const r = await this.enableNow(workspaceId, options);
      this.deps.changed?.(workspaceId);
      return r;
    });
  }

  /** 关掉巡检：不再发请求；见过的、命中记录留着。 */
  disable(workspaceId: string): void {
    const src = this.store.inspection.source(workspaceId);
    if (src) this.store.inspection.saveSource(workspaceId, src, { enabled: false });
    this.deps.changed?.(workspaceId);
  }

  /**
   * 改看什么：额外的分支（合起来最多三个）、几类、标签、有命中怎么办、用户名、凭据名。
   * 用户名或「指派给我」变了，下一次 issue 当底子（Y12）；换了凭据，「令牌不能用 / 读不到」的停着就解开。
   */
  configure(workspaceId: string, patch: { branches?: string[]; watch?: InspectionWatch; onHit?: 'notify' | 'task'; login?: string | null; credential?: string | null }): { ok: boolean; text: string } {
    const src = this.store.inspection.source(workspaceId);
    if (!src) return { ok: false, text: '这个项目还没接巡检。' };
    const next: InspectionSourcePatch = {};
    if (patch.branches) {
      const branches = [...new Set(patch.branches)].filter((b) => b !== src.defaultBranch);
      if (branches.length > MAX_BRANCHES - 1) return { ok: false, text: `连默认分支最多盯 ${MAX_BRANCHES} 个分支。` };
      if (!branches.every((b) => BRANCH.test(b) && !b.includes('..'))) return { ok: false, text: BRANCH_TEXT };
      next.branches = branches;
      next.baselinedBranches = src.baselinedBranches.filter((b) => b === src.defaultBranch || branches.includes(b));
    }
    if (patch.watch) next.watch = { ...patch.watch, urgentLabels: [...new Set(patch.watch.urgentLabels.map(externalText).filter(Boolean))] };
    if (patch.onHit) next.onHit = patch.onHit;
    if (patch.login !== undefined) next.login = patch.login ? externalText(patch.login) : null;
    // 用户名、「指派给我」变了，或三类 issue 原来都关着、现在开了一类：下一次 issue 当底子（Y12、N3）
    const issuesTurnedOn = next.watch !== undefined && !watchesIssues(src.watch) && watchesIssues(next.watch);
    if ((next.login !== undefined && next.login !== src.login) || (next.watch && next.watch.assigned !== src.watch.assigned) || issuesTurnedOn) next.baselineAt = null;
    // 三类 issue 原来都关着：这段时间里来的他没在看，打开以后整个当底子，不按上次查的时刻补报（审 cc2f131 小 1 改了门槛以后）
    if (issuesTurnedOn) Object.assign(next, { issuesSince: null, issuesEtag: null });
    // 带了凭据这一项（同一个名字也算，他可能往同一个名字里写了新令牌）就解开「令牌不能用 / 读不到」（Z3）
    if (patch.credential !== undefined) {
      next.credential = patch.credential;
      if (src.lastResult === 'unauthorized' || src.lastResult === 'token_missing') Object.assign(next, { lastResult: null, lastReason: null, lastCheckedAt: null });
    }
    this.store.inspection.saveSource(workspaceId, src, next);
    // 重新打底那一轮唯一不报的：以前就有的条目这次被指派给他（审 6dc39c6 H2），回执说出来
    this.deps.changed?.(workspaceId);
    const assignedRebase = next.baselineAt === null && !issuesTurnedOn && src.issuesSince !== null && (next.watch?.assigned ?? src.watch.assigned) && (next.login !== undefined ? next.login : src.login) !== null;
    return { ok: true, text: assignedRebase ? CONFIGURE_REBASE_TEXT : '改好了。' };
  }

  /** 「查一次」：马上查（算进每小时的次数），回执写各类几条。 */
  checkNow(workspaceId: string): Promise<string> {
    return this.serial(async () => {
      const src = this.store.inspection.source(workspaceId);
      if (!src?.enabled) return '这个项目还没打开巡检。';
      if (limitedNow(src, this.now())) return limitedText(src.limitedUntil!);
      const r = await this.check(src, true);
      if (!r.ok) return r.text;
      if (src.baselineAt === null && src.issuesSince === null) return FIRST_DONE + r.note;
      return `查了：新 issue ${r.counts.issues}、新 PR ${r.counts.prs}、Actions 失败 ${r.counts.failed}。${r.note}`;
    });
  }

  /** 到点的项目各查一次，上次查得早的先查（Y15）；没到点、限着次数的跳过。上一轮没跑完这一轮就不跑。 */
  async tick(): Promise<void> {
    if (this.ticking || this.stopping) return;
    this.ticking = true;
    try {
      await this.serial(async () => {
        const due = this.store.inspection
          .enabledSources()
          .filter((s) => !limitedNow(s, this.now()))
          .filter((s) => s.lastCheckedAt === null || setBack(s, this.now()) || this.now().getTime() - Date.parse(s.lastCheckedAt) >= this.intervalMinutes(s) * 60_000)
          .sort((a, b) => (a.lastCheckedAt === null ? -1 : b.lastCheckedAt === null ? 1 : Date.parse(a.lastCheckedAt) - Date.parse(b.lastCheckedAt)));
        for (const src of due) {
          if (this.stopping) break;
          await this.check(src);
        }
      });
    } catch (error) {
      this.deps.log(`inspection: tick failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.ticking = false;
    }
  }

  /** 这个项目现在的间隔（分钟）：带令牌 15；不带令牌按所有不带令牌的项目合起来算。 */
  intervalMinutes(src: InspectionSourceRecord): number {
    if (src.credential) return MIN_INTERVAL_MINUTES;
    const sum = this.store.inspection
      .enabledSources()
      .filter((s) => !s.credential)
      .reduce((n, s) => n + requestsPerRound(this.branchesOf(s).length), 0);
    return unauthInterval(sum);
  }

  /**
   * 健康和依据：检查线（带上一个状态；只算现在还盯着的分支）、最近一次检查退出码、处在阻塞的子任务、
   * 最近做成的任务、最新提交、他改阶段的时刻（监督定的读法 4）。
   * onBoard：看板要的，git 那两样先用上次读到的，不等。
   */
  async health(workspaceId: string, onBoard = false): Promise<HealthView> {
    const evidence: Evidence[] = [];
    const src = this.store.inspection.source(workspaceId);
    const watched = new Set(src ? this.branchesOf(src) : []);
    for (const l of this.store.inspection.lines(workspaceId)) {
      if (!watched.has(l.branch)) continue;
      const line = lineKey(l.branch, l.workflowId);
      const text = [externalText(l.branch), l.workflowName, l.headSha?.slice(0, 7)].filter(Boolean).join(' · ');
      const signal = (state: 'green' | 'red') => (state === 'red' ? 'bad' : 'good');
      evidence.push({ kind: 'check', at: l.changedAt, ref: l.runUrl ?? `run:${l.lastRunId}`, line, signal: signal(l.state), text });
      if (l.prevState && l.prevChangedAt) evidence.push({ kind: 'check', at: l.prevChangedAt, ref: `${line}@${l.prevChangedAt}`, line, signal: signal(l.prevState), text });
    }
    const local = this.store.inspection.localEvidence(workspaceId);
    if (local.lastCheck) evidence.push({ kind: 'test', at: local.lastCheck.at, ref: local.lastCheck.runId, line: 'test', signal: local.lastCheck.exitCode === 0 ? 'good' : 'bad', text: localCheckText(local.lastCheck.exitCode) });
    for (const b of local.blocked) evidence.push({ kind: 'task', at: b.at, ref: b.subtaskId, line: `task:${b.subtaskId}`, signal: 'blocked', text: '子任务阻塞' });
    if (local.lastDoneTask) evidence.push({ kind: 'task', at: local.lastDoneTask.at, ref: local.lastDoneTask.taskId, line: 'task-done', signal: 'neutral', text: '任务完成' });
    const workspace = this.store.tasks.getWorkspace(workspaceId);
    const board = onBoard ? workspaceId : undefined;
    const [head, repo] = workspace
      ? await Promise.all([(this.deps.lastCommit ?? headOf)(workspace.rootPath, board), (this.deps.repoState ?? repoStateOf)(workspace.rootPath, board)])
      : [null, null];
    if (head) evidence.push({ kind: 'commit', at: head.at, ref: head.sha, line: 'commit', signal: 'neutral', text: head.sha.slice(0, 7) });
    if (repo) evidence.push(...this.repoEvidence(workspaceId, repo));
    const status = this.store.inspection.status(workspaceId);
    if (status?.stageChangedAt) evidence.push({ kind: 'stage', at: status.stageChangedAt, ref: `stage:${status.stage}`, line: 'stage', signal: 'neutral', text: status.stage });
    return healthOf(evidence, this.now());
  }

  /**
   * 项目目录这一条（line 'repo'）：读不了是未知；有没合完的是阻塞，时刻是头一次看到的；处理完以后 24 小时内
   * 带上「恢复了」那一条（阻塞接着好），过了就不再带。干净、也没有刚处理完的，什么都不带。
   */
  private repoEvidence(workspaceId: string, state: RepoState): Evidence[] {
    const now = this.now().toISOString();
    const item = (at: string, signal: Evidence['signal'], text: string): Evidence => ({ kind: 'repo', at, ref: `repo@${at}`, line: 'repo', signal, text });
    if (!state.readable) return [item(now, 'unknown', REPO_UNREADABLE_TEXT)];
    const seen = this.repoTroubles.get(workspaceId);
    const trouble = repoTrouble(state);
    if (trouble) {
      const since = seen && seen.cleared === null ? seen.since : now;
      this.repoTroubles.set(workspaceId, { since, doneText: trouble.doneText, cleared: null });
      return [item(since, 'blocked', trouble.text)];
    }
    if (!seen) return [];
    const cleared = seen.cleared ?? now;
    if (Date.parse(now) - Date.parse(cleared) > RECOVERED_BASIS_MS) {
      this.repoTroubles.delete(workspaceId);
      return [];
    }
    this.repoTroubles.set(workspaceId, { ...seen, cleared });
    return [item(seen.since, 'blocked', ''), item(cleared, 'good', seen.doneText)];
  }

  /** 排进那一队；前一个出错不挡后一个。 */
  private serial<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    this.queue = run.catch(() => {});
    return run;
  }

  private branchesOf(src: InspectionSourceRecord): string[] {
    return src.defaultBranch ? [src.defaultBranch, ...src.branches] : [];
  }

  private unauthUsed(): number {
    const now = this.now();
    return this.store.inspection.unauthRequestsSince(new Date(now.getTime() - HOUR_MS).toISOString(), now.toISOString());
  }

  /**
   * 每个请求发之前要的许可：不带令牌时滑动一小时满 40 次就不许；巡检中途被关了也不许（Z2，打开时那一次不看）；
   * 许了当场记一次（翻页、跟重定向都算）。
   */
  private permit(workspaceId: string, authed: boolean, whileEnabled = true): Permit {
    return () => {
      if (whileEnabled && !this.store.inspection.source(workspaceId)?.enabled) return false;
      if (!authed && this.unauthUsed() + 1 > UNAUTH_HOURLY_BUDGET) return false;
      this.store.inspection.recordRequests(workspaceId, authed, 1);
      return true;
    };
  }

  /** 凭据名在就要读到令牌；读不到不能悄悄改成不带令牌（Y9）。 */
  private async auth(src: InspectionSourceRecord | null): Promise<Auth> {
    if (!src?.credential) return { token: null };
    const token = await this.deps.token(src.credential);
    return token ? { token } : { missing: true };
  }

  private tokenMissing(workspaceId: string, src: InspectionSourceRecord, ref: RepoRef): { ok: false; text: string } {
    if (src.lastResult !== 'token_missing') this.deps.onTrouble?.(workspaceId, 'token', TOKEN_MISSING_TEXT);
    // 也记查的时刻：按间隔再试，不每分钟读一次凭据库（Z5）
    this.store.inspection.saveSource(workspaceId, ref, { lastResult: 'token_missing', lastReason: TOKEN_MISSING_TEXT, lastCheckedAt: this.now().toISOString() });
    return { ok: false, text: TOKEN_MISSING_TEXT };
  }

  private async enableNow(workspaceId: string, options: { login?: string | null }): Promise<{ ok: boolean; text: string }> {
    const workspace = this.store.tasks.getWorkspace(workspaceId);
    if (!workspace) return { ok: false, text: '没有这个项目。' };
    const existing = this.store.inspection.source(workspaceId);
    if (existing?.enabled) return { ok: true, text: '巡检已经开着。' };
    const url = await (this.deps.remoteOf ?? originOf)(workspace.rootPath);
    if (!url) return { ok: false, text: NO_ORIGIN };
    const ref = parseGithubRemote(url);
    if (!ref) return { ok: false, text: NOT_GITHUB };
    const auth = await this.auth(existing);
    if ('missing' in auth) {
      this.tokenMissing(workspaceId, existing!, ref);
      return { ok: false, text: '巡检没打开：令牌读不到，系统凭据库里没有这一项了。换一个令牌，或者删掉令牌改成不带令牌查。' };
    }
    const { token } = auth;
    if (!token && this.unauthUsed() + 1 > UNAUTH_HOURLY_BUDGET) return { ok: false, text: notEnabled(BUDGET_REASON) };
    const info = await this.deps.reader.repo(ref, token, this.permit(workspaceId, token !== null, false));
    if (!info.ok) {
      this.store.inspection.saveSource(workspaceId, ref, { ...ref, enabled: false, ...this.failPatch(info) });
      const text =
        info.kind === 'not_found'
          ? NOT_FOUND_TEXT
          : info.kind === 'unauthorized'
            ? `巡检没打开：${info.reason}换一个令牌再打开。`
            : notEnabled(info.kind === 'budget' ? BUDGET_REASON : info.kind === 'limited' ? limitedText(info.until) : info.reason);
      return { ok: false, text };
    }
    // 换了仓库：清掉旧仓库见过的编号和检查线，重新打底（Y7）
    if (existing && (existing.owner !== ref.owner || existing.repo !== ref.repo)) this.store.inspection.clearRepoState(workspaceId);
    const login = options.login === undefined ? (existing?.login ?? null) : options.login ? externalText(options.login) : null;
    const src = this.store.inspection.saveSource(workspaceId, ref, {
      ...ref,
      enabled: true,
      defaultBranch: info.data.defaultBranch,
      baselineAt: null,
      baselinedBranches: [],
      issuesSince: null,
      issuesEtag: null,
      login,
      moved: info.moved,
      lastResult: null,
      lastReason: null,
      limitedUntil: null,
      failingSince: null,
    });
    this.deps.log(`inspection: enabled ${workspaceId}`);
    const first = await this.check(src);
    if (first.ok) return { ok: true, text: FIRST_DONE + first.note };
    // 第一次就读到 404 会停掉：照实说停了
    if (!this.store.inspection.source(workspaceId)?.enabled) return { ok: false, text: first.text };
    // 还开着：第一次没查成，之后自己打底（Z4）
    return { ok: true, text: first.text === BUDGET_TEXT ? FIRST_DEFERRED : `巡检打开了。${first.text}之后照常查。` };
  }

  /**
   * 查一次（已在队里）：先重读这个项目，关了就跳过（Z2）；令牌读不到不发请求；令牌不能用停着，
   * 他自己点「查一次」时照样试一次（Z3）；预算不够这次不查（打底那次按翻页上限预留，N1）。
   */
  private async check(stale: InspectionSourceRecord, manual = false): Promise<Round> {
    const r = await this.checkOnce(stale, manual);
    this.deps.changed?.(stale.workspaceId);
    return r;
  }

  private async checkOnce(stale: InspectionSourceRecord, manual: boolean): Promise<Round> {
    if (this.stopping) return { ok: false, text: '正在退出。' };
    const src = this.store.inspection.source(stale.workspaceId);
    if (!src?.enabled) return { ok: false, text: '这个项目还没打开巡检。' };
    const ref = { owner: src.owner, repo: src.repo };
    if (src.lastResult === 'unauthorized' && !manual) return { ok: false, text: UNAUTHORIZED_TEXT };
    try {
      const auth = await this.auth(src);
      if ('missing' in auth) return this.tokenMissing(src.workspaceId, src, ref);
      const branches = this.branchesOf(src).length;
      const planned = src.baselineAt === null && watchesIssues(src.watch) ? ISSUE_PAGES + branches : requestsPerRound(branches);
      if (!auth.token && this.unauthUsed() + planned > UNAUTH_HOURLY_BUDGET) return { ok: false, text: BUDGET_TEXT };
      return await this.round(src, auth.token);
    } catch (error) {
      this.deps.log(`inspection: round failed for ${src.workspaceId}: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, text: '这次没查成。' };
    }
  }

  private async round(src: InspectionSourceRecord, token: string | null): Promise<Round> {
    const ws = src.workspaceId;
    const ref = { owner: src.owner, repo: src.repo };
    const localNow = this.now().toISOString();
    const permit = this.permit(ws, token !== null);
    let moved = src.moved;
    const take = <R extends ReadResult<unknown>>(r: R) => {
      moved ||= r.moved;
      return r;
    };

    const { watch } = src;
    const issuesBaseline = src.baselineAt === null;
    // 底子清了但以前查成过（改了用户名、「指派给我」、打开了 issue 那几类）：重新打底，上一次查成以后新来的照常报（审 6dc39c6 H2）；
    // 从没查成过（刚打开、换了仓库）才整轮只记下。门槛就是 issuesSince（上次查成往回一分钟，审 cc2f131 小 1）：
    // 接住上一次没读到的；上一次读到过的都在见过的表里，不会重复报
    const rebase = issuesBaseline && src.issuesSince !== null;
    let seen: SeenRecord[] = [];
    let hits: NewInspectionHit[] = [];
    let etag = src.issuesEtag;
    let cut = false;
    /** GitHub 的钟（取 issue 那次响应的 Date 头；没有就用本机的）。 */
    let githubNow = localNow;
    if (watch.issues || watch.prs || watch.assigned) {
      const r = take(await this.deps.reader.issues(ref, issuesBaseline ? null : src.issuesSince, token, token && !issuesBaseline ? src.issuesEtag : null, permit));
      if (!r.ok) return this.fail(src, r, localNow);
      githubNow = r.date ?? localNow;
      if (!r.notModified) {
        const found = issueHits(r.data, this.store.inspection.seen(ws), { ...watch, login: watch.assigned ? src.login : null }, rebase ? src.issuesSince! : (src.baselineAt ?? githubNow), rebase ? 'rebase' : issuesBaseline);
        seen = found.seen;
        hits = found.hits.map((h) => issueRecord(h, ref));
        etag = token ? r.etag : null;
        // 第一次打底本来就只看最近的；重新打底不带 since，读满了也要看最后一条是不是上次查成以后的
        const oldest = r.data.at(-1);
        cut = r.truncated === true && src.issuesSince !== null && oldest !== undefined && !before(src.issuesSince, new Date(oldest.updatedAt));
      }
    }

    const lines = new Map(this.store.inspection.lines(ws).map((l) => [lineKey(l.branch, l.workflowId), l]));
    const changed: InspectionLineRecord[] = [];
    const read: string[] = [];
    let actionsFail: ReadFail | null = null;
    if (watch.actions) {
      for (const branch of this.branchesOf(src)) {
        const branchBaseline = !src.baselinedBranches.includes(branch);
        const r = take(await this.deps.reader.runs(ref, branch, token, null, permit));
        if (!r.ok) {
          // issue 那一半读到了就照常存、照常报，只说 Actions 没读到；只看 Actions 的才算整次没查成
          if (!watchesIssues(watch)) return this.fail(src, r, localNow);
          actionsFail = r;
          break;
        }
        read.push(branch);
        for (const run of latestCounted(r.data.filter((x) => x.branch === branch))) {
          const prev = lines.get(lineKey(branch, run.workflowId));
          const step = lineStep(prev, run, branchBaseline);
          if (step.next === prev) continue;
          const turned = prev !== undefined && prev.state !== step.next.state;
          changed.push({
            workspaceId: ws,
            branch,
            workflowId: run.workflowId,
            workflowName: externalText(run.workflowName),
            state: step.next.state,
            lastRunId: step.next.lastRunId,
            acknowledged: step.next.acknowledged,
            runUrl: repoLink(run.url, ref),
            changedAt: !prev || turned ? run.updatedAt : prev.changedAt,
            prevState: turned ? prev.state : (prev?.prevState ?? null),
            prevChangedAt: turned ? prev.changedAt : (prev?.prevChangedAt ?? null),
            headSha: headShaOf(run.headSha),
          });
          if (step.say) hits.push(checkRecord(run, step.say, ref));
        }
      }
    }

    if (!actionsFail || !('offline' in actionsFail)) this.offline = undefined;
    const wasFailing = src.failingSince;
    const saved = this.store.transaction(() => {
      // 收尾前重读：这一轮跑着的时候他改了设置、点了关，不能被这一轮盖掉（Z1、Z2）
      const fresh = this.store.inspection.source(ws) ?? src;
      // 只在 configure 自己会清底子的那几种情况重新打底（W1）
      const issueSettingsChanged =
        fresh.login !== src.login || fresh.watch.assigned !== src.watch.assigned || (!watchesIssues(src.watch) && watchesIssues(fresh.watch)) || (src.baselineAt !== null && fresh.baselineAt === null);
      const stillWatched = new Set(this.branchesOf(fresh));
      // 交命中前按现在的设置再筛一遍：关掉的那类、不再盯的分支不交
      const wanted = (h: NewInspectionHit) => {
        // 检查线的稳定编号是 check:<分支>:<工作流编号>（git 的分支名里不会有冒号）
        if (h.kind === 'check_failed' || h.kind === 'check_recovered') return fresh.watch.actions && stillWatched.has(h.stableKey.slice('check:'.length, h.stableKey.lastIndexOf(':')));
        if (issueSettingsChanged) return false;
        return h.kind === 'new_issue' ? fresh.watch.issues : h.kind === 'new_pr' ? fresh.watch.prs : fresh.watch.assigned;
      };
      const keepHits = fresh.enabled ? hits.filter(wanted) : [];
      // 这一轮跑着的时候 issue 那几类设置变了（审 cc2f131 小 2）：这一轮的 issue 命中丢掉，也不记成见过、不挪 issuesSince 和 etag，
      // 下一轮重新打底时它们照常报
      if (!issueSettingsChanged) this.store.inspection.saveSeen(ws, seen);
      for (const l of changed) this.store.inspection.saveLine(l);
      this.store.inspection.saveSource(ws, ref, {
        baselineAt: issueSettingsChanged ? null : (src.baselineAt ?? githubNow),
        baselinedBranches: [...new Set([...fresh.baselinedBranches, ...read])].filter((b) => stillWatched.has(b)),
        issuesSince: issueSettingsChanged ? fresh.issuesSince : new Date(Date.parse(githubNow) - SINCE_OVERLAP_MS).toISOString(),
        issuesEtag: issueSettingsChanged ? fresh.issuesEtag : etag,
        lastCheckedAt: localNow,
        ...(actionsFail ? this.actionsPatch(src, actionsFail, localNow) : { lastResult: 'ok', failingSince: null }),
        limitedUntil: actionsFail?.kind === 'limited' ? actionsFail.until : null,
        lastReason: [actionsFail && ACTIONS_UNREAD, cut && ISSUES_CUT].filter(Boolean).join('；') || null,
        moved,
      });
      return this.store.inspection.addHits(ws, localNow, keepHits);
    });
    const note = [actionsFail && `${ACTIONS_UNREAD}：${this.whyText(actionsFail)}新 issue、PR 照常查了。`, cut && `${ISSUES_CUT}：更早更新的没有报，到 GitHub 上看。`].filter(Boolean).join('');
    if (wasFailing && !actionsFail) this.deps.onTrouble?.(ws, 'recovered', '');
    if (actionsFail && this.store.inspection.source(ws)?.enabled) {
      if (actionsFail.kind === 'unauthorized') this.deps.onTrouble?.(ws, 'token', UNAUTHORIZED_TEXT);
      else if (isTrouble(actionsFail) && !wasFailing) this.deps.onTrouble?.(ws, 'failing', note);
    }
    if (saved.length > 0) this.deps.onHits?.(ws, saved);
    const count = (kind: string) => saved.filter((h) => h.kind === kind).length;
    return { ok: true, note, hits: saved, counts: { issues: count('new_issue'), prs: count('new_pr'), failed: count('check_failed') } };
  }

  /**
   * 没查成：404 停掉巡检、说一次（X4、Y8）；限了次数停到恢复（不算故障）；次数用完下次再查（不算故障）；
   * 401 停到他换令牌、说一次（Y9）；别的失败第一次说一次。
   */
  private fail(src: InspectionSourceRecord, r: ReadFail, at: string): Round {
    const ws = src.workspaceId;
    // 跑着的时候他点了关：什么都不记，不说
    if (!this.store.inspection.source(ws)?.enabled) return { ok: false, text: '巡检已经关了。' };
    const patch: InspectionSourcePatch = { ...this.failPatch(r) };
    if (r.kind !== 'budget') patch.lastCheckedAt = at;
    if (r.kind === 'not_found') {
      patch.enabled = false;
      this.deps.onTrouble?.(ws, 'stopped', STOPPED_TEXT);
    }
    if (r.kind === 'unauthorized' && src.lastResult !== 'unauthorized') this.deps.onTrouble?.(ws, 'token', UNAUTHORIZED_TEXT);
    if (r.kind === 'failed' && r.offline) this.offlineOnce(ws, r.reason);
    else this.offline = undefined;
    if (isTrouble(r) && r.kind === 'failed' && !src.failingSince) {
      patch.failingSince = at;
      this.deps.onTrouble?.(ws, 'failing', r.reason);
    }
    this.store.inspection.saveSource(ws, src, patch);
    return { ok: false, text: r.kind === 'not_found' ? STOPPED_TEXT : this.failText(r) };
  }

  /** 过了一阵还连不上才说：刚睡醒、网一时没接上的那一次不值得说。 */
  private offlineOnce(workspaceId: string, reason: string): void {
    const now = this.now().getTime();
    this.offline ??= { since: now, said: false };
    if (this.offline.said || now - this.offline.since < OFFLINE_SAY_MS) return;
    this.offline.said = true;
    this.deps.onTrouble?.(workspaceId, 'offline', reason);
  }

  /** 只有 Actions 没读到：令牌不能用、限了次数照旧停着；读不到、别的失败不停巡检，记下从什么时候起。 */
  private actionsPatch(src: InspectionSourceRecord, r: ReadFail, at: string): InspectionSourcePatch {
    return { lastResult: r.kind === 'unauthorized' || r.kind === 'limited' ? r.kind : 'ok', failingSince: isTrouble(r) ? (src.failingSince ?? at) : src.failingSince };
  }

  /** 没读到的原因，一句（带句号）。 */
  private whyText(r: ReadFail): string {
    if (r.kind === 'limited') return limitedText(r.until);
    if (r.kind === 'budget') return `${BUDGET_REASON}。`;
    return r.kind === 'not_found' ? 'GitHub 回了 404。' : r.reason;
  }

  private failPatch(r: ReadFail): InspectionSourcePatch {
    return r.kind === 'limited' ? { lastResult: 'limited', lastReason: r.reason, limitedUntil: r.until } : { lastResult: r.kind, lastReason: r.reason };
  }

  private failText(r: ReadFail): string {
    if (r.kind === 'not_found') return NOT_FOUND_TEXT;
    if (r.kind === 'limited') return limitedText(r.until);
    if (r.kind === 'budget') return BUDGET_TEXT;
    if (r.kind === 'unauthorized') return UNAUTHORIZED_TEXT;
    return thisTime(r.reason);
  }
}
