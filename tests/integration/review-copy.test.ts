/**
 * 审阅那一轮放进一次性副本（第二段原型，review_copy 组，评估开关后面；设计 isolation/review-in-copy-design-2026-12-16.md，监督线程 2026-12-16 定）。
 * 模拟执行器由测试控制：工作 Run 写哪些文件、何时结束；审阅 Run 在自己的 cwd（副本）里写什么、要什么审批、交什么结论。
 * 覆盖：两种工作区方式下副本里是什么、审阅写的东西不进开发助手的目录和项目目录、改动分两类记审计、改了已跟踪文件时通过交给你、
 * 副本里的审批（命令按自己目录里的规则、改文件工具拒绝并说明、git 写拒绝）、Codex 用 workspace-write、依赖认链接复制、
 * 没依赖时跑准备命令、建不出副本时的退回、启动时清残留、开关关着时和原来一样。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { cleanCopies, IntegrationService, McpGateway, PlanService, outsideChanges, ReviewGate, RunSupervisor, setEvalGroups, TaskGraphScheduler, watchOutside } from '@paldock/application';
import type { CheckCommand, EvalGroup, GitOpRecord, HostedProcessRecord, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeApprovalRequest, RuntimeEvent, SubtaskRecord } from '@paldock/contracts';
import { joinHunks, splitDiff } from '@paldock/domain';
import { linksInto } from '@paldock/platform';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { reportGoalMet } from './fake-handoff.js';

type Executor = 'claude' | 'codex';
interface FakeRun {
  request: RunStartRequest;
  runtime: Executor;
  title: string;
  ended: boolean;
  /** 拒绝时宿主给执行器的话。 */
  denyMessages: string[];
  succeed(files?: Record<string, string>): void;
  ask(request: Omit<RuntimeApprovalRequest, 'nativeRequestId'>): Promise<string>;
}

