import { oneLine } from './preferences.js';

/**
 * P5 第三片项目管家：巡检和健康的定死规则（纸面 /mnt/project-files/p5/p5-slice3-screens.md，监督审 X1–X14）。
 * 这里只有纯函数：仓库地址怎么认、外部文字怎么清、次数预算、命中怎么算、检查结果的状态机、健康和依据。
 * 联网在 platform 的 GitHub 读取器，定时和落库在 application 的巡检服务。
 */

/** 外部文字（标题、标签名、分支名、工作流名）进卡片前最多这么多字（X13）。 */
export const EXTERNAL_TEXT_MAX = 120;
/** 请求只发往这一个主机（X3）。 */
export const GITHUB_API = 'https://api.github.com';
/** 所有不带令牌的项目合起来每小时最多这么多次（X6：给他电脑上别的 GitHub 请求留 20 次）。 */
export const UNAUTH_HOURLY_BUDGET = 40;
/** 巡检间隔下限（分钟）。 */
export const MIN_INTERVAL_MINUTES = 15;
/** 除默认分支外他最多再盯几个分支：合起来不超过三个（X5）。 */
export const MAX_BRANCHES = 3;
/** issue 接口一次巡检最多读几页（一页装不下最多再翻两页，X5）。 */
export const ISSUE_PAGES = 3;
/** 「恢复了」那行依据留多久（纸面第 9 节）。 */
export const RECOVERED_BASIS_MS = 24 * 3_600_000;
/** 最新的证据比这更早就标「待更新」：两周（README 一日验收补测「两周没更新」，P5 收尾第 5 项从 30 天改回）。 */
export const STALE_MS = 14 * 86_400_000;

export interface RepoRef {
  owner: string;
  repo: string;
}

export const NOT_GITHUB = '这个地址这一版读不了，只认 github.com 的仓库。';
/** 项目根本没有 origin（审 6dc39c6 小的 1）。 */
export const NO_ORIGIN = '这个项目没有 origin 地址，巡检读不了；这一版只认 github.com 的仓库。';

const NAME = /^[A-Za-z0-9_.-]+$/;
/** 三种写法（X2）；主机名逐字是 github.com，https 写法里的用户信息那一段认出来就丢掉。 */
const REMOTE_FORMS = [
  /^https:\/\/(?:[^@/\s]*@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/,
  /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/,
  /^ssh:\/\/git@github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/,
];

/**
 * 从 `git remote get-url origin` 的输出认出 github.com 上的仓库（X2）。
 * owner、repo 只收字母数字和 `_.-`，不收 `.` `..`；别的主机（包括企业版、看着像的字符）一律认不出。
 * 返回值里不带用户名、密码、令牌那一段。
 */
export function parseGithubRemote(url: string): RepoRef | null {
  const text = url.trim();
  for (const form of REMOTE_FORMS) {
    const m = form.exec(text);
    if (!m) continue;
    const [owner, repo] = [m[1]!, m[2]!];
    const ok = (s: string) => NAME.test(s) && s !== '.' && s !== '..';
    return ok(owner) && ok(repo) ? { owner, repo } : null;
  }
  return null;
}

/** 外部文字：去控制字符、零宽和方向字符，压成一行，截到 120 字（按字符，不切半个字）。 */
export const externalText = (text: string): string => [...oneLine(text)].slice(0, EXTERNAL_TEXT_MAX).join('');

/**
 * 只有这个仓库 `https://github.com/<owner>/<repo>/…` 下的网址才显示成链接（X13），别的返回 null。
 * 按 URL 解析：解析后的 href 要和原文一字不差（`../`、`%2e%2e`、反斜杠这些会被浏览器改写的写法都不算），
 * 主机是 github.com、不带用户信息，路径前两段对上这个仓库（GitHub 的 owner 和 repo 不分大小写，按小写比）。
 */
export function repoLink(url: string, ref: RepoRef): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const head = `/${ref.owner}/${ref.repo}/`.toLowerCase();
  return parsed.href === url && parsed.origin === 'https://github.com' && !parsed.username && !parsed.password && parsed.pathname.toLowerCase().startsWith(head) ? url : null;
}

/** 时刻先后按解析出来的毫秒比（同一秒带不带毫秒、带不带时区写法不同都不会比错）。 */
export const isLaterThan = (a: string, b: string): boolean => Date.parse(a) > Date.parse(b);

