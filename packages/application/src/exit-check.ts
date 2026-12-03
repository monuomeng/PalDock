import type { RunExitTree } from '@paldock/contracts';
import { aliveMembers, collectTree, describe, findSame, GAP_LABEL, isProcessAlive, killPid, leafFirst, listProcesses, type ProcessInfo, type ProcessList, type TreeGap } from '@paldock/platform';

/**
 * 叫停后核实整棵进程树（P4-21 补强，2026-11-30 Willem 定，计划 docs/phases/p4-desktop-pet/p4-21-tree-verify-plan.md）。
 * 顺序：先落停止意图 → 限时拍第一份快照 → 再发中断；收尾时从仍能核实身份的存活成员补采后代，
 * 到期还在的按身份逐个从叶子到根补杀（不带 /T）；采集完整且全部成员已退出才算「已停止」。重启后只核实、不补杀。
 */
export interface ProcessOps {
  list(timeoutMs?: number): Promise<ProcessList>;
  kill(pid: number): Promise<boolean>;
  /** 便宜的检查：进程号还在不在（不核实身份）。轮询用它，都不在了再列一次进程核实身份，免得每 300 毫秒起一次 PowerShell。 */
  exists(pid: number): boolean;
}

export const realProcessOps: ProcessOps = { list: (timeoutMs) => listProcesses(timeoutMs), kill: killPid, exists: isProcessAlive };

export interface ExitVerdict {
  state: 'exited' | 'unverified';
  note: string | undefined;
  tracked: number;
}

const gap = (kind: TreeGap['kind'], detail: string = GAP_LABEL[kind]): TreeGap => ({ kind, detail });
const failed = (list: Exclude<ProcessList, { ok: true }>): TreeGap => gap(list.reason, `${GAP_LABEL[list.reason]}（${list.detail}）`);

/** 执行器起来后马上记下根进程的创建时间（身份 = PID + 创建时间）；列不出时重试两次，仍不行或已经不在时为 null。 */
export async function rootStartedAt(ops: ProcessOps, pid: number, attempts = 3): Promise<string | null> {
  for (let i = 0; i < attempts; i++) {
    const list = await ops.list(10_000);
    if (list.ok) return list.processes.find((p) => p.pid === pid)?.startedAt ?? null;
    if (!ops.exists(pid)) return null;
  }
  return null;
}

/**
 * 第一份快照：叫停后、发中断前拍。没有进程号（执行器没有独立进程，只在测试里）时什么也不用追踪；
 * 根身份没记下、根已经退出或进程号被占用、列不出进程，都记成采集缺口（不当成完整）。
 */
export async function firstSnapshot(ops: ProcessOps, root: { pid: number | null; startedAt: string | null }, timeoutMs: number): Promise<RunExitTree> {
  if (root.pid === null) return { members: [], gaps: [] };
  if (root.startedAt === null) return { members: [], gaps: [gap('root_unknown')] };
  const list = await ops.list(timeoutMs);
  if (!list.ok) return { members: [], gaps: [failed(list)] };
  const identity = { pid: root.pid, ppid: 0, name: '执行器', startedAt: root.startedAt };
  const current = list.processes.find((p) => p.pid === root.pid);
  if (!current) return { members: [], gaps: [gap('root_gone')] };
  if (current.startedAt !== root.startedAt) return { members: [], gaps: [gap('pid_reused', `${GAP_LABEL.pid_reused}：执行器根进程（PID ${root.pid}）`)] };
  return collectTree([{ ...identity, ppid: current.ppid, name: current.name }], list.processes);
}

/** 第二次（以及补杀前的）采集：从仍能核实身份、还活着的成员往下补新后代。列不出时记缺口，原快照不变。 */
export async function extendSnapshot(ops: ProcessOps, tree: RunExitTree): Promise<{ tree: RunExitTree; processes: ProcessInfo[] | null }> {
  const list = await ops.list();
  if (!list.ok) return { tree: { ...tree, gaps: [...tree.gaps, failed(list)] }, processes: null };
  return { tree: collectTree(aliveMembers(tree, list.processes), list.processes, tree), processes: list.processes };
}

/**
 * 收尾核实：在期限内轮询，等追踪到的进程都退出；到期还有活着的，补采后代后按身份逐个从叶子到根结束，最多 rounds 轮。
 * 返回最终快照和结论（采集完整且全部退出才是 exited）。
 */
