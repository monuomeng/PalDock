import { execFile } from 'node:child_process';
import { readlinkSync } from 'node:fs';

/**
 * 叫停后核实整棵进程树（P4-21 补强，2026-11-30，计划见 docs/phases/p4-desktop-pet/p4-21-tree-verify-plan.md）。
 * 进程身份 = PID + 创建时间：只有两者都对得上才算同一个进程（PID 会被复用）。进程名只用于显示。
 * 这里的采集、核实、补杀顺序都是纯函数，列进程和结束进程由调用方注入，方便用构造数据测试。
 */
export interface ProcessInfo {
  pid: number;
  ppid: number;
  name: string;
  /** 创建时间（ISO）；读不到为 null。 */
  startedAt: string | null;
  /** 进程组（macOS、Linux）；Windows 没有。 */
  pgid?: number;
}

export type ProcessList = { ok: true; processes: ProcessInfo[] } | { ok: false; reason: 'list_failed' | 'timeout'; detail: string };

export interface TrackedProcess {
  pid: number;
  ppid: number;
  name: string;
  startedAt: string;
}

/** 采集哪里不完整：和「已记录的进程是否退出」分开存（Willem 2026-11-30）。 */
export type TreeGapKind = 'root_unknown' | 'root_gone' | 'list_failed' | 'timeout' | 'missing_start' | 'pid_reused' | 'truncated';
export interface TreeGap {
  kind: TreeGapKind;
  detail: string;
}

/** gaps 的 kind 存库后按字符串读回（新版本可能加种类），这里放宽成 string。 */
export interface ProcessTree {
  members: TrackedProcess[];
  gaps: { kind: string; detail: string }[];
}

export const TREE_LIMIT = 200;

export const GAP_LABEL: Record<TreeGapKind, string> = {
  root_unknown: '执行器根进程的身份没记下',
  root_gone: '拍快照时执行器根进程已经退出，它起的进程无法追踪',
  list_failed: '列不出进程',
  timeout: '列进程超时',
  missing_start: '创建时间不可读',
  pid_reused: '进程号已被别的程序占用，归属不清',
  truncated: `超过 ${TREE_LIMIT} 项被截断`,
};

/** 按 PID + 创建时间在进程表里找同一个进程。 */
export function findSame(target: { pid: number; startedAt: string }, processes: readonly ProcessInfo[]): ProcessInfo | undefined {
  return processes.find((p) => p.pid === target.pid && p.startedAt === target.startedAt);
}

/** 加一条缺口；同一种只留一条，详情合并计数。 */
function addGap(gaps: ProcessTree['gaps'], kind: TreeGapKind, detail: string): void {
  if (!gaps.some((g) => g.kind === kind && g.detail === detail)) gaps.push({ kind, detail });
}

/**
 * 从一组身份已确认的进程（根进程、上一份快照里还活着的成员）往下找后代，合并进已有的快照。
 * 子进程要算进来，父 PID 必须是某个已确认、还活着的成员，且创建时间不早于这个父进程（早于的是复用前那个进程的孩子）。
 * 读不到创建时间的不算进来并记缺口；超过上限截断并记缺口。不碰文件系统，不结束进程。
 */
export function collectTree(roots: readonly TrackedProcess[], processes: readonly ProcessInfo[], previous: ProcessTree = { members: [], gaps: [] }): ProcessTree {
  const members = [...previous.members];
  const gaps = [...previous.gaps];
  const known = new Set(members.map((m) => `${m.pid}@${m.startedAt}`));
  const queue: TrackedProcess[] = [];
  for (const root of roots) {
    const alive = findSame(root, processes);
    if (!alive) continue;
    queue.push(root);
    if (!known.has(`${root.pid}@${root.startedAt}`)) {
      if (members.length >= TREE_LIMIT) addGap(gaps, 'truncated', GAP_LABEL.truncated);
      else members.push(root);
      known.add(`${root.pid}@${root.startedAt}`);
    }
  }
  let skipped = 0;
  const seen = new Set<string>();
  while (queue.length > 0) {
    const parent = queue.shift()!;
    const key = `${parent.pid}@${parent.startedAt}`;
    if (seen.has(key)) continue; // 父子关系成环也不会死循环
    seen.add(key);
    for (const child of processes) {
      if (child.ppid !== parent.pid || child.pid === parent.pid) continue;
      if (child.startedAt === null) {
        addGap(gaps, 'missing_start', `${GAP_LABEL.missing_start}：${child.name}（PID ${child.pid}）`);
        continue;
      }
      if (child.startedAt < parent.startedAt) continue; // 复用这个 PID 之前那个进程的孩子，不是我们的
      const id = `${child.pid}@${child.startedAt}`;
      const tracked: TrackedProcess = { pid: child.pid, ppid: child.ppid, name: child.name, startedAt: child.startedAt };
      if (!known.has(id)) {
        if (members.length >= TREE_LIMIT) {
          skipped++;
          continue;
        }
        members.push(tracked);
        known.add(id);
      }
      queue.push(tracked);
    }
  }
  if (skipped > 0) addGap(gaps, 'truncated', GAP_LABEL.truncated);
  return { members, gaps };
}

/** 已记录的成员里还活着的（PID 和创建时间都对得上）。 */
export function aliveMembers(tree: ProcessTree, processes: readonly ProcessInfo[]): TrackedProcess[] {
  return tree.members.filter((m) => findSame(m, processes) !== undefined);
}

