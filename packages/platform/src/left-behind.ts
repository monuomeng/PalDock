import { describe, type ProcessInfo, type TrackedProcess } from './process-snapshot.js';
import { isInsideReal } from './paths.js';

/**
 * 服务没有正常退出（被强杀、崩溃）以后，上次的执行器和它起的进程还在不在（P6-03，2026-12-24 Willem 定：确认不了就不续做）。
 * 只看、不结束任何进程；列进程和读工作目录由调用方注入。
 */
export interface OldRun {
  /** 执行器根进程；没来得及记下的为 null。seenAt 是最晚能确定它还活着的时刻（ISO），不知道为 null。 */
  root: { pid: number | null; startedAt: string | null; seenAt: string | null };
  /** 之前认出来的，各自带着最后一次看见它活着的时刻（刚退出的也给：它在那以前起的进程还能顺着父进程号认出来）。 */
  known: readonly SeenProcess[];
  /** 这次运行从什么时候开始（ISO）。 */
  from: string;
  /** 它最晚到什么时候还可能起新的进程（ISO）；null 为一直到现在。之后才出现的来路不明的进程和它没有关系。 */
  until: string | null;
  /** 它干活的目录。 */
  dir: string;
}

/** 认出来的进程，和最后一次看见它活着的时刻（ISO）。 */
export interface SeenProcess extends TrackedProcess {
  seenAt: string;
}

export interface Surroundings {
  processes: readonly ProcessInfo[];
  /** 确定不是它留下的：PalDock 自己、它带起来的、托管着的。 */
  ours: ReadonlySet<number>;
  /** 其中 PalDock 自己的父辈：旧执行器在里面的话，这个 PalDock 是它打开的。 */
  above?: ReadonlySet<number>;
  /** 电脑最近一次开机的时刻（毫秒）。 */
  bootAt: number;
  windows: boolean;
  /** 整个读不了为 null；只是某几个读不到的不在结果里。 */
  workingDirs(pids: readonly number[]): Promise<ReadonlyMap<number, string> | null>;
}

/** gone 都没了；alive 认得出是它的；unclear 有来路不明、可能是它的。 */
export interface LeftBehind {
  state: 'gone' | 'alive' | 'unclear';
  processes: TrackedProcess[];
  /** 说不清、又点不出是哪几个进程时的原因。 */
  why?: string;
}

/** macOS、Linux 上进程的创建时间只精确到秒，两次读出来还会差一秒。 */
const SLACK_MS = 2_000;
/** 开机时刻是用「现在减去开了多久」算的，对时会让它差几秒；差得比这多才算重启过。 */
const BOOT_SLACK_MS = 60_000;

const at = (iso: string) => Date.parse(iso);
type Started = ProcessInfo & { startedAt: string };
/** 可能是父进程的：seen 是最晚能确定它还占着这个进程号的时刻（毫秒）；这次还在的不看这个。 */
type Parent = { pid: number; startedAt: string; seen: number };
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
 *   进程号会再给别人：父进程已经不在的，只有在最后一次看见父进程活着以前起的才算；进程组同理，见 groupIsOurs。
 *   他点一下就会结束这一类，所以宁可少认。
 * - 来路不明：父进程号、进程组号对得上，但起得比最后一次看见它活着还晚（可能是它最后起的，也可能号已经给了别人）；Windows 上父进程已经不在、又是那次运行期间起来的（中间那一层先退了，查不到是谁的）；
 *   macOS、Linux 上自己另开一组、那次运行期间起来、工作目录在它干活的目录里的。
 * 电脑重启过的，进程号都重新排了，只认根进程本身。
 * 该看的看不全（创建时间、工作目录读不到），或者旧执行器是 PalDock 自己的父辈：也算说不清，写明原因。
 */