export async function verifyAndKill(
  ops: ProcessOps,
  start: RunExitTree,
  opts: { deadline: number; pollMs: number; rounds: number; roundWaitMs: number; now?: () => number; sleep?: (ms: number) => Promise<void> },
): Promise<{ tree: RunExitTree; verdict: ExitVerdict }> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let { tree, processes } = await extendSnapshot(ops, start);
  const remaining = () => (processes ? aliveMembers(tree, processes) : tree.members);
  const refresh = async () => {
    const list = await ops.list();
    processes = list.ok ? list.processes : null;
    if (!list.ok) tree = { ...tree, gaps: [...tree.gaps, failed(list)] };
  };
  const waitUntil = async (deadline: number) => {
    while (processes && remaining().length > 0 && now() < deadline) {
      await sleep(opts.pollMs);
      // 还有进程号在就接着等；都不在了再列一次进程，按身份确认
      if (remaining().some((m) => ops.exists(m.pid))) continue;
      await refresh();
    }
  };
  await waitUntil(opts.deadline);
  let rounds = 0;
  while (processes && remaining().length > 0 && rounds < opts.rounds) {
    rounds++;
    // 补杀前先从仍属本次 Run 的存活成员补采后代，再按身份逐个从叶子到根结束（不带 /T）
    ({ tree, processes } = await extendSnapshot(ops, tree));
    if (!processes) break;
    for (const member of leafFirst(aliveMembers(tree, processes))) {
      if (findSame(member, processes)) await ops.kill(member.pid);
    }
    await refresh();
    await waitUntil(now() + opts.roundWaitMs);
  }
  // 结论前按最新的进程表再核实一次（轮询时只看了进程号）
  if (processes && remaining().length > 0) await refresh();
  return { tree, verdict: verdictOf(tree, processes ? remaining() : null, rounds) };
}

/** 重启后只核实、不补杀：没有快照时按主进程说清楚（主进程已退出也只算「子进程状态待核实」）。 */
export function verdictAfterRestart(tree: RunExitTree | null, root: { pid: number | null; startedAt: string | null }, list: ProcessList): ExitVerdict {
  if (!list.ok) return { state: 'unverified', note: `重启后${GAP_LABEL[list.reason]}，无法核实`, tracked: tree?.members.length ?? 0 };
  if (tree) return verdictOf(tree, aliveMembers(tree, list.processes), 0);
  if (root.pid === null) return { state: 'unverified', note: '没有记下执行器的进程号，重启后无法核实', tracked: 0 };
  const current = list.processes.find((p) => p.pid === root.pid);
  const same = current && (root.startedAt === null || current.startedAt === root.startedAt);
  if (same) return { state: 'unverified', note: `重启后进程 ${root.pid} 仍在（可能是没退出的执行器，也可能进程号已被别的程序复用）`, tracked: 0 };
  return { state: 'unverified', note: '主进程已退出，子进程状态待核实（叫停时没来得及记下进程快照）', tracked: 0 };
}

/** 结论：采集完整、且已记录的进程全部退出才是 exited；否则写清楚还在哪些、采集哪里不完整、补杀了几轮。 */
export function verdictOf(tree: RunExitTree, alive: readonly { pid: number; name: string }[] | null, rounds: number): ExitVerdict {
  const tracked = tree.members.length;
  const gaps = [...new Map(tree.gaps.map((g) => [g.detail, g])).values()];
  if (alive !== null && alive.length === 0 && gaps.length === 0) return { state: 'exited', note: undefined, tracked };
  const parts: string[] = [];
  // 说他看得懂的话（AU-14 审）：「又结束了 2 次，python.exe（PID 4250）还在运行」，不说「补杀」
  const again = rounds > 0 ? `又结束了 ${rounds} 次` : '';
  if (alive === null) parts.push([again, '最后一次没能列出进程'].filter(Boolean).join('，'));
  else if (alive.length > 0) parts.push([again, `${describe(alive)}还在运行`].filter(Boolean).join('，'));
  else if (again) parts.push(again);
  if (gaps.length > 0) parts.push(`采集不完整：${gaps.map((g) => g.detail).join('；')}`);
  return { state: 'unverified', note: parts.join('；'), tracked };
}
