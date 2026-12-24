import { randomUUID } from 'node:crypto';
import { linkSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { listProcesses, type ProcessList } from './process-snapshot.js';

export const LOCK_FILE = 'paldock.lock';

/**
 * leftover：接管的是上一个持有者没来得及删的锁，也就是上次没有正常退出。
 * lastBeat：上一个持有者最后一次说「还在」的时刻（毫秒）；它是旧版本、不说的，或者没有上一个，为 null。
 */
export type LockResult = { acquired: true; leftover: boolean; lastBeat: number | null; beat: () => void; release: () => void } | { acquired: false; holderPid: number };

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
  /** 文件的修改时间就是它最后一次说「还在」的时刻（第三行写着 beat）。 */
  beatAt: number | null;
}

/** 持有锁的进程隔这么久说一次「还在」。 */
export const LOCK_BEAT_MS = 10_000;
const BEATS = 'beat';

/** gone：没有这个文件；unreadable：在，但读不出来（比如另一个系统账户的），不知道是谁的，只能当成被占着。 */
function readHolder(path: string): Holder | 'gone' | 'unreadable' {
  let raw: string;
  let mtime: number | null;
  try {
    raw = readFileSync(path, 'utf8');
    mtime = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'unreadable';
  }
  // 旧版本只读开头的数字，多出来的第二行不影响它
  const [first = '', second = '', third = ''] = raw.split('\n');
  const pid = Number.parseInt(first, 10);
  const startedAt = Date.parse(second.split(' ')[0]!);
  return { raw, pid: Number.isInteger(pid) && pid > 0 ? pid : undefined, startedAt: Number.isNaN(startedAt) ? undefined : startedAt, beatAt: third === BEATS ? mtime : null };
}

/**
 * 独占地建一个文件，已经有了返回 false。先在旁边写好再硬链接过去，名字和内容一起出现，别人读不到写了一半的。
 * 盘不支持硬链接（exFAT、部分网络盘）时直接建：中间有一小会儿是空的，读的那边会等一下再看（readSettled）。
 */
function createExclusive(path: string, content: string, link: typeof linkSync): boolean {
  const ready = `${path}.${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    try {
      writeFileSync(ready, content, { flag: 'wx' });
      link(ready, path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    } finally {
      rmSync(ready, { force: true });
    }
    writeFileSync(path, content, { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

/** 读到的没有进程号：可能正好写到一半，等一会儿再看一次；还是没有，就是断电后内容没落盘的旧锁。 */
function readSettled(path: string): ReturnType<typeof readHolder> {
  const holder = readHolder(path);
  if (typeof holder === 'string' || holder.pid !== undefined) return holder;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  return readHolder(path);
}

/**
 * 删掉确认失效的锁。几个进程同时要删时，靠旁边的 .takeover 一个一个来：进去以后再读一遍，还是那份才删，
 * 所以不会把别人刚建的新锁删掉。返回 false：别人正在接管，或它的 .takeover 读不出来。
 */
function removeStaleLock(path: string, stale: Holder, link: typeof linkSync): boolean {
  const gate = `${path}.takeover`;
  if (!createExclusive(gate, `${process.pid}\n`, link)) {
    const other = readSettled(gate);
    if (other === 'gone') return true;
    const fresh = Math.abs(Date.now() - (statSync(gate, { throwIfNoEntry: false })?.mtimeMs ?? 0)) < TAKEOVER_MS;
    if (other === 'unreadable' || (fresh && other.pid !== undefined && isProcessAlive(other.pid))) return false;
    // 上次接管到一半被结束，留下的。放久了的不看进程号：号可能已经是别的程序的
    rmSync(gate, { force: true });
    return true;
  }
  try {
    const now = readHolder(path);
    if (typeof now !== 'string' && now.raw === stale.raw) rmSync(path, { force: true });
    return true;
  } finally {
    rmSync(gate, { force: true });
  }
}

/** 本进程的启动时间。不去列进程：Windows 上那要起一次 PowerShell，每次启动都多等。 */
const ownStart = () => new Date(Date.now() - process.uptime() * 1000).toISOString();

/**
 * 数据根上的 PID 锁，防止两个服务写同一个数据库（Electron 单实例锁之外的第二道防线）。
 * 已存在时检查持有者是否存活，持有者已死则移走遗留锁后重试。读不出来的当成被占着（holderPid 是 -1）。
 * 只看进程号：号还活着就算被占着。号可能已经是别的程序的了，那一步由 acquireDataLock 核实。
 */
export function acquirePidLock(dataRoot: string, pid = process.pid, stale?: { lastBeat: number | null }, link: typeof linkSync = linkSync): LockResult {
  const path = join(dataRoot, LOCK_FILE);
  const content = `${pid}\n${ownStart()} ${basename(process.execPath)}\n${BEATS}\n`;
  for (let attempt = 0; attempt < TAKEOVER_TRIES; attempt++) {
    if (createExclusive(path, content, link)) {
      return {
        acquired: true,
        leftover: stale !== undefined,
        lastBeat: stale?.lastBeat ?? null,
        beat: () => {
          try {
            const now = new Date();
            utimesSync(path, now, now);
          } catch {
            // 盘一时不在、文件被锁住：下一次再说
          }
        },
        release: () => {
          const holder = readHolder(path);
          if (typeof holder !== 'string' && holder.pid === pid) rmSync(path, { force: true });
        },
      };
    }
    const holder = readSettled(path);
    // 刚被别人删掉：重来
    if (holder === 'gone') continue;
    if (holder === 'unreadable') return { acquired: false, holderPid: -1 };
    if (holder.pid !== undefined && isProcessAlive(holder.pid)) return { acquired: false, holderPid: holder.pid };
    if (removeStaleLock(path, holder, link)) stale = { lastBeat: holder.beatAt };
    else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  const holder = readHolder(path);
  return { acquired: false, holderPid: typeof holder === 'string' ? -1 : (holder.pid ?? -1) };
}

/** 接管只要几毫秒，.takeover 放了这么久就是没人管的。 */
const TAKEOVER_MS = 10_000;
/** 抢锁最多试几轮：每轮都是别人刚动过锁，几轮以后一定有一个拿到了。 */
const TAKEOVER_TRIES = 10;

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
  if (typeof holder === 'string' || holder.startedAt === undefined || holder.pid !== result.holderPid) return result;
  const running = await list();
  if (!running.ok) return result;
  const now = running.processes.find((p) => p.pid === holder.pid);
  if (now && (now.startedAt === null || Math.abs(Date.parse(now.startedAt) - holder.startedAt) <= SAME_START_MS)) return result;
  // 移走以后用同一条路重拿：期间别的进程先拿到了，就按被占着回
  if (!removeStaleLock(path, holder, linkSync)) return result;
  return acquirePidLock(dataRoot, process.pid, { lastBeat: holder.beatAt });
}
