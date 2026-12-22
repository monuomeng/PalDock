import type { InspectionHitRecord, InspectionLineRecord, InspectionSourcePatch, InspectionSourceRecord, InspectionWatch, NewInspectionHit, StorePort } from '@paldock/contracts';
import {
  externalText,
  healthOf,
  issueHits,
  latestCounted,
  lineStep,
  localMinute,
  MAX_BRANCHES,
  MIN_INTERVAL_MINUTES,
  NOT_GITHUB,
  parseGithubRemote,
  repoLink,
  requestsPerRound,
  UNAUTH_HOURLY_BUDGET,
  unauthInterval,
  type Evidence,
  type HealthView,
  type IssueHit,
  type RepoRef,
  type RunSnap,
} from '@paldock/domain';
import { git } from './git.js';
import type { GithubReader, ReadFail, ReadResult } from './github-reader.js';

/**
 * P5 第三片项目管家：定时巡检（宿主这一侧，不叫模型；规则见 domain/inspection.ts，监督审 X1–X14）。
 * - 默认关，按项目他自己打开（X1）；地址只认 github.com（X2）；关着的项目一次请求都不发。
 * - 打开时取一次默认分支（X5），紧接着查一次当底子，不出命中（X8）。
 * - 到点才查：不带令牌的项目共用每小时 40 次，间隔随项目数拉长（X6）；限了次数停到恢复时刻，不算故障、不通知。
 * - 电脑睡醒、PalDock 重开以后只查一次，不补错过的（X7：到没到点只看上次查的时刻）。
 * - 命中只记下并交给 onHits（一次一批，X9）；不建任务、不建待办（X10）。卡片、飞书和界面等他看过图再接。
 * - 查失败第一次和恢复各说一次（onTrouble）。
 */
export interface InspectionDeps {
  store: StorePort;
  reader: Pick<GithubReader, 'repo' | 'issues' | 'runs'>;
  /** 项目目录 origin 的地址；读不到为 null。缺省跑 `git remote get-url origin`。 */
  remoteOf?(rootPath: string): Promise<string | null>;
  /** 凭据库里那一项的令牌；没有为 null。 */
  token(credential: string): Promise<string | null>;
  /** 项目目录最新一次提交（健康的证据）；读不到为 null。缺省跑 `git log -1`。 */
  lastCommit?(rootPath: string): Promise<{ sha: string; at: string } | null>;
  /** 一次巡检的命中（底子那次不叫）。 */
  onHits?(workspaceId: string, hits: InspectionHitRecord[]): void;
  /** 查失败：第一次 failing，之后第一次查成 recovered。 */
  onTrouble?(workspaceId: string, what: 'failing' | 'recovered', reason: string): void;
  log(message: string): void;
  now?: () => Date;
  /** 看有没有到点的间隔（缺省 60 秒）。 */
  tickMs?: number;
}

/** 下一次 issue 的 since 往前多留一点，接缝处的条目靠见过的编号去重。 */
const SINCE_OVERLAP_MS = 60_000;
const HOUR_MS = 3_600_000;
const BRANCH = /^[A-Za-z0-9._/-]{1,100}$/;

const NOT_FOUND_TEXT = '读不到：仓库是私有的，或者地址不对。要接私有仓库，就在 GitHub 上建一个只读令牌，只给这个仓库（Issues 只读、Pull requests 只读、Actions 只读）。';
const FIRST_DONE = '第一次查过了，以后有新的才告诉你。';
const BUDGET_TEXT = `这一小时不带令牌的 ${UNAUTH_HOURLY_BUDGET} 次快用完了，过一会儿再查。`;

const limitedText = (until: string) => `GitHub 限了次数，${localMinute(new Date(until)).slice(11)} 恢复。`;
const lineKey = (branch: string, workflowId: number) => `check:${branch}:${workflowId}`;

type Round = { ok: true; hits: InspectionHitRecord[]; counts: { issues: number; prs: number; failed: number } } | { ok: false; text: string };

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
  };
}

export class InspectionService {
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | undefined;
  /** 正在查的项目：同一个项目不并发查。 */
  private readonly running = new Set<string>();

