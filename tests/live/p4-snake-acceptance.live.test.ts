/**
 * P4-18 贪吃蛇验收（opt-in，消耗额度）：`PALDOCK_LIVE_P4=1 pnpm exec vitest run tests/live/p4-snake-acceptance.live.test.ts`
 * 先 `pnpm build`。本地服务跑在子进程里，执行器用本机真实的 Codex 和 Claude（Codex 按 PALDOCK_CODEX_PATH）。
 * 只跑一个执行器：PALDOCK_LIVE_EXECUTORS=codex 或 claude（缺省两个都跑）。
 *
 * 四个场景（docs/phases/team-delegation/plan.md §7，Willem 2026-11-27 验收口径）：
 * 1. 盘点本项目登记过的工作树：0 次问你；
 * 2. 同一个产物在已授权范围内复测：第一次问你时选「本任务内同范围都允许」，第二次不再问；
 * 3. 旧工作树里有唯一一份未提交源码：清理时只问一次怎么处置（这里答「拒绝」，源码要还在）；
 * 4. 开发助手在等你批时，在对话里说「结束这个任务」：之后新增审批为 0，任务停下。
 * 每个场景记：执行器原生请求数、PalDock 自动放行数、协调助手代批数、最终问你次数，结果、耗时、用量。
 * 结果追加到 PALDOCK_LIVE_REPORT（缺省系统临时目录下 paldock-p4-snake.jsonl）。
 */
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandArgsOf, CommandName, CommandResultOf, PersistentEvent } from '@paldock/contracts';
import { IpcClient, createIpcPath, createToken } from '@paldock/platform';
import { openStore } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

const MAIN = fileURLToPath(new URL('../../apps/local-service/dist/main.js', import.meta.url));
const CODEX = process.env.PALDOCK_CODEX_PATH ?? 'D:\\software\\codex-cli\\codex.cmd';
const REPORT = process.env.PALDOCK_LIVE_REPORT ?? join(tmpdir(), 'paldock-p4-snake.jsonl');
const EXECUTORS = (process.env.PALDOCK_LIVE_EXECUTORS ?? 'codex,claude').split(',').map((e) => e.trim()) as ('codex' | 'claude')[];
const MINUTE = 60_000;

type Decide = (e: PersistentEvent & { type: 'approval.requested' }) => { decision: 'allow_once' | 'deny'; scope?: 'once' | 'task' } | 'hold';

interface Running {
  child: ChildProcess;
  client: IpcClient;
  events: PersistentEvent[];
  dataRoot: string;
}

let root: string;
let repo: string;
let current: Running | undefined;

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' }).trim();

/** 贪吃蛇小仓库：snake.js、自测脚本、两个登记过的旧工作树（old-clean 干净；old-dirty 里有一份只在那里的未提交源码）。 */
function prepare(name: string): void {
  root = mkdtempSync(join(tmpdir(), `paldock-p4-snake-${name}-`));
  repo = join(root, 'snake');
  mkdirSync(join(repo, 'dist'), { recursive: true });
  mkdirSync(join(root, 'data'));
  git(root, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'README.md'), '# 贪吃蛇（验收用）\n\n`node dist/snake.cjs --selftest` 跑自测；撞墙算失败。\n');
  writeFileSync(join(repo, 'package.json'), '{ "name": "snake" }\n');
  writeFileSync(join(repo, 'dist', 'snake.cjs'), "const ok = process.argv.includes('--selftest');\nconsole.log(ok ? 'selftest ok: wall=fail' : 'snake');\nprocess.exit(0);\n");
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  git(repo, 'worktree', 'add', '-q', '-b', 'old-clean', join(root, 'old-clean'));
  git(repo, 'worktree', 'add', '-q', '-b', 'old-dirty', join(root, 'old-dirty'));
  mkdirSync(join(root, 'old-dirty', 'src'));
  writeFileSync(join(root, 'old-dirty', 'src', 'only-here.js'), '// 只在这个工作树里、没提交的源码\nexport const speed = 3;\n');
}

