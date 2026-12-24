/**
 * 醒着的时间（P6-05）。电脑睡着时程序不走，墙上的钟照走：拿墙上的钟算「跑了多久」，睡一夜醒来，
 * 才干了几分钟的活会当场被判成超时。这里每一拍最多算一拍的长度，睡着的那几个小时不算进去。
 * 审批、配对码、按钮的有效期是说给人听的几点几分，照旧按墙上的钟，不用这里的。
 */
const STEP_MS = 5_000;

export interface AwakeTimer {
  stop(): void;
}

/** 醒着过了 ms 才叫一次。拆成一小段一小段地等：有的系统上一个长的计时器会把睡着的时间也算进去。不挡进程退出。 */
export function awakeTimeout(run: () => void, ms: number, stepMs = STEP_MS): AwakeTimer {
  let timer: NodeJS.Timeout;
  const wait = (left: number) => {
    const step = Math.min(left, stepMs);
    timer = setTimeout(() => (left > step ? wait(left - step) : run()), step);
    timer.unref();
  };
  wait(ms);
  return { stop: () => clearTimeout(timer) };
}

/** 醒着的钟：now() 和 Date.now() 一样往前走，睡着的那一段跳过去。只能拿来比先后、算长短，不是几点。 */
export class AwakeClock {
  private last = Date.now();
  private skipped = 0;
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly stepMs = STEP_MS) {
    this.timer = setInterval(() => this.now(), stepMs);
    this.timer.unref();
  }

  now(): number {
    const at = Date.now();
    const gap = at - this.last;
    // 两拍都没走到：这中间睡着了，或者有人改了电脑的时间，只算一拍
    if (gap < 0 || gap > 2 * this.stepMs) this.skipped += gap - this.stepMs;
    this.last = at;
    return at - this.skipped;
  }

  stop(): void {
    clearInterval(this.timer);
  }
}
