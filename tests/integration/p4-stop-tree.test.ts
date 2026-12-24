/**
 * 叫停后核实整棵进程树（P4-21 补强，2026-11-30 Willem 定）。离线、真实本地进程，不用真实执行器。
 * 结构：执行器 A（node）→ 包装进程 B → 长跑服务 C（占一个临时端口）。A 收到中断后自己先退出，B、C 继续跑。
 * 验收：A 先退后 PalDock 能找到 C，补杀后端口确实释放；补杀失败时 C 仍可连上、清单列出它并保持「待核实」；
 * 停止意图已落库、快照未落库时重启，以及快照已落库、C 还活着时重启：都不续做，恢复程序不结束 C。
 */
import { spawn, type ChildProcessWithoutNullStreams, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecoveryService, ReviewGate, RunSupervisor, StopService, TaskGraphScheduler, TaskService, realProcessOps, type ProcessOps } from '@paldock/application';
import type { PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeEvent } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

let root: string;
let repo: string;
let dataRoot: string;
const logs: string[] = [];
/** 测试起过的进程的 PID；收尾时按身份（PID + 创建时间）清理，免得误杀复用了 PID 的别的进程（比如并行测试里的 git）。 */
const spawned = new Set<number>();
const identities = new Map<number, string>();

/** 三个脚本：A 起 B 后等中断；B 起 C 后常驻；C 在临时端口上监听，把自己的 PID 和端口写进文件。 */
function writeScripts(): { a: string; info: string } {
  const dir = join(root, 'proc');
  mkdirSync(dir);
  const info = join(dir, 'c.json');
  const c = join(dir, 'c.cjs');
  const b = join(dir, 'b.cjs');
  const a = join(dir, 'a.cjs');
  writeFileSync(
    c,
    `const net = require('net'); const fs = require('fs');
     const s = net.createServer((x) => x.end()).listen(0, '127.0.0.1', () => fs.writeFileSync(${JSON.stringify(info)}, JSON.stringify({ pid: process.pid, port: s.address().port, b: process.ppid })));`,
  );
  writeFileSync(b, `require('child_process').spawn(process.execPath, [${JSON.stringify(c)}], { detached: true, stdio: 'ignore' }).unref(); setInterval(() => {}, 1000);`);
  writeFileSync(
    a,
    `require('child_process').spawn(process.execPath, [${JSON.stringify(b)}], { detached: true, stdio: 'ignore' }).unref();
     process.stdin.on('data', (d) => { if (String(d).includes('stop')) process.exit(0); }); setInterval(() => {}, 1000);`,
  );
  return { a, info };
}

/** 执行器：起真实进程 A；中断时让 A 自己先退出（B、C 留着）。crashed 为真时 dispose 什么也不做（模拟 PalDock 崩溃，子进程本来就不会跟着退）。 */
class ProcessRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  crashed = false;
  started: { request: RunStartRequest; child: ChildProcessWithoutNullStreams }[] = [];
  constructor(private readonly script: string) {}
  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const child = spawn(process.execPath, [this.script], { cwd: request.cwd, stdio: 'pipe', windowsHide: true }) as ChildProcessWithoutNullStreams;
    spawned.add(child.pid!);
    this.started.push({ request, child });
    child.once('exit', () => onEvent({ type: 'interrupted' }));
    setImmediate(() => {
      onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
      onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
    });
    const exited = new Promise<void>((resolve) => (child.exitCode !== null ? resolve() : child.once('exit', () => resolve())));
    return {
      pid: child.pid!,
      respondApproval: () => {},
      cancel: async () => {
        child.stdin.write('stop\n');
      },
      dispose: async () => {
        if (this.crashed) return;
        if (child.exitCode === null) child.kill();
        await exited;
      },
    };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

/** 真实列进程；block 为真时列进程挂住（模拟快照还没拍完），noKill 为真时结束进程不起作用（模拟杀不掉）。 */
class GatedProcesses implements ProcessOps {
  block = false;
  noKill = false;
  list(timeoutMs?: number) {
    return this.block ? new Promise<never>(() => {}) : realProcessOps.list(timeoutMs);
  }
  kill(pid: number) {
    return this.noKill ? Promise.resolve(false) : realProcessOps.kill(pid);
  }
  exists(pid: number) {
    return realProcessOps.exists(pid);
  }
}

interface Service {
  store: Store;
  supervisor: RunSupervisor;
  tasks: TaskService;
  stopper: StopService;
}
let live: Service | undefined;

