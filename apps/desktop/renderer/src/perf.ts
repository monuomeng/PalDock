/**
 * 界面计时（管理端改版 AU-01 实测用）：只在 localStorage 里 paldock.perf = 1 时记录，平时什么都不做。
 * 记在内存里的一个环形缓冲（最多 PERF_MAX 条），由实测脚本经调试端口读 window.__paldockPerf.take() 取走。
 * 只记名字、页面和耗时，不记命令参数和内容。
 */
export type PerfEntry =
  /** 一次本地服务请求：从发出到拿到结果。 */
  | { kind: 'request'; name: string; at: number; ms: number; ok: boolean }
  /**
   * 一次页面渲染：cause 是切页（route）还是事件触发的重绘（event）；build 是取数据和拼页面，
   * swap 是替换进页面，paint 是从开始到替换后的下一帧；discarded 是期间有更新的渲染、这次结果没用上。
   * painted 为 false：窗口被遮住、最小化或锁屏时浏览器不画帧，500 毫秒内没等到下一帧，paint 只算到「内容已换上」。
   */
  | { kind: 'render'; view: string; cause: 'route' | 'event'; at: number; build: number; swap: number; paint: number; painted: boolean; discarded: boolean }
  /** 一个持久事件 / 一段流式输出到达渲染进程。 */
  | { kind: 'event'; type: string; at: number }
  /** 一次按键：从按键事件到下一帧画出来。 */
  | { kind: 'key'; at: number; ms: number; painted: boolean };

const PERF_MAX = 50_000;

function readFlag(): boolean {
  try {
    return localStorage.getItem('paldock.perf') === '1';
  } catch {
    return false;
  }
}

export const perfOn = readFlag();
const entries: PerfEntry[] = [];

export function perf(entry: PerfEntry): void {
  if (!perfOn) return;
  if (entries.length >= PERF_MAX) entries.shift();
  entries.push(entry);
}

/** 等下一帧最多等这么久：窗口不可见时 requestAnimationFrame 不触发，不能让记录永远不来。 */
const PAINT_WAIT_MS = 500;

/**
 * 下一帧画出来的时间（requestAnimationFrame 之后再等一个任务，近似「已经上屏」）；
 * PAINT_WAIT_MS 内没等到就返回调用时的时间，painted 为 false。
 */
export function nextPaint(): Promise<{ at: number; painted: boolean }> {
  const called = performance.now();
  return new Promise((done) => {
    const timer = setTimeout(() => done({ at: called, painted: false }), PAINT_WAIT_MS);
    requestAnimationFrame(() =>
      setTimeout(() => {
        clearTimeout(timer);
        done({ at: performance.now(), painted: true });
      }, 0),
    );
  });
}

if (perfOn) {
  (window as unknown as { __paldockPerf: unknown }).__paldockPerf = {
    /** 取走目前记下的全部条目。 */
    take: () => entries.splice(0),
  };
  // 按键延迟：捕获阶段记按键时间，下一帧画出来时算差
  document.addEventListener(
    'keydown',
    (event) => {
      const at = event.timeStamp;
      void nextPaint().then((p) => perf({ kind: 'key', at, ms: p.at - at, painted: p.painted }));
    },
    true,
  );
}
