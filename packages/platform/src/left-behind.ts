import type { ProcessInfo, TrackedProcess } from './process-snapshot.js';
import { isInsideReal } from './paths.js';

/**
 * 服务没有正常退出（被强杀、崩溃）以后，上次的执行器和它起的进程还在不在（P6-03，2026-12-24 Willem 定：确认不了就不续做）。
 * 只看、不结束任何进程；列进程和读工作目录由调用方注入。
 */
export interface OldRun {
  /** 执行器根进程；没来得及记下的为 null。 */
  root: { pid: number | null; startedAt: string | null };
  /** 之前认出来的（已经退出的也留着：它起的进程还能顺着父进程号找到）。 */
  known: readonly TrackedProcess[];
  /** 这次运行从什么时候开始（ISO）。 */
  from: string;
  /** 它最晚到什么时候还可能起新的进程（ISO）；null 为一直到现在。之后才出现的来路不明的进程和它没有关系。 */
  until: string | null;
  /** 它干活的目录。 */
  dir: string;
}

export interface Surroundings {
  processes: readonly ProcessInfo[];
  /** 确定不是它留下的：PalDock 自己、它带起来的、托管着的。 */
  ours: ReadonlySet<number>;
  /** 电脑最近一次开机的时刻（毫秒）。 */
  bootAt: number;
  windows: boolean;
  workingDirs(pids: readonly number[]): Promise<ReadonlyMap<number, string>>;
}

/** gone 都没了；alive 认得出是它的；unclear 有来路不明、可能是它的。 */
export interface LeftBehind {
  state: 'gone' | 'alive' | 'unclear';
  processes: TrackedProcess[];
}

/** macOS、Linux 上进程的创建时间只精确到秒，两次读出来还会差一秒。 */
const SLACK_MS = 2_000;
/** 开机时刻是用「现在减去开了多久」算的，对时会让它差几秒；差得比这多才算重启过。 */
const BOOT_SLACK_MS = 60_000;

const at = (iso: string) => Date.parse(iso);
type Started = ProcessInfo & { startedAt: string };
const isSame = (a: { pid: number; startedAt: string }, b: { pid: number; startedAt: string }) => a.pid === b.pid && Math.abs(at(a.startedAt) - at(b.startedAt)) <= SLACK_MS;
const toTracked = ({ pid, ppid, name, startedAt }: Started): TrackedProcess => ({ pid, ppid, name, startedAt });

/** 这几个进程和它们的子子孙孙。 */
export function withDescendants(pids: Iterable<number>, processes: readonly ProcessInfo[]): Set<number> {
  const all = new Set(pids);
  for (let grown = true; grown; ) {
    grown = false;
    for (const p of processes) {
      if (all.has(p.pid) || !all.has(p.ppid)) continue;
      all.add(p.pid);
      grown = true;
    }
  }
  return all;
}

/** 这个进程往上的父辈。 */
export function ancestorsOf(pid: number, processes: readonly ProcessInfo[]): Set<number> {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const up = new Set<number>();
  for (let cur = byPid.get(pid)?.ppid; cur && !up.has(cur); cur = byPid.get(cur)?.ppid) up.add(cur);
  return up;
}

/**
 * 找这次运行留下的进程。
 * - 认得出：根进程本身（进程号加创建时间）；父进程是它、或者是已经认出来的；macOS、Linux 上进程组是它的。
 * - 来路不明：Windows 上父进程已经不在、又是那次运行期间起来的（中间那一层先退了，查不到是谁的）；
 *   macOS、Linux 上自己另开一组、那次运行期间起来、工作目录在它干活的目录里的。
 * 电脑重启过的，进程号都重新排了，只认根进程本身。
 */
export async function findLeftBehind(run: OldRun, around: Surroundings): Promise<LeftBehind> {
  const { root } = run;
  const started = around.processes.filter((p): p is Started => p.startedAt !== null && !around.ours.has(p.pid));
  const byPid = new Map(around.processes.map((p) => [p.pid, p]));
  const alive: TrackedProcess[] = [];
  const unclear: TrackedProcess[] = [];
  const parents: { pid: number; startedAt: string }[] = [...run.known];
  if (root.pid !== null && root.startedAt !== null) parents.push({ pid: root.pid, startedAt: root.startedAt });
  const rebooted = around.bootAt > at(run.from) + BOOT_SLACK_MS;
  const from = at(run.from) - SLACK_MS;
  const until = run.until === null ? Infinity : at(run.until);
  const inTime = (p: Started) => at(p.startedAt) >= from && at(p.startedAt) <= until;

  const taken = new Set<number>();
  const take = (list: TrackedProcess[], p: Started) => {
    taken.add(p.pid);
    list.push(toTracked(p));
    parents.push(p);
  };
  for (const p of started) if (parents.some((k) => isSame(k, p))) take(alive, p);
  if (rebooted) return { state: alive.length > 0 ? 'alive' : 'gone', processes: alive };

  // 没记下根进程的创建时间：同一个号的进程说不准是不是它
  const nameless = root.pid !== null && root.startedAt === null ? started.find((p) => p.pid === root.pid && at(p.startedAt) >= from) : undefined;
  if (nameless && !taken.has(nameless.pid)) take(unclear, nameless);
  if (!around.windows && root.pid !== null) for (const p of started) if (!taken.has(p.pid) && p.pgid === root.pid && at(p.startedAt) >= from) take(alive, p);

  /** p 的父进程是不是 k：父进程号对得上，p 起得比 k 晚，而且这个号没有在 p 之前换过主人。 */
  const childOf = (p: Started, k: { pid: number; startedAt: string }) => {
    if (p.ppid !== k.pid || p.pid === k.pid || at(p.startedAt) < at(k.startedAt) - (around.windows ? 0 : SLACK_MS)) return false;
    const holder = byPid.get(k.pid);
    return !holder?.startedAt || isSame({ pid: k.pid, startedAt: holder.startedAt }, k) || at(holder.startedAt) > at(p.startedAt);
  };
  for (let i = 0; i < parents.length; i++) {
    const parent = parents[i]!;
    const doubtful = unclear.some((u) => u.pid === parent.pid);
    for (const p of started) {
      if (taken.has(p.pid) || !childOf(p, parent)) continue;
      // 父进程早就不在了、又是它没了以后才起来的：那个号可能给过别人
      take(doubtful || (!byPid.has(parent.pid) && !inTime(p)) ? unclear : alive, p);
    }
  }

  const rest = started.filter((p) => !taken.has(p.pid) && inTime(p));
  if (around.windows) {
    const orphan = (p: Started) => {
      const parent = byPid.get(p.ppid);
      return !parent || (parent.startedAt !== null && at(parent.startedAt) > at(p.startedAt));
    };
    unclear.push(...rest.filter(orphan).map(toTracked));
  } else if (rest.length > 0) {
    const dirs = await around.workingDirs(rest.map((p) => p.pid));
    unclear.push(...rest.filter((p) => dirs.has(p.pid) && isInsideReal(run.dir, dirs.get(p.pid)!)).map(toTracked));
  }
  // 认得出的在，就先按认得出的说；它们都结束了再看来路不明的
  if (alive.length > 0) return { state: 'alive', processes: alive };
  return unclear.length > 0 ? { state: 'unclear', processes: unclear } : { state: 'gone', processes: [] };
}
