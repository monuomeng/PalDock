/**
 * 验收用 API Key 模式的中转（scripts/ux/api-relay.mjs）：只认一次性口令、只转发到指定地址、用量和美元算得对、到上限就拒绝、
 * 启动壳和 relay.json 里没有 Key、five-tasks.mjs 的参数错误当场拒绝。真正的 Claude Code 那一段在 scripts/ux/api-mode-check.mjs。
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeAnthropic } from '../../scripts/ux/api-fake-server.mjs';
import { askKey, credentialVars, partsOf, priceOf, scanForKey, startRelay, usdOf, writeLauncher } from '../../scripts/ux/api-relay.mjs';

const KEY = 'sk-ant-api03-unit-test-not-a-real-key';
const OPUS = 'claude-opus-5-6';
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'pd-relay-test-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
};
async function pair(relayOptions: { capUsd?: number; hard?: boolean } = {}, serverOptions = {}) {
  const server = await fakeAnthropic(serverOptions);
  const relay = await startRelay({ key: KEY, capUsd: 1, upstream: server.url, ...relayOptions });
  cleanups.push(server.close, relay.close);
  const ask = (body: object = {}, { token = relay.token, path = '/v1/messages', headers = {} } = {}) =>
    fetch(relay.url + path, { method: 'POST', headers: { 'x-api-key': token, 'content-type': 'application/json', ...headers }, body: JSON.stringify({ model: OPUS, max_tokens: 1000, stream: true, messages: [], ...body }) });
  return { server, relay, ask };
}

describe('中转：凭据', () => {
  it('只在本机监听，口令换成 Key 再发，别的凭据不往外带', async () => {
    const { server, relay, ask } = await pair();
    expect(relay.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const res = await ask({}, { headers: { authorization: 'Bearer plan-login', cookie: 'a=1' } });
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(KEY);
    expect(server.seen).toHaveLength(1);
    expect(server.seen[0]).toMatchObject({ apiKey: KEY, bearer: null });
  });
  it('口令不对、别的路径都不转发', async () => {
    const { server, ask } = await pair();
    expect((await ask({}, { token: 'run-wrong' })).status).toBe(401);
    expect((await ask({}, { token: KEY })).status).toBe(401);
    expect((await ask({}, { path: '/v1/files' })).status).toBe(404);
    expect(server.seen).toHaveLength(0);
  });
  it('上游跳转时不跟过去', async () => {
    const other = await fakeAnthropic();
    const jump = createServer((_, res) => res.writeHead(307, { location: `${other.url}/v1/messages` }).end());
    await new Promise<void>((r) => jump.listen(0, '127.0.0.1', r));
    const relay = await startRelay({ key: KEY, capUsd: 1, upstream: `http://127.0.0.1:${(jump.address() as AddressInfo).port}` });
    cleanups.push(other.close, () => jump.close(), relay.close);
    const res = await fetch(`${relay.url}/v1/messages`, { method: 'POST', headers: { 'x-api-key': relay.token }, body: JSON.stringify({ model: OPUS }) });
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain(KEY);
    expect(other.seen).toHaveLength(0);
    expect(relay.state().failed).toBe(1);
  });
  it('上游报错原样回来，不算花费', async () => {
    const { relay, ask } = await pair({}, { mode: 'credit' });
    const res = await ask();
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('credit balance');
    expect(relay.state()).toMatchObject({ usd: 0, requests: 0, errors: { 400: 1 } });
  });
  it('Key 失效时叫 Claude Code 别重试', async () => {
    const { ask } = await pair({}, { mode: 'unauthorized' });
    const res = await ask();
    expect(res.status).toBe(401);
    expect(res.headers.get('x-should-retry')).toBe('false');
  });
});

describe('中转：用量和上限', () => {
  const usage = { input_tokens: 100, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 2000, cache_creation: { ephemeral_5m_input_tokens: 500, ephemeral_1h_input_tokens: 1500 }, output_tokens: 300 };
  const parts = { input: 100, cacheRead: 10_000, write5m: 500, write1h: 1500, output: 300 };
  // 100×4 + 10000×0.2 + 500×5 + 1500×8 + 300×20 = 22900，除以一百万
  it.each([true, false])('流式 %s：四类用量和美元都对', async (stream) => {
    const { relay, ask } = await pair({}, { usage });
    await (await ask({ stream })).text();
    expect(relay.state()).toMatchObject({ requests: 1, parts, usd: 0.0229, models: { [OPUS]: 1 } });
  });
  it('没分 5 分钟、1 小时的写缓存按贵的算', () => {
    expect(partsOf({ cache_creation_input_tokens: 10 })).toMatchObject({ write5m: 0, write1h: 10 });
    expect(usdOf(partsOf({ output_tokens: 1_000_000 }), priceOf('claude-sonnet-5-6'))).toBe(10);
  });
  it('到了上限，后面的请求不发', async () => {
    const { server, relay, ask } = await pair({ capUsd: 0.02 }, { usage });
    await (await ask()).text();
    const second = await ask();
    expect(second.status).toBe(400);
    expect(second.headers.get('x-should-retry')).toBe('false');
    expect(server.seen).toHaveLength(1);
    expect(relay.state().refused).toBe(1);
  });
  it('硬上限：最坏会超的不发，同时来的也算在一起', async () => {
    const { server, relay, ask } = await pair({ capUsd: 0.05, hard: true });
    const all = await Promise.all([1, 2, 3].map(() => ask({ max_tokens: 1200 }).then(async (r) => (await r.text(), r.status))));
    expect(all.filter((s) => s === 200).length).toBeLessThan(3);
    expect((await ask({ max_tokens: 5000 })).status).toBe(400);
    expect(server.seen.length).toBe(all.filter((s) => s === 200).length);
    expect(relay.state().usd).toBeLessThanOrEqual(0.05);
  });
  it('没有价目的模型不转发', async () => {
    const { server, ask } = await pair();
    expect((await ask({ model: 'some-model' })).status).toBe(400);
    expect(server.seen).toHaveLength(0);
  });
  it('还没回话就断开的，也估一笔', async () => {
    const silent = createServer(() => {});
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    const relay = await startRelay({ key: KEY, capUsd: 1, upstream: `http://127.0.0.1:${(silent.address() as AddressInfo).port}` });
    cleanups.push(() => (silent.closeAllConnections(), silent.close()), relay.close);
    await expect(fetch(`${relay.url}/v1/messages`, { method: 'POST', headers: { 'x-api-key': relay.token }, body: JSON.stringify({ model: OPUS, pad: 'x'.repeat(4000) }), signal: AbortSignal.timeout(300) })).rejects.toThrow();
    await expect.poll(() => relay.state().cut).toBe(1);
    expect(relay.state().parts.write1h).toBeGreaterThan(1000);
    expect(relay.state().cutUsd).toBe(relay.state().usd);
  });
});

describe('Key 不落盘、只手动输入', () => {
  it('启动壳那一份里只有口令，查得出 Key（原文和 UTF-16）', async () => {
    const { relay } = await pair();
    const dir = temp();
    writeLauncher(join(dir, 'l'), { command: 'claude', relay, configDir: join(dir, 'home') });
    const written = JSON.parse(readFileSync(join(dir, 'l', 'relay.json'), 'utf8'));
    expect(written.env).toMatchObject({ ANTHROPIC_BASE_URL: relay.url, ANTHROPIC_API_KEY: relay.token, CLAUDE_CONFIG_DIR: join(dir, 'home'), ENABLE_PROMPT_CACHING_1H: '1' });
    expect(scanForKey([dir], KEY)).toEqual({ files: 2, hits: 0, unread: 0 });
    mkdirSync(join(dir, 'x'));
    writeFileSync(join(dir, 'x', 'a.log'), `key=${KEY}`);
    writeFileSync(join(dir, 'x', 'b.log'), Buffer.from(KEY, 'utf16le'));
    expect(scanForKey([dir], KEY).hits).toBe(2);
    expect(scanForKey([join(dir, 'none')], KEY).unread).toBe(1);
  });
  /** 假终端：能切原始模式的流。 */
  const terminal = () => Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} }) as unknown as typeof process.stdin;
  it('粘贴的 Key 不回显；取消、不像 Key、不是终端都不收', async () => {
    const say = async (text: string) => {
      const input = terminal();
      const output = new PassThrough();
      const asked = askKey(input, output as unknown as typeof process.stderr);
      (input as unknown as PassThrough).write(text);
      const key = await asked;
      return { key, shown: String(output.read()) };
    };
    const { key, shown } = await say(`\u001b[200~${KEY}\u001b[201~\r`);
    expect(key).toBe(KEY);
    expect(shown).not.toContain('sk-ant-api03');
    for (const kind of ['usr', 'svc01', 'api03']) expect((await say(`sk-ant-${kind}-unit-test-not-a-real-key\r`)).key).toContain(kind);
    for (const kind of ['oat01', 'ort01', 'admin01']) await expect(say(`sk-ant-${kind}-unit-test-not-a-real-key\r`)).rejects.toThrow('不能用');
    await expect(say('sk-ant-usr-short\r')).rejects.toThrow('16 个字符');
    await expect(say('hello\r')).rejects.toThrow('不像');
    await expect(say('\u0003')).rejects.toThrow('取消');
    await expect(askKey(new PassThrough() as unknown as typeof process.stdin)).rejects.toThrow('终端');
  });
  it('认得环境里的 Anthropic 凭据', () => {
    expect(credentialVars({ ANTHROPIC_API_KEY: 'a', PATH: 'b', CLAUDE_CODE_OAUTH_TOKEN: 'c' })).toEqual(['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']);
  });
});