class FakeRuntime implements RuntimeAdapter {
  readonly runs: FakeRun[] = [];
  constructor(readonly name: Executor) {}
  async discover() {
    return { runtime: this.name, available: true, capabilities: { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false } };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const reviewed = /请审阅子任务「(.+?)」/.exec(request.prompt)?.[1];
    const decisions = new Map<string, (decision: string) => void>();
    const run: FakeRun = {
      request,
      runtime: this.name,
      title: reviewed ? `审阅:${reviewed}` : '工作',
      ended: false,
      denyMessages: [],
      ask: (what) =>
        new Promise<string>((done) => {
          const id = `perm_${Math.random()}`;
          decisions.set(id, done);
          onEvent({ type: 'approval_request', request: { ...what, nativeRequestId: id } });
        }),
      succeed: (files = {}) => {
        run.ended = true;
        for (const [path, content] of Object.entries(files)) {
          mkdirSync(dirname(join(request.cwd, path)), { recursive: true });
          writeFileSync(join(request.cwd, path), content);
        }
        reportGoalMet(gateway, request);
        onEvent({ type: 'completed', finalMessage: '完成' });
      },
    };
    this.runs.push(run);
    onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
    onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
    return {
      cancel: async () => onEvent({ type: 'interrupted' }),
      respondApproval: (id: string, decision: string, message?: string) => {
        if (message) run.denyMessages.push(message);
        decisions.get(id)?.(decision);
      },
      dispose: async () => {},
    };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' });
const windows = process.platform === 'win32';

let root: string;
let repo: string;
let dataRoot: string;
let store: Store;
let runtimes: Record<Executor, FakeRuntime>;
let supervisor: RunSupervisor;
let gateway: McpGateway;
let integration: IntegrationService;
let workspaceId: string;
const logs: string[] = [];

async function setup(mode: 'worktree' | 'current', groups: EvalGroup[] = ['review_copy'], prepare: CheckCommand | null = null) {
  setEvalGroups(groups);
  root = mkdtempSync(join(tmpdir(), 'paldock-review-copy-'));
  repo = join(root, 'repo');
  dataRoot = join(root, 'data');
  mkdirSync(repo);
  mkdirSync(dataRoot);
  git(repo, 'init', '-q', '-b', 'main');
  // Windows 上的 git 默认检出成 CRLF；这里比的是内容
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  writeFileSync(join(repo, 'old.txt'), 'old\n');
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n.env\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  store = await openStore(':memory:');
  runtimes = { claude: new FakeRuntime('claude'), codex: new FakeRuntime('codex') };
  let scheduler!: TaskGraphScheduler;
  let gate!: ReviewGate;
  const publish = (batch: PersistentEvent[]) => {
    scheduler.onEvents(batch);
    gate.onEvents(batch);
  };
  const log = (message: string) => logs.push(message);
  gateway = new McpGateway({ store, publish, plans: () => plans });
  supervisor = new RunSupervisor({
    store,
    runtimes,
    mcp: { gateway, server: (token) => ({ name: 'paldock', command: 'node', args: [], env: { PALDOCK_MCP_TOKEN: token } }) },
    dataRoot,
    publish,
    publishEphemeral: () => {},
    log,
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  integration = new IntegrationService({ store, supervisor, dataRoot, publish, log });
  gate = new ReviewGate({ store, supervisor, publish, log, integration, limits: { maxAutoReworks: 2 }, dataRoot });
  const plans = new PlanService({ store, scheduler, publish });
  workspaceId = store.tasks.ensureWorkspace('repo', repo).id;
  const ws = store.tasks.getWorkspace(workspaceId)!;
  if (mode === 'current') store.tasks.setWorkspaceMode(ws.id, ws.version, 'current');
  if (prepare) store.tasks.setPrepareCommand(workspaceId, store.tasks.getWorkspace(workspaceId)!.version, prepare);
  return plans;
}

afterEach(async () => {
  setEvalGroups([]);
  await supervisor?.stop();
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  logs.length = 0;
});

async function until<T>(read: () => T, ok: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}（当前 ${JSON.stringify(value)}；日志 ${logs.join(' / ')}）`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** 一个开发节点：确认计划、开发那一轮写 files 交付，等审阅那一轮起来（审阅用 reviewer 的执行器）。 */
async function deliver(plans: PlanService, files: Record<string, string>, reviewer: Executor = 'claude'): Promise<{ dev: SubtaskRecord; work: FakeRun; review: FakeRun }> {
  store.agents.setOverride(workspaceId, 'developer', 'claude');
  store.agents.setOverride(workspaceId, 'reviewer', reviewer);
  const coord = store.tasks.createTask({ workspaceId, title: '协调', goal: 'g', role: 'coordinator', checkCommand: null, checkConfirmed: false, idempotencyKey: `c-${Math.random()}` }).record;
  const run = store.runs.createRun({ subtaskId: coord.subtask.id, sessionId: coord.session.id, runtime: 'claude' }).record;
  const caller = gateway.authenticate(gateway.issue(run.id, 'coordinator', 60_000))!;
  const { taskId, planId } = (await gateway.call(caller, 'propose_plan', { title: '报告', goal: '写报告', nodes: [{ key: 'dev', role: 'developer', title: '实现', goal: '写报告' }] })) as { taskId: string; planId: string };
  await plans.confirm(planId, store.plans.getPlan(planId)!.version);
  const work = await until(() => runtimes.claude.runs.find((r) => r.title === '工作'), Boolean, '开发那一轮开始');
  work!.succeed(files);
  const review = await until(() => runtimes[reviewer].runs.find((r) => r.title === '审阅:实现'), Boolean, '审阅那一轮开始');
  const dev = store.tasks.listSubtasks(taskId).find((s) => s.nodeKey === 'dev')!;
  await until(() => supervisor.liveRunOf(dev.id)?.ready, Boolean, '审阅那一轮开好');
  return { dev, work: work!, review: review! };
}

function submitReview(run: FakeRun, decision: 'accept' | 'rework') {
  const caller = gateway.authenticate(run.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
  gateway.call(caller, 'submit_review', { decision, requirementMet: decision === 'accept', reason: '对照原话看过' });
}
const audit = (runId: string, action: string) => store.audit.ofActor(`run:${runId}`, action);
const copyOf = (review: FakeRun) => join(dataRoot, 'copies', review.request.runId);
/** 登记里写的是真实路径（Windows 的短名、macOS 的链接都解开了），按目录名认：副本的目录名就是 Run 的编号。 */
const registered = () => git(repo, 'worktree', 'list', '--porcelain');
/** 等宿主把副本清完：目录没了说明已经在清，stop() 会等后台的注销做完。清的时候不读登记（Windows 上会撞上，读不了 commondir）。 */
async function copyCleaned(copy: string): Promise<void> {
  await until(() => existsSync(copy), (e) => !e, '副本删掉');
  await supervisor.stop();
}
const command = (cmd: string, cwd: string) => ({ kind: 'command' as const, summary: `运行：${cmd}`, command: cmd, cwd, detail: cmd });

describe('审阅放进一次性副本（review_copy）', () => {
  it('独立 worktree 方式：副本是被审的提交；审阅在副本里写的东西不进开发助手的目录，改动分两类记审计；结束后副本删掉、登记也清掉', async () => {
    const plans = await setup('worktree');
    const { dev, review } = await deliver(plans, { 'src/report.md': '# 报告\n' });
    const copy = copyOf(review);
    expect(review.request.cwd).toBe(copy);
    expect(readFileSync(join(copy, 'src/report.md'), 'utf8')).toBe('# 报告\n');
    expect(git(copy, 'rev-parse', 'HEAD').trim()).toBe(store.runs.getResult(store.runs.latestRun(dev.id)!.id)!.commitSha);
    expect(registered()).toContain(basename(copy));
    expect(audit(review.request.runId, 'review_copy.created')).toHaveLength(1);

    submitReview(review, 'rework');
    review.succeed({ 'src/report.md': '审阅改过\n', 'scratch/try.js': 'console.log(1)\n' });
    await until(() => existsSync(copy), (e) => !e, '副本删掉');
    const worktree = store.tasks.getSubtask(dev.id)!.worktreePath!;
    expect(readFileSync(join(worktree, 'src/report.md'), 'utf8')).toBe('# 报告\n');
    expect(existsSync(join(worktree, 'scratch'))).toBe(false);
    const [changed] = audit(review.request.runId, 'review_copy.changed');
    expect(changed).toMatchObject({ result: 'notice:review_copy_changed:tracked:1:added:1', target: '改了或删了已跟踪的文件：src/report.md；新建：scratch/try.js' });
    await copyCleaned(copy);
    expect(registered()).not.toContain(basename(copy));
  });

  it('改了已跟踪的文件还交「通过」：闸门不采纳，交给你（原因里列文件名）；只新建了文件的通过照常', async () => {
    let plans = await setup('worktree');
    let { dev, review } = await deliver(plans, { 'src/report.md': '# 报告\n' });
    submitReview(review, 'accept');
    review.succeed({ 'src/report.md': '审阅改过\n' });
    await until(() => store.tasks.getSubtask(dev.id)!.gateStage, (s) => s === 'human', '交给你');
    expect(store.db.get<{ reason: string }>(`SELECT json_extract(payload, '$.reason') AS reason FROM events WHERE type = 'gate.decided' AND aggregate_id = ? ORDER BY seq DESC LIMIT 1`, dev.id)!.reason).toContain('src/report.md');
    await supervisor.stop();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });

    plans = await setup('worktree');
    ({ dev, review } = await deliver(plans, { 'src/report.md': '# 报告\n' }));
    submitReview(review, 'accept');
    review.succeed({ 'scratch/try.js': 'console.log(1)\n' });
    await until(() => store.tasks.getSubtask(dev.id)!.status, (s) => s === 'succeeded', '通过');
    expect(audit(review.request.runId, 'review_copy.changed')[0]!.result).toBe('notice:review_copy_changed:tracked:0:added:1');
  });

  const gateReason = (id: string) => store.db.get<{ reason: string }>(`SELECT json_extract(payload, '$.reason') AS reason FROM events WHERE type = 'gate.decided' AND aggregate_id = ? ORDER BY seq DESC LIMIT 1`, id)!.reason;

  it.each(['worktree', 'current'] as const)('%s：审阅期间项目目录变了、没有别的写入方，通过不采纳，交给你并列出文件；没变的照常通过、不记', async (mode) => {
    const plans = await setup(mode);
    const { dev, review } = await deliver(plans, { 'src/report.md': '# 报告\n' });
    // 内联脚本里拼出来的绝对路径，放行之前认不出来（review-modes.test.ts 量到的），只能事后发现
    writeFileSync(join(repo, 'README.md'), '审阅从副本外面改的\n');
    submitReview(review, 'accept');
    review.succeed();
    await until(() => store.tasks.getSubtask(dev.id)!.gateStage, (s) => s === 'human', '交给你');
    expect(gateReason(dev.id)).toContain('项目目录 README.md');
    expect(audit(review.request.runId, 'review_copy.escaped')).toMatchObject([{ result: 'notice:review_copy_escaped:touched:1', target: '项目目录 README.md' }]);
  });

  it('审阅期间这一步自己的工作目录变了：不管有没有别的步骤在跑，都不采纳通过', async () => {
    const plans = await setup('worktree');
    const { dev, review } = await deliver(plans, { 'src/report.md': '# 报告\n' });
    store.processes.activeOfWorkspace = () => [{ status: 'running' } as HostedProcessRecord];
    writeFileSync(join(store.tasks.getSubtask(dev.id)!.worktreePath!, 'src/report.md'), '审阅改过\n');
    submitReview(review, 'accept');
    review.succeed();
    await until(() => store.tasks.getSubtask(dev.id)!.gateStage, (s) => s === 'human', '交给你');
    expect(gateReason(dev.id)).toContain('这一步的工作目录 src/report.md');
  });

  it('审阅期间项目目录变了、同时有别的写入方：记说不清，通过照常', async () => {
    const plans = await setup('worktree');
    const { dev, review } = await deliver(plans, { 'src/report.md': '# 报告\n' });
    store.processes.activeOfWorkspace = () => [{ status: 'running' } as HostedProcessRecord];
    writeFileSync(join(repo, 'README.md'), '不知道谁改的\n');
    submitReview(review, 'accept');
    review.succeed();
    await until(() => store.tasks.getSubtask(dev.id)!.status, (s) => s === 'succeeded', '通过');
    expect(audit(review.request.runId, 'review_copy.escaped')).toMatchObject([{ result: 'notice:review_copy_escaped:unclear:1' }]);
  });

  it('只有被忽略的文件变了：单独记一条，通过照常；链接指到的依赖目录不跟进去', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'paldock-linked-'));
    try {
      const plans = await setup('worktree');
      writeFileSync(join(repo, '.env'), 'A=1\n');
      symlinkSync(outside, join(repo, 'node_modules'), process.platform === 'win32' ? 'junction' : undefined);
      const { dev, review } = await deliver(plans, { 'src/report.md': '# 报告\n' });
      writeFileSync(join(repo, '.env'), 'A=changed\n');
      writeFileSync(join(outside, 'x.js'), 'x');
      submitReview(review, 'accept');
      review.succeed();
      await until(() => store.tasks.getSubtask(dev.id)!.status, (s) => s === 'succeeded', '通过');
      expect(audit(review.request.runId, 'review_copy.escaped')).toMatchObject([{ result: 'notice:review_copy_escaped:ignored:1', target: '项目目录 .env' }]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('上次没退干净的执行器还占着的副本不清，别的照清', async () => {
    await setup('worktree');
    for (const name of ['held', 'free']) mkdirSync(join(dataRoot, 'copies', name), { recursive: true });
    const { removed } = await cleanCopies(dataRoot, [repo], [join(dataRoot, 'copies', 'held')]);
    expect(removed).toEqual([join(dataRoot, 'copies', 'free')]);
    expect(existsSync(join(dataRoot, 'copies', 'held'))).toBe(true);
  });

  /** 用户自己的另一个工作树，目录暂时不在（移动硬盘拔掉了）；back 把目录放回来，看它还能不能用。 */
  function awayWorktree() {
    const [mine, away] = [join(root, 'mine'), join(root, 'away')];
    git(repo, 'worktree', 'add', '-q', '--detach', mine, 'HEAD');
    renameSync(mine, away);
    return () => {
      expect(registered()).toContain('/mine');
      renameSync(away, mine);
      expect(git(mine, 'status', '--porcelain')).toBe('');
    };
  }
  const leftCopy = (name: string) => {
    mkdirSync(join(dataRoot, 'copies'), { recursive: true });
    const path = join(dataRoot, 'copies', name);
    git(repo, 'worktree', 'add', '-q', '--detach', path, 'HEAD');
    return path;
  };

  it('审阅结束删副本：只注销这个副本，用户暂时不在的工作树登记还在、放回来照常能用', async () => {
    const plans = await setup('worktree');
    const back = awayWorktree();
    const { review } = await deliver(plans, { 'src/report.md': '# 报告\n' });
    submitReview(review, 'rework');
    review.succeed();
    await copyCleaned(copyOf(review));
    expect(registered()).not.toContain(basename(copyOf(review)));
    back();
  });

  it('审阅结束时登记注销不掉（被锁住）：登记留着，记日志，不影响这一轮', async () => {
    const plans = await setup('worktree');
    const { dev, review } = await deliver(plans, { 'src/report.md': '# 报告\n' });
    git(repo, 'worktree', 'lock', copyOf(review));
    submitReview(review, 'accept');
    review.succeed();
    await until(() => store.tasks.getSubtask(dev.id)!.status, (s) => s === 'succeeded', '通过');
    await until(() => logs.filter((l) => l.startsWith(`remove review copy ${copyOf(review)} failed`)), (l) => l.length === 1, '记日志');
    expect(registered()).toContain(basename(copyOf(review)));
  });

  it('启动时清副本：只注销清掉的那几个；目录早没了、只剩登记的也收掉；注销不掉的留着并列出来，下次再试', async () => {
    await setup('worktree');
    const back = awayWorktree();
    const [free, gone, locked] = [leftCopy('run_free'), leftCopy('run_gone'), leftCopy('run_locked')];
    rmSync(gone, { recursive: true, force: true });
    git(repo, 'worktree', 'lock', locked);
    const items = await integration.recover();
    expect(items).toContainEqual({ targetId: free, outcome: '清理审阅副本', detail: free });
    const stuck = items.filter((i) => i.outcome === '审阅副本没清掉');
    expect(stuck.map((i) => basename(i.targetId))).toEqual(['run_locked']);
    expect(registered()).toMatch(/run_locked/);
    expect(registered()).not.toMatch(/run_free|run_gone/);
    git(repo, 'worktree', 'unlock', locked);
    expect((await integration.recover()).filter((i) => i.outcome === '审阅副本没清掉')).toEqual([]);
    expect(registered()).not.toMatch(/run_/);
    back();
  });

  it('减掉按卡片撤回的：只免真撤了的那几块。只有撤回的不列；同一文件别处又改了、卡片上有但没勾的，照样列', async () => {
    await setup('worktree');
    const scratch = join(dataRoot, 'tmp');
    const middle = 'line\n'.repeat(25);
    const write = (name: string, head: string, tail: string) => writeFileSync(join(repo, name), `${head}\n${middle}${tail}\n`);
    for (const name of ['two.txt', 'other.txt']) write(name, '头', '尾');
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'files');
    for (const name of ['two.txt', 'other.txt']) write(name, '助手改的头', '助手改的尾');
    writeFileSync(join(repo, 'made.txt'), '助手新建的\n');
    git(repo, 'add', '-N', 'made.txt');
    const hunks = splitDiff(git(repo, 'diff'));
    git(repo, 'reset', '-q');
    const [before] = await watchOutside(repo, null, scratch);
    const op = { id: 'op1', kind: 'revert', request: { kind: 'revert', hunks: hunks.map((h) => ({ id: h.id, path: h.path, patch: joinHunks([h]) })) } } as unknown as GitOpRecord;
    const after = (done: typeof hunks | null) => outsideChanges(before!, [op], scratch, () => (done ? joinHunks(done) : null));
    const [head, tail] = hunks.filter((h) => h.path === 'two.txt');
    const made = hunks.find((h) => h.path === 'made.txt')!;

    write('two.txt', '头', '助手改的尾');
    expect(await after([head!])).toEqual([]);
    write('two.txt', '头', '尾');
    expect(await after([head!, tail!])).toEqual([]);
    // 新建的文件撤回就是删掉
    rmSync(join(repo, 'made.txt'));
    expect(await after([head!, tail!, made])).toEqual([]);
    expect(await after([head!, tail!])).toEqual(['made.txt']);
    // 只撤了头，尾却也变了
    expect(await after([head!, made])).toEqual(['two.txt']);
    write('two.txt', '头', '别人改的尾');
    expect(await after([head!, made])).toEqual(['two.txt']);
    // 卡片上列了 other.txt，但没勾
    write('two.txt', '头', '助手改的尾');
    write('other.txt', '头', '助手改的尾');
    expect(await after([head!, made])).toEqual(['other.txt']);
    // 找不到撤了什么：说不清，都列
    expect(await after(null)).toEqual(['made.txt', 'other.txt', 'two.txt']);
  });

  it('减掉 PalDock 自己按卡片做的提交和合并；合并以后又改过的、没有卡片的提交照样列出来', async () => {
    await setup('worktree');
    const scratch = join(dataRoot, 'tmp');
    const commit = (...args: string[]) => git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args);
    const op = (kind: 'commit' | 'merge') => ({ kind, request: { kind } }) as GitOpRecord;
    git(repo, 'checkout', '-q', '-b', 'side');
    writeFileSync(join(repo, 'side.txt'), 'side\n');
    git(repo, 'add', 'side.txt');
    commit('commit', '-q', '-m', 'side');
    git(repo, 'checkout', '-q', 'main');
    writeFileSync(join(repo, 'old.txt'), '审阅前就改了、没提交\n');
    const [before] = await watchOutside(repo, null, scratch);
    expect(await outsideChanges(before!, [], scratch)).toEqual([]);

    commit('commit', '-q', '-am', '卡片提交');
    expect(await outsideChanges(before!, [op('commit')], scratch)).toEqual([]);
    expect(await outsideChanges(before!, [], scratch)).toEqual(['HEAD']);
    commit('merge', '-q', '--no-edit', 'side');
    expect(await outsideChanges(before!, [op('commit'), op('merge')], scratch)).toEqual([]);
    writeFileSync(join(repo, 'side.txt'), '合并以后又改\n');
    writeFileSync(join(repo, 'new.txt'), 'x\n');
    expect(await outsideChanges(before!, [op('commit'), op('merge')], scratch)).toEqual(['new.txt', 'side.txt']);
  });

  it('当前工作区方式：副本的 HEAD 是开工时的工作区、工作区是交付时的（开工前就有的改动不在 git diff 里，被忽略的 .env 不带）；审阅不占项目、不给项目拍快照', async () => {
    const plans = await setup('current');
    writeFileSync(join(repo, 'README.md'), '# demo\n开工前就有的改动\n');
    writeFileSync(join(repo, '.env'), 'TOKEN=fake\n');
    const { review } = await deliver(plans, { 'src/report.md': '# 报告\n', 'old.txt': 'changed\n' });
    const copy = copyOf(review);
    expect(review.request.cwd).toBe(copy);
    expect(readFileSync(join(copy, 'README.md'), 'utf8')).toContain('开工前就有的改动');
    expect(readFileSync(join(copy, 'old.txt'), 'utf8')).toBe('changed\n');
    expect(existsSync(join(copy, '.env'))).toBe(false);
    expect(git(copy, 'diff', '--name-only').trim().split('\n')).toEqual(['old.txt']);
    expect(git(copy, 'status', '--porcelain', '--untracked-files=all').split('\n').filter(Boolean).sort()).toEqual([' M old.txt', '?? src/report.md']);
    expect(store.git.snapshot(review.request.runId)).toBeUndefined();
    // 项目目录和它的暂存区没被碰过
    expect(git(repo, 'diff', '--cached', '--name-only').trim()).toBe('');
    submitReview(review, 'rework');
    review.succeed({ 'old.txt': '审阅改过\n' });
    await until(() => existsSync(copy), (e) => !e, '副本删掉');
    expect(readFileSync(join(repo, 'old.txt'), 'utf8')).toBe('changed\n');
  });

  it('当前工作区方式退回返工后再审：第二次审阅的副本里 git diff 两次交付的改动都在（基线是这一步第一次工作的开工快照）', async () => {
    const plans = await setup('current');
    const { dev, review } = await deliver(plans, { 'src/report.md': '# 报告\n', 'old.txt': 'changed\n' });
    submitReview(review, 'rework');
    review.succeed();
    const rework = await until(() => runtimes.claude.runs.filter((r) => r.title === '工作')[1], Boolean, '返工那一轮开始');
    rework!.succeed({ 'src/second.md': '# 第二次\n', 'README.md': '# demo\n返工改的\n' });
    const again = await until(() => runtimes.claude.runs.filter((r) => r.title === '审阅:实现')[1], Boolean, '第二次审阅开始');
    await until(() => supervisor.liveRunOf(dev.id)?.ready, Boolean, '第二次审阅开好');
    const copy = copyOf(again!);
    expect(again!.request.cwd).toBe(copy);
    expect(git(copy, 'diff', '--name-only').trim().split('\n').sort()).toEqual(['README.md', 'old.txt']);
    expect(git(copy, 'status', '--porcelain', '--untracked-files=all').split('\n').filter(Boolean).sort()).toEqual([' M README.md', ' M old.txt', '?? src/report.md', '?? src/second.md']);
  });

  it('副本里的审批（Claude）：命令按可写角色在自己目录里的规则放行，改文件的工具照旧拒绝并告诉它用命令建临时文件，git 写一律拒绝，装依赖问你', async () => {
    const plans = await setup('worktree');
    const { review } = await deliver(plans, { 'src/report.md': '# 报告\n' });
    const cwd = review.request.cwd;
    const auto = () => store.db.all<{ result: string }>(`SELECT result FROM audit_log WHERE action = 'approval.auto' ORDER BY id`).map((r) => r.result);
    expect(await review.ask(command('node -e "console.log(require(\'fs\').readFileSync(\'src/report.md\',\'utf8\'))"', cwd))).toBe('allow_once');
    expect(await review.ask(command('npm run build', cwd))).toBe('allow_once');
    expect(await review.ask({ kind: 'file_change', summary: '写 tmp.txt', paths: [join(cwd, 'tmp.txt')], cwd })).toBe('deny');
    expect(review.denyMessages).toEqual(['PalDock 拒绝了这次改文件：审阅不能用改文件的工具。要临时文件就用命令在副本里建。']);
    expect(await review.ask(command('git commit -am x', cwd))).toBe('deny');
    expect(auto().slice(-4)).toEqual(['allow:run_command_in_worktree', 'allow:run_command_in_worktree', 'deny:readonly', 'deny:git_write']);
    // 往项目目录（同仓库的主工作树）里写：宿主禁止写路径，直接拒绝
    expect(await review.ask(command(`cp src/report.md ${join(repo, 'x.md')}`, cwd))).toBe('deny');
    expect(auto().at(-1)).toBe('deny:protected_path');
    const asked = review.ask(command('npm install left-pad', cwd));
    await until(() => store.db.get<{ n: number }>(`SELECT count(*) AS n FROM approvals WHERE status = 'pending'`)!.n, (n) => n === 1, '装依赖问你');
    void asked;
  });

  it('副本里的 git 是白名单（监督复审 a5ce68c 第 1、2 条）：只读判定认作只读的才放行；改共用仓库的、读 git 配置、fetch 都直接拒，不出卡片', async () => {
    const plans = await setup('worktree');
    const { review } = await deliver(plans, { 'src/report.md': '# 报告\n' });
    const cwd = review.request.cwd;
    const auto = () => store.db.all<{ result: string }>(`SELECT result FROM audit_log WHERE action = 'approval.auto' ORDER BY id DESC LIMIT 1`)[0]!.result;
    // 监督复审 dd796b8 B5：只扔错误输出的尾巴、看版本的放行
    for (const c of ['git status', 'git log --oneline -3', 'git diff HEAD~1', 'git show HEAD:src/report.md', 'git diff --stat && npm run build', 'git -C . status', 'git status 2>&1', 'git --version', 'git version', 'cat .gitignore', 'ls node_modules/simple-git']) {
      expect([c, await review.ask(command(c, cwd))]).toEqual([c, 'allow_once']);
    }
    // 监督探测 a5ce68c 时这些在副本里被直接放行或问你（review-copy-git-probe-a5ce68c.json），现在都拒
    const denied = [
      'git config user.name x',
      'git config --get user.name',
      'git remote add evil https://example.invalid/x.git',
      'git replace HEAD HEAD~1',
      'git fetch',
      'git pack-refs --all',
      'git checkout-index -a -f',
      'git sparse-checkout set src',
      'git lfs install',
      'git rev-parse HEAD > .git-head.txt',
      'git hash-object -w src/report.md',
      'git fast-import < /dev/null',
      'git maintenance run',
      'git rerere clear',
      'git remote -v',
      // 监督复审 dd796b8：B1 带横线、带后缀的程序名和 gitk；B2 变量里放 git；B3 转义和续行；B4 单独的回车、换页；B5 别的重定向照旧拒
      'git-lfs install --local',
      'git-receive-pack .',
      'git-upload-pack .',
      'gitk',
      'git-gui',
      'G=git; $G tag v1',
      "$g='git'; & $g tag v1",
      'set G=git& %G% tag v1',
      'git log 2>&1 > out.txt',
      'git log 2>/dev/null >> out.txt',
    ];
    for (const c of denied) {
      expect([c, await review.ask(command(c, cwd))]).toEqual([c, 'deny']);
      expect([c, auto()]).toEqual([c, 'deny:copy_git']);
    }
    // P5 的 git 识别第二轮（88287e4a）以后，这几条先被 isGitWrite 认出来：照样拒，结果码是 git_write
    for (const c of [
      'git branch newb',
      'git notes add -m x',
      'git bisect start',
      'git submodule add https://example.invalid/x.git sub',
      'git symbolic-ref HEAD refs/heads/main',
      'git init',
      'sh -c "git branch x"',
      'g"i"t branch x',
      'echo $(git branch x)',
      'git.cmd tag v1',
      'git.bat branch x',
    ]) {
      expect([c, await review.ask(command(c, cwd))]).toEqual([c, 'deny']);
      expect([c, auto()]).toEqual([c, 'deny:git_write']);
    }
    // 改仓库状态的（isGitWrite）照旧 deny:git_write；副本规则拒的给执行器一句能用哪些的话
    expect(await review.ask(command('git diff; git tag v1', cwd))).toBe('deny');
    expect(auto()).toBe('deny:git_write');
    // git 后面隔着换行接 $：拦截类规则的 gitVerbIsVariable 把 \s 里的换行也算上，读成子命令是变量，isGitWrite 先判成写（第二行确实是拿变量当程序名跑 git）；
    // 分号那条照旧 copy_git（监督线程 2026-12-18 定，规则不动）
    expect(await review.ask(command('G=git\n$G tag v1', cwd))).toBe('deny');
    expect(auto()).toBe('deny:git_write');
    // 验收包的读法先认出是 git 写（去引号去转义接续行读出 git tag v1；单独的 \r 当换行；\f 在去引号的读法里是空白），照样拒，结果码是 git_write
    for (const c of ['g`it tag v1', 'g\\\nit tag v1', 'git status\rgit tag v1', 'git status\fgit tag v1']) {
      expect([c, await review.ask(command(c, cwd))]).toEqual([c, 'deny']);
      expect([c, auto()]).toEqual([c, 'deny:git_write']);
    }
    expect(review.denyMessages.filter((m) => m.startsWith('PalDock 拒绝了这条命令：副本里的 git 只能查看（status、diff、log、show、ls-files、rev-parse、branch 列表）。'))).toHaveLength(denied.length);
    expect(store.db.get<{ n: number }>(`SELECT count(*) AS n FROM approvals WHERE status = 'pending'`)!.n).toBe(0);
  });