async function boot(runtime: ProcessRuntime, processes: ProcessOps, restart = false): Promise<Service> {
  const store = await openStore(dataRoot);
  const report = restart ? store.interruptActiveWork('服务重启') : undefined;
  let scheduler!: TaskGraphScheduler;
  let gate!: ReviewGate;
  let stopper!: StopService;
  const publish = (events: PersistentEvent[]) => {
    scheduler.onEvents(events);
    gate.onEvents(events);
    stopper.onEvents(events);
  };
  const log = (m: string) => logs.push(m);
  const supervisor = new RunSupervisor({
    store,
    runtimes: { claude: runtime },
    dataRoot,
    publish,
    publishEphemeral: () => {},
    log,
    processes,
    limits: { exitWaitMs: 5_000, exitPollMs: 100, exitKillWaitMs: 4_000, exitSnapshotMs: 15_000, stopWatchdogMs: 30_000 },
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  gate = new ReviewGate({ store, supervisor, publish, log });
  const tasks = new TaskService({ store, supervisor, scheduler, dataRoot, publish });
  stopper = new StopService({ store, cancelTask: (id, by, sessionId) => tasks.cancelTask(id, by, sessionId), supervisor, sessionOfTask: () => undefined, publish, log });
  if (report) await new RecoveryService({ store, supervisor, scheduler, gate, stops: stopper, processes, publish, log }).recover(report);
  live = { store, supervisor, tasks, stopper };
  return live;
}

/**
 * 模拟 PalDock 崩溃：执行器不跟着结束（dispose 什么也不做），关库。不等监管器收尾：
 * 挂住的快照或核实就是崩溃时还没做完的事（停掉定时器之后后台出的错只会记日志）。
 */
async function crash(service: Service, runtime: ProcessRuntime): Promise<void> {
  runtime.crashed = true;
  void service.supervisor.stop().catch(() => undefined);
  await new Promise((r) => setTimeout(r, 50));
  service.store.close();
  live = undefined;
}

async function until<T>(read: () => T, ok: (value: T) => boolean, what: string, ms = 45_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}（当前 ${JSON.stringify(value)}；日志 ${logs.join(' / ')}）`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const reachable = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' });
    socket.once('connect', () => (socket.destroy(), resolve(true)));
    socket.once('error', () => resolve(false));
  });

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * 起来时记下的那个进程（进程号 + 创建时间）还在不在。只看进程号会被别的进程接着用了同一个号骗到
 * （2026-12-18 Windows CI 一次：端口已释放、退出状态 exited，process.kill(pid, 0) 却为真；原因是推测，未证实）。
 * 号还在、身份不在时打一行，写出现在占着这个号的是谁，下次再出现能证实或推翻。
 */
async function sameStillThere(pid: number): Promise<boolean> {
  const startedAt = identities.get(pid);
  expect(startedAt, `进程 ${pid} 起来时没记下身份`).toBeTruthy();
  const list = await realProcessOps.list(30_000);
  if (!list.ok) throw new Error(`列进程失败：${list.reason} ${list.detail}`);
  const now = list.processes.find((p) => p.pid === pid);
  if (now && now.startedAt === startedAt) return true;
  if (alive(pid)) console.log(`[p4-stop-tree] 进程号 ${pid} 还在，但不是起来时那个（起来时创建于 ${startedAt}）；现在占着它的：${now ? `${now.name}，创建于 ${now.startedAt ?? '查不到'}` : '进程表里没有'}`);
  return false;
}

/** 建一个任务，等 A、B、C 都起来，根进程身份已记下。 */
async function startTree(service: Service, runtime: ProcessRuntime, info: string) {
  const { task } = await service.tasks.createTask({ rootPath: repo, goal: '起一个长跑服务', checkConfirmed: false, idempotencyKey: `k-${Math.random()}` });
  const runId = await until(() => runtime.started[0]?.request.runId, (id) => id !== undefined, '执行器 A 起来');
  const readInfo = (): { pid: number; port: number; b: number } | undefined => {
    // 文件可能刚建好、还没写完：读不懂就当还没写好，接着等
    try {
      return JSON.parse(readFileSync(info, 'utf8')) as { pid: number; port: number; b: number };
    } catch {
      return undefined;
    }
  };
  const c = await until(readInfo, (x) => x !== undefined, 'C 在监听');
  spawned.add(c.pid).add(c.b);
  // 起来时记下身份，收尾按身份清理
  const list = await realProcessOps.list(30_000);
  if (list.ok) for (const p of list.processes) if (spawned.has(p.pid) && p.startedAt) identities.set(p.pid, p.startedAt);
  await until(() => service.store.runs.getRun(runId)?.rootStartedAt, (t) => !!t, '根进程身份已记下');
  expect(await reachable(c.port)).toBe(true);
  return { taskId: task.id, runId, c };
}

function prepare(): { a: string; info: string } {
  root = mkdtempSync(join(tmpdir(), 'paldock-p4-tree-'));
  repo = join(root, 'repo');
  dataRoot = join(root, 'data');
  for (const d of [repo, dataRoot]) mkdirSync(d);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  return writeScripts();
}

afterEach(async () => {
  if (live) {
    await live.supervisor.stop();
    live.store.close();
    live = undefined;
  }
  // 不留孤儿：测试起过的进程一律结束
  const list = identities.size > 0 ? await realProcessOps.list(30_000) : undefined;
  if (list?.ok) {
    for (const p of list.processes) if (identities.get(p.pid) === p.startedAt) await realProcessOps.kill(p.pid);
  }
  spawned.clear();
  identities.clear();
  logs.length = 0;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe('叫停后核实整棵进程树（P4-21 补强）：执行器 A → 包装 B → 长跑服务 C', () => {
  it('A 收到中断先退出：PalDock 找到 B、C，按身份逐个补杀，端口确实释放，记「已追踪的 N 个进程均已退出」', async () => {
    const { a, info } = prepare();
    const runtime = new ProcessRuntime(a);
    const service = await boot(runtime, new GatedProcesses());
    const { taskId, runId, c } = await startTree(service, runtime, info);

    service.stopper.stopTask(taskId, 'desktop');
    // 第一份快照在发中断前已经落库，A、B、C 都在里面
    const tree = await until(() => service.store.runs.getExitTree(runId), (t) => t !== null, '第一份快照落库');
    expect(tree!.members.map((m) => m.pid)).toEqual(expect.arrayContaining([runtime.started[0]!.child.pid, c.b, c.pid]));
    const run = await until(() => service.store.runs.getRun(runId)!, (r) => r.exitState === 'exited' || r.exitState === 'unverified', '核实结束');
    // A、B、C 之外，Windows 还会给控制台程序配 conhost.exe，它也是 A 的子进程，一并追踪
    expect(run.exitState).toBe('exited');
    expect(run.exitTracked).toBeGreaterThanOrEqual(3);
    expect(await reachable(c.port)).toBe(false);
    expect(await sameStillThere(c.pid)).toBe(false);
    expect(await sameStillThere(c.b)).toBe(false);
  }, 120_000);

  it('补杀失败：C 仍可连上，退出状态保持「待核实」，原因里列出 C', async () => {
    const { a, info } = prepare();
    const runtime = new ProcessRuntime(a);
    const processes = new GatedProcesses();
    processes.noKill = true;
    const service = await boot(runtime, processes);
    const { taskId, runId, c } = await startTree(service, runtime, info);

    service.stopper.stopTask(taskId, 'desktop');
    const run = await until(() => service.store.runs.getRun(runId)!, (r) => r.exitState === 'exited' || r.exitState === 'unverified', '核实结束');
    expect(run.exitState).toBe('unverified');
    expect(run.exitNote).toContain(`（PID ${c.pid}）`);
    expect(run.exitNote).toMatch(/又结束了 2 次/);
    expect(await reachable(c.port)).toBe(true);
    expect(service.store.tasks.getTask(taskId)!.status).toBe('cancelled');
  }, 120_000);

  it('停止意图已落库、快照还没落库时重启：不续做，只按主进程说明，恢复程序不结束 C', async () => {
    const { a, info } = prepare();
    const runtime = new ProcessRuntime(a);
    const processes = new GatedProcesses();
    const service = await boot(runtime, processes);
    const { taskId, runId, c } = await startTree(service, runtime, info);

    processes.block = true; // 第一次采集挂住：快照还没落库，中断也还没发
    service.stopper.stopTask(taskId, 'desktop');
    expect(service.store.tasks.getTask(taskId)!.stopRequestedAt).toEqual(expect.any(String));
    expect(service.store.runs.getRun(runId)!.exitState).toBe('pending');
    await crash(service, runtime);

    const before = runtime.started.length;
    const after = await boot(runtime, new GatedProcesses(), true);
    expect(after.store.runs.getExitTree(runId)).toBeNull();
    const run = after.store.runs.getRun(runId)!;
    expect(run.exitState).toBe('unverified');
    // A 没收到中断，还在：只按主进程说明；不能算已停止
    expect(run.exitNote).toMatch(/仍在/);
    expect(after.store.tasks.getTask(taskId)!.status).toBe('cancelled');
    await new Promise((r) => setTimeout(r, 300));
    expect(runtime.started.length).toBe(before); // 不续做
    expect(await reachable(c.port)).toBe(true); // 恢复程序不结束 C
  }, 120_000);

  it('快照已落库、C 还活着时重启：不续做，记「待核实」并列出 C，恢复程序不结束 C', async () => {
    const { a, info } = prepare();
    const runtime = new ProcessRuntime(a);
    const processes = new GatedProcesses();
    const service = await boot(runtime, processes);
    const { taskId, runId, c } = await startTree(service, runtime, info);

    service.stopper.stopTask(taskId, 'desktop');
    await until(() => service.store.runs.getExitTree(runId), (t) => t !== null, '快照落库');
    processes.block = true; // 收尾核实挂住，模拟这时 PalDock 崩溃
    await until(() => alive(runtime.started[0]!.child.pid!), (x) => !x, 'A 自己先退出');
    await crash(service, runtime);

    const before = runtime.started.length;
    const after = await boot(runtime, new GatedProcesses(), true);
    const run = after.store.runs.getRun(runId)!;
    expect(run.exitState).toBe('unverified');
    expect(run.exitNote).toContain(`（PID ${c.pid}）`);
    expect(after.store.tasks.getTask(taskId)!.status).toBe('cancelled');
    await new Promise((r) => setTimeout(r, 300));
    expect(runtime.started.length).toBe(before);
    expect(await reachable(c.port)).toBe(true);
  }, 120_000);
});
