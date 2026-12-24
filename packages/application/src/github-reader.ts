import { GITHUB_API, ISSUE_PAGES, type IssueSnap, type RepoRef, type RunSnap } from '@paldock/domain';
import { redact } from './redact.js';

/**
 * P5 第三片：GitHub 巡检的读取器，只读（监督审 X3–X6）。
 * - 请求只发往 https://api.github.com；令牌只跟着发往这里的请求。
 * - 重定向不自动跟：301 只在目标还是 api.github.com 时跟一次，并告诉调用方地址变了；别的一律当失败。
 * - 响应有超时和大小上限（读响应体也守超时，读到一半断了当失败）；字段逐个验类型，只留用得到的几个，多出来的不要。
 * - 每个请求发之前问一次 permit（调用方当场记数，翻页、跟重定向都算）；不许就停，报「次数用完」。
 * - 404 不猜（X4）；403 / 429 带限次的信号就报「限了次数」和恢复时刻，到点前不再发（X6，调用方管）。
 * 报错文字里不出现令牌（走 redact）。
 */

/** 只用到 fetch 的这几样，用例换成假的。 */
export type GithubFetch = (url: string, init: { headers: Record<string, string>; redirect: 'manual'; signal: AbortSignal }) => Promise<Response>;

export interface GithubReaderOptions {
  fetch?: GithubFetch;
  /** 一次请求的超时（缺省 15 秒）。 */
  timeoutMs?: number;
  /** 一个响应最多读这么多字节（缺省 4 MiB：issue 的正文也在响应里）。 */
  maxBytes?: number;
  now?: () => Date;
}

export interface Rate {
  remaining: number | null;
  reset: string | null;
}

export type ReadFail =
  | { kind: 'not_found'; reason: string }
  | { kind: 'limited'; reason: string; until: string }
  /** 调用方不许再发（这一小时的次数用完了）。 */
  | { kind: 'budget'; reason: string }
  /** 401：令牌不能用。 */
  | { kind: 'unauthorized'; reason: string }
  /** offline：请求没到 GitHub（多半是这台电脑的网断了），不是这个项目有问题。 */
  | { kind: 'failed'; reason: string; offline?: true };

/** 每个请求发之前问一次；返回 false 就不发。 */
export type Permit = () => boolean;

export type ReadResult<T> = ({ ok: true; data: T; etag: string | null; notModified: boolean } | ({ ok: false } & ReadFail)) & {
  /** 这次一共发了几个请求（翻页、跟一次重定向都算），预算按它记。 */
  requests: number;
  /** 跟过一次 301：仓库可能改名或搬了。 */
  moved: boolean;
  rate: Rate;
  /** GitHub 响应的 Date 头（ISO）；没有为 null。打底时刻和 since 用它，不用本机的钟。 */
  date: string | null;
};

export interface RepoInfo {
  defaultBranch: string;
  private: boolean;
}

/** truncated：读满三页还有下一页，更早更新的没读到。 */
export type IssuesResult = ReadResult<IssueSnap[]> & { truncated?: boolean };

const API_HEAD = `${GITHUB_API}/`;
const NOT_FOUND = '读不到：仓库是私有的，或者地址不对。';
const NO_RATE: Rate = { remaining: null, reset: null };

type Json = Record<string, unknown>;
/** 读到了但格式不对：当失败，次数照记。 */
const malformed = (r: { requests: number; moved: boolean; rate: Rate; date: string | null }): ReadResult<never> => ({ ok: false, kind: 'failed', reason: 'GitHub 返回的格式不对。', requests: r.requests, moved: r.moved, rate: r.rate, date: r.date });

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';
const int = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/** 网址按项目里记的仓库名自己拼，不用接口给的：仓库改过名时接口给的是新名字，和项目对不上就没有链接了；旧名字 GitHub 会自己跳过去。 */
const webUrl = ({ owner, repo }: RepoRef, path: string): string => `https://github.com/${owner}/${repo}/${path}`;

