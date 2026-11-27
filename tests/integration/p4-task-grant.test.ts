/**
 * 任务代批（P4-15，2026-11-27 Willem 定）。离线，模拟执行器，真实 git 和文件系统。
 * - 已经符合授权的操作宿主直接放行：只读盘点本仓库已登记的工作树 0 次询问；
 * - 可以代批的（联网安装依赖）在代批席位里由协调助手判断，发起请求的 Run 不能自批；「本任务内同范围」之后不再问；
 * - 首次在沙箱外运行 EXE 问你，第一屏写清为了什么、和上次有何不同；你选「本任务内同范围都允许」后同一个 EXE 复测不再问，
 *   新增上传步骤或换了产物（哈希变了）旧授权不能放行；
 * - 任务取消后例外失效。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoordinatorService, PlanService, RunSupervisor, TaskGraphScheduler, TaskService, McpGateway, IntegrationService, revokeOnTaskEnd } from '@paldock/application';
import type { MainSessionRecord, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeApprovalRequest, RuntimeEvent } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

interface FakeRun {
  request: RunStartRequest;
  ask(request: Omit<RuntimeApprovalRequest, 'nativeRequestId'>): Promise<string>;
  succeed(): void;
  /** 执行器把「完成」报了两次（重复投递）。 */
  completeTwice(): void;
}

