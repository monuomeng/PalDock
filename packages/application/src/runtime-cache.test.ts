import type { ModelOption, RuntimeAdapter, RuntimeDiscovery } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { CachedRuntime, RUNTIME_CACHE_MS } from './runtime-cache.js';

const capabilities = {} as RuntimeDiscovery['capabilities'];
const MODELS: ModelOption[] = [{ id: 'm1', label: 'M1', isDefault: true }];

/** 计数的假执行器：每次检测 / 读模型列表要等 release 才返回，用来看同时来的请求是不是共用一次。 */
function fakeRuntime(options: { models?: () => Promise<ModelOption[]>; start?: () => Promise<never> } = {}) {
  const calls = { discover: 0, models: 0 };
  let available = true;
  const inner: RuntimeAdapter = {
    name: 'codex',
    discover: async () => (calls.discover++, { runtime: 'codex', available, capabilities }),
    start: options.start ?? (() => Promise.reject(new Error('没找到 Codex'))),
    checkTurn: async () => ({ status: 'not_found' }),
    listModels: () => (calls.models++, options.models ? options.models() : Promise.resolve(MODELS)),
  };
  return { inner, calls, setAvailable: (value: boolean) => (available = value) };
}

function clock() {
  let now = 1_000;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

describe('执行器检测和模型列表的缓存（AU-01②）', () => {
  it('同时来的读模型列表只起一次，之后在有效期内用缓存', async () => {
    let release!: (list: ModelOption[]) => void;
    const { inner, calls } = fakeRuntime({ models: () => new Promise((r) => (release = r)) });
    const time = clock();
    const runtime = new CachedRuntime(inner, time.now);
    const pending = [runtime.listModels!(), runtime.listModels!(), runtime.listModels!()];
    release(MODELS);
    expect(await Promise.all(pending)).toEqual([MODELS, MODELS, MODELS]);
    expect(calls.models).toBe(1);
    time.advance(RUNTIME_CACHE_MS.models - 1);
    await runtime.listModels!();
    expect(calls.models).toBe(1);
    time.advance(1);
    const again = runtime.listModels!();
    release(MODELS);
    await again;
    expect(calls.models).toBe(2);
  });

  it('没读到（出错或空列表）只缓存一分钟，「重新读取」立即重读', async () => {
    let fail = true;
    const { inner, calls } = fakeRuntime({ models: () => (fail ? Promise.reject(new Error('超时')) : Promise.resolve(MODELS)) });
    const time = clock();
    const runtime = new CachedRuntime(inner, time.now);
    expect(await runtime.listModels!()).toEqual([]);
    expect(await runtime.listModels!()).toEqual([]);
    expect(calls.models).toBe(1);
    time.advance(RUNTIME_CACHE_MS.modelsMissing);
    fail = false;
    expect(await runtime.listModels!()).toEqual(MODELS);
    runtime.refresh();
    await runtime.listModels!();
    expect(calls.models).toBe(3);
  });

  it('检测结果缓存；「重新检测」和启动失败都清掉，下一次重新检测', async () => {
    const { inner, calls, setAvailable } = fakeRuntime();
    const runtime = new CachedRuntime(inner, clock().now);
    await Promise.all([runtime.discover(), runtime.discover()]);
    expect(calls.discover).toBe(1);
    setAvailable(false);
    expect((await runtime.discover()).available).toBe(true);
    runtime.refresh();
    expect((await runtime.discover()).available).toBe(false);
    expect(calls.discover).toBe(2);
    await expect(runtime.start({} as never, () => {})).rejects.toThrow('没找到 Codex');
    await runtime.discover();
    expect(calls.discover).toBe(3);
  });

  it('检测到不可用只缓存一分钟（刚装好、刚登录的不用等十分钟），可用的缓存十分钟', async () => {
    const { inner, calls, setAvailable } = fakeRuntime();
    const time = clock();
    const runtime = new CachedRuntime(inner, time.now);
    setAvailable(false);
    await runtime.discover();
    setAvailable(true);
    time.advance(RUNTIME_CACHE_MS.discoverMissing - 1);
    expect((await runtime.discover()).available).toBe(false);
    time.advance(1);
    expect((await runtime.discover()).available).toBe(true);
    time.advance(RUNTIME_CACHE_MS.discover - 1);
    await runtime.discover();
    expect(calls.discover).toBe(2);
  });

  it('检测本身出错不留缓存', async () => {
    let throws = true;
    const { inner } = fakeRuntime();
    const discover = inner.discover;
    inner.discover = () => (throws ? Promise.reject(new Error('坏了')) : discover());
    const runtime = new CachedRuntime(inner, clock().now);
    await expect(runtime.discover()).rejects.toThrow('坏了');
    throws = false;
    expect((await runtime.discover()).available).toBe(true);
  });

  it('读的过程中「重新读取」：旧的那次读完不写回缓存', async () => {
    const releases: ((list: ModelOption[]) => void)[] = [];
    const { inner, calls } = fakeRuntime({ models: () => new Promise((r) => releases.push(r)) });
    const runtime = new CachedRuntime(inner, clock().now);
    const old = runtime.listModels!();
    runtime.refresh();
    const fresh = runtime.listModels!();
    releases[0]!([]);
    releases[1]!(MODELS);
    expect(await old).toEqual([]);
    expect(await fresh).toEqual(MODELS);
    expect(await runtime.listModels!()).toEqual(MODELS);
    expect(calls.models).toBe(2);
  });

  it('没有模型列表的执行器不加 listModels', () => {
    const { inner } = fakeRuntime();
    delete inner.listModels;
    expect(new CachedRuntime(inner).listModels).toBeUndefined();
  });
});
