import type { ModelOption, RunStartRequest, RuntimeAdapter, RuntimeDiscovery, RuntimeEvent, RuntimeRun, TurnCheck } from '@paldock/contracts';

/**
 * 缓存时长（AU-01②，见 decisions.md）。检测和模型列表都要起执行器进程（Codex 冷启动要几秒），
 * 每次打开页面都重跑是「切页卡几秒」的主因。
 */
export const RUNTIME_CACHE_MS = {
  /** 检测到可用：设置里点「重新检测」或下一次启动失败时清掉。 */
  discover: 10 * 60_000,
  /** 检测到不可用：刚装好、刚登录的人不一定知道去点「重新检测」，很快再检测一次。 */
  discoverMissing: 60_000,
  /** 读到的模型列表；设置里可以「重新读取」。 */
  models: 30 * 60_000,
  /** 没读到（出错、超时或空列表）：很快再试一次。 */
  modelsMissing: 60_000,
} as const;

/** 一项带有效期的缓存：同时来的请求共用一次读取，读完按结果定有效期。 */
class Cached<T> {
  private entry: { value: Promise<T>; until: number } | undefined;

  constructor(
    private readonly load: () => Promise<T>,
    private readonly ttl: (value: T) => number,
    private readonly now: () => number,
  ) {}

  get(): Promise<T> {
    if (this.entry && this.now() < this.entry.until) return this.entry.value;
    const entry = { value: this.load(), until: Number.POSITIVE_INFINITY };
    this.entry = entry;
    // 读完才开始算有效期；读失败不留缓存；读的过程中被 clear 换掉的不再写回
    entry.value.then(
      (value) => {
        if (this.entry === entry) entry.until = this.now() + this.ttl(value);
      },
      () => {
        if (this.entry === entry) this.entry = undefined;
      },
    );
    return entry.value;
  }

  clear(): void {
    this.entry = undefined;
  }
}

/**
 * 给执行器适配器加上检测和模型列表的缓存（AU-01②）：同一个执行器同时只起一个检测、一个 codex app-server；
 * 启动 Run 失败时清掉检测结果，下一次重新检测。其余调用原样转给适配器。
 */
export class CachedRuntime implements RuntimeAdapter {
  readonly name: string;
  private readonly discovery: Cached<RuntimeDiscovery>;
  private readonly models: Cached<ModelOption[]>;
  readonly archiveThread?: (threadId: string) => Promise<void>;
  readonly listModels?: () => Promise<ModelOption[]>;
  readonly checkLogin?: () => Promise<boolean | undefined>;

  constructor(
    private readonly inner: RuntimeAdapter,
    now: () => number = Date.now,
  ) {
    this.name = inner.name;
    this.discovery = new Cached(() => inner.discover(), (d) => (d.available ? RUNTIME_CACHE_MS.discover : RUNTIME_CACHE_MS.discoverMissing), now);
    const list = inner.listModels?.bind(inner);
    this.models = new Cached(
      () => (list ? list().catch(() => []) : Promise.resolve([])),
      (value) => (value.length > 0 ? RUNTIME_CACHE_MS.models : RUNTIME_CACHE_MS.modelsMissing),
      now,
    );
    if (inner.archiveThread) this.archiveThread = inner.archiveThread.bind(inner);
    if (inner.checkLogin) this.checkLogin = inner.checkLogin.bind(inner);
    if (list) this.listModels = () => this.models.get();
  }

  discover(): Promise<RuntimeDiscovery> {
    return this.discovery.get();
  }

  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void): Promise<RuntimeRun> {
    try {
      return await this.inner.start(request, onEvent);
    } catch (error) {
      this.discovery.clear();
      throw error;
    }
  }

  checkTurn(threadId: string, turnId: string): Promise<TurnCheck> {
    return this.inner.checkTurn(threadId, turnId);
  }

  /** 「重新检测」「重新读取」：清掉缓存，下一次请求重新读。 */
  refresh(): void {
    this.discovery.clear();
    this.models.clear();
  }

  refreshDiscovery(): void {
    this.discovery.clear();
  }

  /** 服务启动时预先读一遍，第一次打开页面不用等。 */
  prefetch(): void {
    void this.discover().catch(() => {});
    if (this.listModels) void this.listModels();
  }
}