  constructor(private readonly deps: InspectionDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private get store() {
    return this.deps.store;
  }

  /** 先看一次到没到点（重开以后只查一次），之后按间隔看。 */
  start(): void {
    this.store.inspection.pruneRequests(new Date(this.now().getTime() - 24 * HOUR_MS).toISOString());
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 打开巡检：认地址（认不出不发请求）→ 取一次默认分支 → 查一次当底子。 */
  async enable(workspaceId: string, options: { login?: string | null } = {}): Promise<{ ok: boolean; text: string }> {
    const workspace = this.store.tasks.getWorkspace(workspaceId);
    if (!workspace) return { ok: false, text: '没有这个项目。' };
    const existing = this.store.inspection.source(workspaceId);
    if (existing?.enabled) return { ok: true, text: '巡检已经开着。' };
    const url = await (this.deps.remoteOf ?? originOf)(workspace.rootPath);
    const ref = url ? parseGithubRemote(url) : null;
    if (!ref) return { ok: false, text: NOT_GITHUB };
    const token = existing?.credential ? await this.deps.token(existing.credential) : null;
    if (!token && !this.unauthRoom(1)) return { ok: false, text: BUDGET_TEXT };
    const info = await this.deps.reader.repo(ref, token);
    this.store.inspection.recordRequests(workspaceId, token !== null, info.requests);
    if (!info.ok) {
      this.store.inspection.saveSource(workspaceId, ref, { enabled: false, ...this.failPatch(info) });
      return { ok: false, text: this.failText(info) };
    }
    const login = options.login === undefined ? (existing?.login ?? null) : options.login ? externalText(options.login) : null;
    const src = this.store.inspection.saveSource(workspaceId, ref, { enabled: true, defaultBranch: info.data.defaultBranch, baselineAt: null, issuesSince: null, issuesEtag: null, login, moved: info.moved, lastResult: null, lastReason: null, limitedUntil: null, failingSince: null });
    this.deps.log(`inspection: enabled ${workspaceId}`);
    const first = await this.check(src);
    return first.ok ? { ok: true, text: FIRST_DONE } : { ok: false, text: first.text };
  }

  /** 关掉巡检：不再发请求；见过的、命中记录留着。 */
  disable(workspaceId: string): void {
    const src = this.store.inspection.source(workspaceId);
    if (src) this.store.inspection.saveSource(workspaceId, src, { enabled: false });
  }

  /** 改看什么：额外的分支（合起来最多三个）、几类、标签、有命中怎么办、用户名、凭据名。 */
  configure(workspaceId: string, patch: { branches?: string[]; watch?: InspectionWatch; onHit?: 'notify' | 'task'; login?: string | null; credential?: string | null }): { ok: boolean; text: string } {
    const src = this.store.inspection.source(workspaceId);
    if (!src) return { ok: false, text: '这个项目还没接巡检。' };
    const next: InspectionSourcePatch = {};
    if (patch.branches) {
      const branches = [...new Set(patch.branches)].filter((b) => b !== src.defaultBranch);
      if (branches.length > MAX_BRANCHES - 1) return { ok: false, text: `连默认分支最多盯 ${MAX_BRANCHES} 个分支。` };
      if (!branches.every((b) => BRANCH.test(b) && !b.includes('..'))) return { ok: false, text: '分支名不对。' };
      next.branches = branches;
    }
    if (patch.watch) next.watch = { ...patch.watch, urgentLabels: [...new Set(patch.watch.urgentLabels.map(externalText).filter(Boolean))] };
    if (patch.onHit) next.onHit = patch.onHit;
    if (patch.login !== undefined) next.login = patch.login ? externalText(patch.login) : null;
    if (patch.credential !== undefined) next.credential = patch.credential;
    this.store.inspection.saveSource(workspaceId, src, next);
    return { ok: true, text: '改好了。' };
  }

  /** 「查一次」：马上查（算进每小时的次数），回执写各类几条。 */
  async checkNow(workspaceId: string): Promise<string> {
    const src = this.store.inspection.source(workspaceId);
    if (!src?.enabled) return '这个项目还没打开巡检。';
    if (src.limitedUntil && this.now().toISOString() < src.limitedUntil) return limitedText(src.limitedUntil);
    const r = await this.check(src);
    if (!r.ok) return r.text;
    if (src.baselineAt === null) return FIRST_DONE;
    return `查了：新 issue ${r.counts.issues}、新 PR ${r.counts.prs}、Actions 失败 ${r.counts.failed}`;
  }

  /** 到点的项目各查一次；没到点、限着次数、预算不够的这次跳过。 */
  async tick(): Promise<void> {
    const now = this.now();
    for (const src of this.store.inspection.enabledSources()) {
      if (src.limitedUntil && now.toISOString() < src.limitedUntil) continue;
      const due = src.lastCheckedAt === null || now.getTime() - Date.parse(src.lastCheckedAt) >= this.intervalMinutes(src) * 60_000;
      if (due) await this.check(src);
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

  /** 健康和依据：检查线（带上一个状态）、最新提交、他改阶段的时刻。 */
  async health(workspaceId: string): Promise<HealthView> {
    const evidence: Evidence[] = [];
    for (const l of this.store.inspection.lines(workspaceId)) {
      const line = lineKey(l.branch, l.workflowId);
      const signal = (state: 'green' | 'red') => (state === 'red' ? 'bad' : 'good');
      evidence.push({ kind: 'check', at: l.changedAt, ref: l.runUrl ?? `run:${l.lastRunId}`, line, signal: signal(l.state), text: `${l.branch} · ${l.workflowName}` });
      if (l.prevState && l.prevChangedAt) evidence.push({ kind: 'check', at: l.prevChangedAt, ref: `${line}@${l.prevChangedAt}`, line, signal: signal(l.prevState), text: `${l.branch} · ${l.workflowName}` });
    }
    const workspace = this.store.tasks.getWorkspace(workspaceId);
    const head = workspace ? await (this.deps.lastCommit ?? headOf)(workspace.rootPath) : null;
    if (head) evidence.push({ kind: 'commit', at: head.at, ref: head.sha, line: 'commit', signal: 'neutral', text: head.sha.slice(0, 7) });
    const status = this.store.inspection.status(workspaceId);
    if (status?.stageChangedAt) evidence.push({ kind: 'stage', at: status.stageChangedAt, ref: `stage:${status.stage}`, line: 'stage', signal: 'neutral', text: status.stage });
    return healthOf(evidence, this.now());
  }

  private branchesOf(src: InspectionSourceRecord): string[] {
    return src.defaultBranch ? [src.defaultBranch, ...src.branches] : [];
  }

  private unauthRoom(requests: number): boolean {
    const used = this.store.inspection.unauthRequestsSince(new Date(this.now().getTime() - HOUR_MS).toISOString());
    return used + requests <= UNAUTH_HOURLY_BUDGET;
  }

  /** 查一次（同一个项目不并发）；baselineAt 为空的这次是底子。 */
  private async check(src: InspectionSourceRecord): Promise<Round> {
    if (this.running.has(src.workspaceId)) return { ok: false, text: '正在查。' };
    this.running.add(src.workspaceId);
    try {
      const token = src.credential ? await this.deps.token(src.credential) : null;
      if (!token && !this.unauthRoom(requestsPerRound(this.branchesOf(src).length))) return { ok: false, text: BUDGET_TEXT };
      return await this.round(src, token);
    } catch (error) {
      this.deps.log(`inspection: round failed for ${src.workspaceId}: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, text: '这次没查成。' };
    } finally {
      this.running.delete(src.workspaceId);
    }
  }

  private async round(src: InspectionSourceRecord, token: string | null): Promise<Round> {
    const ws = src.workspaceId;
    const ref = { owner: src.owner, repo: src.repo };
    const started = this.now().toISOString();
    const baseline = src.baselineAt === null;
    const baselineAt = src.baselineAt ?? started;
    let requests = 0;
    let moved = src.moved;
    const take = <T>(r: ReadResult<T>) => {
      requests += r.requests;
      moved ||= r.moved;
      return r;
    };
    const failed = (r: ReadFail) => {
      this.store.inspection.recordRequests(ws, token !== null, requests);
      return this.fail(src, r, started);
    };

    const { watch } = src;
    let seen: { number: number; assignedToMe: boolean }[] = [];
    let hits: NewInspectionHit[] = [];
    let etag = src.issuesEtag;
    if (watch.issues || watch.prs || watch.assigned) {
      const r = take(await this.deps.reader.issues(ref, baseline ? null : src.issuesSince, token, token ? src.issuesEtag : null));
      if (!r.ok) return failed(r);
      if (!r.notModified) {
        const found = issueHits(r.data, this.store.inspection.seen(ws), { ...watch, login: watch.assigned ? src.login : null }, baselineAt, baseline);
        seen = found.seen;
        hits = found.hits.map((h) => issueRecord(h, ref));
        etag = token ? r.etag : null;
      }
    }

    const lines = new Map(this.store.inspection.lines(ws).map((l) => [lineKey(l.branch, l.workflowId), l]));
    const changed: InspectionLineRecord[] = [];
    if (watch.actions) {
      for (const branch of this.branchesOf(src)) {
        const r = take(await this.deps.reader.runs(ref, branch, token, null));
        if (!r.ok) return failed(r);
        for (const run of latestCounted(r.data.filter((x) => x.branch === branch))) {
          const prev = lines.get(lineKey(branch, run.workflowId));
          const step = lineStep(prev, run, baseline);
          if (step.next === prev) continue;
          const turned = prev !== undefined && prev.state !== step.next.state;
          changed.push({
            workspaceId: ws,
            branch,
            workflowId: run.workflowId,
            workflowName: externalText(run.workflowName),
            ...step.next,
            runUrl: repoLink(run.url, ref),
            changedAt: !prev || turned ? run.createdAt : prev.changedAt,
            prevState: turned ? prev.state : (prev?.prevState ?? null),
            prevChangedAt: turned ? prev.changedAt : (prev?.prevChangedAt ?? null),
          });
          if (step.say) hits.push(checkRecord(run, step.say, ref));
        }
      }
    }

    const wasFailing = src.failingSince;
    const saved = this.store.transaction(() => {
      this.store.inspection.saveSeen(ws, seen);
      for (const l of changed) this.store.inspection.saveLine(l);
      this.store.inspection.recordRequests(ws, token !== null, requests);
      this.store.inspection.saveSource(ws, ref, {
        baselineAt,
        issuesSince: new Date(Date.parse(started) - SINCE_OVERLAP_MS).toISOString(),
        issuesEtag: etag,
        lastCheckedAt: started,
        lastResult: 'ok',
        lastReason: null,
        failingSince: null,
        limitedUntil: null,
        moved,
      });
      return this.store.inspection.addHits(ws, started, hits);
    });
    if (wasFailing) this.deps.onTrouble?.(ws, 'recovered', '');
    if (saved.length > 0) this.deps.onHits?.(ws, saved);
    const count = (kind: string) => saved.filter((h) => h.kind === kind).length;
    return { ok: true, hits: saved, counts: { issues: count('new_issue'), prs: count('new_pr'), failed: count('check_failed') } };
  }

  /** 没查成：404 关掉巡检不再试（X4）；限了次数停到恢复（不算故障）；别的失败第一次说一次。 */
  private fail(src: InspectionSourceRecord, r: ReadFail, at: string): Round {
    const patch: InspectionSourcePatch = { ...this.failPatch(r), lastCheckedAt: at };
    if (r.kind === 'not_found') patch.enabled = false;
    if (r.kind === 'failed' && !src.failingSince) {
      patch.failingSince = at;
      this.deps.onTrouble?.(src.workspaceId, 'failing', r.reason);
    }
    this.store.inspection.saveSource(src.workspaceId, src, patch);
    return { ok: false, text: this.failText(r) };
  }

  private failPatch(r: ReadFail): InspectionSourcePatch {
    return r.kind === 'limited' ? { lastResult: 'limited', lastReason: r.reason, limitedUntil: r.until } : { lastResult: r.kind, lastReason: r.reason };
  }

  private failText(r: ReadFail): string {
    if (r.kind === 'not_found') return NOT_FOUND_TEXT;
    if (r.kind === 'limited') return limitedText(r.until);
    return `上次没查成：${r.reason.replace(/。$/, '')}。下次照常查。`;
  }
}
