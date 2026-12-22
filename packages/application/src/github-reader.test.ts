import { describe, expect, it } from 'vitest';
import { GithubReader, type GithubFetch } from './github-reader.js';

const REF = { owner: 'acme', repo: 'shop' };
const NOW = new Date('2026-12-22T15:20:00Z');

interface Sent {
  url: string;
  headers: Record<string, string>;
  redirect: string;
}

/** 假的 GitHub：按网址（去掉主机）给响应，记下发出去的每个请求。 */
function fakeGithub(routes: Record<string, () => Response>) {
  const sent: Sent[] = [];
  const fetch: GithubFetch = async (url, init) => {
    sent.push({ url, headers: init.headers, redirect: init.redirect });
    const route = routes[url.replace('https://api.github.com', '')];
    return route ? route() : new Response('{}', { status: 500 });
  };
  return { sent, reader: new GithubReader({ fetch, now: () => NOW }) };
}
const json = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'x-ratelimit-remaining': '57', 'x-ratelimit-reset': '1798000000', ...headers } });
const ISSUES = '/repos/acme/shop/issues?state=all&since=2026-12-22T00%3A00%3A00Z&sort=updated&direction=desc&per_page=100';
const issue = (number: number, extra: Record<string, unknown> = {}) => ({
  number,
  title: `t${number}`,
  state: 'open',
  html_url: `https://github.com/acme/shop/issues/${number}`,
  created_at: '2026-12-22T10:00:00Z',
  updated_at: '2026-12-22T10:00:00Z',
  labels: [{ name: 'bug', color: 'red' }],
  assignees: [{ login: 'me', id: 1 }],
  body: '正文不要',
  user: { login: 'someone' },
  ...extra,
});