/** 补杀顺序：叶子在前、根在后（按快照里的父子关系算深度）。 */
export function leafFirst(members: readonly TrackedProcess[]): TrackedProcess[] {
  const byPid = new Map(members.map((m) => [m.pid, m]));
  const depth = (m: TrackedProcess): number => {
    let d = 0;
    let cur: TrackedProcess | undefined = m;
    const visited = new Set<number>();
    while (cur && byPid.has(cur.ppid) && !visited.has(cur.pid)) {
      visited.add(cur.pid);
      cur = byPid.get(cur.ppid);
      d++;
    }
    return d;
  };
  return [...members].sort((a, b) => depth(b) - depth(a));
}

/** 进程身份的一行说明，例如「node.exe（PID 1234）」。 */
export function describe(processes: readonly { pid: number; name: string }[], max = 3): string {
  const shown = processes.slice(0, max).map((p) => `${p.name}（PID ${p.pid}）`);
  return processes.length > max ? `${shown.join('、')} 等 ${processes.length} 个` : shown.join('、');
}

// ---- 平台相关：列进程、结束单个进程 ----

const WINDOWS_LIST = [
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  // 每行：PID|父 PID|创建时间（UTC，ISO）|进程名；System Idle 之类没有创建时间的留空
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.ProcessId,$_.ParentProcessId,$(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }),$_.Name }",
];

function parseWindows(out: string): ProcessInfo[] {
  return out
    .split(/\r?\n/)
    .map((line) => line.split('|'))
    .filter((parts) => parts.length >= 4 && /^\d+$/.test(parts[0]!))
    .map(([pid, ppid, started, ...name]) => ({ pid: Number(pid), ppid: Number(ppid), startedAt: started ? normalizeIso(started) : null, name: name.join('|') }));
}

/** `ps -A -o pid=,ppid=,pgid=,lstart=,comm=`：lstart 是「Mon Nov 30 09:16:44 2026」五段，只精确到秒；让 ps 按 UTC 写，电脑换了时区也对得上。 */
function parsePosix(out: string): ProcessInfo[] {
  return out
    .split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.+)$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => {
      const t = Date.parse(`${m[4]!} UTC`);
      return { pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), startedAt: Number.isNaN(t) ? null : new Date(t).toISOString(), name: m[5]!.split('/').at(-1)! };
    });
}

/** 统一成毫秒精度的 ISO：PowerShell 给 7 位小数，比较身份时两边用同一个格式。 */
function normalizeIso(text: string): string | null {
  const t = Date.parse(text);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** 列出本机全部进程。超时或出错返回原因，不返回半份列表。 */
export function listProcesses(timeoutMs = 5_000): Promise<ProcessList> {
  const [file, args, parse] = process.platform === 'win32' ? ['powershell.exe', WINDOWS_LIST, parseWindows] as const : ['ps', ['-A', '-o', 'pid=,ppid=,pgid=,lstart=,comm='], parsePosix] as const;
  return new Promise((resolve) => {
    const env = process.platform === 'win32' ? process.env : { ...process.env, TZ: 'UTC', LC_ALL: 'C' };
    execFile(file, args, { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      if (error) {
        const timedOut = (error as NodeJS.ErrnoException & { killed?: boolean }).killed === true;
        return resolve({ ok: false, reason: timedOut ? 'timeout' : 'list_failed', detail: timedOut ? `列进程超过 ${Math.round(timeoutMs / 1000)} 秒` : String(error.message).slice(0, 200) });
      }
      const processes = parse(stdout);
      resolve(processes.length > 0 ? { ok: true, processes } : { ok: false, reason: 'list_failed', detail: '进程列表为空' });
    });
  });
}

/**
 * 这些进程的工作目录（macOS、Linux）；读不到的（刚退出、别的用户的）不在结果里。Windows 上没有不带权限的办法，一律空的。
 * 连自己的都读不到，是 lsof 没跑成，返回 null：不能当成「都不在那个目录里」。
 */
export function workingDirs(pids: readonly number[]): Promise<Map<number, string> | null> {
  const dirs = new Map<number, string>();
  if (process.platform === 'win32' || pids.length === 0) return Promise.resolve(dirs);
  if (process.platform === 'linux') {
    for (const pid of pids) {
      try {
        dirs.set(pid, readlinkSync(`/proc/${pid}/cwd`));
      } catch {
        // 刚退出，或者是别的用户的
      }
    }
    return Promise.resolve(dirs);
  }
  return new Promise((resolve) => {
    // 有一个进程已经退出时 lsof 也返回非零，读得到的照样用
    execFile('lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', [process.pid, ...pids].join(',')], { timeout: 5_000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }, (_error, stdout) => {
      let pid = 0;
      for (const line of stdout.split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1));
        else if (line.startsWith('n') && pid) dirs.set(pid, line.slice(1));
      }
      resolve(dirs.has(process.pid) ? dirs : null);
    });
  });
}

/** 结束单个进程（不带 /T：补杀只处理逐个核实过身份的进程）。返回是否成功发出。 */
export function killPid(pid: number): Promise<boolean> {
  if (process.platform !== 'win32') {
    try {
      process.kill(pid, 'SIGKILL');
      return Promise.resolve(true);
    } catch {
      return Promise.resolve(false);
    }
  }
  return new Promise((resolve) => execFile('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true }, (error) => resolve(!error)));
}
