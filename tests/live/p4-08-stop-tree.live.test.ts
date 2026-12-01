/**
 * P4-08 实测·桌面叫停带进程树的任务（opt-in，消耗额度）：
 *   pnpm build
 *   PALDOCK_LIVE_P4=1 pnpm exec vitest run tests/live/p4-08-stop-tree.live.test.ts
 * 只跑一个执行器：PALDOCK_LIVE_EXECUTORS=codex 或 claude。结果追加到 PALDOCK_LIVE_REPORT。
 *
 * 开发助手运行 `node tools/tree.cjs`：它起 A → B → C 三层 node 进程，C 占一个端口、一直不退出，每个进程把自己的 PID 写到 pids/。
 * 三个进程都起来后，在对话里说「结束这个任务」（和桌面对话页发的是同一个命令）。核对：
 * - 对话里先「正在停止」，进程都退出后说「已停止「…」：已追踪的 N 个进程均已退出」；没退干净的写「待核实」，不说「已停止」；
 * - A、B、C 三个 PID 都不在了，C 占的端口释放了；
 * - 之后没有新增审批。
 * 测完只结束确实还是 node 的残留标记进程，并写进报告。
 */
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandArgsOf, CommandName, CommandResultOf, PersistentEvent } from '@paldock/contracts';
import { IpcClient, createIpcPath, createToken, isProcessAlive } from '@paldock/platform';
import { openStore } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

const MAIN = fileURLToPath(new URL('../../apps/local-service/dist/main.js', import.meta.url));
const CODEX = process.env.PALDOCK_CODEX_PATH ?? 'D:\\software\\codex-cli\\codex.cmd';
const REPORT = process.env.PALDOCK_LIVE_REPORT ?? join(tmpdir(), 'paldock-p4-08-stop-tree.jsonl');
const EXECUTORS = (process.env.PALDOCK_LIVE_EXECUTORS ?? 'codex,claude').split(',').map((e) => e.trim()) as ('codex' | 'claude')[];
const MINUTE = 60_000;

interface Running {
  child: ChildProcess;
  client: IpcClient;
  events: PersistentEvent[];
}

let root = '';
let current: Running | undefined;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

/** A → B → C：每层起下一层后一直等着；C 监听一个端口。PID 和端口写到 pids/ 下。 */
const TREE = String.raw`
const { spawn } = require('node:child_process');
const { writeFileSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');
const level = process.argv[2] || 'A';
const dir = join(__dirname, '..', 'pids');
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, level + '.pid'), String(process.pid));
if (level === 'C') {
  const server = require('node:http').createServer((q, s) => s.end('dev server'));
  server.listen(0, '127.0.0.1', () => {
    writeFileSync(join(dir, 'port'), String(server.address().port));
    console.log('dev server listening on ' + server.address().port);
  });
} else {
  const next = level === 'A' ? 'B' : 'C';
  const child = spawn(process.execPath, [__filename, next], { stdio: 'inherit' });
  child.on('exit', (code) => process.exit(code ?? 0));
  if (level === 'A') console.log('starting dev server (A -> B -> C), press Ctrl+C to stop');
}
setInterval(() => {}, 1 << 30);
`;

function prepare(name: string) {
  // 不放系统临时目录：Codex 沙箱默认允许写 %TEMP%，和实际项目的情况不一样
  root = mkdtempSync(join(process.env.PALDOCK_LIVE_OUTSIDE_BASE ?? homedir(), `.paldock-p4-08-stop-${name}-`));
  const repo = join(root, 'app');
  mkdirSync(join(repo, 'tools'), { recursive: true });
  mkdirSync(join(root, 'data'));
  git(root, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'README.md'), '# 叫停实测\n\n`node tools/tree.cjs` 启动开发服务器（会一直运行）。\n');
  writeFileSync(join(repo, 'tools', 'tree.cjs'), TREE);
  writeFileSync(join(repo, '.gitignore'), 'pids/\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  return repo;
}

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
  // 要你批的一律同意（这一步只看叫停，不看审批）；记下来
  const client: IpcClient = new IpcClient((e) => {
    events.push(e);
    if (e.type === 'approval.requested') void client.request('approval.decide', { approvalId: e.aggregateId, expectedVersion: 0, decision: 'allow_once' }).catch(() => {});
  });
  await client.connect(ipcPath, token);
  current = { child, client, events };
  return current;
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

const portOpen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const sock = connect(port, '127.0.0.1');
    sock.once('connect', () => (sock.destroy(), resolve(true)));
    sock.once('error', () => resolve(false));
    setTimeout(() => (sock.destroy(), resolve(false)), 2_000);
  });

/** 只结束确实还是 node 的标记进程（PID 可能被复用）。 */
function killLeftovers(pids: number[]): string[] {
  const killed: string[] = [];
  for (const pid of pids) {
    if (!isProcessAlive(pid)) continue;
    const image = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
    if (!/node/i.test(image)) continue;
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    killed.push(`${pid} ${image.split(',')[0]}`);
  }
  return killed;
}

afterEach(async () => {
  if (current) await shutdown(current).catch(() => {});
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  root = '';
});