/** issue 接口的一条；字段不对的整条不要。 */
function issueOf(v: unknown, ref: RepoRef): IssueSnap | null {
  if (!isObj(v) || !int(v.number) || !str(v.title) || !str(v.state) || !str(v.created_at) || !str(v.updated_at)) return null;
  const labels = Array.isArray(v.labels) ? v.labels.flatMap((l) => (str(l) ? [l] : isObj(l) && str(l.name) ? [l.name] : [])) : [];
  const assignees = Array.isArray(v.assignees) ? v.assignees.flatMap((a) => (isObj(a) && str(a.login) ? [a.login] : [])) : [];
  const isPr = isObj(v.pull_request);
  return { number: v.number, isPr, title: v.title, state: v.state, labels, assignees, createdAt: v.created_at, updatedAt: v.updated_at, url: webUrl(ref, `${isPr ? 'pull' : 'issues'}/${v.number}`) };
}

/**
 * 这次运行的代码是不是别的仓库的（fork 发来的 PR）：分支同名也不是本仓库的分支。和运行自己带的 repository 比，仓库改过名也对得上；
 * head_repository 是 null（fork 删了）算别的仓库；响应里根本没有这一项才当本仓库的。
 */
function fromElsewhere(v: Json, ref: RepoRef): boolean {
  if (v.head_repository === undefined) return false;
  const nameOf = (repo: unknown) => (isObj(repo) && str(repo.full_name) ? repo.full_name.toLowerCase() : null);
  return nameOf(v.head_repository) !== (nameOf(v.repository) ?? `${ref.owner}/${ref.repo}`.toLowerCase());
}

/** Actions 运行的一次；字段不对的、别的仓库来的整条不要。 */
function runOf(v: unknown, ref: RepoRef): RunSnap | null {
  if (!isObj(v) || !int(v.id) || !int(v.workflow_id) || !str(v.status) || !str(v.created_at) || !str(v.head_sha)) return null;
  if (v.updated_at !== undefined && !str(v.updated_at)) return null;
  if (v.conclusion !== null && !str(v.conclusion)) return null;
  if (fromElsewhere(v, ref)) return null;
  return {
    id: v.id,
    workflowId: v.workflow_id,
    workflowName: str(v.name) ? v.name : '',
    branch: str(v.head_branch) ? v.head_branch : '',
    status: v.status,
    conclusion: v.conclusion,
    createdAt: v.created_at,
    updatedAt: str(v.updated_at) ? v.updated_at : v.created_at,
    headSha: v.head_sha,
    url: webUrl(ref, `actions/runs/${v.id}`),
  };
}

/** Link 头里 rel="next" 的地址，只认 api.github.com 上的。 */
function nextPage(link: string | null): string | null {
  const m = link ? /<([^>]+)>;\s*rel="next"/.exec(link) : null;
  return m && m[1]!.startsWith(API_HEAD) ? m[1]! : null;
}

export class GithubReader {
  private readonly fetchImpl: GithubFetch;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly now: () => Date;

  constructor(options: GithubReaderOptions = {}) {
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
    this.now = options.now ?? (() => new Date());
  }

  /** 打开巡检时取一次：默认分支、是不是私有。不带令牌回 404 就是「读不到」。 */
  async repo(ref: RepoRef, token: string | null, permit: Permit = () => true): Promise<ReadResult<RepoInfo>> {
    const r = await this.get(`${GITHUB_API}/repos/${ref.owner}/${ref.repo}`, token, null, permit);
    if (!r.ok) return r;
    const body = r.data;
    if (!isObj(body) || !str(body.default_branch) || body.default_branch === '') return malformed(r);
    return { ...r, data: { defaultBranch: body.default_branch, private: body.private === true } };
  }

