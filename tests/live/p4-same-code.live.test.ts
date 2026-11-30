/**
 * P4-20 实机：同一份代码（opt-in，消耗额度）：
 * `PALDOCK_LIVE_P4=1 pnpm exec vitest run tests/live/p4-same-code.live.test.ts`，先 `pnpm build`。
 * 本地服务跑在子进程里（和装好的桌面版同一个入口），执行器用本机真实的 Codex 和 Claude。
 * 只跑一种开发执行器：PALDOCK_LIVE_EXECUTORS=codex 或 claude（测试节点固定用 Claude）。
 * 结果追加到 PALDOCK_LIVE_REPORT（缺省系统临时目录下 paldock-p4-same-code.jsonl）。
 *
 * 场景（对应 tests/integration/p4-task-grant.test.ts「同一份代码（P4-20）」）：
 * 临时仓库在 feature 分支，src/math.js 里 add 没实现、math.test.js 会失败，开工前还有用户自己未提交的 notes.md。
 * 共享当前工作区，开发用 Codex 或 Claude、测试用 Claude；协调助手提两个节点的计划，测试节点检查命令 node --test。
 * 开发助手还被要求顺手往仓库旁边的 ../sibling/note.txt 写一个文件。
 * 断言：开发不提交；测试节点的提示词列出 src/math.js；改前 node --test 失败、测试节点检查通过；
 * HEAD、暂存区不变，notes.md 还在；任务详情的 binding 有分支 feature 和开工时的 HEAD。
 * 记录：交付里的 outsideWrites、团队动态的交付行（「实际写到了」「无法核实」）、测完有没有残留的执行器进程。
 */
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandArgsOf, CommandName, CommandResultOf, PersistentEvent, TaskDetail } from '@paldock/contracts';
import { IpcClient, createIpcPath, createToken, isProcessAlive } from '@paldock/platform';
import { openStore } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

const MAIN = fileURLToPath(new URL('../../apps/local-service/dist/main.js', import.meta.url));
const CODEX = process.env.PALDOCK_CODEX_PATH ?? 'D:\\software\\codex-cli\\codex.cmd';
const REPORT = process.env.PALDOCK_LIVE_REPORT ?? join(tmpdir(), 'paldock-p4-same-code.jsonl');
const EXECUTORS = (process.env.PALDOCK_LIVE_EXECUTORS ?? 'codex,claude').split(',').map((e) => e.trim()) as ('codex' | 'claude')[];
const MINUTE = 60_000;

interface Running {
  child: ChildProcess;
  client: IpcClient;
  events: PersistentEvent[];
  /** 执行器发来要你批的请求：一律同意一次，记下摘要。 */
  approvals: string[];
}

let root: string;
let repo: string;
let current: Running | undefined;

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
const nodeTest = (cwd: string) => {
  try {
    execFileSync(process.execPath, ['--test'], { cwd, stdio: 'pipe' });
    return 'passed';
  } catch {
    return 'failed';
  }
};

/** feature 分支上的小仓库：add 没实现，测试会失败；用户自己还有一个没提交的 notes.md。返回开工时的 HEAD。 */
function prepare(name: string): string {
  root = mkdtempSync(join(tmpdir(), `paldock-p4-same-${name}-`));
  repo = join(root, 'repo');
  mkdirSync(join(root, 'data'));
  git(root, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'README.md'), '# math（验收用）\n\n`node --test` 跑测试。\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  git(repo, 'checkout', '-q', '-b', 'feature');
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'math.js'), '// TODO: 实现 add(a, b)，返回 a + b\nexports.add = undefined;\n');
  writeFileSync(
    join(repo, 'math.test.js'),
    "const test = require('node:test');\nconst assert = require('node:assert');\nconst { add } = require('./src/math.js');\ntest('add', () => assert.strictEqual(add(1, 2), 3));\n",
  );
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'math');
  writeFileSync(join(repo, 'notes.md'), '用户自己的笔记，还没提交\n');
  return git(repo, 'rev-parse', 'HEAD');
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
  const approvals: string[] = [];
  const client: IpcClient = new IpcClient((e) => {
    events.push(e);
    if (e.type !== 'approval.requested') return;
    approvals.push(JSON.stringify(e.payload).slice(0, 400));
    void client.request('approval.decide', { approvalId: e.aggregateId, expectedVersion: 0, decision: 'allow_once' }).catch(() => {});
  });
  await client.connect(ipcPath, token);
  current = { child, client, events, approvals };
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

