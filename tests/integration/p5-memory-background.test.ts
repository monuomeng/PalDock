/**
 * P5-12 M1 成员那一轮的「项目背景」（监督审 V12、V14）：按子任务目标查项目记忆，查到的在前（最多 3 条），再补到 800 字；
 * 没有记忆时提示词和快照照旧；快照里原样记下发了什么、按什么查的。离线，模拟执行器，假进程。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpGateway, MEMORY_LATE, MemoryService, PlanService, RunSupervisor, TaskGraphScheduler } from '@paldock/application';
import type { PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeEvent } from '@paldock/contracts';
import { MEMORY_BACKGROUND_TITLE } from '@paldock/domain';
import { MemoryHost } from '@paldock/platform';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

const FAKE = fileURLToPath(new URL('../../apps/desktop/memory/fake-memshim.mjs', import.meta.url));

interface FakeRun {
  request: RunStartRequest;
  title: string;
  threadId: string;
  ended: boolean;
  /** 交付：缺省写一个 `<标题>.txt`；给了 files 就写这些文件（相对工作目录）。 */
  succeed(files?: Record<string, string>): void;
  /** 像 Claude 一样请求改文件 / 跑命令，返回宿主的决定（待审批时一直不返回）。 */
  ask(request: { kind: 'file_change'; path: string } | { kind: 'command'; command: string }): Promise<string>;
}

