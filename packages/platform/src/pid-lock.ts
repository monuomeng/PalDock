import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { listProcesses, type ProcessList } from './process-snapshot.js';

export const LOCK_FILE = 'paldock.lock';

/** leftover：接管的是上一个持有者没来得及删的锁，也就是上次没有正常退出。 */
export type LockResult = { acquired: true; leftover: boolean; release: () => void } | { acquired: false; holderPid: number };

/** 进程是否还在（不能据此判断是不是同一个进程：PID 可能已被复用）。 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM：进程存在但属于其他用户，同样视为存活
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface Holder {
  /** 整个文件的内容：移走前比对，确认还是同一份锁。 */
  raw: string;
  pid: number | undefined;
  /** 第二行：持有者进程的启动时间（ISO）。0.5.0-p5.7 及以前的锁没有。 */
  startedAt: number | undefined;
}

function readHolder(path: string): Holder | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  // 旧版本只读开头的数字，多出来的第二行不影响它
  const [first = '', second = ''] = raw.split('\n');
  const pid = Number.parseInt(first, 10);
  const startedAt = Date.parse(second.split(' ')[0]!);
  return { raw, pid: Number.isInteger(pid) && pid > 0 ? pid : undefined, startedAt: Number.isNaN(startedAt) ? undefined : startedAt };
}

/**
 * 把确认失效的锁文件改名移走。改名是原子的，同时接管时只有一个进程能移走同一个文件；
 * 若移走的已不是那份失效锁（别人刚写入了新锁），立即放回并放弃接管。
 */
function removeStaleLock(path: string, stale: Holder | undefined, pid: number): void {
  const aside = `${path}.stale-${pid}`;
  try {
    renameSync(path, aside);
  } catch {
    return; // 已被其他进程移走
  }
  if (readHolder(aside)?.raw === stale?.raw) rmSync(aside, { force: true });
  else renameSync(aside, path);
}

/** 本进程的启动时间。不去列进程：Windows 上那要起一次 PowerShell，每次启动都多等。 */
const ownStart = () => new Date(Date.now() - process.uptime() * 1000).toISOString();

/**
 * 数据根上的 PID 锁，防止两个服务写同一个数据库（Electron 单实例锁之外的第二道防线）。
 * 用 `wx` 独占创建；已存在时检查持有者是否存活，持有者已死则移走遗留锁后重试一次。
 * 只看进程号：号还活着就算被占着。号可能已经是别的程序的了，那一步由 acquireDataLock 核实。
 */
export function acquirePidLock(dataRoot: string, pid = process.pid, leftover = false): LockResult {
  const path = join(dataRoot, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, `${pid}\n${ownStart()} ${basename(process.execPath)}\n`, { flag: 'wx' });
      return {
        acquired: true,
        leftover,
        release: () => {
          if (readHolder(path)?.pid === pid) rmSync(path, { force: true });
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const holder = readHolder(path);
      if (holder?.pid !== undefined && isProcessAlive(holder.pid)) return { acquired: false, holderPid: holder.pid };
      removeStaleLock(path, holder, pid);
      leftover = true;
    }
  }
  return { acquired: false, holderPid: readHolder(path)?.pid ?? -1 };
}

/**
 * 锁里记的启动时间是进程自己算的，和系统记的差一点（实测不到 1 秒）：差在这以内算同一个进程。
 * 故意放宽：错当成同一个只是拒绝启动，错当成别人就是两个服务写同一个库。重启过电脑的，差得一定比这多。
 */
export const SAME_START_MS = 60_000;

/**
 * 拿数据根的锁；号还活着时再核实一次是不是原来那个进程（断电、被强杀后号会给别的程序用）。
 * 启动时间对不上才接管。旧格式没有启动时间、进程列不出来、读不到它的启动时间：都照旧当成被占着，宁可拒绝也不让两个服务写同一个库。
 * 列进程用 listProcesses（Windows 是 PowerShell 的 Get-CimInstance，系统自带），只在号还活着时才做。
 */
export async function acquireDataLock(dataRoot: string, list: () => Promise<ProcessList> = listProcesses): Promise<LockResult> {
  const result = acquirePidLock(dataRoot);
  if (result.acquired) return result;
  const path = join(dataRoot, LOCK_FILE);
  const holder = readHolder(path);
  if (holder?.startedAt === undefined || holder.pid !== result.holderPid) return result;
  const running = await list();
  if (!running.ok) return result;
  const now = running.processes.find((p) => p.pid === holder.pid);
  if (now && (now.startedAt === null || Math.abs(Date.parse(now.startedAt) - holder.startedAt) <= SAME_START_MS)) return result;
  // 移走以后用同一条路重拿：期间别的进程先拿到了，就按被占着回
  removeStaleLock(path, holder, process.pid);
  return acquirePidLock(dataRoot, process.pid, true);
}