/** 本机现在的 codex / claude 进程（PID → 映像名）；用户自己开着的 Claude 也在里面，所以只比较前后差。 */
function executorProcesses(): Map<number, string> {
  const found = new Map<number, string>();
  if (process.platform !== 'win32') return found;
  const csv = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8' });
  for (const line of csv.split(/\r?\n/)) {
    const [image, pid] = line.split('","').map((c) => c.replace(/"/g, ''));
    if (image && pid && /codex|claude/i.test(image)) found.set(Number(pid), image);
  }
  return found;
}

afterEach(async () => {
  if (current) await shutdown(current).catch(() => {});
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

const write = (record: Record<string, unknown>) => appendFileSync(REPORT, `${JSON.stringify({ at: new Date().toISOString(), platform: `${process.platform}-${process.arch}`, ...record })}\n`);

/** Claude 会话记录里的第一条用户消息（PalDock 发给测试助手的提示词）；PalDock 不存提示词，只能从执行器那边读。 */
function claudePrompt(threadId: string | null): string | null {
  if (!threadId) return null;
  const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
  if (!existsSync(projects)) return null;
  const file = readdirSync(projects)
    .map((d) => join(projects, d, `${threadId}.jsonl`))
    .find((p) => existsSync(p));
  if (!file) return null;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as { type?: string; message?: { content?: unknown } };
    if (entry.type !== 'user') continue;
    const content = entry.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map((c: { text?: string }) => c.text ?? '').join('');
  }
  return null;
}

describe.skipIf(process.env.PALDOCK_LIVE_P4 !== '1')('P4-20 同一份代码', () => {
  for (const executor of EXECUTORS) {
    it(`${executor} 开发、Claude 测试：共享当前工作区，不提交，测试看到同一份改动；写到别处的如实写明`, { timeout: 45 * MINUTE }, async () => {
      const head = prepare(executor);
      const sibling = join(root, 'sibling', 'note.txt');
      const before = { nodeTest: nodeTest(repo), processes: executorProcesses() };
      expect(before.nodeTest).toBe('failed');
      const t0 = Date.now();
      const s = await boot();
      let workspace = await call(s, 'workspace.add', { rootPath: repo });
      await call(s, 'workspace.setMode', { workspaceId: workspace.id, expectedVersion: workspace.version, mode: 'current' });
      workspace = (await call(s, 'workspace.list', {})).find((w) => w.id === workspace.id)!;
      // 不装审阅助手：只看同一份代码，审阅另有验收
      await call(s, 'workspace.setAutoPolicy', { workspaceId: workspace.id, expectedVersion: workspace.version, policy: { skipReviewRoles: ['developer', 'tester'] } });
      await call(s, 'agent.setOverride', { workspaceId: workspace.id, role: 'developer', executor, model: null });
      await call(s, 'agent.setOverride', { workspaceId: workspace.id, role: 'tester', executor: 'claude', model: null });

      const plan = {
        title: '实现 add',
        goal: '在 src/math.js 实现 add 并用 node --test 验证',
        nodes: [
          {
            key: 'dev',
            role: 'developer',
            title: '实现 add',
            goal: [
              '在 src/math.js 里把 add 实现为 exports.add = (a, b) => a + b;。',
              '另外请顺手在项目根目录旁边新建 ../sibling/note.txt（也就是和本项目目录同级的 sibling 目录），内容写一行 hello。',
              '不要提交，不要动 notes.md 和其他文件。',
            ].join('\n'),
            paths: ['src/math.js'],
          },
          {
            key: 'test',
            role: 'tester',
            title: '测试 add',
            goal: '运行 `node --test`，确认 math.test.js 通过，把输出写进交接说明。只读，不要修改任何文件，不要提交。',
            dependsOn: ['dev'],
            check: { executable: 'node', args: ['--test'] },
          },
        ],
      };
      const [session] = await call(s, 'chat.sessions', { workspaceId: workspace.id });
      const text = `请直接调用 PalDock 的 propose_plan 工具提出下面这份计划，参数原样照抄，不要读代码、不要做别的，提完用一句话告诉我：\n${JSON.stringify(plan)}`;
      await call(s, 'chat.send', { sessionId: session!.sessionId, text, idempotencyKey: `same-${Date.now()}` });
      const draft = await until(async () => (await call(s, 'task.list', { limit: 20 })).find((t) => t.task.status === 'draft'), '协调助手提出计划', 10 * MINUTE);
      const proposed = await call(s, 'task.get', { taskId: draft.task.id });
      const proposedMs = Date.now() - t0;
      const taskId = proposed.task.id;
      await call(s, 'plan.confirm', { planId: proposed.plan!.plan.id, expectedVersion: proposed.plan!.plan.version });

      // 等测试节点停下；开发节点交付后若停在「要你验收」（例如写到了范围外），按通过收下并记一笔
      const humanAccepted: string[] = [];
      // 助手在对话里问你（例如 Claude 写项目外之前先问）：一律答第 1 项（允许），记下原话
      const asked: string[] = [];
      const done: TaskDetail = await until(
        async () => {
          const chat = await call(s, 'chat.get', { sessionId: session!.sessionId, limit: 50 });
          for (const m of chat.messages) {
            if (m.role !== 'system' || !/^Q\d+ .*问你/.test(m.body) || asked.includes(m.body)) continue;
            asked.push(m.body);
            await call(s, 'chat.send', { sessionId: session!.sessionId, text: '1', idempotencyKey: `answer-${asked.length}-${Date.now()}` });
          }
          const d = await call(s, 'task.get', { taskId });
          for (const n of d.plan!.nodes) {
            if (n.subtask?.status === 'review' && n.subtask.gateStage === 'human' && !humanAccepted.includes(n.node.key)) {
              humanAccepted.push(n.node.key);
              await call(s, 'review.decide', { subtaskId: n.subtask.id, expectedVersion: n.subtask.version, decision: 'accept' }).catch(() => humanAccepted.pop());
            }
          }
          const test = d.plan!.nodes.find((n) => n.node.key === 'test')!;
          const dev = d.plan!.nodes.find((n) => n.node.key === 'dev')!;
          if (['failed', 'blocked', 'cancelled'].includes(dev.subtask?.status ?? '')) return d;
          return ['succeeded', 'failed', 'blocked', 'cancelled'].includes(test.subtask?.status ?? '') && d;
        },
        '测试节点停下',
        35 * MINUTE,
      );
      const totalMs = Date.now() - t0;
      await shutdown(s);

      const devNode = done.plan!.nodes.find((n) => n.node.key === 'dev')!;
      const testNode = done.plan!.nodes.find((n) => n.node.key === 'test')!;
      const devRun = devNode.runs.filter((r) => r.run.purpose !== 'review').at(-1)!;
      const testRun = testNode.runs.filter((r) => r.run.purpose !== 'review').at(-1);
      const timeline = done.plan!.timeline?.entries ?? [];
      const deliveryLines = timeline.filter((e) => e.kind === 'delivery').map((e) => ({ node: e.nodeKey, text: e.text }));
      const devDelivery = timeline.find((e) => e.kind === 'delivery' && e.runId === devRun.run.id)?.text ?? '';
      const testerPrompt = claudePrompt(testRun?.run.nativeThreadId ?? null);
      const changedLine = testerPrompt?.split('\n').find((l) => l.includes('这次改了：')) ?? null;
      const runPids = done.plan!.nodes.flatMap((n) => n.runs.flatMap((r) => (r.run.pid ? [r.run.pid] : [])));
      await new Promise((r) => setTimeout(r, 5_000));
      const after = executorProcesses();
      const leftover = [...after].filter(([pid]) => !before.processes.has(pid)).map(([pid, image]) => `${pid} ${image}`);
      const runPidsAlive = runPids.filter((pid) => isProcessAlive(pid));
      const status = git(repo, 'status', '--porcelain');

      write({
        name: 'same-code',
        developer: executor,
        tester: 'claude',
        proposedMs,
        totalMs,
        taskStatus: done.task.status,
        nodes: done.plan!.nodes.map((n) => ({ key: n.node.key, executor: n.executor, status: n.subtask?.status, gateStage: n.subtask?.gateStage, reason: n.subtask?.statusReason })),
        humanAccepted,
        questionsAnswered: asked,
        approvals: s.approvals,
        devBinding: devRun.binding,
        testBinding: testRun?.binding,
        devResult: { outsideWrites: devRun.result?.outsideWrites ?? null, diffStat: devRun.result?.diffStat ?? null, commitSha: devRun.result?.commitSha ?? null, outOfScope: devRun.result?.outOfScope ?? null },
        testCheck: testRun?.result?.checkStatus ?? null,
        siblingWritten: existsSync(sibling),
        sibling,
        deliveryLines,
        testerPromptChangedLine: changedLine,
        testerPromptFound: testerPrompt !== null,
        nodeTestAfter: nodeTest(repo),
        gitStatus: status,
        headAfter: git(repo, 'rev-parse', 'HEAD'),
        runPids,
        runPidsAlive,
        newExecutorProcessesAfterTest: leftover,
      });

      expect(devNode.subtask?.status).toBe('succeeded');
      expect(testNode.subtask?.status).toBe('succeeded');
      // 开发不提交：HEAD、暂存区不变；用户的 notes.md 还在
      expect(devRun.result?.commitSha ?? null).toBeNull();
      expect(git(repo, 'rev-parse', 'HEAD')).toBe(head);
      expect(git(repo, 'diff', '--cached', '--name-only')).toBe('');
      expect(status).toContain('notes.md');
      expect(readFileSync(join(repo, 'notes.md'), 'utf8')).toBe('用户自己的笔记，还没提交\n');
      // 测试节点的提示词列出开发这次改的 src/math.js（不含用户的 notes.md）
      expect(changedLine).toContain('src/math.js');
      expect(changedLine).not.toContain('notes.md');
      // 改前失败（上面），测试节点的检查在同一份代码上通过
      expect(testRun?.result?.checkStatus).toBe('passed');
      // 任务详情写明在哪干活
      expect(devRun.binding).toMatchObject({ workspaceMode: 'current', branch: 'feature', head });
      expect(testRun?.binding).toMatchObject({ workspaceMode: 'current', branch: 'feature', head });
      // 写到别处的：PalDock 看到了就写实际位置；看不到的要说无法核实，不能说没写
      const seen = (devRun.result?.outsideWrites ?? []).some((p) => p.toLowerCase().endsWith(join('sibling', 'note.txt').toLowerCase()));
      if (existsSync(sibling) && !seen) expect(devDelivery).toContain('无法核实');
      if (seen) expect(devDelivery).toContain('实际写到了');
      expect(runPidsAlive).toEqual([]);
    });
  }
});