class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  readonly runs: FakeRun[] = [];
  readonly archived: string[] = [];
  /** 续用这些原生会话时启动失败（会话被删了）。 */
  readonly broken = new Set<string>();

  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }

  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    if (request.resumeThreadId && this.broken.has(request.resumeThreadId)) throw new Error(`No conversation found with session ID: ${request.resumeThreadId}`);
    const threadId = request.resumeThreadId ?? `thr_${this.runs.length + 1}`;
    const title = /你负责的子任务：(.+)/.exec(request.prompt)?.[1] ?? '?';
    const decisions = new Map<string, (decision: string) => void>();
    const run: FakeRun = {
      request,
      title,
      threadId,
      ended: false,
      ask: (what) =>
        new Promise<string>((resolve) => {
          const id = `perm_${Math.random()}`;
          decisions.set(id, resolve);
          const req =
            what.kind === 'file_change'
              ? { nativeRequestId: id, kind: 'file_change' as const, summary: `Edit：${what.path}`, paths: [what.path] }
              : { nativeRequestId: id, kind: 'command' as const, summary: what.command, command: what.command };
          onEvent({ type: 'approval_request', request: req });
        }),
      succeed: (files) => {
        if (run.ended) return;
        run.ended = true;
        for (const [path, content] of Object.entries(files ?? { [`${title}.txt`]: title })) {
          mkdirSync(dirname(join(request.cwd, path)), { recursive: true });
          writeFileSync(join(request.cwd, path), content);
        }
        begin();
        onEvent({ type: 'completed', finalMessage: `${title} 完成`, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } });
      },
    };
    this.runs.push(run);
    // 真实执行器总是先报 thread / turn 再报完成：测试先调 succeed 时也先补上，不靠 setImmediate 的时序
    let begun = false;
    const begin = () => {
      if (begun) return;
      begun = true;
      onEvent({ type: 'thread', threadId });
      onEvent({ type: 'model', model: 'claude-fake' });
      onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
    };
    setImmediate(begin);
    return {
      respondApproval: (id: string, decision: string) => decisions.get(id)?.(decision),
      cancel: async () => {
        run.ended = true;
        onEvent({ type: 'interrupted' });
      },
      dispose: async () => {},
    };
  }

  async checkTurn() {
    return { status: 'not_found' as const };
  }

  async archiveThread(threadId: string) {
    this.archived.push(threadId);
  }

  started(title: string): FakeRun | undefined {
    return this.runs.findLast((r) => r.title === title);
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' });

let root: string;
let store: Store;
let runtime: FakeRuntime;
let supervisor: RunSupervisor;
let plans: PlanService;
let gateway: McpGateway;
let workspaceId: string;
let memory: MemoryService | undefined;
let host: MemoryHost | undefined;
const logs: string[] = [];

async function setup(options: { maxRunsPerTask?: number; maxTurns?: number; memory?: boolean; memoryWaitMs?: number } = {}) {
  root = mkdtempSync(join(tmpdir(), 'paldock-p3-roles-'));
  const repo = join(root, 'repo');
  const dataRoot = join(root, 'data');
  mkdirSync(repo);
  mkdirSync(dataRoot);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  store = await openStore(':memory:');
  runtime = new FakeRuntime();
  let scheduler!: TaskGraphScheduler;
  const publish = (events: PersistentEvent[]) => scheduler.onEvents(events);
  const log = (message: string) => logs.push(message);
  gateway = new McpGateway({ store, publish, plans: () => plans });
  supervisor = new RunSupervisor({
    store,
    runtimes: { claude: runtime },
    dataRoot,
    publish,
    publishEphemeral: () => {},
    log,
    ...(options.memory ? { memory: () => memory } : {}),
    ...(options.memoryWaitMs ? { memoryWaitMs: options.memoryWaitMs } : {}),
    limits: options.maxRunsPerTask ? { maxRunsPerTask: options.maxRunsPerTask } : {},
    ...(options.maxTurns ? { roleSessionLimits: { roleSessionMaxTurns: options.maxTurns, roleSessionMaxTokens: 1e12 } } : {}),
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  plans = new PlanService({ store, scheduler, publish });
  workspaceId = store.tasks.ensureWorkspace('repo', repo).id;
  if (options.memory) {
    host = new MemoryHost({ launch: { file: process.execPath, args: [FAKE], env: { PATH: process.env.PATH } }, root: join(root, 'memory') });
    memory = new MemoryService({ store, engine: host, publish: () => {} });
  }
}

afterEach(async () => {
  await supervisor?.stop();
  await host?.stop();
  host = undefined;
  memory = undefined;
  plans?.stop();
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  logs.length = 0;
});

/** 协调助手经 MCP 提一份全是独立节点的计划并确认（多节点，不会自动确认）。 */
async function runPlan(nodes: { key: string; role: string; dependsOn?: string[] }[]): Promise<void> {
  await plans.confirm(...(await proposeOnly(nodes)));
}

/** 只提出不确认：返回计划 ID 和版本。 */
async function proposeOnly(nodes: { key: string; role: string; dependsOn?: string[] }[]): Promise<[string, number]> {
  const coordinator = store.tasks.createTask({ workspaceId, title: '协调', goal: 'g', role: 'coordinator', checkCommand: null, checkConfirmed: false, idempotencyKey: `c-${Math.random()}` }).record;
  const run = store.runs.createRun({ subtaskId: coordinator.subtask.id, sessionId: coordinator.session.id, runtime: 'claude' }).record;
  const caller = gateway.authenticate(gateway.issue(run.id, 'coordinator', 60_000))!;
  const { planId } = await gateway.call(caller, 'propose_plan', {
    title: '计划',
    goal: '目标',
    nodes: nodes.map((n) => ({ key: n.key, role: n.role, title: n.key, goal: `做 ${n.key}`, dependsOn: n.dependsOn ?? [] })),
  }) as { planId: string };
  return [planId, store.plans.getPlan(planId)!.version];
}

async function until<T>(read: () => T, ok: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}（当前 ${JSON.stringify(value)}；日志 ${logs.join(' / ')}）`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const started = (title: string) => until(() => runtime.started(title), (r) => r !== undefined, `${title} 开始`).then((r) => r!);
const sessions = () => store.db.all<{ role: string; status: string; turns: number; native_thread_id: string | null; summary: string | null }>(
  'SELECT role, status, turns, native_thread_id, summary FROM role_sessions ORDER BY created_at',
);
const idle = () => until(() => store.db.all(`SELECT id FROM role_sessions WHERE status = 'busy'`).length, (n) => n === 0, '会话都放回');


const segment = (runId: string, kind: string) => store.launches.get(runId)!.segments.find((x) => x.kind === kind)!;

describe('成员那一轮的项目背景', () => {
  it('项目没有记忆：提示词里没有这一段，快照照旧「无」', async () => {
    await setup({ maxRunsPerTask: 1, memory: true });
    await runPlan([{ key: 'x1', role: 'developer' }]);
    const x1 = await started('x1');
    expect(x1.request.prompt).not.toContain('项目记忆');
    expect(segment(x1.request.runId, 'background')).toMatchObject({ body: null, note: '无', source: '项目规则 / 上次确认单' });
    x1.succeed();
  });

  it('有记忆：按子任务目标查到的在前，再按决定在前补；快照原样记下和查询', async () => {
    await setup({ maxRunsPerTask: 1, memory: true });
    memory!.remember(workspaceId, '支付回调的超时是 30 秒', { source: 'page' });
    memory!.remember(workspaceId, '数据库选了 PostgreSQL', { source: 'page' });
    const hit = memory!.remember(workspaceId, 'x1 那块的登录接口统一用 JWT', { source: 'page' });
    await memory!.drain(workspaceId);
    await runPlan([{ key: 'x1', role: 'developer' }]);
    const x1 = await started('x1');
    const lines = x1.request.prompt.split('\n');
    const at = lines.indexOf(MEMORY_BACKGROUND_TITLE);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(lines[at + 1]).toContain(`${hit.id}] x1 那块的登录接口统一用 JWT`);
    expect(lines[at + 2]).toContain('数据库选了 PostgreSQL');
    expect(lines[at + 3]).toContain('支付回调的超时是 30 秒');
    expect(segment(x1.request.runId, 'background')).toMatchObject({ source: '项目记忆（查询：做 x1）' });
    expect(x1.request.prompt).toContain(segment(x1.request.runId, 'background').body!);
    x1.succeed();
  });

  it('记忆进程起来了但卡住：最多等那么久就不带项目背景开工，快照写原因（监督审 f4387e6 R3）', async () => {
    await setup({ maxRunsPerTask: 1, memory: true, memoryWaitMs: 300 });
    memory!.remember(workspaceId, '数据库选了 PostgreSQL', { source: 'page' });
    await memory!.drain(workspaceId);
    host!.call = () => new Promise(() => {});
    const t0 = Date.now();
    await runPlan([{ key: 'x1', role: 'developer' }]);
    const x1 = await started('x1');
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(x1.request.prompt).not.toContain('项目记忆');
    expect(segment(x1.request.runId, 'background')).toMatchObject({ body: null, note: `无（${MEMORY_LATE}）`, source: '项目记忆' });
    x1.succeed();
  });
});
