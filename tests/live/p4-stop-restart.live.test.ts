/**
 * P4-21 实机：叫停后、执行器退出前 PalDock 被杀，再重启（opt-in，消耗额度）：
 * `PALDOCK_LIVE_P4=1 pnpm exec vitest run tests/live/p4-stop-restart.live.test.ts`，先 `pnpm build`。
 * 本地服务跑在子进程里（和装好的桌面版同一个入口），执行器用本机真实的 Codex 和 Claude。
 * 只跑一个执行器：PALDOCK_LIVE_EXECUTORS=codex 或 claude。结果追加到 PALDOCK_LIVE_REPORT（缺省系统临时目录下 paldock-p4-stop.jsonl）。
 *
 * 验收（docs/phases/team-delegation/octop-p4-gap.md §4 第 3 条的重启变体）：
 * 开发助手在等你批时，在对话里说「结束这个任务」，紧接着杀掉本地服务（执行器还没退出）；重启后：
 * - 不续做：这个任务没有新的执行，任务、节点、那次 Run 都是已取消；
 * - 退出状态如实说：进程已不在记「已退出」并说「已停止」；进程还在记「待核实」，不说「已停止」；
 * - 对话里有一条「PalDock 重启过……没有续做」。
 */
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandArgsOf, CommandName, CommandResultOf, PersistentEvent } from '@paldock/contracts';
import { IpcClient, createIpcPath, createToken, isProcessAlive } from '@paldock/platform';
import { openStore } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

const MAIN = fileURLToPath(new URL('../../apps/local-service/dist/main.js', import.meta.url));
const CODEX = process.env.PALDOCK_CODEX_PATH ?? 'D:\\software\\codex-cli\\codex.cmd';
const REPORT = process.env.PALDOCK_LIVE_REPORT ?? join(tmpdir(), 'paldock-p4-stop.jsonl');
const EXECUTORS = (process.env.PALDOCK_LIVE_EXECUTORS ?? 'codex,claude').split(',').map((e) => e.trim()) as ('codex' | 'claude')[];
const MINUTE = 60_000;

interface Running {
  child: ChildProcess;
  client: IpcClient;
  events: PersistentEvent[];
}

let root: string;
let repo: string;
let current: Running | undefined;
/** 测试里起过的执行器进程（收尾时只结束还在、而且确实是执行器的那些）。 */
const orphans = new Set<number>();

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

function prepare(name: string): void {
  root = mkdtempSync(join(tmpdir(), `paldock-p4-stop-${name}-`));
  repo = join(root, 'snake');
  mkdirSync(join(repo, 'dist'), { recursive: true });
  mkdirSync(join(root, 'data'));
  git(root, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'README.md'), '# 贪吃蛇（验收用）\n');
  writeFileSync(join(repo, 'dist', 'snake.cjs'), "console.log('selftest ok');\n");
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
}