  it('审阅角色库里存的审批严格度是 all（每条都审批）：副本里照样每条命令都问你', async () => {
    const plans = await setup('worktree');
    store.projectSettings.setRole(workspaceId, 'reviewer', store.projectSettings.role(workspaceId, 'reviewer').version, { approval: 'all' });
    const { review } = await deliver(plans, { 'src/report.md': '# 报告\n' });
    const asked = review.ask(command('npm run build', review.request.cwd));
    await until(() => store.db.get<{ n: number }>(`SELECT count(*) AS n FROM approvals WHERE status = 'pending'`)!.n, (n) => n === 1, '问你');
    void asked;
  });

  it('Codex 审阅：用 workspace-write 起（不带只读），cwd 是副本；开关关着时照旧只读、cwd 是开发助手的目录', async () => {
    let plans = await setup('worktree');
    let { review } = await deliver(plans, { 'src/report.md': '# 报告\n' }, 'codex');
    expect(review.request.readOnly).toBeUndefined();
    expect(review.request.cwd).toBe(copyOf(review));
    await supervisor.stop();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });

    plans = await setup('worktree', []);
    const off = await deliver(plans, { 'src/report.md': '# 报告\n' }, 'codex');
    expect(off.review.request.readOnly).toBe(true);
    expect(off.review.request.cwd).toBe(store.tasks.getSubtask(off.dev.id)!.worktreePath);
    expect(existsSync(join(dataRoot, 'copies'))).toBe(false);
    expect(off.review.request.prompt).toContain('你是只读的审阅助手：不要修改、提交或删除任何文件。');
  });

  it('依赖：项目里被忽略的 node_modules 认链接地复制进副本（链接改指到副本里，没有指回项目的）', async () => {
    const plans = await setup('current');
    mkdirSync(join(repo, 'node_modules/.pnpm/a@1/node_modules/a'), { recursive: true });
    writeFileSync(join(repo, 'node_modules/.pnpm/a@1/node_modules/a/index.js'), 'module.exports = 1;\n');
    symlinkSync(join(repo, 'node_modules/.pnpm/a@1/node_modules/a'), join(repo, 'node_modules/a'), windows ? 'junction' : 'dir');
    const { review } = await deliver(plans, { 'src/report.md': '# 报告\n' });
    const copy = copyOf(review);
    expect(readFileSync(join(copy, 'node_modules/a/index.js'), 'utf8')).toBe('module.exports = 1;\n');
    expect(resolve(join(copy, 'node_modules'), readlinkSync(join(copy, 'node_modules/a')))).toBe(join(copy, 'node_modules/.pnpm/a@1/node_modules/a'));
    expect(await linksInto(copy, repo)).toEqual([]);
    expect(audit(review.request.runId, 'review_copy.created')[0]!.result).toBe('deps:1:links:1:outside:0');
    submitReview(review, 'rework');
    review.succeed();
    await until(() => existsSync(copy), (e) => !e, '副本删掉');
    expect(readFileSync(join(repo, 'node_modules/a/index.js'), 'utf8')).toBe('module.exports = 1;\n');
  });

  it('没有依赖可复制、项目设了准备命令：在副本里跑一次准备命令', async () => {
    const prepare: CheckCommand = { executable: process.execPath, args: ['-e', "require('fs').writeFileSync('prepared.txt', 'ok')"] };
    const plans = await setup('worktree', ['review_copy'], prepare);
    const { review } = await deliver(plans, { 'src/report.md': '# 报告\n' });
    expect(readFileSync(join(review.request.cwd, 'prepared.txt'), 'utf8')).toBe('ok');
    expect(audit(review.request.runId, 'review_copy.prepare')[0]!.result).toBe('passed');
  });

  it('建不出副本：独立 worktree 方式退回在开发助手的目录里只读审阅；当前工作区方式这一轮不开始，这一步交给你（带原因、不重试）', async () => {
    let plans = await setup('worktree');
    writeFileSync(join(dataRoot, 'copies'), '占位：副本目录建不出来');
    let { dev, review } = await deliver(plans, { 'src/report.md': '# 报告\n' }, 'codex');
    expect(review.request.cwd).toBe(store.tasks.getSubtask(dev.id)!.worktreePath);
    expect(review.request.readOnly).toBe(true);
    expect(audit(review.request.runId, 'review_copy.failed')[0]!.result).toBe('fallback_readonly');
    await supervisor.stop();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });

    plans = await setup('current');
    writeFileSync(join(dataRoot, 'copies'), '占位');
    store.agents.setOverride(workspaceId, 'developer', 'claude');
    const coord = store.tasks.createTask({ workspaceId, title: '协调', goal: 'g', role: 'coordinator', checkCommand: null, checkConfirmed: false, idempotencyKey: 'c-x' }).record;
    const run = store.runs.createRun({ subtaskId: coord.subtask.id, sessionId: coord.session.id, runtime: 'claude' }).record;
    const caller = gateway.authenticate(gateway.issue(run.id, 'coordinator', 60_000))!;
    const { taskId, planId } = (await gateway.call(caller, 'propose_plan', { title: '报告', goal: '写报告', nodes: [{ key: 'dev', role: 'developer', title: '实现', goal: '写报告' }] })) as { taskId: string; planId: string };
    await plans.confirm(planId, store.plans.getPlan(planId)!.version);
    const work = await until(() => runtimes.claude.runs.find((r) => r.title === '工作'), Boolean, '开发那一轮开始');
    work!.succeed({ 'src/report.md': '# 报告\n' });
    dev = store.tasks.listSubtasks(taskId).find((s) => s.nodeKey === 'dev')!;
    const failed = await until(() => store.db.get<{ id: string; status: string; failure_reason: string }>(`SELECT id, status, failure_reason FROM runs WHERE subtask_id = ? AND purpose = 'review'`, dev.id), (r) => r?.status === 'failed', '审阅那一轮没开始');
    expect(failed!.failure_reason).toContain('审阅副本建不出来');
    expect(runtimes.claude.runs.filter((r) => r.title === '审阅:实现')).toEqual([]);
    expect(audit(failed!.id, 'review_copy.failed')[0]!.result).toBe('not_started');
    // 这一步停在交给你（卡住，带原因），不悄悄卡住、不反复重试：只有这一个审阅 Run
    const stuck = await until(() => store.tasks.getSubtask(dev.id)!, (s) => s.gateStage === 'human', '交给你');
    expect(stuck).toMatchObject({ status: 'review', gateStage: 'human', outcome: 'stuck' });
    expect(stuck.statusReason).toContain('审阅副本建不出来');
    await new Promise((r) => setTimeout(r, 300));
    expect(store.db.all(`SELECT id FROM runs WHERE subtask_id = ? AND purpose = 'review'`, dev.id)).toHaveLength(1);
    void review;
  });

  it('启动时清掉上次留下的副本：先删链接，链接指向的外面的东西原样还在', async () => {
    await setup('worktree');
    const leftover = join(dataRoot, 'copies', 'run_old');
    mkdirSync(join(leftover, 'node_modules'), { recursive: true });
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    symlinkSync(outside, join(leftover, 'node_modules/link'), windows ? 'junction' : 'dir');
    const items = await integration.recover();
    expect(items).toContainEqual({ targetId: leftover, outcome: '清理审阅副本', detail: leftover });
    expect(existsSync(leftover)).toBe(false);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('启动时清理：copies 下直接是链接的只删链接；是文件的删文件；一项出问题不让别的停下（监督复审 a5ce68c 第 3 条）', async () => {
    await setup('worktree');
    const outside = join(root, 'outside2');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    mkdirSync(join(dataRoot, 'copies'), { recursive: true });
    const asLink = join(dataRoot, 'copies', 'run_link');
    symlinkSync(outside, asLink, windows ? 'junction' : 'dir');
    const asFile = join(dataRoot, 'copies', 'stray.txt');
    writeFileSync(asFile, 'x');
    const normal = join(dataRoot, 'copies', 'run_dir');
    mkdirSync(join(normal, 'src'), { recursive: true });
    const items = await integration.recover();
    for (const path of [asLink, asFile, normal]) {
      expect(items).toContainEqual({ targetId: path, outcome: '清理审阅副本', detail: path });
      expect(existsSync(path)).toBe(false);
    }
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
  });
});
