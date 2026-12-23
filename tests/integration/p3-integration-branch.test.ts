/**
 * P3-06 验收（离线，真实的临时 git 仓库）：计划确认时建任务集成分支；节点通过闸门后先在临时 worktree 出候选合并提交，
 * 再快进集成分支；下游节点从集成分支最新提交建 worktree，看得到上游的改动；冲突时集成分支不动、节点交给人，
 * 可以交回开发助手重做或人工处理后重试。用户自己的分支始终不动。
 * 执行器是测试里的模拟：工作 Run 写哪些文件由测试决定，审阅 Run 自动经 MCP 交「通过」。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { IntegrationService, McpGateway, PlanService, ReviewGate, RunSupervisor, TaskGraphScheduler, TaskService } from '@paldock/application';
import type { PersistentEvent, PlanNodeInput, RunStartRequest, RuntimeAdapter, RuntimeEvent, SubtaskRecord } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { reportGoalMet } from './fake-handoff.js';

interface FakeRun {
  request: RunStartRequest;
  title: string;
  ended: boolean;
  succeed(files?: Record<string, string>): void;
}

/** 工作 Run 由测试结束；审阅 Run 自动交「通过」后结束。 */
class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  readonly runs: FakeRun[] = [];
  /** 为真时审阅 Run 先不交结论，放进 held，由测试调用。 */
  holdReviews = false;
  readonly held: (() => void)[] = [];
  /** 被中断的工作 Run（分支保护测试看「哪些进程实际停止了」）。 */
  readonly cancelled: FakeRun[] = [];
  constructor(private readonly approve: (token: string) => void) {}

  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }

  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const review = /请审阅子任务「(.+?)」/.test(request.prompt);
    const title = /你负责的子任务：(.+)/.exec(request.prompt)?.[1] ?? /子任务的目标：\n(.+)/.exec(request.prompt)?.[1] ?? '?';
    const run: FakeRun = {
      request,
      title: review ? `审阅:${title}` : title,
      ended: false,
      succeed: (files = {}) => {
        if (run.ended) return;
        run.ended = true;
        for (const [path, content] of Object.entries(files)) {
          mkdirSync(dirname(join(request.cwd, path)), { recursive: true });
          writeFileSync(join(request.cwd, path), content);
        }
        begin();
        if (!review) reportGoalMet(gateway, request);
        onEvent({ type: 'completed', finalMessage: `${title} 完成` });
      },
    };
    this.runs.push(run);
    // 真实执行器总是先报 thread / turn 再报完成：测试先调 succeed 时也先补上，不靠 setImmediate 的时序（macOS CI 上曾因此偶发失败）
    let begun = false;
    const begin = () => {
      if (begun) return;
      begun = true;
      onEvent({ type: 'thread', threadId: request.resumeThreadId ?? `thr_${request.runId}` });
      onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
    };
    setImmediate(() => {
      begin();
      if (review) {
        const finish = () => {
          this.approve(request.mcpServer!.env.PALDOCK_MCP_TOKEN!);
          run.succeed();
        };
        if (this.holdReviews) this.held.push(finish);
        else finish();
      }
    });
    return {
      cancel: async () => {
        if (run.ended) return;
        run.ended = true;
        this.cancelled.push(run);
        onEvent({ type: 'interrupted' });
      },
      respondApproval: () => {},
      dispose: async () => {},
    };
  }

  async checkTurn() {
    return { status: 'not_found' as const };
  }

  work(goal: string, count = 1): FakeRun | undefined {
    return this.runs.filter((r) => r.title === goal).at(count - 1);
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' }).trim();

let root: string;
let repo: string;
let dataRoot: string;
let initial: string;
let store: Store;
let runtime: FakeRuntime;
let supervisor: RunSupervisor;
let tasks: TaskService;
let plans: PlanService;
let integration: IntegrationService;
let gateway: McpGateway;
let workspaceId: string;
const logs: string[] = [];

async function setup() {
  root = mkdtempSync(join(tmpdir(), 'paldock-p3-int-'));
  repo = join(root, 'repo');
  dataRoot = join(root, 'data');
  mkdirSync(repo);
  mkdirSync(dataRoot);
  git(repo, 'init', '-q', '-b', 'main');
  // 本机全局 core.autocrlf=true 会把检出的文件换成 CRLF；测试按字节比对内容，这个仓库里关掉
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  // 准备命令生成的文件（依赖目录之类）应被忽略，不进节点的交付
  writeFileSync(join(repo, '.gitignore'), '.prepared\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  initial = git(repo, 'rev-parse', 'main');

  store = await openStore(':memory:');
  let scheduler!: TaskGraphScheduler;
  let gate!: ReviewGate;
  const publish = (batch: PersistentEvent[]) => {
    scheduler.onEvents(batch);
    gate.onEvents(batch);
  };
  const log = (message: string) => logs.push(message);
  gateway = new McpGateway({ store, publish, plans: () => plans });
  runtime = new FakeRuntime((token) => gateway.call(gateway.authenticate(token)!, 'submit_review', { decision: 'accept', requirementMet: true, reason: '对照原话做到了' }));
  supervisor = new RunSupervisor({
    store,
    runtimes: { claude: runtime },
    mcp: { gateway, server: (token) => ({ name: 'paldock', command: 'node', args: [], env: { PALDOCK_MCP_TOKEN: token } }) },
    dataRoot,
    publish,
    publishEphemeral: () => {},
    log,
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  integration = new IntegrationService({ store, supervisor, dataRoot, publish, log });
  gate = new ReviewGate({ store, supervisor, publish, log, integration });
  plans = new PlanService({ store, scheduler, integration, publish });
  tasks = new TaskService({ store, supervisor, scheduler, integration, dataRoot, publish });
  workspaceId = store.tasks.ensureWorkspace('repo', repo).id;
}

afterEach(async () => {
  await supervisor?.stop();
  await integration?.idle();
  // 合并、调度、闸门都不应该出错（日志里的失败）
  expect(logs.filter((l) => /failed/.test(l) && !/finished: failed/.test(l)).join(' / ')).toBe('');
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  logs.length = 0;
});

async function confirmPlan(nodes: Partial<PlanNodeInput>[]): Promise<string> {
  const coord = store.tasks.createTask({ workspaceId, title: '协调', goal: 'g', role: 'coordinator', checkCommand: null, checkConfirmed: false, idempotencyKey: `c-${Math.random()}` }).record;
  const run = store.runs.createRun({ subtaskId: coord.subtask.id, sessionId: coord.session.id, runtime: 'claude' }).record;
  const caller = gateway.authenticate(gateway.issue(run.id, 'coordinator', 60_000))!;
  const { taskId, planId } = await gateway.call(caller, 'propose_plan', {
    title: '加记住我',
    goal: '给登录页加「记住我」',
    nodes: nodes.map((n) => ({ role: 'developer', title: `做 ${n.key}`, goal: `做 ${n.key}`, ...n })),
  }) as { taskId: string; planId: string };
  await plans.confirm(planId, store.plans.getPlan(planId)!.version);
  return taskId;
}

async function until<T>(read: () => T, ok: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}（当前 ${JSON.stringify(value)}；日志 ${logs.join(' / ')}）`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const node = (taskId: string, key: string): SubtaskRecord => store.tasks.listSubtasks(taskId).find((s) => s.nodeKey === key)!;
const started = (goal: string, count = 1) => until(() => runtime.work(goal, count), (r) => r !== undefined, `${goal} 第 ${count} 次开始`).then((r) => r!);
const integrationHead = (taskId: string) => git(repo, 'rev-parse', store.tasks.getTask(taskId)!.integrationBranch!);

describe('P3 任务集成分支', () => {
  it('确认时建集成分支；节点依次合入，下游从集成分支出发看得到上游的改动；你的分支不动', async () => {
    await setup();
    const taskId = await confirmPlan([{ key: 'a', paths: ['src'] }, { key: 'b', dependsOn: ['a'], paths: ['src'] }]);
    const task = store.tasks.getTask(taskId)!;
    expect(task.integrationBranch).toMatch(/^paldock\/[0-9a-f]{12}$/);
    expect(task.integrationBase).toBe(initial);
    expect(git(task.integrationWorktree!, 'rev-parse', 'HEAD')).toBe(initial);

    (await started('做 a')).succeed({ 'src/a.ts': 'export const a = 1;\n' });
    await until(() => node(taskId, 'a').status, (s) => s === 'succeeded', 'a 合入');
    const afterA = integrationHead(taskId);
    expect(afterA).not.toBe(initial);
    // 候选合并提交：第一父提交是原集成分支 HEAD，第二父提交是节点交付的提交
    expect(git(repo, 'rev-parse', `${afterA}^1`)).toBe(initial);
    expect(git(repo, 'rev-parse', `${afterA}^2`)).toBe(store.runs.getResult(store.runs.latestRun(node(taskId, 'a').id)!.id)!.commitSha);
    expect(store.merges.latestOf(node(taskId, 'a').id)).toMatchObject({ phase: 'done', targetOld: initial, candidateSha: afterA });

    // 下游 b 的 worktree 从集成分支最新提交建，看得到 a 的改动
    const b = await started('做 b');
    expect(node(taskId, 'b').baseCommit).toBe(afterA);
    expect(readFileSync(join(b.request.cwd, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(b.request.prompt).toMatch(/工作方式：独立 worktree[\s\S]*你要验证的是提交 [0-9a-f]{40}/);
    b.succeed({ 'src/b.ts': 'export const b = 2;\n' });
    await until(() => store.tasks.getTask(taskId)!.status, (s) => s === 'succeeded', '任务成功');

    const head = integrationHead(taskId);
    expect(git(repo, 'rev-parse', `${head}^1`)).toBe(afterA);
    // 集成 worktree 跟着快进，两份改动都在
    const worktree = store.tasks.getTask(taskId)!.integrationWorktree!;
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(head);
    expect(existsSync(join(worktree, 'src/a.ts')) && existsSync(join(worktree, 'src/b.ts'))).toBe(true);
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    // 你自己的分支和工作区没动；临时 worktree 已清理
    expect(git(repo, 'rev-parse', 'main')).toBe(initial);
    expect(git(repo, 'status', '--porcelain')).toBe('');
    // git 在 Windows 上也用正斜杠列 worktree：两边统一成正斜杠再比，免得在 Windows 上恒真
    expect(git(repo, 'worktree', 'list').replaceAll('\\', '/')).not.toContain('data/merges');
  });

  it('冲突：集成分支不动，节点交给人并写明冲突文件；交回开发助手在集成分支最新提交上解决后合入', async () => {
    await setup();
    const taskId = await confirmPlan([{ key: 'a' }, { key: 'b' }]);
    const [a, b] = await Promise.all([started('做 a'), started('做 b')]);
    a.succeed({ 'README.md': '# demo\nA 的说明\n' });
    await until(() => node(taskId, 'a').status, (s) => s === 'succeeded', 'a 合入');
    const afterA = integrationHead(taskId);

    b.succeed({ 'README.md': '# demo\nB 的说明\n' });
    await until(() => node(taskId, 'b').gateStage, (s) => s === 'human', 'b 交给人');
    expect(node(taskId, 'b')).toMatchObject({ status: 'review', statusReason: '合并到集成分支冲突：README.md' });
    expect(store.merges.latestOf(node(taskId, 'b').id)).toMatchObject({ phase: 'conflict', conflictFiles: ['README.md'], targetOld: afterA });
    expect(integrationHead(taskId)).toBe(afterA);
    expect(store.attention.list()).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'review', taskId })]));
    const view = tasks.getTask(taskId).plan!.nodes.find((n) => n.node.key === 'b')!;
    expect(view).toMatchObject({ merge: { phase: 'conflict' }, actions: { review: true } });

    await integration.redo(node(taskId, 'b').id, node(taskId, 'b').version);
    const redo = await started('做 b', 2);
    expect(redo.request.prompt).toContain('README.md');
    expect(redo.request.resumeThreadId).toBe(`thr_${b.request.runId}`);
    expect(node(taskId, 'b')).toMatchObject({ status: 'running', baseCommit: afterA, reworkCount: 1 });
    // 节点 worktree 里已经合进集成分支的最新提交，冲突文件带冲突标记
    expect(readFileSync(join(redo.request.cwd, 'README.md'), 'utf8')).toMatch(/<<<<<<<[\s\S]*(A 的说明[\s\S]*B 的说明|B 的说明[\s\S]*A 的说明)[\s\S]*>>>>>>>/);

    redo.succeed({ 'README.md': '# demo\nA 的说明\nB 的说明\n' });
    await until(() => store.tasks.getTask(taskId)!.status, (s) => s === 'succeeded', '任务成功');
    const worktree = store.tasks.getTask(taskId)!.integrationWorktree!;
    expect(readFileSync(join(worktree, 'README.md'), 'utf8')).toBe('# demo\nA 的说明\nB 的说明\n');
    // 交付范围按新基线核对：只算 b 自己的改动
    expect(store.runs.getResult(store.runs.latestRun(node(taskId, 'b').id)!.id)!.diffStat).toContain('README.md');
    expect(git(repo, 'rev-parse', 'main')).toBe(initial);
  });

  it('冲突后人工处理：你在节点 worktree 里改好提交，再点重试合并', async () => {
    await setup();
    const taskId = await confirmPlan([{ key: 'a' }, { key: 'b' }]);
    const [a, b] = await Promise.all([started('做 a'), started('做 b')]);
    a.succeed({ 'README.md': '# A\n' });
    await until(() => node(taskId, 'a').status, (s) => s === 'succeeded', 'a 合入');
    b.succeed({ 'README.md': '# B\n' });
    await until(() => node(taskId, 'b').gateStage, (s) => s === 'human', 'b 交给人');

    // 你自己处理：在节点 worktree 里合进集成分支、取 A 和 B 的并集后提交
    const wt = node(taskId, 'b').worktreePath!;
    try {
      git(wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', integrationHead(taskId));
    } catch {
      // 预期会冲突
    }
    writeFileSync(join(wt, 'README.md'), '# A + B\n');
    git(wt, 'add', '-A');
    git(wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', '手动解决冲突');

    await tasks.decideReview(node(taskId, 'b').id, node(taskId, 'b').version, 'accept');
    await until(() => store.tasks.getTask(taskId)!.status, (s) => s === 'succeeded', '任务成功');
    expect(readFileSync(join(store.tasks.getTask(taskId)!.integrationWorktree!, 'README.md'), 'utf8')).toBe('# A + B\n');
    expect(store.merges.latestOf(node(taskId, 'b').id)).toMatchObject({ phase: 'done' });
  });

  it('审阅通过的是 A，审阅期间节点分支又多了 B：B 不会被自动合入，交给你；你确认后才合当前的提交（Codex 复审）', async () => {
    await setup();
    runtime.holdReviews = true;
    const taskId = await confirmPlan([{ key: 'a', paths: ['src'] }]);
    (await started('做 a')).succeed({ 'src/a.ts': 'a\n' });
    await until(() => runtime.held.length, (n) => n === 1, '审阅开始');
    const a = node(taskId, 'a');
    // 审阅期间节点分支上多了一个没审过的提交
    writeFileSync(join(a.worktreePath!, 'src', 'b.ts'), 'b\n');
    git(a.worktreePath!, 'add', '-A');
    git(a.worktreePath!, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'B');
    runtime.held.shift()!();
    await until(() => node(taskId, 'a').gateStage, (g) => g === 'human', '交给人');
    expect(node(taskId, 'a').statusReason ?? '').toMatch(/验收之后又有新提交/);
    expect(integrationHead(taskId)).toBe(initial);
    // 你在桌面上确认：合节点分支当前的提交（含 B）
    await tasks.decideReview(a.id, node(taskId, 'a').version, 'accept');
    await until(() => node(taskId, 'a').status, (st) => st === 'succeeded', '你确认后合入');
    expect(git(repo, 'ls-tree', '-r', '--name-only', integrationHead(taskId))).toContain('src/b.ts');
  });

  it('合并时出了不是冲突的 git 错误（快进被挡住）：操作记失败、节点交给人，不卡住', async () => {
    await setup();
    const taskId = await confirmPlan([{ key: 'a' }]);
    // 集成 worktree 里有一个没提交的同名文件：快进会被 git 拒绝（会覆盖未跟踪文件）
    writeFileSync(join(store.tasks.getTask(taskId)!.integrationWorktree!, 'a.txt'), '挡路\n');
    (await started('做 a')).succeed({ 'a.txt': 'a\n' });
    await until(() => node(taskId, 'a').gateStage, (s) => s === 'human', '交给人');
    expect(node(taskId, 'a').statusReason).toMatch(/^合并到集成分支时出错：/);
    expect(store.merges.latestOf(node(taskId, 'a').id)).toMatchObject({ phase: 'check_failed' });
    logs.length = 0; // 这次出错是故意的
  });

  it('集成检查在候选提交上跑：失败时集成分支不动、交给人', async () => {
    await setup();
    // 检查要求 src/a.ts 和 src/b.ts 不能同时存在：各自单独都通过，合到一起才失败
    const check = { executable: process.execPath, args: ['-e', "const f=require('fs');process.exit(f.existsSync('src/a.ts')&&f.existsSync('src/b.ts')?1:0)"] };
    const taskId = await confirmPlan([
      { key: 'a', check },
      { key: 'b', check },
    ]);
    const [a, b] = await Promise.all([started('做 a'), started('做 b')]);
    a.succeed({ 'src/a.ts': 'a\n' });
    await until(() => node(taskId, 'a').status, (s) => s === 'succeeded', 'a 合入');
    const afterA = integrationHead(taskId);
    b.succeed({ 'src/b.ts': 'b\n' });
    await until(() => node(taskId, 'b').gateStage, (s) => s === 'human', 'b 交给人');
    expect(node(taskId, 'b').statusReason).toMatch(/^集成检查没通过：.*（退出码 1）$/);
    expect(store.merges.latestOf(node(taskId, 'b').id)).toMatchObject({ phase: 'check_failed' });
    expect(integrationHead(taskId)).toBe(afterA);
    // b 自己的检查（单独在它的 worktree 里）是通过的
    expect(store.runs.getResult(store.runs.latestRun(node(taskId, 'b').id)!.id)!.checkStatus).toBe('passed');
  });
});

describe('worktree 准备命令', () => {
  const marker = (counter: string) => ({
    executable: process.execPath,
    args: ['-e', `const f=require('fs');f.writeFileSync('.prepared','1');f.appendFileSync(${JSON.stringify(counter)},'x')`],
  });
  const needsMarker = { executable: process.execPath, args: ['-e', "process.exit(require('fs').existsSync('.prepared')?0:1)"] };

  it('节点 worktree 和合并候选在跑检查前各准备一次', async () => {
    await setup();
    const counter = join(root, 'prepare-count');
    const ws = store.tasks.getWorkspace(workspaceId)!;
    tasks.setPrepareCommand(ws.id, ws.version, marker(counter));
    const taskId = await confirmPlan([{ key: 'a', check: needsMarker }]);
    (await started('做 a')).succeed({ 'src/a.ts': 'a\n' });
    await until(() => node(taskId, 'a').status, (s) => s === 'succeeded', 'a 合入');
    const result = store.runs.getResult(store.runs.latestRun(node(taskId, 'a').id)!.id)!;
    expect(result).toMatchObject({ prepareStatus: 'passed', checkStatus: 'passed' });
    expect(node(taskId, 'a').preparedAt).not.toBeNull();
    // 节点 worktree 一次 + 合并候选一次
    expect(readFileSync(counter, 'utf8')).toBe('xx');
    // 准备命令的产物被忽略，没进集成分支
    expect(git(store.tasks.getTask(taskId)!.integrationWorktree!, 'ls-files')).not.toContain('.prepared');
  });

  it('准备命令失败：检查不跑，节点交给人，原因写「准备命令失败」', async () => {
    await setup();
    const ws = store.tasks.getWorkspace(workspaceId)!;
    tasks.setPrepareCommand(ws.id, ws.version, { executable: process.execPath, args: ['-e', 'process.exit(7)'] });
    const taskId = await confirmPlan([{ key: 'a', check: needsMarker }]);
    (await started('做 a')).succeed({ 'src/a.ts': 'a\n' });
    await until(() => node(taskId, 'a').gateStage, (s) => s === 'human', '交给人');
    expect(node(taskId, 'a')).toMatchObject({ statusReason: '准备命令失败', preparedAt: null });
    expect(store.runs.getResult(store.runs.latestRun(node(taskId, 'a').id)!.id)).toMatchObject({ prepareStatus: 'failed', checkExitCode: 7 });
    expect(runtime.runs.filter((r) => r.title.startsWith('审阅'))).toEqual([]);
  });
});

describe('当前工作区方式（默认在当前仓库协作，2026-11-26 已定）', () => {
  const setCurrent = () => {
    const ws = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setWorkspaceMode(ws.id, ws.version, 'current');
  };

  it('开发、测试、审阅都在项目目录里：不建集成分支、不合并、不提交，测试看得到开发还没提交的改动；你的暂存区不动', async () => {
    await setup();
    setCurrent();
    writeFileSync(join(repo, 'mine.txt'), '我暂存的\n');
    git(repo, 'add', 'mine.txt');
    const cached = git(repo, 'diff', '--cached');
    const taskId = await confirmPlan([
      { key: 'a', paths: ['src'] },
      { key: 'b', role: 'tester', dependsOn: ['a'], paths: ['src'] },
    ]);
    expect(store.tasks.getTask(taskId)!.integrationBranch).toBeNull();
    const a = await started('做 a');
    expect(a.request.cwd).toBe(repo);
    a.succeed({ 'src/a.ts': 'export const a = 1;\n' });
    const b = await started('做 b');
    expect(b.request.cwd).toBe(repo);
    expect(readFileSync(join(b.request.cwd, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
    b.succeed({ 'src/a.test.ts': 'test\n' });
    await until(() => store.tasks.getTask(taskId)!.status, (s) => s === 'succeeded', '任务成功');
    // 没有提交、没有合并：改动都在你的工作区里，HEAD 没动，你暂存的内容原样
    expect(git(repo, 'rev-parse', 'main')).toBe(initial);
    expect(git(repo, 'diff', '--cached')).toBe(cached);
    expect(git(repo, 'status', '--porcelain')).toContain('src/');
    expect(subtaskWorktrees(taskId)).toEqual([null, null]);
  });

  it('同一个项目里在项目目录干活的 Run 一律排队：两个没有依赖的节点一个一个来', async () => {
    await setup();
    setCurrent();
    await confirmPlan([{ key: 'p', paths: ['src'] }, { key: 'q', paths: ['src'] }]);
    await until(() => runtime.runs.length, (n) => n >= 1, '第一个开始');
    await new Promise((r) => setTimeout(r, 150));
    expect(runtime.runs.filter((r) => !r.ended)).toHaveLength(1);
    runtime.runs[0]!.succeed({ 'src/p.ts': 'p\n' });
    await until(() => runtime.runs.filter((r) => !r.title.startsWith('审阅')).length, (n) => n === 2, '第二个在第一个（和它的审阅）结束后开始');
  });
});

describe('暂存区保护（0.3.7）', () => {
  const setCurrent = () => {
    const ws = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setWorkspaceMode(ws.id, ws.version, 'current');
  };

  it('这一轮里暂存区变了（执行器沙箱里绕过拦截的 git add）：结束时暂停项目、记下通知，不自动恢复', async () => {
    await setup();
    setCurrent();
    await confirmPlan([{ key: 'a', paths: ['src'] }]);
    const a = await started('做 a');
    writeFileSync(join(repo, 'staged-by-agent.txt'), 'x\n');
    git(repo, 'add', 'staged-by-agent.txt');
    a.succeed({ 'src/a.ts': 'a\n' });
    await until(() => store.tasks.getWorkspace(workspaceId)!.pausedReason, (r) => r !== null, '暂停');
    expect(store.tasks.getWorkspace(workspaceId)!.pausedReason).toMatch(/^这一轮里 git 暂存的改动变了（staged-by-agent.txt），先暂停/);
    // 不自动恢复：还在暂存区里
    expect(git(repo, 'diff', '--cached', '--name-only')).toBe('staged-by-agent.txt');
  });

  it('有未解决的合并冲突（git write-tree 失败）：不开始这一轮，原因照实写明，不当成「暂存区没变」', async () => {
    await setup();
    setCurrent();
    git(repo, 'checkout', '-q', '-b', 'side');
    writeFileSync(join(repo, 'README.md'), 'side\n');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', 'side');
    git(repo, 'checkout', '-q', 'main');
    writeFileSync(join(repo, 'README.md'), 'main\n');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', 'main');
    expect(() => git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', 'side')).toThrow();
    const taskId = await confirmPlan([{ key: 'a', paths: ['src'] }]);
    const reason = await until(
      () => store.tasks.listSubtasks(taskId)[0]!.statusReason,
      (r) => r !== null && /暂存区/.test(r),
      '节点停下并写明原因',
    );
    expect(reason).toMatch(/读不出暂存区（git write-tree 失败/);
    expect(runtime.runs).toHaveLength(0);
  });
});

function subtaskWorktrees(taskId: string): (string | null)[] {
  return store.tasks.listSubtasks(taskId).map((s) => s.worktreePath);
}

describe('分支保护（默认在当前仓库协作，2026-11-26 已定）', () => {
  it('执行中你在 IDE 里切了分支：中断这一轮（含正在跑的进程）、暂停项目写入、记下原因；在新分支上继续后接着跑', async () => {
    await setup();
    const ws = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setWorkspaceMode(ws.id, ws.version, 'current');
    const taskId = await confirmPlan([{ key: 'a', paths: ['src'] }, { key: 'b', paths: ['src'] }]);
    const a = await started('做 a');
    // 助手写到一半，你切了分支
    writeFileSync(join(repo, 'src-half.txt'), 'half\n');
    git(repo, 'checkout', '-q', '-b', 'other');
    await until(() => node(taskId, 'a').status, (s) => s === 'blocked', 'a 被中断');
    expect(node(taskId, 'a').statusReason).toBe('分支变了，已暂停');
    expect(runtime.cancelled).toContain(a);
    expect(store.tasks.getWorkspace(workspaceId)!.pausedReason).toBe('项目的分支从 main 换成了 other，PalDock 暂停了助手改文件');
    // 暂停期间 b 不开始
    await new Promise((r) => setTimeout(r, 200));
    expect(runtime.work('做 b')).toBeUndefined();
    // 你选「在新分支上继续」：b 在 other 上开始
    tasks.resumeWorkspace(workspaceId, 'continue');
    const b = await started('做 b');
    expect(b.request.cwd).toBe(repo);
    expect(store.tasks.getWorkspace(workspaceId)!.pausedReason).toBeNull();
    b.succeed({ 'src/b.ts': 'b\n' });
    await until(() => node(taskId, 'b').status, (s) => s === 'succeeded', 'b 完成');
  });

  it('分离 HEAD 时不开始在项目目录里改', async () => {
    await setup();
    const ws = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setWorkspaceMode(ws.id, ws.version, 'current');
    git(repo, 'checkout', '-q', '--detach');
    const taskId = await confirmPlan([{ key: 'a', paths: ['src'] }]);
    await until(() => node(taskId, 'a').status, (s) => s === 'blocked', 'a 没开始');
    expect(node(taskId, 'a').statusReason).toBe('项目现在没有停在任何分支上，请先切到一个分支再让助手改');
    expect(runtime.runs).toHaveLength(0);
    logs.length = 0;
  });
});
