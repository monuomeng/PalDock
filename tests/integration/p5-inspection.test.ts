/**
 * P5 第三片项目管家：巡检服务（宿主这一侧，监督审 X1–X14）。离线：假的 GitHub（换掉 fetch），真的库，不连网。
 */
import { GithubReader, InspectionService, voidAfterRestore, type GithubFetch } from '@paldock/application';
import type { InspectionHitRecord } from '@paldock/contracts';
import { NO_ORIGIN, NOT_GITHUB, type RepoState } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const T0 = Date.parse('2026-12-22T06:00:00.000Z');
const MIN = 60_000;
let now = T0;
let store: Store;

interface FakeIssue {
  number: number;
  title: string;
  created_at: string;
  updated_at: string;
  html_url: string;
  state: string;
  labels: { name: string }[];
  assignees: { login: string }[];
  pull_request?: { url: string };
}
interface FakeRun {
  id: number;
  workflow_id: number;
  name: string;
  head_branch: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  updated_at: string;
  head_sha: string;
  html_url: string;
}

/** 假的 GitHub：issue 和运行放在数组里，测试随时改；记下每个请求（网址、带没带令牌）。 */
class FakeGithub {
  issues: FakeIssue[] = [];
  runs: FakeRun[] = [];
  repoStatus = 200;
  /** issue 接口回这个状态（不是 200 时）。 */
  issuesStatus = 200;
  /** Actions 接口回这个状态（不是 200 时）。 */
  runsStatus = 200;
  /** 认得的仓库（owner/repo）。 */
  repos = new Set(['acme/shop']);
  /** 他电脑的钟比 GitHub 快多少毫秒（GitHub 的钟 = now - skew）。 */
  skew = 0;
  /** 下一个请求回这个（一次性）。 */
  next: (() => Response) | null = null;
  /** 每个请求先等这个（模拟慢的网络）。 */
  gate: Promise<void> | null = null;
  readonly sent: { url: string; auth: string | undefined }[] = [];
  readonly fetch: GithubFetch = async (url, init) => {
    this.sent.push({ url, auth: init.headers.authorization });
    const once = this.next;
    this.next = null;
    if (once) return once();
    if (this.gate) await this.gate;
    const path = new URL(url).pathname;
    const query = new URL(url).searchParams;
    const headers = { 'x-ratelimit-remaining': '50', 'x-ratelimit-reset': String(Math.floor(now / 1000) + 3600), etag: '"e"', date: new Date(now - this.skew).toUTCString() };
    const ok = (body: unknown, extra: Record<string, string> = {}) => new Response(JSON.stringify(body), { status: 200, headers: { ...headers, ...extra } });
    const m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path);
    if (!m || !this.repos.has(`${m[1]}/${m[2]}`)) return new Response('{}', { status: 404 });
    const rest = m[3] ?? '';
    if (rest === '') return this.repoStatus === 200 ? ok({ default_branch: this.defaultBranch, private: false }) : new Response('{}', { status: this.repoStatus });
    if (rest === '/issues') {
      if (this.issuesStatus !== 200) return new Response('{}', { status: this.issuesStatus });
      const since = query.get('since');
      const list = this.issues.filter((i) => !since || Date.parse(i.updated_at) >= Date.parse(since)).sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
      const page = Number(query.get('page') ?? '1');
      const slice = list.slice((page - 1) * 100, page * 100);
      const next = list.length > page * 100 ? { link: `<https://api.github.com${path}?${new URLSearchParams({ ...Object.fromEntries(query), page: String(page + 1) })}>; rel="next"` } : {};
      return ok(slice, next);
    }
    if (rest === '/actions/runs' && this.runsStatus !== 200) return new Response('{}', { status: this.runsStatus });
    if (rest === '/actions/runs') return ok({ workflow_runs: this.runs.filter((r) => r.head_branch === query.get('branch')) });
    return new Response('{}', { status: 500 });
  };
  defaultBranch = 'main';
  /** GitHub 那边现在几点（ISO）。 */
  githubNow = () => new Date(now - this.skew).toISOString();

  addIssue(number: number, over: Partial<FakeIssue> = {}) {
    const at = this.githubNow();
    this.issues.push({ number, title: `issue ${number}`, created_at: at, updated_at: at, html_url: `https://github.com/acme/shop/issues/${number}`, state: 'open', labels: [], assignees: [], ...over });
  }
  addRun(id: number, conclusion: string | null, over: Partial<FakeRun> = {}) {
    const at = this.githubNow();
    this.runs.push({ id, workflow_id: 7, name: 'CI', head_branch: 'main', status: conclusion ? 'completed' : 'in_progress', conclusion, created_at: at, updated_at: at, head_sha: 'abc1234', html_url: `https://github.com/acme/shop/actions/runs/${id}`, ...over });
  }
  /** 重跑同一次运行：编号不变，先变成没跑完，done 时给结论。 */
  rerun(id: number, conclusion: string | null) {
    const run = this.runs.find((r) => r.id === id)!;
    Object.assign(run, { status: conclusion ? 'completed' : 'in_progress', conclusion, updated_at: this.githubNow() });
  }
  count = () => this.sent.length;
}

let github: FakeGithub;
let batches: InspectionHitRecord[][];
let trouble: string[];
let logs: string[];
let remote: string | null;
const tokens = new Map<string, string>();

/** 本地仓库读到的样子；null 时真的去读 git（缺省当成干净的仓库，项目目录是假的）。 */
let repo: RepoState | null;

function service() {
  return new InspectionService({
    ...(repo ? { repoState: async () => repo! } : {}),
    store,
    reader: new GithubReader({ fetch: github.fetch, now: () => new Date(now) }),
    remoteOf: async () => remote,
    token: async (name) => tokens.get(name) ?? null,
    lastCommit: async () => ({ sha: 'c0ffee0000000000000000000000000000000000', at: new Date(T0 - 60 * MIN).toISOString() }),
    onHits: (_ws, hits) => batches.push(hits),
    onTrouble: (_ws, what, reason) => trouble.push(`${what}:${reason}`),
    log: (m) => logs.push(m),
    now: () => new Date(now),
  });
}

beforeEach(async () => {
  now = T0;
  store = await openStore(':memory:', () => new Date(now));
  github = new FakeGithub();
  batches = [];
  trouble = [];
  logs = [];
  remote = 'git@github.com:acme/shop.git';
  repo = { readable: true, conflicts: [], inProgress: null };
  tokens.clear();
});
afterEach(() => store.close());

