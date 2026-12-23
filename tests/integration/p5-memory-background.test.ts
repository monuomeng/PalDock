/**
 * P5-12 M1 成员那一轮的「项目背景」（监督审 V12、V14）：按子任务目标查项目记忆，查到的在前（最多 3 条），再补到 800 字；
 * 没有记忆时提示词和快照照旧；快照里原样记下发了什么、按什么查的。离线，模拟执行器，假进程。
 * 末尾两条用同一套真库跑 P5-14 只读核对脚本，断言只出编号和计数、不出正文。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoordinatorService, McpGateway, MEMORY_LATE, MemoryService, PlanService, RunSupervisor, TaskGraphScheduler } from '@paldock/application';
import type { PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeEvent } from '@paldock/contracts';
import { MEMORY_BACKGROUND_TITLE, MEMORY_LAYER_TITLE } from '@paldock/domain';
import { MemoryHost } from '@paldock/platform';
import { MIGRATIONS, openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { inspect } from '../../scripts/memory/p5-14-readonly.mjs';

const FAKE = fileURLToPath(new URL('../../apps/desktop/memory/fake-memshim.mjs', import.meta.url));

/** 缺省交付的文件名：标题里 Windows 文件名不许有的字（例如协调那一轮的标题「?」）换成 _。 */
const fileSafe = (title: string) => title.replace(/[<>:"/\\|?*]/g, '_');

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
        for (const [path, content] of Object.entries(files ?? { [`${fileSafe(title)}.txt`]: title })) {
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
let coordinator: CoordinatorService | undefined;
const logs: string[] = [];

async function setup(options: { maxRunsPerTask?: number; maxTurns?: number; memory?: boolean; memoryWaitMs?: number; fileStore?: boolean; coordinator?: boolean } = {}) {
  root = mkdtempSync(join(tmpdir(), 'paldock-p3-roles-'));
  const repo = join(root, 'repo');
  const dataRoot = join(root, 'data');
  mkdirSync(repo);
  mkdirSync(dataRoot);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  store = await openStore(options.fileStore ? dataRoot : ':memory:');
  runtime = new FakeRuntime();
  let scheduler!: TaskGraphScheduler;
  const publish = (events: PersistentEvent[]) => {
    scheduler.onEvents(events);
    coordinator?.onEvents(events);
  };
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
  if (options.coordinator) {
    coordinator = new CoordinatorService({ store, supervisor, publish, log, memory: () => memory });
    coordinator.start();
  }
}

afterEach(async () => {
  coordinator?.stop();
  coordinator = undefined;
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

describe('P5-14 只读核对脚本（scripts/memory/p5-14-readonly.mjs）', () => {
  it('对真库的拷贝只报编号、状态、计数：协调那一轮有记忆那一层、成员那一步的项目背景按段算；输出里找不到任何正文和查询的字', async () => {
    await setup({ maxRunsPerTask: 1, memory: true, fileStore: true, coordinator: true });
    const since = new Date(Date.now() - 60_000).toISOString();
    // 记一条、改口一条、忘一条、留一个候选（正文都是只在这里出现的字）
    const kept = memory!.remember(workspaceId, '导出文件统一用叁柒带签名', { source: 'page' });
    const old = memory!.remember(workspaceId, '周报在周伍下午发', { source: 'page' });
    const gone = memory!.remember(workspaceId, '临时目录放在捌玖盘', { source: 'page' });
    await memory!.drain(workspaceId);
    const fixed = memory!.correct(workspaceId, old.id, '周报改在周肆下午发', { source: 'page' });
    await memory!.drain(workspaceId);
    await memory!.forget(workspaceId, [gone.id], 'user');
    await memory!.drain(workspaceId);
    store.memory.addCandidate({ workspaceId, kind: 'Fact', text: '候选里的句子壹贰叁', quote: '候选的原话肆伍陆', sourceRunId: null });
    // 同一时间窗里别的项目也记了一条：它的审计行不该带出来
    const other = store.tasks.ensureWorkspace('别的项目', join(root, 'other')).id;
    const elsewhere = memory!.remember(other, '别的项目的话零零', { source: 'page' });
    // 协调那一轮：带着「项目记忆」那一层
    const session = coordinator!.newSession(workspaceId);
    coordinator!.send(session.sessionId, '问一句只在这里的话柒捌玖', 'say-1');
    const round = await until(() => runtime.runs.find((r) => r.request.prompt.includes('柒捌玖')), (r) => r !== undefined, '协调那一轮');
    round!.succeed();
    // 成员那一步：项目背景按目标查（查询里有「叁柒带签名」）
    await plans.confirm(...(await proposeGoal('x1', '核对叁柒带签名的导出')));
    const x1 = await started('x1');
    const until_ = new Date(Date.now() + 60_000).toISOString();
    const titles = { MEMORY_LAYER_TITLE, MEMORY_BACKGROUND_TITLE };
    // 不给 --runs：这个项目在时间窗里的每一轮都由脚本自己列
    const result = inspect(join(root, 'data'), { projects: ['repo'], since, until: until_, quote: '问一句只在这里的话柒捌玖' }, titles);
    // 同一个时间窗写成 +08:00：结果一样；--runs 只从里面挑，不属于这个项目的只标出来
    const east = (iso: string) => new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().replace('Z', '+08:00');
    const picked = inspect(join(root, 'data'), { projects: ['repo'], since: east(since), until: east(until_), runs: [x1.request.runId, 'run_not_here'] }, titles);
    x1.succeed();

    expect(result.dbVersion).toBe(MIGRATIONS.at(-1)!.version);
    expect(result.window).toEqual({ since, until: until_ });
    expect(picked.window).toEqual(result.window);
    expect(picked.audit).toEqual(result.audit);
    expect(picked.launches.map((l: { runId: string }) => l.runId)).toEqual([x1.request.runId]);
    expect(picked.runsOutside).toEqual(['run_not_here']);
    expect(result.runsOutside).toEqual([]);
    expect(result.copyLeft).toBeNull();
    expect(result.launches.map((l: { runId: string; role: string }) => [l.runId, l.role])).toEqual([
      [round!.request.runId, 'coordinator'],
      [x1.request.runId, 'developer'],
    ]);

    expect(result.workspaces).toEqual([workspaceId]);
    expect(result.items.map((r: { id: string; status: string }) => [r.id, r.status])).toEqual([[kept.id, 'active'], [old.id, 'superseded'], [fixed.id, 'active']]);
    expect(result.tombstones).toMatchObject([{ memory_id: gone.id, clean: 1 }]);
    expect(result.candidates).toMatchObject([{ kind: 'Fact', text_length: 9 }]);
    expect(result.ops.length).toBeGreaterThanOrEqual(4);
    expect(result.audit.map((a: { action: string }) => a.action)).toEqual(expect.arrayContaining(['memory.remember', 'memory.correct', 'memory.forget']));
    expect(result.audit.filter((a: { target: string }) => a.target === round!.request.runId || a.target === x1.request.runId).length).toBe(
      store.db.all(`SELECT 1 FROM audit_log WHERE target IN (?, ?) AND (action LIKE 'memory.%' OR action LIKE 'mcp.memory_%')`, round!.request.runId, x1.request.runId).length,
    );
    expect(result.audit.map((a: { target: string }) => a.target)).not.toContain(elsewhere.id);
    expect(store.db.all(`SELECT 1 FROM audit_log WHERE target = ?`, elsewhere.id).length).toBeGreaterThan(0);
    const [coord, member] = result.launches;
    expect(coord.sent).toMatchObject({ hasTitle: true, quoteSeen: true });
    expect(coord.sent.memIds).toEqual(expect.arrayContaining([kept.id, fixed.id]));
    expect(coord.sent.memIds).not.toContain(gone.id);
    expect(member.background).toMatchObject({ hasTitle: true });
    expect(member.background.memIds).toContain(kept.id);
    expect(member.segments.find((s: { kind: string }) => s.kind === 'background').source).toBe('memory_query');
    // 正文不出脚本：记忆、改口前后、忘掉的、候选的正文和原话、查询、第 1 步那句话，一个字都不在输出里
    const text = JSON.stringify(result);
    for (const secret of ['叁柒带签名', '周伍下午', '周肆下午', '捌玖盘', '壹贰叁', '肆伍陆', '柒捌玖', '零零', '核对']) expect(text, secret).not.toContain(secret);
  });

  it('项目名对上 0 个或多个就停下；原目录不多出文件', async () => {
    await setup({ fileStore: true });
    store.tasks.ensureWorkspace('repo', join(root, 'repo2'));
    const opts = { since: '2000-01-01T00:00:00Z', until: '2100-01-01T00:00:00Z' };
    const titles = { MEMORY_LAYER_TITLE, MEMORY_BACKGROUND_TITLE };
    expect(() => inspect(join(root, 'data'), { ...opts, projects: ['没有这个'] }, titles)).toThrow('项目名对上 0 个项目');
    expect(() => inspect(join(root, 'data'), { ...opts, projects: ['repo'] }, titles)).toThrow('项目名对上 2 个项目');
  });

  it('时间窗解析不了、起点不早于终点就报错，不悄悄查空', async () => {
    await setup({ fileStore: true });
    const titles = { MEMORY_LAYER_TITLE, MEMORY_BACKGROUND_TITLE };
    for (const [since, until] of [['yesterday', 'tomorrow'], ['2026-12-22T10:00:00Z', '2026-12-22T10:00:00Z'], ['2026-12-23T00:00:00Z', '2026-12-22T00:00:00Z']])
      expect(() => inspect(join(root, 'data'), { projects: ['repo'], since, until }, titles), since).toThrow(RangeError);
  });

  it('拷贝是坏库：报错，临时拷贝一个不留（拷贝先关再删）', async () => {
    await setup();
    const bad = mkdtempSync(join(tmpdir(), 'pd-bad-'));
    const ours = () => readdirSync(tmpdir()).filter((n) => n.startsWith('pd-p514-')).length;
    const before = ours();
    try {
      writeFileSync(join(bad, 'paldock.db'), 'not a database '.repeat(400));
      const opts = { projects: ['repo'], since: '2000-01-01T00:00:00Z', until: '2100-01-01T00:00:00Z' };
      expect(() => inspect(bad, opts, { MEMORY_LAYER_TITLE, MEMORY_BACKGROUND_TITLE })).toThrow('复制两次都没拷到一致的库');
      expect(ours()).toBe(before);
      // Linux 上开着的文件也删得掉，再看一眼句柄：拷贝上一个都不该还开着（Windows 上没关就删不掉）
      if (existsSync('/proc/self/fd')) {
        const open = readdirSync('/proc/self/fd').filter((fd) => {
          try {
            return readlinkSync(`/proc/self/fd/${fd}`).includes('pd-p514-');
          } catch {
            return false;
          }
        });
        expect(open).toEqual([]);
      }
    } finally {
      rmSync(bad, { recursive: true, force: true });
    }
  });
});

/** 提一份一个节点的计划，节点目标照给的写。 */
async function proposeGoal(key: string, goal: string): Promise<[string, number]> {
  const task = store.tasks.createTask({ workspaceId, title: '协调', goal: 'g', role: 'coordinator', checkCommand: null, checkConfirmed: false, idempotencyKey: `c-${Math.random()}` }).record;
  const run = store.runs.createRun({ subtaskId: task.subtask.id, sessionId: task.session.id, runtime: 'claude' }).record;
  const caller = gateway.authenticate(gateway.issue(run.id, 'coordinator', 60_000))!;
  const { planId } = (await gateway.call(caller, 'propose_plan', { title: '计划', goal: '目标', nodes: [{ key, role: 'developer', title: key, goal, dependsOn: [] }] })) as { planId: string };
  return [planId, store.plans.getPlan(planId)!.version];
}