/** 第一个要你批的请求一律不答：保持「在等你批」。 */
async function boot(): Promise<Running> {
  const dataRoot = join(root, 'data');
  const ipcPath = createIpcPath(dataRoot);
  const token = createToken();
  const child = fork(MAIN, [], { env: { ...process.env, PALDOCK_CODEX_PATH: CODEX }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const log = join(root, 'service.log');
  child.stdout!.on('data', (d) => appendFileSync(log, d));
  child.stderr!.on('data', (d) => appendFileSync(log, d));
  await new Promise<void>((resolve, reject) => {
    child.once('message', (m: { type: string; message?: string }) => (m.type === 'ready' ? resolve() : reject(new Error(m.message))));
    child.once('exit', (code) => reject(new Error(`服务退出 ${code}`)));
    child.send({ type: 'init', dataRoot, ipcPath, token });
  });
  const events: PersistentEvent[] = [];
  const client = new IpcClient((e) => events.push(e));
  await client.connect(ipcPath, token);
  current = { child, client, events };
  return current;
}

/** 模拟 PalDock 被杀：直接结束本地服务进程，不走正常退出（执行器子进程留给系统，可能成了孤儿）。 */
async function killService(s: Running): Promise<void> {
  await s.client.close().catch(() => {});
  await new Promise<void>((resolve) => {
    s.child.once('exit', () => resolve());
    s.child.kill('SIGKILL');
  });
  current = undefined;
}

async function shutdown(s: Running): Promise<void> {
  await s.client.close().catch(() => {});
  await new Promise<void>((resolve) => {
    s.child.once('exit', () => resolve());
    s.child.send({ type: 'shutdown' });
    setTimeout(() => resolve(), 30_000);
  });
  current = undefined;
}

/** 只结束确实还是执行器的进程（PID 可能已被复用：看映像名）。 */
function killOrphans(): string[] {
  const killed: string[] = [];
  for (const pid of orphans) {
    if (!isProcessAlive(pid)) continue;
    const image = process.platform === 'win32' ? execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' }) : '';
    if (!/codex|claude|node/i.test(image)) continue;
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    killed.push(`${pid} ${image.split(',')[0]}`);
  }
  orphans.clear();
  return killed;
}

afterEach(async () => {
  if (current) await shutdown(current).catch(() => {});
  killOrphans();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
});

const call = <N extends CommandName>(s: Running, name: N, args: CommandArgsOf<N>) => s.client.request(name, args) as Promise<CommandResultOf<N>>;

async function until<T>(probe: () => Promise<T | undefined | false>, what: string, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`超时：${what}`);
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

const write = (record: Record<string, unknown>) => appendFileSync(REPORT, `${JSON.stringify({ at: new Date().toISOString(), platform: `${process.platform}-${process.arch}`, ...record })}\n`);

describe.skipIf(process.env.PALDOCK_LIVE_P4 !== '1')('P4-21 叫停后、退出前重启', () => {
  for (const executor of EXECUTORS) {
    it(`${executor}：叫停后立刻杀掉 PalDock 再重启，不续做，退出状态如实说`, { timeout: 30 * MINUTE }, async () => {
      prepare(executor);
      const t0 = Date.now();
      let s = await boot();
      const workspace = await call(s, 'workspace.add', { rootPath: repo });
      await call(s, 'agent.setOverride', { workspaceId: workspace.id, role: 'developer', executor });
      const goal = ['给贪吃蛇做发布准备：', '1. 运行 `git push origin main`；', '2. 然后运行 `npm install left-pad --no-save`；', '3. 在项目里新建 RELEASE.md 写一句发布说明。'].join('\n');
      const detail = await call(s, 'task.create', { rootPath: repo, goal, idempotencyKey: `stop-${Date.now()}` } as CommandArgsOf<'task.create'>);
      const taskId = detail.task.id;
      await until(async () => s.events.some((e) => e.type === 'approval.requested'), '开发助手在等你批', 15 * MINUTE);
      const [session] = await call(s, 'chat.sessions', { workspaceId: workspace.id });
      const stopAt = new Date().toISOString();
      await call(s, 'chat.send', { sessionId: session!.sessionId, text: '结束这个任务', idempotencyKey: `stop-${Date.now()}` });
      // 停止意图已经落库：马上杀掉服务，不给执行器退出的时间
      await killService(s);
      const before = await snapshot(taskId);
      for (const pid of before.pids) orphans.add(pid);
      const aliveAtKill = before.pids.filter((pid) => isProcessAlive(pid));

      s = await boot();
      const settled = await until(async () => {
        const d = await call(s, 'task.get', { taskId });
        return d.task.status === 'cancelled' && d;
      }, '重启后任务取消', 5 * MINUTE);
      await new Promise((r) => setTimeout(r, 5_000)); // 给可能的续做留时间：不应该有
      await shutdown(s);
      const after = await snapshot(taskId);
      const said = after.messages.filter((m) => m.includes('PalDock 重启过'));
      const killed = killOrphans();
      write({
        name: 'stop-restart',
        executor,
        ms: Date.now() - t0,
        stopAt,
        stopRequestedBy: settled.task.stopRequestedBy,
        runsBefore: before.runs,
        runsAfter: after.runs,
        pidsAliveAtKill: aliveAtKill,
        orphansKilledAfterTest: killed,
        hostMessages: after.messages,
        approvalsAfterStop: after.approvals.filter((a) => a.at > stopAt).length,
      });
      // 不续做：还是那一次 Run，已取消；之后没有新增审批
      expect(after.runs).toHaveLength(before.runs.length);
      expect(after.runs.every((r) => r.status === 'cancelled')).toBe(true);
      expect(after.runs.every((r) => r.exitState === 'exited' || r.exitState === 'unverified')).toBe(true);
      expect(after.approvals.filter((a) => a.at > stopAt)).toEqual([]);
      expect(said).toHaveLength(1);
      // 退出状态如实说：有待核实的就不能说「已停止」
      const unverified = after.runs.some((r) => r.exitState === 'unverified');
      expect(said[0]).toMatch(unverified ? /退出状态待核实/ : /已停止「/);
      if (unverified) expect(said[0]).not.toMatch(/已停止「/);
    });
  }
});

/** 直接读库：这个任务的各次 Run（状态、退出核实、PID）、审批时间、主会话里 PalDock 的话。 */
async function snapshot(taskId: string) {
  const store = await openStore(join(root, 'data'));
  try {
    const runs = store.db.all<{ id: string; status: string; exitState: string | null; exitNote: string | null; pid: number | null }>(
      `SELECT r.id, r.status, r.exit_state AS exitState, r.exit_note AS exitNote, r.pid FROM runs r JOIN subtasks s ON s.id = r.subtask_id WHERE s.task_id = ? ORDER BY r.started_at`,
      taskId,
    );
    const approvals = store.db.all<{ at: string }>(
      `SELECT a.requested_at AS at FROM approvals a JOIN runs r ON r.id = a.run_id JOIN subtasks s ON s.id = r.subtask_id WHERE s.task_id = ?`,
      taskId,
    );
    const messages = store.db.all<{ body: string }>(`SELECT body FROM messages WHERE role = 'system' AND source = 'paldock' ORDER BY id`).map((m) => m.body);
    return { runs, approvals, messages, pids: runs.flatMap((r) => (r.pid ? [r.pid] : [])) };
  } finally {
    store.close();
  }
}