  /** 按更新时间读 issue（PR 在里面），最多三页；since 为空是打底那一次。etag 只用在第一页（带令牌时 304 不算次数）。 */
  async issues(ref: RepoRef, since: string | null, token: string | null, etag: string | null, permit: Permit = () => true): Promise<IssuesResult> {
    const query = new URLSearchParams({ state: 'all', ...(since ? { since } : {}), sort: 'updated', direction: 'desc', per_page: '100' });
    let url: string | null = `${GITHUB_API}/repos/${ref.owner}/${ref.repo}/issues?${query}`;
    const items: IssueSnap[] = [];
    let first: ReadResult<unknown> | undefined;
    let requests = 0;
    let moved = false;
    for (let page = 0; url && page < ISSUE_PAGES; page += 1) {
      const r: ReadResult<unknown> & { link?: string | null } = await this.get(url, token, page === 0 ? etag : null, permit);
      requests += r.requests;
      moved ||= r.moved;
      first ??= r;
      if (!r.ok) return { ...r, requests, moved };
      if (r.notModified) return { ...r, data: [], requests, moved };
      if (!Array.isArray(r.data)) return malformed({ requests, moved, rate: r.rate, date: r.date });
      items.push(...r.data.flatMap((v) => issueOf(v, ref) ?? []));
      url = nextPage(r.link ?? null);
    }
    const head = first as Extract<ReadResult<unknown>, { ok: true }>;
    return { ok: true, data: items, truncated: url !== null, etag: head.etag, notModified: false, requests, moved, rate: head.rate, date: head.date };
  }

  /** 一个分支最近 20 次 Actions 运行。 */
  async runs(ref: RepoRef, branch: string, token: string | null, etag: string | null, permit: Permit = () => true): Promise<ReadResult<RunSnap[]>> {
    const query = new URLSearchParams({ branch, per_page: '20' });
    const r = await this.get(`${GITHUB_API}/repos/${ref.owner}/${ref.repo}/actions/runs?${query}`, token, etag, permit);
    if (!r.ok || r.notModified) return r.ok ? { ...r, data: [] } : r;
    const list = isObj(r.data) ? r.data.workflow_runs : undefined;
    if (!Array.isArray(list)) return malformed(r);
    return { ...r, data: list.flatMap((v) => runOf(v, ref) ?? []) };
  }

  /** 发一个 GET；301 到 api.github.com 跟一次，别的重定向当失败。 */
  private async get(url: string, token: string | null, etag: string | null, permit: Permit): Promise<ReadResult<unknown> & { link?: string | null }> {
    let target = url;
    let moved = false;
    for (let hop = 0; ; hop += 1) {
      if (!permit()) return { ok: false, kind: 'budget', reason: '这一小时的次数用完了。', requests: hop, moved, rate: NO_RATE, date: null };
      const sent = await this.once(target, token, etag);
      if (!('response' in sent)) return { ok: false, kind: 'failed', reason: sent.reason, ...(sent.offline ? { offline: true as const } : {}), requests: hop + 1, moved, rate: NO_RATE, date: null };
      const res = sent.response;
      const rate = this.rateOf(res);
      const dateMs = Date.parse(res.headers.get('date') ?? '');
      const base = { requests: hop + 1, moved, rate, date: Number.isNaN(dateMs) ? null : new Date(dateMs).toISOString() };
      if (res.status === 301 && hop === 0) {
        const location = res.headers.get('location') ?? '';
        if (location.startsWith(API_HEAD)) {
          target = location;
          moved = true;
          continue;
        }
      }
      if (res.status >= 300 && res.status < 400 && res.status !== 304) return { ok: false, kind: 'failed', reason: `GitHub 让转到别处（${res.status}），没有跟过去。`, ...base };
      if (res.status === 304) return { ok: true, data: null, etag, notModified: true, ...base };
      if (res.status === 404) return { ok: false, kind: 'not_found', reason: NOT_FOUND, ...base };
      if (res.status === 401) return { ok: false, kind: 'unauthorized', reason: '令牌不能用（GitHub 回了 401）。', ...base };
      const limited = this.limitedUntil(res, rate);
      if (limited) return { ok: false, kind: 'limited', reason: 'GitHub 限了次数。', until: limited, ...base };
      if (res.status !== 200) return { ok: false, kind: 'failed', reason: `GitHub 回了 ${res.status}。`, ...base };
      const body = await this.body(res);
      if ('problem' in body) return { ok: false, kind: 'failed', reason: body.problem, ...base };
      return { ok: true, data: body.value, etag: res.headers.get('etag'), notModified: false, link: res.headers.get('link'), ...base };
    }
  }