describe('five-tasks.mjs --auth api 的参数', () => {
  const run = (args: string[], env = {}) => spawnSync(process.execPath, ['scripts/ux/five-tasks.mjs', '--step', '1', '--groups', 'off', '--approvals', 'deny', '--out', join(tmpdir(), 'pd-never'), ...args], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30_000 });
  it.each([
    [['--fake', '--auth', 'api', '--max-usd', '1', '--model', OPUS], '只用于 --real'],
    [['--real', '--auth', 'api', '--model', OPUS], '--max-usd'],
    [['--real', '--auth', 'api', '--max-usd', '1', '--model', 'nope'], '价目'],
    [['--real', '--auth', 'api', '--max-usd', '1', '--model', OPUS, '--api-rehearse', 'https://example.com'], '本机'],
    [['--fake', '--max-usd', '1'], '只和 --auth api'],
    [['--fake', '--auth', 'key'], '--auth 只能是'],
  ])('%j 当场拒绝', (args, why) => {
    const r = run(args as string[]);
    expect(r.status).toBe(4);
    expect(r.stderr).toContain(why);
  });
  it('环境变量里有 Key 就不跑，也不把它打出来', () => {
    const r = run(['--real', '--auth', 'api', '--max-usd', '1', '--model', OPUS], { ANTHROPIC_API_KEY: KEY });
    expect(r.status).toBe(4);
    expect(r.stderr).toContain('ANTHROPIC_API_KEY');
    expect(r.stderr + r.stdout).not.toContain(KEY);
  });
});
