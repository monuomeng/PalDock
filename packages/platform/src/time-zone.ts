import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { nodeRuntimeEnv } from './child-env.js';

/**
 * 电脑的时区改了（设置里改的、坐飞机到了别处）：开着的进程不会自己知道，当地钟点还按启动时的时区算。
 * Mac 和 Linux 上，Node 在 process.env.TZ 被改动时重新问系统，删一个本来就没有的 TZ 也算（2026-12-24 在 Linux 的 Electron 45 上量过，一次约 0.02 毫秒）。
 * Windows 上不问：只清缓存，还是启动时的时区（node 24 的 src/node_env_var.cc），见 WindowsZone。
 */

const zoneName = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** 让这个进程按 name 算当地时间。TZ 设完就删：Windows 上删了也还按它算，又不会带给子进程（那边的程序读不懂这种名字）。 */
export function useTimeZone(name: string): void {
  process.env.TZ = name;
  delete process.env.TZ;
}

/** 起一个新进程问现在的时区叫什么；问不到为 undefined。 */
export function askTimeZone(): Promise<string | undefined> {
  return new Promise((resolve) => {
    const script = 'Intl.DateTimeFormat().resolvedOptions().timeZone';
    execFile(process.execPath, ['-p', script], { env: { ...process.env, ...nodeRuntimeEnv(process.execPath) }, windowsHide: true, timeout: 20_000 }, (error, stdout) => resolve(error ? undefined : stdout.trim() || undefined));
  });
}

/** 今年一月和七月的当地钟点，由 C 运行库算（SQLite 用的就是它）：时区换了，至少有一个跟着变。 */
export function localHours(db: DatabaseSync): string {
  const year = new Date().getUTCFullYear();
  const row = db.prepare(`SELECT datetime(?, 'localtime') || ' ' || datetime(?, 'localtime') AS hours`).get(`${year}-01-15 12:00`, `${year}-07-15 12:00`) as { hours: string };
  return row.hours;
}

/** 有的平台上，进程得自己去问系统现在是哪个时区。 */
export interface SystemZone {
  /** 系统换了时区的话，这个进程也换过去。 */
  refresh(): Promise<void>;
  close(): void;
}

/** 删 TZ 时 C 运行库会重新问系统，Node 自己的不会。所以平时只比一眼 C 运行库的钟点（不起进程），变了才起一个新进程问名字，再换过去。 */
class WindowsZone implements SystemZone {
  private readonly db = new DatabaseSync(':memory:');
  private hours = localHours(this.db);
  private asking = false;

  async refresh(): Promise<void> {
    const hours = localHours(this.db);
    if (this.asking || hours === this.hours) return;
    this.asking = true;
    const name = await askTimeZone();
    this.asking = false;
    // 没问到的下次再问
    if (name === undefined || process.env.TZ !== undefined) return;
    useTimeZone(name);
    this.hours = hours;
  }

  close(): void {
    this.db.close();
  }
}

/**
 * 每隔一会儿问一次系统，时区名真变了才回调（先前的名字、现在的名字）。带着 TZ 的（自己指定的、测试里换的）按它算，不去问系统。
 * 返回停掉它的函数。
 */
export function watchTimeZone(changed: (from: string, to: string) => void, everyMs = 30_000, system: SystemZone | undefined = process.platform === 'win32' ? new WindowsZone() : undefined): () => void {
  let known = zoneName();
  let stopped = false;
  const look = () => {
    const now = zoneName();
    if (stopped || now === known) return;
    const before = known;
    known = now;
    changed(before, now);
  };
  const timer = setInterval(() => {
    if (process.env.TZ !== undefined) return look();
    delete process.env.TZ;
    if (system) void system.refresh().then(look);
    else look();
  }, everyMs);
  timer.unref();
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    system?.close();
  };
}