/** 一个项目一次巡检的请求数：issue 一次，加每个盯着的分支的 Actions 运行各一次（X5，不算翻页）。 */
export const requestsPerRound = (branches: number): number => 1 + branches;

/**
 * 不带令牌的项目共用的间隔（分钟）= max(15, 60 × 每次请求数之和 ÷ 40)，向上取整（X6）。
 * 带令牌的项目按令牌自己的次数，固定 15 分钟。
 */
export const unauthInterval = (requestsSum: number): number => Math.max(MIN_INTERVAL_MINUTES, Math.ceil((60 * requestsSum) / UNAUTH_HOURLY_BUDGET));

// ---- issue 和 PR ----

/** issue 接口里的一条（PR 也在里面，靠 isPr 分）。字是外部的，进卡片前再过 externalText。 */
export interface IssueSnap {
  number: number;
  isPr: boolean;
  title: string;
  state: string;
  labels: string[];
  assignees: string[];
  createdAt: string;
  updatedAt: string;
  url: string;
}

/** 上次看到的：只存编号和那时是否指派给他，不存外部文字。 */
export interface SeenItem {
  number: number;
  assignedToMe: boolean;
}

export interface IssueWatch {
  issues: boolean;
  prs: boolean;
  assigned: boolean;
  /** 他的 GitHub 用户名；没有就没有「指派给我」这一类命中（X12）。 */
  login: string | null;
  /** 他选的「要叫我」的标签。 */
  urgentLabels: string[];
}

export type IssueHitKind = 'new_issue' | 'new_pr' | 'assigned';