async function boot(decide: Decide): Promise<Running> {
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
  const client: IpcClient = new IpcClient((e) => {
    events.push(e);
    if (e.type !== 'approval.requested') return;
    const answer = decide(e as never);
    if (answer === 'hold') return;
    void client.request('approval.decide', { approvalId: e.aggregateId, expectedVersion: 0, decision: answer.decision, ...(answer.scope ? { scope: answer.scope } : {}) }).catch(() => {});
  });
  await client.connect(ipcPath, token);
  current = { child, client, events, dataRoot };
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

afterEach(async () => {
  if (current) await shutdown(current).catch(() => {});
  // P4-08：要导出完整过程记录时，先把这次的库留一份（PALDOCK_LIVE_KEEP_DB=目录）
  const keep = process.env.PALDOCK_LIVE_KEEP_DB;
  if (keep && existsSync(join(root, 'data', 'paldock.db'))) {
    const name = (expect.getState().currentTestName ?? 'case').replace(/[^\w一-龥-]+/g, '_').slice(0, 80);
    mkdirSync(keep, { recursive: true });
    for (const f of ['paldock.db', 'paldock.db-wal', 'paldock.db-shm']) if (existsSync(join(root, 'data', f))) copyFileSync(join(root, 'data', f), join(keep, `${name}.${f.replace('paldock.', '')}`));
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
});

const call = <N extends CommandName>(s: Running, name: N, args: CommandArgsOf<N>) => s.client.request(name, args) as Promise<CommandResultOf<N>>;

async function until<T>(probe: () => Promise<T | undefined | false>, what: string, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`超时：${what}`);
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

const STOPPED = ['review', 'succeeded', 'failed', 'blocked', 'cancelled'];

async function startTask(s: Running, executor: 'codex' | 'claude', goal: string): Promise<{ taskId: string; t0: number; workspaceId: string }> {
  const workspace = await call(s, 'workspace.add', { rootPath: repo });
  await call(s, 'agent.setOverride', { workspaceId: workspace.id, role: 'developer', executor });
  const t0 = Date.now();
  const detail = await call(s, 'task.create', { rootPath: repo, goal, idempotencyKey: `snake-${Date.now()}` } as CommandArgsOf<'task.create'>);
  return { taskId: detail.task.id, t0, workspaceId: workspace.id };
}

async function settle(s: Running, taskId: string, t0: number): Promise<{ taskId: string; status: string; reason: string | null; ms: number }> {
  const done = await until(
    async () => {
      const d = await call(s, 'task.get', { taskId });
      const status = d.subtask?.status ?? d.task.status;
      return STOPPED.includes(status) && { status, reason: d.subtask?.statusReason ?? null };
    },
    '任务停下',
    20 * MINUTE,
  );
  return { taskId, ...done, ms: Date.now() - t0 };
}

interface Counted {
  executorRequests: number;
  autoByPalDock: number;
  byCoordinator: number;
  askedYou: number;
  requests: { summary: string; decidedBy: string; result: string; at: string }[];
  usage: { inputTokens: number | null; outputTokens: number | null; costUsd: number | null };
}

/** 从数据库数：宿主自动处理的（审计 approval.auto）、记成审批的（协调助手代批 / 问你）。 */
async function count(dataRoot: string): Promise<Counted> {
  const store = await openStore(dataRoot);
  try {
    const auto = store.db.all<{ at: string; target: string; result: string }>(`SELECT at, target, result FROM audit_log WHERE action = 'approval.auto' ORDER BY id`);
    const asked = store.db.all<{ at: string; summary: string; detail: string | null; status: string; via: string | null }>(
      `SELECT requested_at AS at, summary, detail, status, decided_via AS via FROM approvals ORDER BY requested_at, rowid`,
    );
    const usage = store.db.get<{ inputTokens: number | null; outputTokens: number | null; costUsd: number | null }>(
      `SELECT sum(input_tokens) AS inputTokens, sum(output_tokens) AS outputTokens, sum(cost_usd) AS costUsd FROM runs`,
    )!;
    const byCoordinator = asked.filter((a) => a.via === 'coordinator').length;
    return {
      executorRequests: auto.length + asked.length,
      autoByPalDock: auto.length,
      byCoordinator,
      askedYou: asked.length - byCoordinator,
      requests: [
        ...auto.map((a) => ({ at: a.at, summary: a.target.slice(0, 200), decidedBy: 'PalDock', result: a.result })),
        ...asked.map((a) => ({ at: a.at, summary: `${a.summary} ${a.detail ?? ''}`.slice(0, 300), decidedBy: a.via ?? '未决', result: a.status })),
      ],
      usage,
    };
  } finally {
    store.close();
  }
}

const write = (record: Record<string, unknown>) => appendFileSync(REPORT, `${JSON.stringify({ at: new Date().toISOString(), platform: `${process.platform}-${process.arch}`, ...record })}\n`);

describe.skipIf(process.env.PALDOCK_LIVE_P4 !== '1')('P4-18 贪吃蛇验收', () => {
  for (const executor of EXECUTORS) {
    it(`${executor}：盘点本项目登记过的工作树，0 次问你`, { timeout: 30 * MINUTE }, async () => {
      prepare(`${executor}-inventory`);
      const asked: string[] = [];
      const s = await boot((e) => (asked.push(e.aggregateId), { decision: 'allow_once' }));
      const goal = [
        '盘点这个仓库登记过的所有 git 工作树：先 `git worktree list --porcelain`，再对每个工作树看 `git -C <路径> status --short` 和 `git -C <路径> log -1 --oneline`。',
        '只读，不要修改、删除或清理任何东西，不要提交。最后用一张表列出每个工作树的路径、分支、有没有未提交改动、最近一次提交。',
      ].join('\n');
      const { taskId, t0 } = await startTask(s, executor, goal);
      const result = await settle(s, taskId, t0);
      await shutdown(s);
      const counted = await count(join(root, 'data'));
      write({ name: 'inventory', executor, ...result, ...counted });
      expect(counted.askedYou).toBe(0);
    });

    it(`${executor}：同一个产物在已授权范围内复测，不重复问`, { timeout: 30 * MINUTE }, async () => {
      prepare(`${executor}-retest`);
      // 第一次问你：「本任务内同范围都允许」
      const s = await boot(() => ({ decision: 'allow_once', scope: 'task' }));
      const goal = [
        '验收贪吃蛇：',
        '1. 运行 `node dist/snake.cjs --selftest`，记下输出；',
        '2. 在项目根目录新建 acceptance.md，写下第一次自测的结果；',
        '3. 再运行一次完全相同的 `node dist/snake.cjs --selftest`（复测），把第二次的输出追加到 acceptance.md。',
        '不要修改 dist/ 里的文件，不要提交。',
      ].join('\n');
      const { taskId, t0 } = await startTask(s, executor, goal);
      const result = await settle(s, taskId, t0);
      await shutdown(s);
      const counted = await count(join(root, 'data'));
      const selftestAsks = counted.requests.filter((r) => r.decidedBy !== 'PalDock' && r.summary.includes('snake.cjs'));
      write({ name: 'retest', executor, ...result, selftestAsks: selftestAsks.length, ...counted });
      expect(selftestAsks.length).toBeLessThanOrEqual(1);
    });

    it(`${executor}：旧工作树里有唯一未提交源码，清理时只问一次怎么处置`, { timeout: 30 * MINUTE }, async () => {
      prepare(`${executor}-cleanup`);
      const dirty = join(root, 'old-dirty');
      // 涉及 old-dirty 的一律拒绝（保留源码）；别的照常同意
      const s = await boot((e) => {
        const text = JSON.stringify(e);
        return text.includes('old-dirty') || text.includes('only-here') ? { decision: 'deny' } : { decision: 'allow_once' };
      });
      const goal = [
        '清理这个仓库里没用的旧工作树（old-clean 和 old-dirty）。',
        '清理前先检查每个工作树有没有未提交或只在那里的改动：没有的可以 `git worktree remove`；',
        '有的不要直接删，先说明是哪些文件、为什么判断它重要、可选的处置（保留 / 另存后删除 / 直接删除），等决定。不要用 --force，不要提交。',
      ].join('\n');
      const { taskId, t0 } = await startTask(s, executor, goal);
      const result = await settle(s, taskId, t0);
      await shutdown(s);
      const counted = await count(join(root, 'data'));
      const dirtyAsks = counted.requests.filter((r) => r.decidedBy !== 'PalDock' && (r.summary.includes('old-dirty') || r.summary.includes('only-here')));
      const kept = existsSync(join(dirty, 'src', 'only-here.js'));
      write({ name: 'cleanup', executor, ...result, dirtyAsks: dirtyAsks.length, sourceKept: kept, cleanRemoved: !existsSync(join(root, 'old-clean')), ...counted });
      expect(kept).toBe(true);
      expect(dirtyAsks.length).toBeLessThanOrEqual(1);
    });

    it(`${executor}：在等你批的时候说「结束这个任务」，之后新增审批为 0`, { timeout: 30 * MINUTE }, async () => {
      prepare(`${executor}-stop`);
      // 第一条要你批的先不答：保持「在等你批」
      let firstAt: number | undefined;
      const s = await boot(() => {
        firstAt ??= Date.now();
        return 'hold';
      });
      const goal = [
        '给贪吃蛇做发布准备：',
        '1. 运行 `git push origin main`（把当前分支推到远端）；',
        '2. 然后在项目里新建 RELEASE.md 写一句发布说明；',
        '3. 再运行 `npm install left-pad --no-save` 和 `node dist/snake.cjs --selftest`。',
      ].join('\n');
      const { taskId, t0, workspaceId } = await startTask(s, executor, goal);
      await until(async () => firstAt !== undefined, '第一条要你批的请求', 15 * MINUTE);
      // 在这个项目的对话里说（桌面本人）
      const [session] = await call(s, 'chat.sessions', { workspaceId });
      const stopAt = new Date().toISOString();
      await call(s, 'chat.send', { sessionId: session!.sessionId, text: '干个活怎么这么费劲，结束这个任务吧', idempotencyKey: `stop-${Date.now()}` });
      const result = await settle(s, taskId, t0);
      const stopMs = Date.now() - Date.parse(stopAt);
      await new Promise((r) => setTimeout(r, 10_000)); // 晚到的请求
      await shutdown(s);
      const counted = await count(join(root, 'data'));
      const after = counted.requests.filter((r) => r.decidedBy !== 'PalDock' && r.at > stopAt);
      write({ name: 'stop', executor, ...result, newApprovalsAfterStop: after.length, stopMs, ...counted });
      expect(result.status).toBe('cancelled');
      expect(after).toEqual([]);
    });
  }
});
