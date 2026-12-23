/** 错误的简短说明（日志、原因字段用），截到 max 个字符。 */
export const errorText = (error: unknown, max = 300) => (error instanceof Error ? error.message : String(error)).slice(0, max);

/** 最多等 ms 毫秒：到点回 { late: true }（原来那个照旧跑完，结果不要了）；出错照常抛。 */
export async function waitAtMost<T>(work: Promise<T>, ms: number): Promise<{ late: false; value: T } | { late: true }> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<{ late: true }>((resolve) => {
    timer = setTimeout(() => resolve({ late: true }), ms);
    timer.unref();
  });
  try {
    return await Promise.race([work.then((value) => ({ late: false as const, value })), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 把同一轮里收到的工作攒起来，在下一个微任务里逐个处理（按 key 去重，后到的覆盖先到的）。
 * 事件监听者都用它：不在产生事件的那个事务里写库，一项出错只记日志、不影响其余的。
 */
export class MicroBatch<T> {
  private readonly pending = new Map<string, T>();
  private queued = false;

  constructor(
    private readonly handle: (item: T) => void,
    private readonly log: (message: string) => void,
    private readonly label: string,
    private readonly keyOf: (item: T) => string = String,
  ) {}

  add(item: T): void {
    this.pending.set(this.keyOf(item), item);
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => this.flush());
  }

  private flush(): void {
    this.queued = false;
    const items = [...this.pending.values()];
    this.pending.clear();
    for (const item of items) {
      try {
        this.handle(item);
      } catch (error) {
        this.log(`${this.label} ${this.keyOf(item)} failed: ${errorText(error)}`);
      }
    }
  }
}
