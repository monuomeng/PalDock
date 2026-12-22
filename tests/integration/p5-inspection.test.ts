/**
 * P5 第三片项目管家：巡检服务（宿主这一侧，监督审 X1–X14）。离线：假的 GitHub（换掉 fetch），真的库，不连网。
 */
import { GithubReader, InspectionService, type GithubFetch } from '@paldock/application';
import type { InspectionHitRecord } from '@paldock/contracts';
import { NOT_GITHUB } from '@paldock/domain';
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
  head_sha: string;
  html_url: string;
}

/** 假的 GitHub：issue 和运行放在数组里，测试随时改；记下每个请求（网址、带没带令牌）。 */
class FakeGithub {
  issues: FakeIssue[] = [];
  runs: FakeRun[] = [];
  repoStatus = 200;
  /** 下一个请求回这个（一次性）。 */
  next: (() => Response) | null = null;
  readonly sent: { url: string; auth: string | undefined }[] = [];
  readonly fetch: GithubFetch = async (url, init) => {
    this.sent.push({ url, auth: init.headers.authorization });
    const once = this.next;
    this.next = null;
    if (once) return once();
    const path = new URL(url).pathname;
    const query = new URL(url).searchParams;
    const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'x-ratelimit-remaining': '50', 'x-ratelimit-reset': String(Math.floor(now / 1000) + 3600), etag: '"e"' } });
    if (path === '/repos/acme/shop') return this.repoStatus === 200 ? ok({ default_branch: 'main', private: false }) : new Response('{}', { status: this.repoStatus });
    if (path === '/repos/acme/shop/issues') {
      const since = query.get('since');
      return ok(this.issues.filter((i) => !since || i.updated_at >= since));
    }
    if (path === '/repos/acme/shop/actions/runs') return ok({ workflow_runs: this.runs.filter((r) => r.head_branch === query.get('branch')) });
    return new Response('{}', { status: 500 });
  };

  addIssue(number: number, over: Partial<FakeIssue> = {}) {
    const at = new Date(now).toISOString();
    this.issues.push({ number, title: `issue ${number}`, created_at: at, updated_at: at, html_url: `https://github.com/acme/shop/issues/${number}`, state: 'open', labels: [], assignees: [], ...over });
  }
  addRun(id: number, conclusion: string | null, over: Partial<FakeRun> = {}) {
    this.runs.push({ id, workflow_id: 7, name: 'CI', head_branch: 'main', status: conclusion ? 'completed' : 'in_progress', conclusion, created_at: new Date(now).toISOString(), head_sha: 'abc1234', html_url: `https://github.com/acme/shop/actions/runs/${id}`, ...over });
  }
  count = () => this.sent.length;
}

let github: FakeGithub;
let batches: InspectionHitRecord[][];
let trouble: string[];
let remote: string | null;
const tokens = new Map<string, string>();

function service() {
  return new InspectionService({
    store,
    reader: new GithubReader({ fetch: github.fetch, now: () => new Date(now) }),
    remoteOf: async () => remote,
    token: async (name) => tokens.get(name) ?? null,
    lastCommit: async () => ({ sha: 'c0ffee0000000000000000000000000000000000', at: new Date(T0 - 60 * MIN).toISOString() }),
    onHits: (_ws, hits) => batches.push(hits),
    onTrouble: (_ws, what, reason) => trouble.push(`${what}:${reason}`),
    log: () => {},
    now: () => new Date(now),
  });
}

beforeEach(async () => {
  now = T0;
  store = await openStore(':memory:', () => new Date(now));
  github = new FakeGithub();
  batches = [];
  trouble = [];
  remote = 'git@github.com:acme/shop.git';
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
      expect(await s.enable(ws)).toEqual({ ok: false, text: NOT_GITHUB });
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
  it('新 issue、新 PR、指派给我、检查失败合成一批；外部文字清过截到 120 字；别的仓库的链接不存', async () => {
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
    expect(await s.checkNow(ws)).toBe('查了：新 issue 1、新 PR 1、Actions 失败 1');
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
    expect(batch!.find((h) => h.number === 4)!.url).toBeNull();
    expect(batch!.find((h) => h.kind === 'check_failed')).toMatchObject({ number: 101, workflow: 'CI', branch: 'main', url: 'https://github.com/acme/shop/actions/runs/101' });
    // 第二次查：since 往前留了一分钟，接缝处的条目靠见过的编号去重
    expect(new URL(github.sent.at(-2)!.url).searchParams.get('since')).toBe(new Date(T0 - MIN).toISOString());
    later(16);
    expect(await s.checkNow(ws)).toBe('查了：新 issue 0、新 PR 0、Actions 失败 0');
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
      expect(await s.checkNow(ws)).toBe('上次没查成：GitHub 回了 502。下次照常查。');
    }
    expect(trouble).toEqual(['failing:GitHub 回了 502。']);
    later(16);
    await s.tick();
    expect(trouble).toEqual(['failing:GitHub 回了 502。', 'recovered:']);
    expect(store.inspection.source(ws)).toMatchObject({ lastResult: 'ok', failingSince: null });
  });
});

describe('健康的其余证据', () => {
  it('没接巡检时按最新提交；他改了阶段算一条证据；30 天没有新证据是待更新', async () => {
    const ws = project();
    const s = service();
    expect(await s.health(ws)).toMatchObject({ health: 'ok', basis: { kind: 'commit', ref: 'c0ffee0000000000000000000000000000000000' } });
    store.inspection.setStage(ws, 'released');
    expect(await s.health(ws)).toMatchObject({ health: 'ok', basis: { kind: 'stage', ref: 'stage:released' } });
    later(31 * 24 * 60);
    expect(await s.health(ws)).toMatchObject({ health: 'stale', basis: { kind: 'stage' } });
  });
});