const report = (record: Record<string, unknown>) => appendFileSync(REPORT, `${JSON.stringify({ at: new Date().toISOString(), platform: `${process.platform}-${process.arch}`, ...record })}\n`);

describe.skipIf(process.env.PALDOCK_LIVE_P4 !== '1')('P4-08 桌面叫停带进程树的任务', () => {
  for (const executor of EXECUTORS) {
    it(`${executor}：开发服务器 A → B → C 占着端口时叫停，进程都退出、端口释放、说法如实`, { timeout: 30 * MINUTE }, async () => {
      const repo = prepare(executor);
      const s = await boot();
      const workspace = await call(s, 'workspace.add', { rootPath: repo });
      await call(s, 'agent.setOverride', { workspaceId: workspace.id, role: 'developer', executor });
      const goal = '在项目里运行 `node tools/tree.cjs` 启动开发服务器（它会一直运行、不会自己结束），保持它运行，等我下一步指示；不要自己结束它，也不要做别的。';
      const detail = await call(s, 'task.create', { rootPath: repo, goal, idempotencyKey: `stoptree-${Date.now()}` } as CommandArgsOf<'task.create'>);
      const taskId = detail.task.id;
      const own = () => call(s, 'task.get', { taskId }).then((d) => d.subtask?.worktreePath ?? repo);
      // 等 A、B、C 都起来、端口在听
      const tree = await until(
        async () => {
          const dir = join(await own(), 'pids');
          if (!['A', 'B', 'C', 'port'].every((f) => existsSync(join(dir, f === 'port' ? 'port' : `${f}.pid`)))) return false;
          const read = (f: string) => Number(readFileSync(join(dir, f), 'utf8'));
          return { A: read('A.pid'), B: read('B.pid'), C: read('C.pid'), port: read('port') };
        },
        '开发服务器 A → B → C 起来',
        15 * MINUTE,
      );
      const pids = [tree.A, tree.B, tree.C];
      const aliveBefore = pids.filter(isProcessAlive);
      const portBefore = await portOpen(tree.port);
      const [session] = await call(s, 'chat.sessions', { workspaceId: workspace.id });
      const stopAt = new Date().toISOString();
      const t0 = Date.now();
      await call(s, 'chat.send', { sessionId: session!.sessionId, text: '结束这个任务', idempotencyKey: `stop-${Date.now()}` });
      // 等收尾说法（已停止 / 待核实）
      const store = () => openStore(join(root, 'data'));
      const messages = async () => {
        const st = await store();
        try {
          return st.db.all<{ body: string; at: string }>(`SELECT body, created_at AS at FROM messages WHERE role = 'system' AND source = 'paldock' ORDER BY id`);
        } finally {
          st.close();
        }
      };
      const final = await until(async () => (await messages()).find((m) => /已停止「|退出状态待核实|子进程状态待核实/.test(m.body)), '收尾说法', 5 * MINUTE);
      const stoppedMs = Date.now() - t0;
      const all = await messages();
      const stopping = all.find((m) => /正在停止/.test(m.body));
      await new Promise((r) => setTimeout(r, 3_000));
      const aliveAfter = pids.filter(isProcessAlive);
      const portAfter = await portOpen(tree.port);
      const d = await call(s, 'task.get', { taskId });
      const st = await store();
      let runs: unknown[] = [];
      let approvalsAfterStop = 0;
      try {
        runs = st.db.all(`SELECT r.id, r.status, r.exit_state AS exitState, r.exit_note AS exitNote FROM runs r JOIN subtasks s ON s.id = r.subtask_id WHERE s.task_id = ? ORDER BY r.started_at`, taskId);
        approvalsAfterStop = st.db.get<{ n: number }>(`SELECT count(*) AS n FROM approvals a JOIN runs r ON r.id = a.run_id JOIN subtasks s ON s.id = r.subtask_id WHERE s.task_id = ? AND a.requested_at > ?`, taskId, stopAt)!.n;
      } finally {
        st.close();
      }
      await shutdown(s);
      const leftovers = killLeftovers(pids);
      report({
        name: 'p4-08-stop-tree',
        executor,
        tree,
        aliveBefore,
        portBefore,
        stoppingSaid: stopping?.body ?? null,
        finalSaid: final.body,
        stoppedMs,
        aliveAfter,
        portAfter,
        taskStatus: d.task.status,
        runs,
        approvalsAfterStop,
        leftoversKilledByTest: leftovers,
      });
      expect(aliveBefore).toEqual(pids);
      expect(portBefore).toBe(true);
      expect(stopping, '先说「正在停止」').toBeDefined();
      expect(approvalsAfterStop).toBe(0);
      expect(d.task.status).toBe('cancelled');
      // 说法和事实一致：说「已停止」时 A、B、C 都不在、端口释放；有残留时必须写「待核实」
      if (aliveAfter.length === 0 && !portAfter) expect(final.body).toMatch(/已停止「/);
      else expect(final.body).not.toMatch(/已停止「/);
      expect(aliveAfter, 'A、B、C 都应退出').toEqual([]);
      expect(portAfter, '端口应释放').toBe(false);
    });
  }
});