  private async once(url: string, token: string | null, etag: string | null): Promise<{ response: Response } | { reason: string; offline?: true }> {
    if (!url.startsWith(API_HEAD)) return { reason: '只连 api.github.com。' };
    const headers: Record<string, string> = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'PalDock' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (etag && token) headers['if-none-match'] = etag;
    try {
      return { response: await this.fetchImpl(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs) }) };
    } catch (error) {
      return { reason: this.unreachable(error), offline: true };
    }
  }

  /**
   * 连不上时照实说是连不上 api.github.com（监督答复一第 4 条）：超时一句，别的带系统给的错误码（Node 的 fetch 把它放在 cause 里），
   * 没有错误码才用报错原文（去掉令牌，截到 200 字）。
   */
  private unreachable(error: unknown): string {
    if (error instanceof Error && error.name === 'TimeoutError') return `连不上 api.github.com：等了 ${Math.round(this.timeoutMs / 1000)} 秒没有回应。`;
    const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
    const why = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(code) ? code : redact(error instanceof Error ? error.message : String(error)).slice(0, 200);
    return `连不上 api.github.com（${why}）。`;
  }

  private rateOf(res: Response): Rate {
    const remaining = Number.parseInt(res.headers.get('x-ratelimit-remaining') ?? '', 10);
    const reset = Number.parseInt(res.headers.get('x-ratelimit-reset') ?? '', 10);
    return { remaining: Number.isFinite(remaining) ? remaining : null, reset: Number.isFinite(reset) ? new Date(reset * 1000).toISOString() : null };
  }

  /** 403 / 429 带限次信号：剩余 0 等到 reset；有 retry-after 等那么久；429 什么都没给等一分钟。 */
  private limitedUntil(res: Response, rate: Rate): string | null {
    if (res.status !== 403 && res.status !== 429) return null;
    if (rate.remaining === 0 && rate.reset) return rate.reset;
    const after = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
    if (Number.isFinite(after) && after >= 0) return new Date(this.now().getTime() + after * 1000).toISOString();
    return res.status === 429 ? new Date(this.now().getTime() + 60_000).toISOString() : null;
  }

  /** 读响应体：守大小上限和自己的超时，读到一半断了、太大、不是 JSON 各一句。 */
  private async body(res: Response): Promise<{ value: unknown } | { problem: string }> {
    const reader = res.body?.getReader();
    if (!reader) return { problem: '返回的内容是空的。' };
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), this.timeoutMs)));
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const step = await Promise.race([reader.read(), timeout]);
        if (step === 'timeout') {
          void reader.cancel().catch(() => {});
          return { problem: '读返回的内容超时了。' };
        }
        if (step.done) break;
        size += step.value.byteLength;
        if (size > this.maxBytes) {
          void reader.cancel().catch(() => {});
          return { problem: '返回的内容太大。' };
        }
        chunks.push(step.value);
      }
    } catch (error) {
      return { problem: `返回的内容读到一半断了：${redact(error instanceof Error ? error.message : String(error)).slice(0, 200)}` };
    } finally {
      clearTimeout(timer);
    }
    try {
      return { value: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
    } catch {
      return { problem: '返回的不是 JSON。' };
    }
  }
}