const project = (name = '商城后台') => store.tasks.ensureWorkspace(name, `D:/${name}`).id;
const later = (minutes: number) => (now += minutes * MIN);
/** 整个库的所有文字列拼起来（找令牌、找外部原文用）。 */
function dump(): string {
  const tables = store.db.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`).map((t) => t.name);
  return tables.map((t) => JSON.stringify(store.db.all(`SELECT * FROM "${t}"`))).join('\n');
}

describe('打开巡检（X1、X2、X4、X8）', () => {
  it('没打开的项目一次请求都不发；地址不是 github.com 也不发', async () => {
    const ws = project();
    const s = service();
    await s.tick();
    expect(await s.checkNow(ws)).toBe('这个项目还没打开巡检。');
    for (const url of ['https://gitlab.com/acme/shop.git', 'https://github.example.com/acme/shop', null]) {
      remote = url;
      // 根本没有 origin 时照实说没有地址（审 6dc39c6 小的 1）
      expect(await s.enable(ws)).toEqual({ ok: false, text: url === null ? NO_ORIGIN : NOT_GITHUB });
    }
    expect(github.count()).toBe(0);
    expect(store.inspection.source(ws)).toBeNull();
  });

  it('打开：取一次默认分支，紧接着查一次当底子；已有的 issue、已经红着的检查都不出命中；地址里的令牌不进库', async () => {
    const ws = project();
    remote = 'https://x-access-token:ghp_abcdefabcdefabcdefabcdefABCD@github.com/acme/shop.git';
    github.addIssue(1);
    github.addIssue(2, { pull_request: { url: 'x' } });
    github.addRun(100, 'failure');
    const r = await service().enable(ws, { login: 'me' });
    expect(r).toEqual({ ok: true, text: '第一次查过了，以后有新的才告诉你。' });
    expect(github.sent.map((x) => new URL(x.url).pathname)).toEqual(['/repos/acme/shop', '/repos/acme/shop/issues', '/repos/acme/shop/actions/runs']);
    expect(new URL(github.sent[1]!.url).searchParams.has('since')).toBe(false);
    expect(github.sent.every((x) => x.url.startsWith('https://api.github.com/') && x.auth === undefined)).toBe(true);
    expect(batches).toEqual([]);
    expect(store.inspection.hits(ws, 10)).toEqual([]);
    expect(store.inspection.source(ws)).toMatchObject({ enabled: true, owner: 'acme', repo: 'shop', defaultBranch: 'main', login: 'me', baselineAt: new Date(T0).toISOString(), lastResult: 'ok' });
    expect(store.inspection.lines(ws)).toMatchObject([{ branch: 'main', workflowId: 7, state: 'red', prevState: null }]);
    expect(store.inspection.unauthRequestsSince(new Date(T0 - MIN).toISOString())).toBe(3);
    expect(dump()).not.toContain('ghp_');
  });

  it('从备份恢复以后重新打底（P6-02）：恢复之前的变化不报，之后新的照报', async () => {
    const ws = project();
    github.addIssue(1);
    const s = service();
    await s.enable(ws, { login: 'me' });
    later(120);
    github.addIssue(2);
    github.addRun(100, 'failure');
    const record = voidAfterRestore(store, new Date(now), null);
    expect(record.summary.inspections).toBe(1);
    await s.checkNow(ws);
    expect(batches).toEqual([]);
    expect(store.inspection.source(ws)!.baselineAt).toBe(new Date(now).toISOString());
    later(120);
    github.addIssue(3);
    await s.checkNow(ws);
    expect(batches.flat().map((h) => h.number)).toEqual([3]);
  });

  it('不带令牌读到 404：说读不到、给加令牌的路，不打开，之后不再试', async () => {
    const ws = project();
    github.repoStatus = 404;
    const s = service();
    const r = await s.enable(ws);
    expect(r.ok).toBe(false);
    expect(r.text).toContain('读不到：仓库是私有的，或者地址不对。');
    expect(store.inspection.source(ws)).toMatchObject({ enabled: false, lastResult: 'not_found' });
    later(120);
    await s.tick();
    expect(github.count()).toBe(1);
  });

  it('加了令牌再打开：请求带 Authorization；令牌原文不进库', async () => {
    const ws = project();
    github.repoStatus = 404;
    const s = service();
    await s.enable(ws);
    tokens.set('paldock/github/商城后台', 'ghp_secretsecretsecretsecret1234');
    expect(s.configure(ws, { credential: 'paldock/github/商城后台' }).ok).toBe(true);
    github.repoStatus = 200;
    expect((await s.enable(ws)).ok).toBe(true);
    expect(github.sent.slice(1).every((x) => x.auth === 'Bearer ghp_secretsecretsecretsecret1234')).toBe(true);
    expect(dump()).not.toContain('ghp_secret');
    expect(store.inspection.unauthRequestsSince(new Date(T0 - MIN).toISOString())).toBe(1);
  });
});

describe('命中怎么算（X8–X13）', () => {
  it('新 issue、新 PR、指派给我、检查失败合成一批；外部文字清过截到 120 字；接口给的网址一律不用', async () => {
    const ws = project();
    github.addIssue(1);
    github.addRun(100, 'success');
    const s = service();
    await s.enable(ws, { login: 'Me' });
    later(16);
    github.addIssue(3, { title: `导出\u200b乱码\u202e${'字'.repeat(200)}`, labels: [{ name: 'bug' }] });
    github.addIssue(4, { pull_request: { url: 'x' }, html_url: 'https://evil.io/acme/shop/pull/4' });
    github.issues[0]!.assignees = [{ login: 'me' }];
    github.issues[0]!.updated_at = new Date(now).toISOString();
    github.addRun(101, 'failure');
    expect(await s.checkNow(ws)).toBe('查了：新 issue 1、新 PR 1、Actions 失败 1。');
    expect(batches).toHaveLength(1);
    const [batch] = batches;
    expect(batch!.map((h) => [h.kind, h.stableKey])).toEqual([
      ['assigned', 'issue:1'],
      ['new_issue', 'issue:3'],
      ['new_pr', 'pr:4'],
      ['check_failed', 'check:main:7'],
    ]);
    const issue3 = batch!.find((h) => h.number === 3)!;
    expect(issue3.title.startsWith('导出乱码')).toBe(true);
    expect([...issue3.title]).toHaveLength(120);
    expect(batch!.find((h) => h.number === 4)!.url).toBe('https://github.com/acme/shop/pull/4');
    expect(batch!.find((h) => h.kind === 'check_failed')).toMatchObject({ number: 101, workflow: 'CI', branch: 'main', url: 'https://github.com/acme/shop/actions/runs/101' });
    // 第二次查：since 往前留了一分钟，接缝处的条目靠见过的编号去重
    expect(new URL(github.sent.at(-2)!.url).searchParams.get('since')).toBe(new Date(T0 - MIN).toISOString());
    later(16);
    expect(await s.checkNow(ws)).toBe('查了：新 issue 0、新 PR 0、Actions 失败 0。');
    expect(batches).toHaveLength(1);
  });

  it('检查结果：红着不重复说，点了知道了也不说，恢复说一次；健康跟着变，依据能点开', async () => {
    const ws = project();
    github.addRun(100, 'success');
    const s = service();
    await s.enable(ws);
    expect(await s.health(ws)).toMatchObject({ health: 'ok', recovered: false });
    later(16);
    github.addRun(101, 'failure');
    await s.tick();
    const failed = batches.flat().find((h) => h.kind === 'check_failed')!;
    expect(await s.health(ws)).toMatchObject({ health: 'risk', basis: { kind: 'check', ref: 'https://github.com/acme/shop/actions/runs/101' } });
    later(16);
    github.addRun(102, 'timed_out');
    await s.tick();
    store.inspection.acknowledgeHit(failed.id);
    later(16);
    github.addRun(103, 'failure');
    github.addRun(104, 'cancelled');
    await s.tick();
    expect(batches.flat().map((h) => h.kind)).toEqual(['check_failed']);
    later(16);
    github.addRun(105, 'success');
    await s.tick();
    expect(batches.flat().map((h) => h.kind)).toEqual(['check_failed', 'check_recovered']);
    expect(await s.health(ws)).toMatchObject({ health: 'ok', recovered: true, basis: { ref: 'https://github.com/acme/shop/actions/runs/105' } });
    later(25 * 60);
    expect(await s.health(ws)).toMatchObject({ health: 'ok', recovered: false });
  });
});

describe('次数和时间（X5–X7）', () => {
  it('间隔：1 个项目 15 分钟；6 个不带令牌的项目 18 分钟；带令牌的固定 15', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map(project);
    const s = service();
    await s.enable(ids[0]!);
    expect(s.intervalMinutes(store.inspection.source(ids[0]!)!)).toBe(15);
    for (const id of ids.slice(1)) {
      later(10);
      await s.enable(id);
    }
    expect(s.intervalMinutes(store.inspection.source(ids[0]!)!)).toBe(18);
    s.configure(ids[0]!, { credential: 'k' });
    expect(s.intervalMinutes(store.inspection.source(ids[0]!)!)).toBe(15);
    expect(s.intervalMinutes(store.inspection.source(ids[1]!)!)).toBe(15);
  });

  it('没到点不查；到点查一次；重开以后只查一次，不补错过的', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    const base = github.count();
    later(14);
    await s.tick();
    expect(github.count()).toBe(base);
    later(1);
    await s.tick();
    expect(github.count()).toBe(base + 2);
    // 睡了三个小时：重开以后看一次，只查一次
    later(180);
    const again = service();
    again.start();
    await new Promise((r) => setTimeout(r, 20));
    again.stop();
    expect(github.count()).toBe(base + 4);
    await again.tick();
    expect(github.count()).toBe(base + 4);
  });

  it('不带令牌的预算：这一小时快满了就不发，「查一次」照实说', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    store.inspection.recordRequests('other', false, 36);
    later(16);
    const before = github.count();
    expect(await s.checkNow(ws)).toBe('这一小时不带令牌的 40 次快用完了，过一会儿再查。');
    await s.tick();
    expect(github.count()).toBe(before);
    later(61);
    await s.tick();
    expect(github.count()).toBe(before + 2);
  });

  it('限了次数：停到恢复时刻，不算故障、不通知；到点以后照常', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    later(16);
    const reset = Math.floor((now + 30 * MIN) / 1000);
    github.next = () => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } });
    const text = await s.checkNow(ws);
    expect(text).toMatch(/^GitHub 限了次数，\d\d:\d\d 恢复。$/);
    expect(store.inspection.source(ws)).toMatchObject({ lastResult: 'limited', limitedUntil: new Date(reset * 1000).toISOString(), failingSince: null });
    expect(trouble).toEqual([]);
    const before = github.count();
    later(20);
    await s.tick();
    expect(await s.checkNow(ws)).toBe(text);
    expect(github.count()).toBe(before);
    later(11);
    await s.tick();
    expect(github.count()).toBe(before + 2);
    expect(store.inspection.source(ws)).toMatchObject({ lastResult: 'ok', limitedUntil: null });
  });

  it('查失败：第一次说一次，连着失败不再说，查成了说一次恢复；下次照常查', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    for (let i = 0; i < 2; i += 1) {
      later(16);
      github.next = () => new Response('{}', { status: 502 });
      expect(await s.checkNow(ws)).toBe('这次没查成：GitHub 回了 502。');
    }
    expect(trouble).toEqual(['failing:GitHub 回了 502。']);
    later(16);
    await s.tick();
    expect(trouble).toEqual(['failing:GitHub 回了 502。', 'recovered:']);
    expect(store.inspection.source(ws)).toMatchObject({ lastResult: 'ok', failingSince: null });
  });
});

describe('健康的其余证据', () => {
  it('没接巡检时按最新提交；他改了阶段算一条证据；14 天没有新证据是待更新', async () => {
    const ws = project();
    const s = service();
    expect(await s.health(ws)).toMatchObject({ health: 'ok', basis: { kind: 'commit', ref: 'c0ffee0000000000000000000000000000000000' } });
    store.inspection.setStage(ws, 'released');
    expect(await s.health(ws)).toMatchObject({ health: 'ok', basis: { kind: 'stage', ref: 'stage:released' } });
    later(14 * 24 * 60 - 1);
    expect(await s.health(ws)).toMatchObject({ health: 'ok', basis: { kind: 'stage' } });
    later(2);
    expect(await s.health(ws)).toMatchObject({ health: 'stale', basis: { kind: 'stage' } });
  });
});

/** 滑动一小时里不带令牌的请求数的最大值（按库里记的每一次算）。 */
function maxUnauthPerHour(): number {
  const rows = store.db.all<{ at: string; count: number }>(`SELECT at, count FROM inspection_requests WHERE authed = 0 ORDER BY at`);
  return rows.reduce((max, r) => Math.max(max, rows.filter((x) => Date.parse(x.at) <= Date.parse(r.at) && Date.parse(x.at) > Date.parse(r.at) - 60 * MIN).reduce((n, x) => n + x.count, 0)), 0);
}
const unauthSent = () => github.sent.filter((x) => x.auth === undefined).length;

describe('监督审 b96cea1 量到的场景（Y1–Y10）', () => {
  it('Y1 重跑同一次运行：失败、重跑又失败、再重跑通过，只出失败和恢复两张；健康是正常', async () => {
    const ws = project();
    github.addRun(100, 'success');
    const s = service();
    await s.enable(ws);
    later(16);
    github.addRun(101, 'failure');
    await s.tick();
    later(16);
    github.rerun(101, null);
    await s.tick();
    later(16);
    github.rerun(101, 'failure');
    await s.tick();
    later(16);
    github.rerun(101, null);
    await s.tick();
    later(16);
    github.rerun(101, 'success');
    await s.tick();
    expect(batches.flat().map((h) => h.kind)).toEqual(['check_failed', 'check_recovered']);
    expect(store.inspection.lines(ws)).toMatchObject([{ state: 'green', lastRunId: 101, prevState: 'red' }]);
    expect(await s.health(ws)).toMatchObject({ health: 'ok', recovered: true });
  });

  it('Y2 关了再开、关着时变红：只回「第一次查过了」，不出失败；后来加的分支第一次读也当底子；底子以后新出现的工作流红了照说', async () => {
    const ws = project();
    github.addRun(100, 'success');
    const s = service();
    await s.enable(ws);
    s.disable(ws);
    later(60);
    github.addRun(101, 'failure');
    expect(await s.enable(ws)).toEqual({ ok: true, text: '第一次查过了，以后有新的才告诉你。' });
    expect(batches).toEqual([]);
    expect(await s.health(ws)).toMatchObject({ health: 'risk' });
    github.addRun(200, 'failure', { head_branch: 'release' });
    s.configure(ws, { branches: ['release'] });
    later(16);
    await s.tick();
    expect(batches).toEqual([]);
    later(16);
    github.addRun(300, 'failure', { workflow_id: 9, name: 'Lint' });
    await s.tick();
    expect(batches.flat().map((h) => [h.kind, h.stableKey])).toEqual([['check_failed', 'check:main:9']]);
  });

  it('Y3 每小时 40 次守得住：已用 36 时打开 250 条 issue 的仓库；剩 2 次时两个项目同时「查一次」；翻页、并发都算', async () => {
    const ws = project();
    for (let n = 1; n <= 250; n += 1) github.addIssue(n);
    store.inspection.recordRequests('other', false, 36);
    const s = service();
    const r = await s.enable(ws);
    // 已经打开；打底要 3 页 + 1 个分支，次数不够就排在后面，不白发（Z4、N1）
    expect(r).toEqual({ ok: true, text: '巡检打开了。这一小时的次数快用完了，第一次查排在后面，查完才开始报新的。' });
    expect(store.inspection.source(ws)).toMatchObject({ enabled: true, baselineAt: null });
    expect(maxUnauthPerHour()).toBe(37);
    expect(unauthSent()).toBe(1);

    later(61);
    const a = project('甲');
    const b = project('乙');
    github.issues = [];
    await s.enable(a);
    await s.enable(b);
    store.inspection.recordRequests('other', false, 40 - store.inspection.unauthRequestsSince(new Date(now - 60 * MIN).toISOString()) - 2);
    later(16);
    const before = unauthSent();
    const texts = await Promise.all([s.checkNow(a), s.checkNow(b)]);
    expect(unauthSent() - before).toBeLessThanOrEqual(2);
    expect(texts.filter((t) => t.startsWith('查了'))).toHaveLength(1);
    expect(maxUnauthPerHour()).toBeLessThanOrEqual(40);
    // 发出去的每一个都记了数
    expect(store.db.get<{ n: number }>(`SELECT sum(count) AS n FROM inspection_requests WHERE workspace_id <> 'other'`)!.n).toBe(github.count());
  });

  it('Y4 用 GitHub 的钟：电脑快 5 分钟、快 8 小时，打开以后建的 3 条新 issue 都报', async () => {
    for (const skew of [5 * MIN, 8 * 60 * MIN]) {
      github = new FakeGithub();
      github.skew = skew;
      batches = [];
      const ws = project(`快 ${skew}`);
      const s = service();
      await s.enable(ws);
      for (const n of [1, 2, 3]) {
        later(1);
        github.addIssue(n);
      }
      later(16);
      expect(await s.checkNow(ws), String(skew)).toBe('查了：新 issue 3、新 PR 0、Actions 失败 0。');
      expect(store.inspection.source(ws)!.baselineAt).toBe(new Date(T0 - skew).toISOString());
      now = T0;
    }
  });

  it('Y5 退出：stop 等正在跑的这一轮，之后关库没有没接住的报错', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    later(16);
    let release!: () => void;
    github.gate = new Promise((r) => (release = r));
    const ticking = s.tick();
    await new Promise((r) => setTimeout(r, 10));
    const stopping = s.stop();
    setTimeout(release, 30);
    await stopping;
    // stop 回来时这一轮已经跑完：之后关库，这一轮不会再碰库
    expect(store.inspection.source(ws)!.lastCheckedAt).toBe(new Date(now).toISOString());
    store.close();
    await expect(ticking).resolves.toBeUndefined();
    expect(logs.filter((m) => m.includes('failed'))).toEqual([]);
    store = await openStore(':memory:', () => new Date(now));
  });

  it('Y6 定时那一轮响应体读到一半断了：次数照记、时刻照记、说一次，不每分钟重试', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    const broken = () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('['));
            c.error(new Error('reset'));
          },
        }),
        { status: 200 },
      );
    later(16);
    const before = github.count();
    github.next = broken;
    await s.tick();
    expect(github.count() - before).toBe(1);
    expect(store.inspection.unauthRequestsSince(new Date(now - MIN).toISOString())).toBe(1);
    expect(store.inspection.source(ws)).toMatchObject({ lastResult: 'failed', lastCheckedAt: new Date(now).toISOString() });
    expect(trouble).toEqual(['failing:返回的内容读到一半断了：reset']);
    for (let i = 0; i < 5; i += 1) {
      later(1);
      await s.tick();
    }
    expect(github.count() - before).toBe(1);
  });

  it('Y7 换了 origin 再打开：所有请求去新仓库，旧仓库见过的和检查线清掉，重新打底', async () => {
    const ws = project();
    github.addIssue(1);
    github.addRun(100, 'failure');
    const s = service();
    await s.enable(ws);
    s.disable(ws);
    github.repos.add('acme/shop2');
    remote = 'https://github.com/acme/shop2.git';
    const before = github.count();
    github.runs = [];
    github.issues = [];
    expect((await s.enable(ws)).ok).toBe(true);
    expect(github.sent.slice(before).every((x) => new URL(x.url).pathname.startsWith('/repos/acme/shop2'))).toBe(true);
    expect(store.inspection.source(ws)).toMatchObject({ owner: 'acme', repo: 'shop2', enabled: true });
    expect(store.inspection.seen(ws).size).toBe(0);
    expect(store.inspection.lines(ws)).toEqual([]);
  });

  it('Y8 已打开的读到 404：巡检停了、说一次；状态分得出「读不到已停」', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    later(16);
    github.issuesStatus = 404;
    expect(await s.checkNow(ws)).toBe('巡检停了：读不到，仓库可能改成私有的了，或者地址不对。');
    expect(trouble).toEqual(['stopped:巡检停了：读不到，仓库可能改成私有的了，或者地址不对。']);
    expect(store.inspection.source(ws)).toMatchObject({ enabled: false, lastResult: 'not_found' });
    const before = github.count();
    later(60);
    await s.tick();
    expect(github.count()).toBe(before);
  });

  it('Y9 令牌：凭据名在但读不到，不发请求、说一次；401 停到他换令牌、说一次', async () => {
    const ws = project();
    const s = service();
    tokens.set('k1', 'ghp_firstfirstfirstfirst1234');
    await s.enable(ws);
    s.disable(ws);
    s.configure(ws, { credential: 'k1' });
    expect((await s.enable(ws)).ok).toBe(true);
    tokens.delete('k1');
    const before = github.count();
    for (let i = 0; i < 2; i += 1) {
      later(16);
      await s.tick();
    }
    expect(github.count()).toBe(before);
    expect(trouble).toEqual(['token:令牌读不到：系统凭据库里没有这一项了。换一个令牌，或者删掉令牌改成不带令牌查。这次没有查。']);
    expect(store.inspection.source(ws)!.lastResult).toBe('token_missing');

    tokens.set('k1', 'ghp_revokedrevokedrevoked1234');
    trouble = [];
    later(16);
    github.next = () => new Response('{}', { status: 401 });
    await s.tick();
    const after401 = github.count();
    for (let i = 0; i < 3; i += 1) {
      later(16);
      await s.tick();
    }
    expect(github.count()).toBe(after401);
    expect(trouble).toEqual(['token:令牌不能用（GitHub 回了 401）。巡检先停着，换一个令牌以后再查。']);
    tokens.set('k2', 'ghp_secondsecondsecond1234');
    s.configure(ws, { credential: 'k2' });
    later(16);
    await s.tick();
    expect(github.count()).toBeGreaterThan(after401);
    expect(github.sent.at(-1)!.auth).toBe('Bearer ghp_secondsecondsecond1234');
  });

  it('Y10、Y11 链接和关着的条目：链接按项目里记的仓库名自己拼（仓库改过名也有）；新建后已关掉的不出命中', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    later(1);
    github.addIssue(5, { html_url: 'https://github.com/acme/shop/../../evil/x' });
    github.addIssue(6, { state: 'closed' });
    github.addIssue(7, { html_url: 'https://github.com/acme-new/shop2/issues/7' });
    later(16);
    await s.tick();
    expect(batches.flat().map((h) => [h.number, h.url])).toEqual([
      [5, 'https://github.com/acme/shop/issues/5'],
      [7, 'https://github.com/acme/shop/issues/7'],
    ]);
  });

  it('Y12 后来才填用户名：老早指派给他的条目不会一条条冒出来', async () => {
    const ws = project();
    github.addIssue(1, { assignees: [{ login: 'me' }] });
    const s = service();
    await s.enable(ws);
    s.configure(ws, { login: 'me' });
    later(16);
    github.issues[0]!.updated_at = github.githubNow();
    await s.tick();
    later(16);
    github.addIssue(2);
    github.issues[0]!.updated_at = github.githubNow();
    github.issues[1]!.assignees = [{ login: 'me' }];
    await s.tick();
    expect(batches.flat().map((h) => [h.kind, h.number, h.assignedToMe])).toEqual([['new_issue', 2, true]]);
  });

  it('H2 改了用户名（或勾上「指派给我」）以后那一次查：这段时间新来的照常报，回执说清以前就有的被指派不单独报（审 6dc39c6）', async () => {
    const ws = project();
    github.addIssue(1);
    const s = service();
    await s.enable(ws);
    later(5);
    expect(s.configure(ws, { login: 'me' })).toEqual({ ok: true, text: '改好了。下一次查时，以前就有的条目被指派给你不单独报，新来的照常告诉你。' });
    later(1);
    github.addIssue(60, { labels: [{ name: 'p0' }] });
    github.issues[0]!.assignees = [{ login: 'me' }];
    github.issues[0]!.updated_at = github.githubNow();
    later(1);
    expect(await s.checkNow(ws)).toBe('查了：新 issue 1、新 PR 0、Actions 失败 0。');
    // 新来的 #60 报了；以前就有的 #1 这一轮被指派不报，之后再指派别的照常
    expect(batches.flat().map((h) => [h.kind, h.number])).toEqual([['new_issue', 60]]);
    later(16);
    github.addIssue(61);
    later(1);
    github.issues.find((i) => i.number === 60)!.assignees = [{ login: 'me' }];
    github.issues.find((i) => i.number === 60)!.updated_at = github.githubNow();
    await s.tick();
    expect(batches.flat().map((h) => [h.kind, h.number])).toEqual([['new_issue', 60], ['assigned', 60], ['new_issue', 61]]);
    // 只改标签这类不清底子：回执照旧
    expect(s.configure(ws, { watch: { issues: true, prs: true, assigned: true, actions: true, urgentLabels: ['p0'] } })).toEqual({ ok: true, text: '改好了。' });
  });

  it('Y13 分支名是外部文字：健康依据里清过，请求里用原文', async () => {
    const ws = project();
    github.defaultBranch = 'ma\u200bin';
    github.addRun(100, 'failure', { head_branch: 'ma\u200bin' });
    const s = service();
    await s.enable(ws);
    expect(new URL(github.sent.at(-1)!.url).searchParams.get('branch')).toBe('ma\u200bin');
    expect((await s.health(ws)).basis!.text).toBe('main · CI');
  });

  it('检查那类的提交号：40 位小写十六进制的存进线和命中，别的存空（清单 070 续）', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    later(16);
    github.addRun(100, 'failure', { head_sha: '3f2a1c9'.padEnd(40, '0') });
    github.addRun(101, 'failure', { workflow_id: 8, name: 'Lint', head_sha: 'ABC' });
    await s.tick();
    expect(batches.flat().map((h) => [h.workflow, h.headSha])).toEqual([
      ['CI', '3f2a1c9'.padEnd(40, '0')],
      ['Lint', null],
    ]);
    expect(store.inspection.lines(ws).map((l) => l.headSha)).toEqual(['3f2a1c9'.padEnd(40, '0'), null]);
  });

  it('Y15 次数紧时上次查得早的先查', async () => {
    const a = project('甲');
    const b = project('乙');
    const s = service();
    await s.enable(a);
    later(5);
    await s.enable(b);
    later(20);
    store.inspection.recordRequests('other', false, 40 - store.inspection.unauthRequestsSince(new Date(now - 60 * MIN).toISOString()) - 2);
    const before = github.count();
    await s.tick();
    expect(github.count() - before).toBe(2);
    expect(store.inspection.source(a)!.lastCheckedAt).toBe(new Date(now).toISOString());
    expect(Date.parse(store.inspection.source(b)!.lastCheckedAt!)).toBeLessThan(now);
  });
});

describe('健康的本地证据（监督定的读法 4）', () => {
  it('最近一次检查退出码、阻塞的子任务、最近做成的任务', async () => {
    const ws = project();
    const s = service();
    const task = store.tasks.createTask({ workspaceId: ws, title: 't', goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'k' }).record;
    const run = store.runs.createRun({ subtaskId: task.subtask.id, sessionId: task.session.id, runtime: 'claude' }).record;
    const at = (m: number) => new Date(T0 + m * MIN).toISOString();
    store.db.run(`INSERT INTO run_results (run_id, check_status, check_exit_code, collected_at) VALUES (?, 'failed', 1, ?)`, run.id, at(1));
    later(2);
    expect(await s.health(ws)).toMatchObject({ health: 'risk', basis: { kind: 'test', ref: run.id } });
    store.db.run(`UPDATE subtasks SET status = 'blocked', updated_at = ? WHERE id = ?`, at(2), task.subtask.id);
    expect(await s.health(ws)).toMatchObject({ health: 'blocked', basis: { kind: 'task', ref: task.subtask.id } });
    store.db.run(`UPDATE subtasks SET status = 'succeeded', updated_at = ? WHERE id = ?`, at(3), task.subtask.id);
    store.db.run(`UPDATE run_results SET check_exit_code = 0, collected_at = ? WHERE run_id = ?`, at(3), run.id);
    store.db.run(`UPDATE tasks SET status = 'succeeded', updated_at = ? WHERE id = ?`, at(4), task.subtask.taskId);
    expect(await s.health(ws)).toMatchObject({ health: 'ok', basis: { kind: 'task', ref: task.subtask.taskId } });
  });
});

describe('监督审 3472d96 量到的场景（Z1–Z5、N1–N3）', () => {
  it('Z1 一轮正在跑时填了用户名：不被这一轮盖掉，老早指派给他的不冒出来', async () => {
    const ws = project();
    for (const n of [1, 2, 3, 4, 5]) github.addIssue(n, { assignees: [{ login: 'me' }] });
    const s = service();
    await s.enable(ws);
    later(20);
    let release!: () => void;
    github.gate = new Promise((r) => (release = r));
    const ticking = s.tick();
    await new Promise((r) => setTimeout(r, 10));
    s.configure(ws, { login: 'me' });
    expect(store.inspection.source(ws)!.baselineAt).toBeNull();
    github.gate = null;
    release();
    await ticking;
    expect(store.inspection.source(ws)!.baselineAt).toBeNull();
    later(16);
    for (const n of [1, 2, 3]) github.issues[n - 1]!.updated_at = github.githubNow();
    await s.tick();
    later(16);
    for (const n of [1, 2, 3]) github.issues[n - 1]!.updated_at = github.githubNow();
    await s.tick();
    expect(batches.flat().filter((h) => h.kind === 'assigned')).toEqual([]);
  });

  it('Z2 点了关：在路上的那一轮不交命中，没开始的不发请求', async () => {
    const c = project('丙');
    const d = project('丁');
    const s = service();
    await s.enable(c);
    await s.enable(d);
    later(1);
    github.addIssue(9);
    later(16);
    let release!: () => void;
    github.gate = new Promise((r) => (release = r));
    const before = github.count();
    const ticking = s.tick();
    await new Promise((r) => setTimeout(r, 10));
    s.disable(c);
    s.disable(d);
    github.gate = null;
    release();
    await ticking;
    expect(batches).toEqual([]);
    expect(store.inspection.hits(c, 10)).toEqual([]);
    // c 在路上的那个请求是关之前发的；之后 c 和 d 都不再发
    expect(github.count() - before).toBe(1);
  });

  it('Z3 401 停了以后往同一个名字里写了新令牌：configure 同名就解开；「查一次」在停着时也试一次', async () => {
    const ws = project();
    const s = service();
    tokens.set('k', 'ghp_badbadbadbadbadbad1234');
    await s.enable(ws);
    s.disable(ws);
    s.configure(ws, { credential: 'k' });
    await s.enable(ws);
    later(16);
    github.next = () => new Response('{}', { status: 401 });
    await s.tick();
    expect(store.inspection.source(ws)!.lastResult).toBe('unauthorized');
    tokens.set('k', 'ghp_goodgoodgoodgood1234');
    const before = github.count();
    expect(await s.checkNow(ws)).toMatch(/^(查了|第一次查过了)/);
    expect(github.count()).toBeGreaterThan(before);
    // 再停一次，这回用同名 configure 解开
    later(16);
    github.next = () => new Response('{}', { status: 401 });
    await s.tick();
    expect(store.inspection.source(ws)!.lastResult).toBe('unauthorized');
    s.configure(ws, { credential: 'k' });
    expect(store.inspection.source(ws)!.lastResult).toBeNull();
    const mid = github.count();
    await s.tick();
    expect(github.count()).toBeGreaterThan(mid);
  });

  it('Z4 回执照实说：没打开、已打开但第一次排在后面、这一次没查成，三种分开', async () => {
    const a = project('甲');
    const s = service();
    store.inspection.recordRequests('other', false, 40);
    expect(await s.enable(a)).toEqual({ ok: false, text: '巡检没打开：这一小时不带令牌的 40 次快用完了。过一会儿再点一次。' });
    expect(store.inspection.source(a)).toBeNull();
    later(61);
    github.repoStatus = 500;
    expect(await s.enable(a)).toEqual({ ok: false, text: '巡检没打开：GitHub 回了 500。过一会儿再点一次。' });
    expect(store.inspection.source(a)!.enabled).toBe(false);
    github.repoStatus = 200;
    github.next = () => new Response(null, { status: 301, headers: { location: 'https://evil.io/x' } });
    expect((await s.enable(a)).text).toMatch(/^巡检没打开：GitHub 让转到别处（301），没有跟过去。过一会儿再点一次。$/);
    expect((await s.enable(a)).ok).toBe(true);
    later(16);
    github.issuesStatus = 500;
    expect(await s.checkNow(a)).toBe('这次没查成：GitHub 回了 500。');
  });

  it('Z5 令牌读不到：按间隔再试，不每分钟读一次凭据库', async () => {
    const ws = project();
    const s = service();
    let reads = 0;
    const counting = new InspectionService({ ...{ store, reader: new GithubReader({ fetch: github.fetch, now: () => new Date(now) }), remoteOf: async () => remote, log: () => {}, now: () => new Date(now) }, token: async () => (reads++, null) });
    await s.enable(ws);
    s.configure(ws, { credential: 'gone' });
    later(15);
    for (let i = 0; i < 5; i += 1) {
      later(1);
      await counting.tick();
    }
    expect(reads).toBe(1);
    later(15);
    await counting.tick();
    expect(reads).toBe(2);
  });

  it('N2 分支名说实话；N3 三类 issue 原来都关着、后来打开一类：下一次当底子', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    expect(s.configure(ws, { branches: ['功能/登录'] })).toEqual({ ok: false, text: '这一版分支名只认英文字母、数字和 . _ / -。' });
    const off = { issues: false, prs: false, assigned: false, actions: true, urgentLabels: [] };
    s.configure(ws, { watch: off });
    for (const n of [1, 2, 3]) {
      later(30);
      github.addIssue(n);
      await s.tick();
    }
    s.configure(ws, { watch: { ...off, issues: true } });
    later(16);
    await s.tick();
    expect(batches).toEqual([]);
    later(1);
    github.addIssue(4);
    later(16);
    await s.tick();
    expect(batches.flat().map((h) => h.number)).toEqual([4]);
  });
});

describe('监督审 c3bd633 的两处（W1、W2）', () => {
  /** 让一次 tick 停在网络上，期间做 during，再放行。 */
  async function midRound(s: InspectionService, during: () => void) {
    let release!: () => void;
    github.gate = new Promise((r) => (release = r));
    const ticking = s.tick();
    await new Promise((r) => setTimeout(r, 10));
    during();
    github.gate = null;
    release();
    await ticking;
  }

  it('W1 跑着时只改紧急标签：不重打底，这条新 issue 照报', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    later(1);
    github.addIssue(1);
    later(16);
    await midRound(s, () => s.configure(ws, { watch: { ...store.inspection.source(ws)!.watch, urgentLabels: ['p0'] } }));
    expect(batches.flat().map((h) => [h.kind, h.number])).toEqual([['new_issue', 1]]);
    expect(store.inspection.source(ws)!.baselineAt).not.toBeNull();
  });

  it('W1 跑着时取消「新 issue」：这一轮 issue 不交，PR 照交，之后不丢', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    later(1);
    github.addIssue(1);
    github.addIssue(2, { pull_request: { url: 'x' } });
    later(16);
    await midRound(s, () => s.configure(ws, { watch: { ...store.inspection.source(ws)!.watch, issues: false } }));
    expect(batches.flat().map((h) => [h.kind, h.number])).toEqual([['new_pr', 2]]);
  });

  it('W1 跑着时去掉刚变红的分支：它的失败不交', async () => {
    const ws = project();
    github.addRun(200, 'success', { head_branch: 'release' });
    const s = service();
    await s.enable(ws);
    s.configure(ws, { branches: ['release'] });
    later(16);
    await s.tick();
    later(16);
    github.addRun(201, 'failure', { head_branch: 'release' });
    await midRound(s, () => s.configure(ws, { branches: [] }));
    expect(batches.flat().filter((h) => h.kind === 'check_failed')).toEqual([]);
  });

  it('审 cc2f131 小 1：上一次查之前不久建、那次列表里还没有的条目，中间改过用户名也照常报（门槛是 issuesSince）', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    later(16);
    await s.tick();
    // 上一次查之前 10 秒建的，那次 GitHub 的列表里还没有（GitHub 的列表晚一点才出现）
    const created = new Date(Date.parse(github.githubNow()) - 10_000).toISOString();
    github.addIssue(70, { created_at: created, updated_at: created });
    later(5);
    s.configure(ws, { login: 'me' });
    later(1);
    expect(await s.checkNow(ws)).toBe('查了：新 issue 1、新 PR 0、Actions 失败 0。');
    expect(batches.flat().map((h) => [h.kind, h.number])).toEqual([['new_issue', 70]]);
  });

  it('审 cc2f131 小 2：一轮跑着时改了用户名，这一轮查到的新条目不交，也不记成见过；下一轮照常报', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    later(1);
    github.addIssue(71);
    later(16);
    await midRound(s, () => s.configure(ws, { login: 'me' }));
    expect(batches).toEqual([]);
    later(16);
    await s.tick();
    expect(batches.flat().map((h) => [h.kind, h.number])).toEqual([['new_issue', 71]]);
  });

  it('W2 打开时令牌被拒、令牌读不到：都以「巡检没打开：」开头，办法说对', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    s.disable(ws);
    s.configure(ws, { credential: 'k' });
    expect((await s.enable(ws)).text).toBe('巡检没打开：令牌读不到，系统凭据库里没有这一项了。换一个令牌，或者删掉令牌改成不带令牌查。');
    tokens.set('k', 'ghp_revokedrevokedrevoked1234');
    github.repoStatus = 401;
    expect((await s.enable(ws)).text).toBe('巡检没打开：令牌不能用（GitHub 回了 401）。换一个令牌再打开。');
  });
});

describe('独立审查 6add282：巡检第 3、6、9、10、11 条', () => {
  const from = (full: string | null) => ({ event: 'pull_request', repository: { full_name: 'acme/shop' }, head_repository: full && { full_name: full } }) as Partial<FakeRun>;

  it('第 3 条：fork 里同名分支的运行一律不算，不报失败、也不把真的失败盖成恢复；本仓库的照常，改过名也对得上', async () => {
    const ws = project();
    const s = service();
    github.addRun(100, 'success', from('acme/shop'));
    await s.enable(ws);
    later(16);
    github.addRun(101, 'failure', from('stranger/shop'));
    await s.tick();
    expect(batches).toEqual([]);
    expect(store.inspection.lines(ws)).toMatchObject([{ state: 'green', lastRunId: 100 }]);
    later(16);
    github.addRun(102, 'failure', from('Acme/Shop'));
    await s.tick();
    expect(batches.flat().map((h) => h.kind)).toEqual(['check_failed']);
    later(16);
    github.addRun(103, 'success', from('stranger/shop'));
    github.addRun(104, 'success', from(null));
    await s.tick();
    expect(batches).toHaveLength(1);
    expect(store.inspection.lines(ws)).toMatchObject([{ state: 'red', lastRunId: 102 }]);
    later(16);
    github.addRun(105, 'success', { repository: { full_name: 'acme/new-shop' }, head_repository: { full_name: 'acme/new-shop' } } as Partial<FakeRun>);
    await s.tick();
    expect(batches.flat().map((h) => h.kind)).toEqual(['check_failed', 'check_recovered']);
  });

  it('第 6 条：Actions 读不到时新 issue 照常报、不重复报；说清是哪一部分没读到，故障只说一次，好了说一次恢复', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    github.runsStatus = 403;
    for (const n of [1, 2]) {
      later(16);
      github.addIssue(n);
      await s.tick();
    }
    expect(batches.map((b) => b.map((h) => h.number))).toEqual([[1], [2]]);
    expect(trouble).toEqual(['failing:Actions 没读到：GitHub 回了 403。新 issue、PR 照常查了。']);
    expect(store.inspection.source(ws)).toMatchObject({ enabled: true, lastResult: 'ok', lastReason: 'Actions 没读到', lastCheckedAt: new Date(now).toISOString() });
    later(16);
    expect(await s.checkNow(ws)).toBe('查了：新 issue 0、新 PR 0、Actions 失败 0。Actions 没读到：GitHub 回了 403。新 issue、PR 照常查了。');
    // 没读到的那段时间红的，读到以后照常报（这个分支打过底了）
    github.runsStatus = 200;
    github.addRun(100, 'failure');
    later(16);
    await s.tick();
    expect(batches.at(-1)!.map((h) => h.kind)).toEqual(['check_failed']);
    expect(trouble.at(-1)).toBe('recovered:');
    expect(store.inspection.source(ws)).toMatchObject({ lastResult: 'ok', lastReason: null, failingSince: null });
  });

  it('第 6 条：打开时就读不到 Actions：打开了，回执说清；以后读到的第一次当底子', async () => {
    const ws = project();
    const s = service();
    github.runsStatus = 404;
    github.addRun(100, 'failure');
    expect(await s.enable(ws)).toEqual({ ok: true, text: '第一次查过了，以后有新的才告诉你。Actions 没读到：GitHub 回了 404。新 issue、PR 照常查了。' });
    github.runsStatus = 200;
    later(16);
    await s.tick();
    expect(batches).toEqual([]);
    expect(store.inspection.lines(ws)).toMatchObject([{ state: 'red' }]);
  });

  it('第 6 条：Actions 那一步被限了次数：issue 照报，停到恢复时刻；401 照旧停着；只看 Actions 的读不到算整次没查成', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    const real = github.fetch;
    let answer: () => Response = () => new Response('{}', { status: 429, headers: { 'retry-after': '1800' } });
    const reader = new GithubReader({ now: () => new Date(now), fetch: async (url, init) => (url.includes('/actions/runs') ? answer() : real(url, init)) });
    (s as unknown as { deps: { reader: GithubReader } }).deps.reader = reader;
    later(16);
    github.addIssue(1);
    await s.tick();
    expect(batches.flat().map((h) => h.number)).toEqual([1]);
    expect(store.inspection.source(ws)).toMatchObject({ lastResult: 'limited', limitedUntil: new Date(now + 30 * MIN).toISOString() });
    expect(trouble).toEqual([]);
    const sent = github.count();
    later(16);
    await s.tick();
    expect(github.count()).toBe(sent);
    later(16);
    github.addIssue(2);
    answer = () => new Response('{}', { status: 401 });
    await s.tick();
    expect(batches.flat().map((h) => h.number)).toEqual([1, 2]);
    expect(store.inspection.source(ws)).toMatchObject({ lastResult: 'unauthorized' });
    expect(trouble).toHaveLength(1);
    s.configure(ws, { credential: null, watch: { issues: false, prs: false, assigned: false, actions: true, urgentLabels: [] } });
    answer = () => new Response('{}', { status: 502 });
    expect(await s.checkNow(ws)).toBe('这次没查成：GitHub 回了 502。');
    expect(store.inspection.source(ws)).toMatchObject({ lastResult: 'failed' });
  });

  it('第 9 条：改过用户名重新打底那次不带旧的 ETag；以前就指派给他的，只改了标题不误报', async () => {
    const ws = project();
    tokens.set('c', 'ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxx');
    const s = service();
    const real = github.fetch;
    const asked: (string | undefined)[] = [];
    // 和 GitHub 一样：同一个网址内容没变就回 304
    const reader = new GithubReader({
      now: () => new Date(now),
      fetch: async (url, init) => {
        const r = await real(url, init);
        if (!url.includes('/issues')) return r;
        asked.push(init.headers['if-none-match']);
        const body = await r.text();
        const headers = new Headers(r.headers);
        headers.set('etag', `"${url.length}:${body.length}"`);
        return init.headers['if-none-match'] === headers.get('etag') ? new Response(null, { status: 304, headers }) : new Response(body, { status: 200, headers });
      },
    });
    (s as unknown as { deps: { reader: GithubReader } }).deps.reader = reader;
    github.addIssue(1, { assignees: [{ login: 'bob' }] });
    await s.enable(ws, { login: 'alice' });
    s.configure(ws, { credential: 'c' });
    for (const login of ['carol', 'bob']) {
      later(16);
      await s.tick();
      s.configure(ws, { login });
    }
    later(16);
    asked.length = 0;
    await s.tick();
    expect(asked).toEqual([undefined]);
    later(16);
    Object.assign(github.issues[0]!, { updated_at: github.githubNow(), title: '改了标题' });
    await s.tick();
    expect(batches).toEqual([]);
  });

  it('第 10 条：电脑的钟往回拨两天：马上接着查，之后照间隔；拨回以前记的次数、限到几点都不挡', async () => {
    const ws = project();
    const s = service();
    await s.enable(ws);
    later(16);
    await s.tick();
    store.inspection.recordRequests('other', false, 38);
    now -= 48 * 60 * MIN;
    github.skew = -48 * 60 * MIN;
    const sent = github.count();
    github.addIssue(9);
    await s.tick();
    expect(github.count()).toBeGreaterThan(sent);
    expect(batches.flat().map((h) => h.number)).toEqual([9]);
    const after = github.count();
    later(1);
    await s.tick();
    expect(github.count()).toBe(after);
    later(16);
    await s.tick();
    expect(github.count()).toBeGreaterThan(after);
    // 限了次数以后往回拨：不等那个将来的时刻
    later(16);
    github.next = () => new Response('{}', { status: 429, headers: { 'retry-after': '3600' } });
    await s.tick();
    now -= 48 * 60 * MIN;
    github.skew -= 48 * 60 * MIN;
    const limited = github.count();
    await s.tick();
    expect(github.count()).toBeGreaterThan(limited);
  });

  it('第 11 条：两次之间更新超过 300 条：报最近的 300 条，状态和回执说没看全；第一次打底不说；正好 300 条不说', async () => {
    const ws = project();
    const s = service();
    const old = new Date(now - 60 * MIN).toISOString();
    for (let n = 1; n <= 350; n += 1) github.addIssue(n, { created_at: old, updated_at: old });
    expect(await s.enable(ws)).toEqual({ ok: true, text: '第一次查过了，以后有新的才告诉你。' });
    expect(store.inspection.source(ws)!.lastReason).toBeNull();
    later(16);
    for (let n = 1001; n <= 1300; n += 1) github.addIssue(n);
    await s.tick();
    expect(batches.at(-1)).toHaveLength(300);
    expect(store.inspection.source(ws)!.lastReason).toBeNull();
    later(16);
    for (let n = 2001; n <= 2350; n += 1) github.addIssue(n);
    expect(await s.checkNow(ws)).toBe('查了：新 issue 300、新 PR 0、Actions 失败 0。更新超过 300 条，没看全：更早更新的没有报，到 GitHub 上看。');
    expect(store.inspection.source(ws)).toMatchObject({ lastResult: 'ok', lastReason: '更新超过 300 条，没看全' });
    // 接缝处往回多看一分钟，那 350 条会再读到一次；再下一次就没有了
    later(16);
    await s.tick();
    later(16);
    await s.tick();
    expect(store.inspection.source(ws)!.lastReason).toBeNull();
  });
});

describe('本地仓库有没合完的（P5 收尾第 1 项，一日验收单第 7 处偏差）', () => {
  it('有冲突：阻塞，依据写几个文件和头三个路径；解决后是「恢复了」，24 小时后照常', async () => {
    const ws = project();
    const s = service();
    repo = { readable: true, conflicts: ['a.ts', '文档/说明 甲.md', 'c d.ts', 'e.ts'], inProgress: 'merge' };
    const stuck = await s.health(ws);
    expect(stuck).toMatchObject({ health: 'blocked', recovered: false, basis: { kind: 'repo', at: new Date(T0).toISOString(), text: '有 4 个文件的合并冲突没解决：a.ts、文档/说明 甲.md、c d.ts 等' } });
    later(30);
    repo = { readable: true, conflicts: ['a.ts'], inProgress: 'merge' };
    expect(await s.health(ws)).toMatchObject({ health: 'blocked', basis: { at: new Date(T0).toISOString(), text: '有 1 个文件的合并冲突没解决：a.ts' } });
    later(30);
    repo = { readable: true, conflicts: [], inProgress: null };
    expect(await s.health(ws)).toMatchObject({ health: 'ok', recovered: true, basis: { kind: 'repo', at: new Date(now).toISOString(), text: '合并冲突解决了' } });
    later(25 * 60);
    expect(await s.health(ws)).toMatchObject({ health: 'ok', recovered: false, basis: { kind: 'commit' } });
  });

  it('合并做到一半、没有冲突文件：也算阻塞，写做到一半；处理完回到原来的样子', async () => {
    const ws = project();
    const s = service();
    repo = { readable: true, conflicts: [], inProgress: 'merge' };
    expect(await s.health(ws)).toMatchObject({ health: 'blocked', basis: { kind: 'repo', text: '合并做到一半，还没提交' } });
    later(5);
    repo = { readable: true, conflicts: [], inProgress: null };
    expect(await s.health(ws)).toMatchObject({ health: 'ok', recovered: true, basis: { text: '做到一半的合并处理完了' } });
  });

  it('仓库读不了：未知，不是正常；有风险、阻塞的证据照样先算', async () => {
    const ws = project();
    const s = service();
    repo = { readable: false, conflicts: [], inProgress: null };
    expect(await s.health(ws)).toMatchObject({ health: 'unknown', basis: { kind: 'repo', text: '项目目录读不了（不是 git 仓库，或者打不开）' } });
  });

  it('真去读 git：项目目录不存在就是未知', async () => {
    repo = null;
    const ws = project('不存在的 项目');
    expect(await service().health(ws)).toMatchObject({ health: 'unknown', basis: { kind: 'repo' } });
  });
});