export interface IssueHit {
  kind: IssueHitKind;
  item: IssueSnap;
  /** 新的那条同时指派给他了。 */
  assignedToMe: boolean;
  urgent: boolean;
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * 和上次看到的比，按定死的规则出命中（只出还开着的条目；关着的照记下）：
 * - 新 issue / 新 PR：上次没见过，并且是打底以后才建的（第一次读到的都当底子，X8；后来被更新才出现的旧条目不算新）。
 *   打底时刻取 GitHub 响应的 Date 头，不用本机的钟。
 * - 指派给我：以前见过、那时不是指派给他，现在是；新条目指派给他时记在 assignedToMe 上，不另出一条。
 *   打开前就有、底子里没读到的旧条目（翻页上限外）这次第一次出现时只记下，不出「指派给我」：宁可漏一次，不报错一次。
 * baseline 为真时只记下，不出命中（第一次打开）。为 'rebase' 时是改了用户名、「指派给我」或打开 issue 那几类以后重新打底：
 * 没见过、并且是 baselineAt（上一次查成）以后才建的照常出；以前见过的条目这一轮不出「指派给我」（那时是按别的设置记的）。
 * 返回的 seen 是要写回的（带条目还开没开着，等跟进只列开着的）。
 */
export function issueHits(
  items: readonly IssueSnap[],
  seen: ReadonlyMap<number, SeenItem>,
  watch: IssueWatch,
  baselineAt: string,
  baseline: boolean | 'rebase',
): { hits: IssueHit[]; seen: (SeenItem & { open: boolean })[] } {
  const hits: IssueHit[] = [];
  const next: (SeenItem & { open: boolean })[] = [];
  const urgentSet = watch.urgentLabels.map((l) => l.toLowerCase());
  for (const item of items) {
    const assignedToMe = watch.login !== null && item.assignees.some((a) => sameName(a, watch.login!));
    next.push({ number: item.number, assignedToMe, open: item.state === 'open' });
    if (baseline === true || item.state !== 'open') continue;
    const before = seen.get(item.number);
    const urgent = item.labels.some((l) => urgentSet.includes(l.toLowerCase()));
    if (!before && isLaterThan(item.createdAt, baselineAt)) {
      const wanted = item.isPr ? watch.prs : watch.issues;
      if (wanted) hits.push({ kind: item.isPr ? 'new_pr' : 'new_issue', item, assignedToMe: watch.assigned && assignedToMe, urgent });
      else if (watch.assigned && assignedToMe) hits.push({ kind: 'assigned', item, assignedToMe, urgent });
    } else if (baseline !== 'rebase' && before && watch.assigned && assignedToMe && !before.assignedToMe) {
      hits.push({ kind: 'assigned', item, assignedToMe, urgent });
    }
  }
  return { hits, seen: next };
}

// ---- Actions 运行（X11） ----

export interface RunSnap {
  id: number;
  workflowId: number;
  workflowName: string;
  branch: string;
  status: string;
  conclusion: string | null;
  createdAt: string;
  /** 重跑同一次运行编号不变，结论和这个时刻会变。 */
  updatedAt: string;
  headSha: string;
  url: string;
}

/** 算失败的结论；success 算通过；cancelled、skipped 和别的结论都不算（不改状态，往前找上一次算数的）。 */
const RED = new Set(['failure', 'timed_out', 'startup_failure']);
const counts = (run: RunSnap) => run.status === 'completed' && (run.conclusion === 'success' || RED.has(run.conclusion ?? ''));

/** 每个工作流在这个分支上已结束、算数的运行里编号最大的一次（运行编号只增不减）。 */
export function latestCounted(runs: readonly RunSnap[]): RunSnap[] {
  const latest = new Map<number, RunSnap>();
  for (const run of runs) {
    if (!counts(run)) continue;
    const had = latest.get(run.workflowId);
    if (!had || run.id > had.id) latest.set(run.workflowId, run);
  }
  return [...latest.values()];
}

export interface LineState {
  state: 'green' | 'red';
  lastRunId: number;
  /** 他点过「知道了」：还红着不再说。 */
  acknowledged: boolean;
}

export type LineSay = 'failed' | 'recovered' | null;

/**
 * 一条线（仓库、分支、工作流）的状态机：绿变红说一次；红着不重复说（点没点「知道了」都不说）；
 * 红变绿说一次「恢复了」（点过「知道了」的也说）。底子那一次一律不说，状态照记（X8）。
 * 底子以后才第一次出现的工作流，第一次就是红的说一次。
 * 重跑：同一个运行编号结论变了算变化；比记下的编号更早的运行（重跑期间回头取到的）不动这条线。
 */
export function lineStep(prev: LineState | undefined, run: RunSnap, baseline: boolean): { next: LineState; say: LineSay } {
  const state = RED.has(run.conclusion ?? '') ? 'red' : 'green';
  if (prev && (run.id < prev.lastRunId || (run.id === prev.lastRunId && prev.state === state))) return { next: prev, say: null };
  if (!prev) return { next: { state, lastRunId: run.id, acknowledged: false }, say: !baseline && state === 'red' ? 'failed' : null };
  if (prev.state === state) return { next: { ...prev, lastRunId: run.id }, say: null };
  const say = baseline ? null : state === 'red' ? 'failed' : 'recovered';
  return { next: { state, lastRunId: run.id, acknowledged: false }, say };
}

// ---- 阶段、健康和依据 ----

export type ProjectStage = 'iterating' | 'pre_release' | 'released';
export const STAGE_TEXT: Record<ProjectStage, string> = { iterating: '迭代', pre_release: '待上线', released: '已上线' };

/** 「已上线」没有发布证据时写成「待确认上线」。第一版没有发布证据的来源，宿主一律传 false。 */
export const stageText = (stage: ProjectStage, hasReleaseEvidence: boolean): string => (stage === 'released' && !hasReleaseEvidence ? '待确认上线' : STAGE_TEXT[stage]);

export type Health = 'ok' | 'risk' | 'blocked' | 'unknown' | 'stale';
export const HEALTH_TEXT: Record<Health, string> = { ok: '正常', risk: '有风险', blocked: '阻塞', unknown: '未知', stale: '待更新' };

export type EvidenceKind = 'commit' | 'test' | 'task' | 'stage' | 'check' | 'repo';

/**
 * 一条证据。每条都能点开看到是哪一条（ref：提交号、任务编号、运行编号……），不写概括的话（监督审「其余部分」）。
 * line 是「同一个问题」的稳定编号（例如 check:<分支>:<工作流编号>）：同一条线只算最新那条。
 * signal：bad 算有风险，blocked 算阻塞，unknown 算未知（项目目录读不了），good 和 neutral 都不算坏事
 * （good 接在 bad、blocked 后面就是「恢复了」）。
 */
export interface Evidence {
  kind: EvidenceKind;
  at: string;
  ref: string;
  line: string;
  signal: 'good' | 'bad' | 'blocked' | 'unknown' | 'neutral';
  text: string;
}

export interface HealthView {
  health: Health;
  /** 依据：哪一条证据；未知时没有。 */
  basis: Evidence | null;
  /** 依据是「恢复了」那一条（24 小时内、之后没有更新的证据）。 */
  recovered: boolean;
}

/**
 * 健康的定死规则，按顺序取第一条对上的：
 * 1 每条线只算最新的那条证据；
 * 2 有线是 blocked → 阻塞，依据是最新的那条；
 * 3 有线是 bad → 有风险，依据是最新的那条 bad；
 * 4 有线是 unknown（项目目录读不了）→ 未知，依据是它；一条证据都没有 → 未知；
 * 5 最新的证据早于 14 天 → 待更新，依据是它；
 * 6 否则正常：依据是最新的证据；它若是「恢复了」且已超过 24 小时，换成最新的一条别的证据。
 */
export function healthOf(evidence: readonly Evidence[], now: Date): HealthView {
  const ordered = [...evidence].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const current = new Map<string, Evidence>();
  const recoveries = new Set<Evidence>();
  for (const e of ordered) {
    const prev = current.get(e.line)?.signal;
    if (e.signal === 'good' && (prev === 'bad' || prev === 'blocked')) recoveries.add(e);
    current.set(e.line, e);
  }
  const lines = [...current.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const first = (signal: Evidence['signal']) => lines.find((e) => e.signal === signal);
  const blocked = first('blocked');
  if (blocked) return { health: 'blocked', basis: blocked, recovered: false };
  const bad = first('bad');
  if (bad) return { health: 'risk', basis: bad, recovered: false };
  const unreadable = first('unknown');
  if (unreadable) return { health: 'unknown', basis: unreadable, recovered: false };
  const newest = ordered.at(-1);
  if (!newest) return { health: 'unknown', basis: null, recovered: false };
  const age = now.getTime() - Date.parse(newest.at);
  if (age > STALE_MS) return { health: 'stale', basis: newest, recovered: false };
  if (!recoveries.has(newest)) return { health: 'ok', basis: newest, recovered: false };
  if (age <= RECOVERED_BASIS_MS) return { health: 'ok', basis: newest, recovered: true };
  const plain = [...ordered].reverse().find((e) => !recoveries.has(e));
  return { health: 'ok', basis: plain ?? newest, recovered: false };
}

/** 本地仓库做到一半的操作（合并、变基、拣选提交、撤销提交）。 */
export type RepoOperation = 'merge' | 'rebase' | 'cherry-pick' | 'revert';

/** 只读地看项目目录得到的样子：读不了、有冲突的文件（git 给的相对路径）、做到一半的操作。 */
export interface RepoState {
  readable: boolean;
  conflicts: string[];
  inProgress: RepoOperation | null;
}

const OPERATION_TEXT: Record<RepoOperation, string> = { merge: '合并', rebase: '变基', 'cherry-pick': '拣选提交', revert: '撤销提交' };
/** 依据里最多列几个冲突文件的路径。 */
const CONFLICT_PATHS = 3;
export const REPO_UNREADABLE_TEXT = '项目目录读不了（不是 git 仓库，或者打不开）';

/** `git ls-files -u -z` 的输出：没合完的文件（每个文件有几个阶段就有几行，只算一个），按 git 给的次序。 */
export function parseUnmerged(out: string): string[] {
  const paths = out.split('\0').flatMap((entry) => (entry === '' ? [] : [entry.slice(entry.indexOf('\t') + 1)]));
  return [...new Set(paths)];
}

/**
 * 仓库这一条依据的话：有冲突的文件写几个、头三个路径；只有做到一半的操作写是哪一种；都没有为 null。
 * doneText 是处理完以后「恢复了」那一条的话。
 */
export function repoTrouble(state: Pick<RepoState, 'conflicts' | 'inProgress'>): { text: string; doneText: string } | null {
  const n = state.conflicts.length;
  if (n > 0) {
    const shown = state.conflicts.slice(0, CONFLICT_PATHS).map(externalText).join('、');
    return { text: `有 ${n} 个文件的合并冲突没解决：${shown}${n > CONFLICT_PATHS ? ' 等' : ''}`, doneText: '合并冲突解决了' };
  }
  if (!state.inProgress) return null;
  const op = OPERATION_TEXT[state.inProgress];
  return { text: `${op}做到一半，${state.inProgress === 'merge' ? '还没提交' : '还没做完'}`, doneText: `做到一半的${op}处理完了` };
}