export async function findLeftBehind(run: OldRun, around: Surroundings): Promise<LeftBehind> {
  const { root } = run;
  const started = around.processes.filter((p): p is Started => p.startedAt !== null && !around.ours.has(p.pid));
  const byPid = new Map(around.processes.map((p) => [p.pid, p]));
  const alive: TrackedProcess[] = [];
  const unclear: TrackedProcess[] = [];
  const slack = around.windows ? 0 : SLACK_MS;
  const isSame = (a: { pid: number; startedAt: string }, b: { pid: number; startedAt: string }) => a.pid === b.pid && Math.abs(at(a.startedAt) - at(b.startedAt)) <= slack;
  const rootSeen = root.seenAt === null ? -Infinity : at(root.seenAt) + slack;
  const parents: Parent[] = run.known.map((k) => ({ pid: k.pid, startedAt: k.startedAt, seen: at(k.seenAt) + slack }));
  if (root.pid !== null && root.startedAt !== null) {
    const self = { pid: root.pid, startedAt: root.startedAt, seen: rootSeen };
    const seen = parents.find((k) => isSame(k, self));
    if (seen) seen.seen = Math.max(seen.seen, rootSeen);
    else parents.push(self);
  }
  // 开机时刻是按现在的钟倒推的，钟往前拨过也会显得比运行开始还晚：有进程比「开机」还早，或者「开机」以后还看见过它，就不是重启
  const clockMoved = () => around.processes.some((p) => p.startedAt !== null && at(p.startedAt) < around.bootAt - BOOT_SLACK_MS) || parents.some((k) => k.seen > around.bootAt + BOOT_SLACK_MS);
  const rebooted = around.bootAt > at(run.from) + BOOT_SLACK_MS && !clockMoved();
  const from = at(run.from) - SLACK_MS;
  const until = run.until === null ? Infinity : at(run.until);
  const inTime = (p: Started) => at(p.startedAt) >= from && at(p.startedAt) <= until;

  const taken = new Set<number>();
  const take = (list: TrackedProcess[], p: Started) => {
    taken.add(p.pid);
    list.push(toTracked(p));
    parents.push({ pid: p.pid, startedAt: p.startedAt, seen: Infinity });
  };
  for (const p of started) if (parents.some((k) => isSame(k, p))) take(alive, p);
  if (rebooted && alive.length === 0) return { state: 'gone', processes: [] };
  const why: string[] = [];
  // 上面 started 里没有自己人，父辈要另外看；不列进去，免得他点一下把 PalDock 也结束了
  const opener = around.processes.find((p): p is Started => p.startedAt !== null && !!around.above?.has(p.pid) && parents.some((k) => isSame(k, { pid: p.pid, startedAt: p.startedAt! })));
  if (opener) why.push(`现在这个 PalDock 就是从上次的执行器里打开的（${opener.name}，PID ${opener.pid}）`);

  // 没记下根进程的创建时间：同一个号的进程说不准是不是它
  const nameless = root.pid !== null && root.startedAt === null ? started.find((p) => p.pid === root.pid && at(p.startedAt) >= from) : undefined;
  if (nameless && !taken.has(nameless.pid)) take(unclear, nameless);
  if (!around.windows && root.pid !== null) {
    const holder = byPid.get(root.pid);
    const stillRoot = holder !== undefined && holder !== nameless && taken.has(holder.pid);
    const group = started.filter((p) => p.pgid === root.pid && at(p.startedAt) >= from);
    // 组里还有人，这个号就不会给别人：有一个成员认得出、或者是根进程还在的时候起的，整组就还是它的。
    // 号已经给了别人的，一组都是新主人的
    const groupIsOurs = stillRoot || (!holder && group.some((p) => taken.has(p.pid) || at(p.startedAt) <= rootSeen));
    if (groupIsOurs || !holder || holder === nameless) for (const p of group) if (!taken.has(p.pid)) take(groupIsOurs ? alive : unclear, p);
  }

  /**
   * p 是不是 k 起的。父进程号对不上、或者起 p 的时候这个号已经是别人的：不是。k 还在：是。
   * k 不在了：最后一次看见 k 活着以前起的才是；更晚的说不清，那个号中间可能给过别人。
   */
  const childOf = (p: Started, k: Parent): 'yes' | 'maybe' | 'no' => {
    if (p.ppid !== k.pid || p.pid === k.pid || at(p.startedAt) < at(k.startedAt) - slack) return 'no';
    const holder = byPid.get(k.pid);
    if (holder?.startedAt) {
      if (isSame({ pid: k.pid, startedAt: holder.startedAt }, k)) return 'yes';
      if (at(holder.startedAt) <= at(p.startedAt)) return 'no';
    }
    return at(p.startedAt) <= k.seen ? 'yes' : 'maybe';
  };
  for (let i = 0; i < parents.length; i++) {
    const parent = parents[i]!;
    const doubtful = unclear.some((u) => u.pid === parent.pid);
    for (const p of started) {
      const mine = taken.has(p.pid) ? 'no' : childOf(p, parent);
      if (mine !== 'no') take(doubtful || mine === 'maybe' ? unclear : alive, p);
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
    if (dirs) unclear.push(...rest.filter((p) => dirs.has(p.pid) && isInsideReal(run.dir, dirs.get(p.pid)!)).map(toTracked));
    else why.push('读不到别的进程在哪个目录里干活');
  }
  const hidden = around.processes.filter((p) => p.startedAt === null && !around.ours.has(p.pid) && (parents.some((k) => k.pid === p.ppid) || (!around.windows && root.pid !== null && p.pgid === root.pid)));
  if (hidden.length > 0) why.push(`读不到是什么时候起的：${describe(hidden)}`);
  // 认得出的在，就先按认得出的说；它们都结束了再看来路不明的
  if (alive.length > 0) return { state: 'alive', processes: alive };
  if (unclear.length > 0) return { state: 'unclear', processes: unclear };
  return why.length > 0 ? { state: 'unclear', processes: [], why: why.join('；') } : { state: 'gone', processes: [] };
}