class FakeRuntime implements RuntimeAdapter {
  constructor(readonly name: 'claude' | 'codex') {}
  readonly runs: FakeRun[] = [];
  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const decisions = new Map<string, (decision: string) => void>();
    let ended = false;
    const run: FakeRun = {
      request,
      ask: (what) =>
        new Promise<string>((resolve) => {
          const id = `perm_${Math.random()}`;
          decisions.set(id, resolve);
          onEvent({ type: 'approval_request', request: { ...what, nativeRequestId: id } });
        }),
      succeed: () => {
        if (ended) return;
        ended = true;
        begin();
        onEvent({ type: 'completed', finalMessage: '完成' });
      },
      completeTwice: () => {
        ended = true;
        begin();
        onEvent({ type: 'completed', finalMessage: '完成' });
        onEvent({ type: 'completed', finalMessage: '完成' });
      },
    };
    this.runs.push(run);
    // 真实执行器总是先报 thread / turn 再报完成：测试先调 succeed 时也先补上，不靠 setImmediate 的时序（macOS CI 上曾因此偶发失败）
    let begun = false;
    const begin = () => {
      if (begun) return;
      begun = true;
      onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
      onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
    };
    setImmediate(() => {
      begin();
    });
    return {
      respondApproval: (id: string, decision: string) => decisions.get(id)?.(decision),
      cancel: async () => {
        ended = true;
        onEvent({ type: 'interrupted' });
      },
      dispose: async () => {},
    };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

let root: string;
let repo: string;
let store: Store;
let codex: FakeRuntime;
let claude: FakeRuntime;
let supervisor: RunSupervisor;
let plans: PlanService;
let tasks: TaskService;
let coordinator: CoordinatorService;
let gateway: McpGateway;
let workspaceId: string;
let main: MainSessionRecord;
let coordinatorRun: string;
const logs: string[] = [];

async function setup(options: { coordinatorLoop?: boolean } = {}) {
  root = mkdtempSync(join(tmpdir(), 'paldock-grant-'));
  repo = join(root, 'repo');
  const dataRoot = join(root, 'data');
  for (const d of [repo, dataRoot]) mkdirSync(d);
  git(repo, 'init', '-q', '-b', 'main');
  mkdirSync(join(repo, 'dist'));
  writeFileSync(join(repo, 'dist', 'snake.exe'), 'build-1');
  writeFileSync(join(repo, 'README.md'), '# snake\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  // 一个旧的、已登记的工作树（工作树清理的盘点对象）
  git(repo, 'worktree', 'add', '-q', '-b', 'old-review', join(root, 'old-review'));
  store = await openStore(':memory:');
  codex = new FakeRuntime('codex');
  claude = new FakeRuntime('claude');
  let scheduler!: TaskGraphScheduler;
  const publish = (events: PersistentEvent[]) => {
    scheduler.onEvents(events);
    revokeOnTaskEnd(store, events);
    if (options.coordinatorLoop) coordinator.onEvents(events);
  };
  const log = (message: string) => logs.push(message);
  gateway = new McpGateway({ store, publish, plans: () => plans, coordinator: () => coordinator });
  supervisor = new RunSupervisor({ store, runtimes: { codex, claude }, dataRoot, publish, publishEphemeral: () => {}, log, coordinatorApprovals: true });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  plans = new PlanService({ store, scheduler, publish });
  const integration = new IntegrationService({ store, supervisor, dataRoot, publish, log });
  tasks = new TaskService({ store, supervisor, scheduler, integration, dataRoot, publish });
  coordinator = new CoordinatorService({ store, supervisor, publish, log });
  workspaceId = store.tasks.ensureWorkspace('snake', repo).id;
  main = store.coordinator.createMainSession(workspaceId, '主会话').record;
  coordinatorRun = store.runs.createRun({ subtaskId: store.tasks.getSubtaskOfTask(main.taskId)!.id, sessionId: main.sessionId, runtime: 'claude' }).record.id;
}

afterEach(async () => {
  await supervisor?.stop();
  plans?.stop();
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  logs.length = 0;
});

async function startNode(role: string, adapter: () => FakeRuntime): Promise<{ run: FakeRun; taskId: string }> {
  const caller = gateway.authenticate(gateway.issue(coordinatorRun, 'coordinator', 60_000))!;
  const { planId } = gateway.call(caller, 'propose_plan', { title: '验收贪吃蛇', goal: '在不可见桌面验收 snake.exe', nodes: [{ key: 'n', role, title: '验收', goal: '验收 snake.exe' }] }) as { planId: string };
  await plans.confirm(planId, store.plans.getPlan(planId)!.version);
  const run = await until(() => adapter().runs[0], (r) => r !== undefined, '节点开始');
  return { run, taskId: store.plans.getPlan(planId)!.taskId };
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

const command = (cmd: string, cwd: string) => ({ kind: 'command' as const, summary: `运行：${cmd}`, command: cmd, cwd });
const pending = () =>
  store.db.all<{ id: string; version: number; routed_to: string | null; grant_op: string | null; fingerprint: string | null; purpose: string | null }>(
    `SELECT id, version, routed_to, grant_op, fingerprint, purpose FROM approvals WHERE status = 'pending' ORDER BY requested_at, rowid`,
  );
const total = () => store.db.get<{ n: number }>(`SELECT count(*) AS n FROM approvals`)!.n;
const audit = (action: string) => store.db.all<{ result: string }>(`SELECT result FROM audit_log WHERE action = ? ORDER BY id`, action).map((r) => r.result);
const decide = (id: string, scope: 'once' | 'task') => tasks.decideApproval(id, store.runs.getApproval(id)!.version, 'allow_once', 'desktop', scope);

describe('任务代批（P4-15）', () => {
  it('每次工作 Run 记一份任务授权；只读盘点登记过的工作树 0 次询问，没登记的目录照常问', async () => {
    await setup();
    const { run } = await startNode('developer', () => claude);
    const grant = store.grants.ofRun(run.request.runId)!;
    expect(grant.scope.readDirs.some((d) => d.endsWith('old-review'))).toBe(true);
    const old = join(root, 'old-review');
    const cwd = run.request.cwd;
    expect(await run.ask(command('git worktree list --porcelain', cwd))).toBe('allow_once');
    expect(await run.ask(command(`git -C "${old}" status --short && git -C "${old}" log -1 --oneline`, cwd))).toBe('allow_once');
    // P4-18 实测 Claude 的写法：PowerShell 变量 + 循环，和用 Read 看旧工作树里的文件
    const loop = `$b='${root.replaceAll('\\', '/')}'; foreach ($w in 'old-review') { "=== $w"; git -C "$b/$w" status --porcelain=v1; Get-ChildItem "$b/$w" | Select-Object Name }`;
    expect(await run.ask(command(loop, cwd))).toBe('allow_once');
    expect(await run.ask({ kind: 'command', summary: '读取（Read）', readPaths: [join(old, 'README.md')], cwd })).toBe('allow_once');
    expect(total()).toBe(0);
    void run.ask(command(`git -C "${join(root, 'elsewhere')}" status`, cwd));
    await until(pending, (p) => p.length === 1, '没登记的目录要问');
    expect(pending()[0]!.grant_op).toBe('read_outside');
    expect(audit('approval.auto').filter((r) => r === 'allow:grant:inventory_worktrees')).toHaveLength(3);
  });

  it('完成证据的 diff 基线：共享工作区只算这一轮做的（你开工前的未提交改动不算），独立 worktree 按基线提交', async () => {
    await setup();
    const ws = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setWorkspaceMode(ws.id, ws.version, 'current');
    writeFileSync(join(repo, 'README.md'), '# snake\n你开工前改的\n');
    const { run } = await startNode('developer', () => claude);
    expect(run.request.cwd).toBe(repo);
    writeFileSync(join(repo, 'snake.js'), 'console.log(1)\n');
    run.succeed();
    const result = await until(() => store.runs.getResult(run.request.runId), (r) => r !== undefined, '结果');
    expect(result!.diffStat).toContain('snake.js');
    expect(result!.diffStat).not.toContain('README.md');

    // 独立 worktree：按节点的基线提交，worktree 里的改动都算
    const again = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setWorkspaceMode(again.id, again.version, 'worktree');
    claude.runs.length = 0;
    const second = await startNode('developer', () => claude);
    expect(second.run.request.cwd).not.toBe(repo);
    writeFileSync(join(second.run.request.cwd, 'snake.js'), 'console.log(2)\n');
    second.run.succeed();
    const isolated = await until(() => store.runs.getResult(second.run.request.runId), (r) => r !== undefined, '结果');
    expect(isolated!.diffStat).toContain('snake.js');
    expect(isolated!.commitSha).toMatch(/^[0-9a-f]{40}$/);
    // 团队动态的交付：第一行摘要，证据（diff 统计）在详情里
    const delivery = tasks.getTask(second.taskId).plan!.timeline!.entries.find((e) => e.kind === 'delivery')!;
    const [head, ...rest] = delivery.text.split('\n');
    expect(head).toMatch(/^交付：改动 1 file changed.*提交 [0-9a-f]{7}/);
    expect(rest.join('\n')).toContain('snake.js');
  });

  it('只读调研的完成证据是报告：没改文件时交付写报告摘要，报告全文在详情里；什么证据都没有时明说', async () => {
    await setup();
    const { run, taskId } = await startNode('researcher', () => codex);
    const researcher = gateway.authenticate(gateway.issue(run.request.runId, 'researcher', 60_000))!;
    gateway.call(researcher, 'submit_result', { summary: '对比了三个贪吃蛇实现的帧率\n结论：用 requestAnimationFrame', notes: '数据见 notes.md' });
    run.succeed();
    await until(() => store.runs.getResult(run.request.runId), (r) => r !== undefined, '结果');
    const delivery = tasks.getTask(taskId).plan!.timeline!.entries.find((e) => e.kind === 'delivery')!;
    expect(delivery.text.split('\n')[0]).toBe('交付：报告：对比了三个贪吃蛇实现的帧率');
    expect(delivery.text).toContain('结论：用 requestAnimationFrame');
  });

  it('没有改动、没有交接、没有检查的完成：交付里明说缺少证据', async () => {
    await setup();
    const other = await startNode('tester', () => codex);
    other.run.succeed();
    await until(() => store.runs.getResult(other.run.request.runId), (r) => r !== undefined, '结果');
    const bare = tasks.getTask(other.taskId).plan!.timeline!.entries.find((e) => e.kind === 'delivery')!;
    expect(bare.text).toContain('完成缺少证据');
  });

  it('重复投递「完成」：只有一条交付记录、一份结果', async () => {
    await setup();
    const { run, taskId } = await startNode('developer', () => claude);
    run.completeTwice();
    await until(() => store.db.all(`SELECT run_id FROM run_results WHERE run_id = ?`, run.request.runId), (r) => r.length > 0, '结果');
    await new Promise((r) => setTimeout(r, 100));
    expect(store.db.all(`SELECT run_id FROM run_results WHERE run_id = ?`, run.request.runId)).toHaveLength(1);
    expect(tasks.getTask(taskId).plan!.timeline!.entries.filter((e) => e.kind === 'delivery')).toHaveLength(1);
  });

  it('首次沙箱外运行 EXE 问你；「本任务内同范围都允许」后同一个 EXE 复测由 PalDock 放行；新增上传、换了产物都重新问', async () => {
    await setup();
    const { run, taskId } = await startNode('tester', () => codex);
    const cwd = run.request.cwd;
    const exe = `"${join(cwd, 'dist', 'snake.exe')}" --hidden-desktop --selftest`;
    void run.ask(command(exe, cwd));
    const [first] = await until(pending, (p) => p.length === 1, '首次问你');
    expect(first).toMatchObject({ routed_to: null, grant_op: 'launch_outside_sandbox' });
    expect(first!.purpose).toContain('为了：验收贪吃蛇');
    expect(first!.purpose).toContain('本任务里第一次');
    decide(first!.id, 'task');
    expect(store.grants.exceptions(taskId)).toHaveLength(1);

    // 修正选色断言后复测：同一个 EXE、同样的范围 → 不再问
    expect(await run.ask(command(exe, cwd))).toBe('allow_once');
    expect(audit('approval.auto')).toContain('allow:grant:launch_outside_sandbox:exception');
    const notice = store.events.since(0, 10_000).find((e) => e.type === 'run.notice' && e.payload.code === 'grant_reused');
    expect(notice?.type === 'run.notice' && notice.payload.detail).toMatch(/申请首次在沙箱外运行程序.*产物和范围与上次批准一致，由 PalDock 放行/);

    // 新增上传步骤：旧授权不能放行
    void run.ask(command(`${exe} --upload-report https://example.invalid/r`, cwd));
    const [upload] = await until(pending, (p) => p.length === 1, '新增上传要问');
    expect(upload!.purpose).toContain('新增了上传步骤，旧授权不能放行');
    tasks.decideApproval(upload!.id, upload!.version, 'deny');

    // 重新打包（产物哈希变了）：重新判断
    writeFileSync(join(cwd, 'dist', 'snake.exe'), 'build-2');
    void run.ask(command(exe, cwd));
    const [rebuilt] = await until(pending, (p) => p.length === 1, '换了产物要问');
    expect(total()).toBe(3);

    // 团队动态（P4-16）：来自真实的派单、申请和决定；节点显示在等谁
    const timeline = tasks.getTask(taskId).plan!.timeline!;
    const said = timeline.entries.map((e) => `${e.from}→${e.to ?? ''}：${e.text.split('\n')[0]}`);
    expect(said[0]).toMatch(/^协调助手→测试助手：做什么：验收/);
    expect(said).toContain(`你→测试助手：批准了 ${first!.id}`);
    expect(said.some((t) => /^PalDock→测试助手：测试助手申请.*由 PalDock 放行$/.test(t))).toBe(true);
    expect(said).toContain(`你→测试助手：拒绝了 ${upload!.id}`);
    expect(timeline.entries.find((e) => e.ref === rebuilt!.id && e.kind === 'request')?.to).toBe('你');
    expect(timeline.states[0]).toMatchObject({ owner: '测试助手', waitingOn: '你' });
    // 这条审批还没有在哪个对话里问到你：显示「还没问到你」，有效期从提出时算
    expect(timeline.states[0]!.delivery).toBe('not_delivered');
    expect(timeline.states[0]!.next).toMatch(/还没问到你.*分钟后过期.*重发不延长/);
    // 每条记录都落在某次执行上，界面能点过去
    expect(timeline.entries.every((e) => e.runId === run.request.runId)).toBe(true);
  });

  it('可以代批的（联网安装依赖）在代批席位里由协调助手判断，不唤醒主对话；发起的 Run 不能自批；本任务内同范围之后不再问', async () => {
    await setup();
    const { run, taskId } = await startNode('tester', () => codex);
    void run.ask(command('pnpm install --frozen-lockfile', run.request.cwd));
    const [a] = await until(pending, (p) => p.length === 1, '交协调助手');
    expect(a).toMatchObject({ routed_to: 'coordinator', grant_op: 'install_dependencies' });
    coordinator.onEvents(store.events.since(0, 10_000).filter((e) => e.aggregateId === a!.id));
    expect(store.coordinator.nextPendingWake(main.sessionId)).toBeUndefined();
    const desk = store.coordinator.delegateSession(workspaceId).record;
    expect(store.coordinator.nextPendingWake(desk.sessionId)?.summary).toContain(a!.id);
    expect(() => coordinator.decideApproval(run.request.runId, a!.id, 'allow', '我自己批')).toThrow();
    const deskRun = store.runs.createRun({ subtaskId: desk.subtaskId, sessionId: desk.sessionId, runtime: 'claude' }).record.id;
    expect(coordinator.decideApproval(deskRun, a!.id, 'allow', '验收要装测试依赖', 'task')).toMatchObject({ status: 'approved' });
    expect(audit('approval.coordinator')).toEqual(['allow:task: 验收要装测试依赖']);
    expect(store.grants.exceptions(taskId)[0]).toMatchObject({ op: 'install_dependencies', decidedBy: 'coordinator' });
    expect(await run.ask(command('pnpm install --frozen-lockfile', run.request.cwd))).toBe('allow_once');
    expect(total()).toBe(1);
    const entries = tasks.getTask(taskId).plan!.timeline!.entries;
    expect(entries.find((e) => e.kind === 'request')).toMatchObject({ from: '测试助手', to: '协调助手', ref: a!.id });
    expect(entries.find((e) => e.kind === 'decision')?.text).toBe(`批准了 ${a!.id}；依据：验收要装测试依赖`);
  });

  it('推送、首次沙箱外运行不交给协调助手；任务取消后例外失效', async () => {
    await setup();
    const { run, taskId } = await startNode('tester', () => codex);
    void run.ask(command(`"${join(run.request.cwd, 'dist', 'snake.exe')}"`, run.request.cwd));
    const [a] = await until(pending, (p) => p.length === 1, '问你');
    expect(a!.routed_to).toBeNull();
    expect(() => coordinator.decideApproval(coordinatorRun, a!.id, 'allow', '看着没问题')).toThrow(/没有交给你判断/);
    void run.ask(command('git push origin HEAD', run.request.cwd));
    const [, push] = await until(pending, (p) => p.length === 2, '推送问你');
    expect(push).toMatchObject({ routed_to: null, grant_op: 'push' });
    decide(a!.id, 'task');
    expect(store.grants.exceptions(taskId)).toHaveLength(1);
    tasks.cancelTask(taskId);
    await until(() => store.grants.exceptions(taskId), (e) => e.length === 0, '例外失效');
  });

  it('助手之间的请示：原话交给代批席位、主对话不出声；回复原话按编号回到发问的助手；团队动态两句都在；叫停后请示结束、晚到的回复不被采纳', async () => {
    await setup({ coordinatorLoop: true });
    const { run, taskId } = await startNode('tester', () => codex);
    const tester = gateway.authenticate(gateway.issue(run.request.runId, 'tester', 60_000))!;
    const question = '验收脚本里蛇撞墙算失败还是穿墙？README 两处说法不一样，我倾向按「撞墙失败」测。';
    const { requestId } = gateway.call(tester, 'ask_coordinator', { question }) as { requestId: string };
    expect(requestId).toMatch(/^R-[0-9a-f]{8}$/);
    const deskTurn = await until(() => claude.runs.find((r) => r.request.prompt.includes('answer_request')), (r) => r !== undefined, '代批席位接到请示');
    expect(deskTurn.request.prompt).toContain(`请示 ${requestId}`);
    expect(deskTurn.request.prompt).toContain(question);
    // 主对话不出声：没有唤醒，没有新消息
    expect(store.coordinator.nextPendingWake(main.sessionId)).toBeUndefined();
    expect(store.coordinator.recentMessages(main.sessionId, 10)).toEqual([]);

    const reply = gateway.call(tester, 'get_reply', { requestId, waitSeconds: 10 }) as Promise<{ status: string; answer?: string }>;
    const desk = gateway.authenticate(gateway.issue(deskTurn.request.runId, 'coordinator', 60_000))!;
    const answer = '按撞墙失败测，README 第二处是旧说法；在交付里注明。';
    gateway.call(desk, 'answer_request', { requestId, answer });
    deskTurn.succeed();
    expect(await reply).toEqual({ status: 'answered', answer });
    expect(() => gateway.call(desk, 'answer_request', { requestId, answer: '再回一次' })).toThrow(/已经回复过了/);

    const entries = tasks.getTask(taskId).plan!.timeline!.entries;
    expect(entries.find((e) => e.kind === 'ask')).toMatchObject({ from: '测试助手', to: '协调助手', ref: requestId, text: `请示 ${requestId}：${question}` });
    expect(entries.find((e) => e.kind === 'reply')).toMatchObject({ from: '协调助手', to: '测试助手', ref: requestId, text: `回复 ${requestId}：${answer}` });

    // 第二条请示还没回复时叫停：等回复的拿到 cancelled，晚到的回复被拒
    const second = (gateway.call(tester, 'ask_coordinator', { question: '要不要顺便测暂停键？' }) as { requestId: string }).requestId;
    expect(tasks.getTask(taskId).plan!.timeline!.states[0]).toMatchObject({ waitingOn: '协调助手', next: `协调助手回复请示 ${second}` });
    const waiting = gateway.call(tester, 'get_reply', { requestId: second, waitSeconds: 10 }) as Promise<{ status: string }>;
    tasks.cancelTask(taskId);
    expect((await waiting).status).toBe('cancelled');
    expect(() => gateway.call(desk, 'answer_request', { requestId: second, answer: '测' })).toThrow();
  });

  it('代批席位真的开一轮独立的协调回合：主对话的协调助手正忙也不排队；这一轮没给决定就交回给你', async () => {
    await setup({ coordinatorLoop: true });
    const { run } = await startNode('tester', () => codex);
    // 主对话正在忙（有一条在跑的唤醒）
    coordinator.send(main.sessionId, '顺便看看 README', 'busy-1');
    const mainRun = await until(() => claude.runs.find((r) => r.request.cwd === repo && !r.request.prompt.includes('代批')), (r) => r !== undefined, '主对话这一轮开始');
    void run.ask(command('pnpm install', run.request.cwd));
    const deskRun = await until(() => claude.runs.find((r) => r.request.prompt.includes('decide_approval')), (r) => r !== undefined, '代批回合开始');
    expect(deskRun.request.prompt).toContain('为了：验收贪吃蛇');
    expect(deskRun.request.instructions).toContain('代批席位');
    deskRun.succeed();
    const [a] = await until(pending, (p) => p.length === 1 && p[0]!.routed_to === null, '交回给你');
    expect(a!.grant_op).toBe('install_dependencies');
    mainRun.succeed();
  });
});