describe('GitHub 读取器（X3–X6）', () => {
  it('只发 GET 到 api.github.com，不自动跟重定向；不带令牌就不带 Authorization 和 If-None-Match', async () => {
    const { sent, reader } = fakeGithub({ '/repos/acme/shop': () => json({ default_branch: 'main', private: false, owner: { login: 'acme' } }) });
    const r = await reader.repo(REF, null);
    expect(r).toMatchObject({ ok: true, data: { defaultBranch: 'main', private: false }, requests: 1, moved: false, rate: { remaining: 57 } });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe('https://api.github.com/repos/acme/shop');
    expect(sent[0]!.redirect).toBe('manual');
    expect(Object.keys(sent[0]!.headers).sort()).toEqual(['accept', 'user-agent', 'x-github-api-version']);
  });

  it('带令牌：Authorization 只跟着这个主机；304 当没变化', async () => {
    const { sent, reader } = fakeGithub({ [ISSUES]: () => new Response(null, { status: 304 }) });
    const r = await reader.issues(REF, '2026-12-22T00:00:00Z', 'tok', '"e1"');
    expect(r).toMatchObject({ ok: true, notModified: true, data: [], requests: 1 });
    expect(sent[0]!.headers.authorization).toBe('Bearer tok');
    expect(sent[0]!.headers['if-none-match']).toBe('"e1"');
  });

  it('issue：只留用得到的字段，PR 靠 pull_request 分；格式不对的条目不要；最多三页，下一页只认 api.github.com', async () => {
    const page = (n: number) => `${ISSUES}&page=${n}`;
    const link = (n: number) => ({ link: `<https://api.github.com${page(n)}>; rel="next"` });
    const { sent, reader } = fakeGithub({
      [ISSUES]: () => json([issue(1), issue(2, { pull_request: { url: 'x' } }), { number: 'bad' }, issue(3, { title: 7 })], link(2)),
      [page(2)]: () => json([issue(4)], link(3)),
      [page(3)]: () => json([issue(5)], link(4)),
      [page(4)]: () => json([issue(6)]),
    });
    const r = await reader.issues(REF, '2026-12-22T00:00:00Z', null, null);
    expect(r.ok && r.data.map((i) => [i.number, i.isPr])).toEqual([[1, false], [2, true], [4, false], [5, false]]);
    expect(r.ok && r.data[0]).toEqual({ number: 1, isPr: false, title: 't1', state: 'open', labels: ['bug'], assignees: ['me'], createdAt: '2026-12-22T10:00:00Z', updatedAt: '2026-12-22T10:00:00Z', url: 'https://github.com/acme/shop/issues/1' });
    expect(r.requests).toBe(3);
    expect(sent).toHaveLength(3);

    const evil = fakeGithub({ [ISSUES]: () => json([issue(1)], { link: '<https://evil.io/next>; rel="next"' }) });
    expect((await evil.reader.issues(REF, '2026-12-22T00:00:00Z', null, null)).requests).toBe(1);
  });

  it('301 到 api.github.com 跟一次并说地址变了；转到别的主机、第二次转、302 都当失败', async () => {
    const moved = fakeGithub({
      '/repos/acme/shop': () => new Response(null, { status: 301, headers: { location: 'https://api.github.com/repositories/9' } }),
      '/repositories/9': () => json({ default_branch: 'trunk' }),
    });
    expect(await moved.reader.repo(REF, 'tok')).toMatchObject({ ok: true, moved: true, requests: 2, data: { defaultBranch: 'trunk' } });
    expect(moved.sent[1]!.headers.authorization).toBe('Bearer tok');

    for (const [status, location] of [[301, 'https://evil.io/x'], [302, 'https://api.github.com/repositories/9'], [307, 'https://api.github.com/repositories/9']] as const) {
      const away = fakeGithub({ '/repos/acme/shop': () => new Response(null, { status, headers: { location } }) });
      expect(await away.reader.repo(REF, 'tok'), `${status}`).toMatchObject({ ok: false, kind: 'failed', requests: 1 });
      expect(away.sent).toHaveLength(1);
    }
    const twice = fakeGithub({
      '/repos/acme/shop': () => new Response(null, { status: 301, headers: { location: 'https://api.github.com/repositories/9' } }),
      '/repositories/9': () => new Response(null, { status: 301, headers: { location: 'https://api.github.com/repositories/10' } }),
    });
    expect(await twice.reader.repo(REF, null)).toMatchObject({ ok: false, kind: 'failed', requests: 2 });
  });

  it('404 说读不到不猜；403 剩 0 等到 reset；429 看 retry-after；403 没有限次信号是失败', async () => {
    const nf = fakeGithub({ '/repos/acme/shop': () => new Response('{}', { status: 404 }) });
    expect(await nf.reader.repo(REF, null)).toMatchObject({ ok: false, kind: 'not_found', reason: '读不到：仓库是私有的，或者地址不对。' });
    const limited = fakeGithub({ '/repos/acme/shop': () => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1798000000' } }) });
    expect(await limited.reader.repo(REF, null)).toMatchObject({ ok: false, kind: 'limited', until: new Date(1798000000 * 1000).toISOString() });
    const after = fakeGithub({ '/repos/acme/shop': () => new Response('{}', { status: 429, headers: { 'retry-after': '120' } }) });
    expect(await after.reader.repo(REF, null)).toMatchObject({ ok: false, kind: 'limited', until: '2026-12-22T15:22:00.000Z' });
    const denied = fakeGithub({ '/repos/acme/shop': () => new Response('{}', { status: 403 }) });
    expect(await denied.reader.repo(REF, null)).toMatchObject({ ok: false, kind: 'failed', reason: 'GitHub 回了 403。' });
  });

  it('太大、不是 JSON、断网、超时都是失败；报错里没有令牌', async () => {
    const big = new GithubReader({ fetch: async () => json({ default_branch: 'x'.repeat(2000) }), maxBytes: 1000 });
    expect(await big.repo(REF, null)).toMatchObject({ ok: false, kind: 'failed', reason: '返回的内容太大。' });
    const notJson = new GithubReader({ fetch: async () => new Response('<html>', { status: 200 }) });
    expect(await notJson.repo(REF, null)).toMatchObject({ ok: false, kind: 'failed', reason: '返回的不是 JSON。' });
    const down = new GithubReader({ fetch: async () => Promise.reject(new Error('connect ECONNREFUSED Bearer ghp_abcdefabcdefabcdefabcdef1234')) });
    const r = await down.repo(REF, 'ghp_abcdefabcdefabcdefabcdef1234');
    expect(r).toMatchObject({ ok: false, kind: 'failed', requests: 1 });
    expect(JSON.stringify(r)).not.toContain('ghp_abcdef');
    const slow = new GithubReader({ timeoutMs: 20, fetch: (_url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))) });
    expect(await slow.repo(REF, null)).toMatchObject({ ok: false, kind: 'failed', reason: '连不上 api.github.com：等了 0 秒没有回应。' });
    // Node 的 fetch 连不上时报「fetch failed」，错误码在 cause 里
    const refused = new GithubReader({ fetch: async () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })) });
    expect(await refused.repo(REF, null)).toMatchObject({ ok: false, kind: 'failed', reason: '连不上 api.github.com（ENOTFOUND）。' });
    expect(r).toMatchObject({ reason: expect.stringMatching(/^连不上 api\.github\.com（connect ECONNREFUSED /) });
  });

  it('响应体读到一半断了、一直不结束：回失败，次数照算，不卡住（监督审 Y6）', async () => {
    const broken = new GithubReader({
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('{"default_branch":'));
              c.error(new Error('socket hang up'));
            },
          }),
          { status: 200 },
        ),
    });
    expect(await broken.repo(REF, null)).toMatchObject({ ok: false, kind: 'failed', requests: 1, reason: '返回的内容读到一半断了：socket hang up' });
    // 假 fetch 不理超时信号，响应体永远不结束：读取器自己守超时
    const stuck = new GithubReader({
      timeoutMs: 30,
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('{'));
            },
          }),
          { status: 200 },
        ),
    });
    expect(await stuck.repo(REF, null)).toMatchObject({ ok: false, kind: 'failed', requests: 1, reason: '读返回的内容超时了。' });
  });

  it('401 是令牌不能用；Date 头带回来；每个请求先要许可，不许就停（翻页、重定向都要）', async () => {
    const denied = fakeGithub({ '/repos/acme/shop': () => new Response('{}', { status: 401 }) });
    expect(await denied.reader.repo(REF, 'tok')).toMatchObject({ ok: false, kind: 'unauthorized' });
    const dated = fakeGithub({ '/repos/acme/shop': () => json({ default_branch: 'main' }, { date: 'Tue, 22 Dec 2026 07:00:00 GMT' }) });
    expect(await dated.reader.repo(REF, null)).toMatchObject({ ok: true, date: '2026-12-22T07:00:00.000Z' });

    const page = `${ISSUES}&page=2`;
    let left = 1;
    const asked: number[] = [];
    const permit = () => (asked.push(left), left-- > 0);
    const paged = fakeGithub({ [ISSUES]: () => json([issue(1)], { link: `<https://api.github.com${page}>; rel="next"` }), [page]: () => json([issue(2)]) });
    expect(await paged.reader.issues(REF, '2026-12-22T00:00:00Z', null, null, permit)).toMatchObject({ ok: false, kind: 'budget', requests: 1 });
    expect(paged.sent).toHaveLength(1);
    expect(asked).toHaveLength(2);
    left = 1;
    const hop = fakeGithub({
      '/repos/acme/shop': () => new Response(null, { status: 301, headers: { location: 'https://api.github.com/repositories/9' } }),
      '/repositories/9': () => json({ default_branch: 'trunk' }),
    });
    expect(await hop.reader.repo(REF, null, permit)).toMatchObject({ ok: false, kind: 'budget', requests: 1, moved: true });
    expect(hop.sent).toHaveLength(1);
  });

  it('Actions 运行：字段逐个验，多出来的不要', async () => {
    const { sent, reader } = fakeGithub({
      '/repos/acme/shop/actions/runs?branch=main&per_page=20': () =>
        json({
          total_count: 2,
          workflow_runs: [
            { id: 11, workflow_id: 3, name: 'CI', head_branch: 'main', status: 'completed', conclusion: 'failure', created_at: '2026-12-22T13:55:00Z', updated_at: '2026-12-22T14:05:00Z', head_sha: '3f2a1c9', html_url: 'https://github.com/acme/shop/actions/runs/11', actor: { login: 'x' } },
            { id: 12, workflow_id: 3, status: 'completed', conclusion: 5, created_at: 'x', head_sha: 'y', html_url: 'z' },
          ],
        }),
    });
    const r = await reader.runs(REF, 'main', null, null);
    expect(r.ok && r.data).toEqual([{ id: 11, workflowId: 3, workflowName: 'CI', branch: 'main', status: 'completed', conclusion: 'failure', createdAt: '2026-12-22T13:55:00Z', updatedAt: '2026-12-22T14:05:00Z', headSha: '3f2a1c9', url: 'https://github.com/acme/shop/actions/runs/11' }]);
    expect(sent).toHaveLength(1);
  });
});
