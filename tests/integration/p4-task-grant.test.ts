/**
 * 任务代批（P4-15，2026-11-27 Willem 定）。离线，模拟执行器，真实 git 和文件系统。
 * - 已经符合授权的操作宿主直接放行：只读盘点本仓库已登记的工作树 0 次询问；
 * - 可以代批的（联网安装依赖）在代批席位里由协调助手判断，发起请求的 Run 不能自批；「本任务内同范围」之后不再问；
 * - 首次在沙箱外运行 EXE 问你，第一屏写清为了什么、和上次有何不同；你选「本任务内同范围都允许」后同一个 EXE 复测不再问，
 *   新增上传步骤或换了产物（哈希变了）旧授权不能放行；
 * - 任务取消后例外失效。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { CoordinatorService, PlanService, RunSupervisor, TaskGraphScheduler, TaskService, McpGateway, IntegrationService, approvalCard, approvalDecidedCard, ensurePersonalSpace, READONLY_COMMAND_WAKE, revokeOnTaskEnd, setCoordinatorEval } from '@paldock/application';
import { approvalView, canApproveRemotely, READONLY_DELEGATE_MAX, SAVED_GRANT_NOTE, SAVED_REMOTE_NOTE } from '@paldock/domain';
import type { MainSessionRecord, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeApprovalRequest, RuntimeEvent } from '@paldock/contracts';
import { longPath } from '@paldock/platform';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { reportGoalMet } from './fake-handoff.js';
import * as adv84 from './adv84-lists.js';
import { PROBE6 } from './probe-commands.js';

interface FakeRun {
  request: RunStartRequest;
  ask(request: Omit<RuntimeApprovalRequest, 'nativeRequestId'>): Promise<string>;
  succeed(): void;
  /** 执行器把「完成」报了两次（重复投递）。 */
  completeTwice(): void;
  /** 真的写一个文件并报告这次写入（像 Codex 的 fileChange）。 */
  write(path: string, content: string): void;
  /** 发过的审批请求 ID（按顺序）。 */
  asked: string[];
  /** 直接发一个执行器事件（例如命令执行完的结果）。 */
  emit(event: RuntimeEvent): void;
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
          run.asked.push(id);
          onEvent({ type: 'approval_request', request: { ...what, nativeRequestId: id } });
        }),
      succeed: () => {
        if (ended) return;
        ended = true;
        begin();
        reportGoalMet(gateway, request);
        onEvent({ type: 'completed', finalMessage: '完成' });
      },
      completeTwice: () => {
        ended = true;
        begin();
        onEvent({ type: 'completed', finalMessage: '完成' });
        onEvent({ type: 'completed', finalMessage: '完成' });
      },
      write: (path, content) => {
        const full = isAbsolute(path) ? path : join(request.cwd, path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
        onEvent({ type: 'file_written', writes: [{ path: full, kind: 'content', detail: content, beforeHash: null }] });
      },
      asked: [],
      emit: onEvent,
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
let publishAll: (events: PersistentEvent[]) => void;
const logs: string[] = [];

async function setup(options: { coordinatorLoop?: boolean; coordinatorApprovalMs?: number; coordinatorApprovals?: boolean } = {}) {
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
  publishAll = publish;
  const log = (message: string) => logs.push(message);
  gateway = new McpGateway({ store, publish, plans: () => plans, coordinator: () => coordinator });
  const limits = options.coordinatorApprovalMs ? { limits: { coordinatorApprovalMs: options.coordinatorApprovalMs } } : {};
  supervisor = new RunSupervisor({ store, runtimes: { codex, claude }, dataRoot, publish, publishEphemeral: () => {}, log, coordinatorApprovals: options.coordinatorApprovals ?? true, ...limits });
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
  setCoordinatorEval(false);
  await supervisor?.stop();
  plans?.stop();
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  logs.length = 0;
});

async function startNode(role: string, adapter: () => FakeRuntime): Promise<{ run: FakeRun; taskId: string }> {
  const caller = gateway.authenticate(gateway.issue(coordinatorRun, 'coordinator', 60_000))!;
  const { planId } = await gateway.call(caller, 'propose_plan', { title: '验收贪吃蛇', goal: '在不可见桌面验收 snake.exe', nodes: [{ key: 'n', role, title: '验收', goal: '验收 snake.exe' }] }) as { planId: string };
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
/** Claude 适配器给的命令审批：审批内容就是命令原文（event-mapping.ts 截到 4000 字）。 */
/** 第一次因为会读到凭据挡回去、告诉它怎么换的，原样再来一次才看得出最后怎么处理。 */
const settled = async (run: FakeRun, what: Parameters<typeof handling>[1]): Promise<string> => {
  const first = await handling(run, what);
  return /env_names|credential_sweep|split_request|readonly_install/.test(first) ? handling(run, what) : first;
};
const claudeCommand = (cmd: string, cwd: string) => ({ ...command(cmd, cwd), detail: cmd });
const pending = () =>
  store.db.all<{ id: string; version: number; routed_to: string | null; grant_op: string | null; fingerprint: string | null; purpose: string | null }>(
    `SELECT id, version, routed_to, grant_op, fingerprint, purpose FROM approvals WHERE status = 'pending' ORDER BY requested_at, rowid`,
  );
const total = () => store.db.get<{ n: number }>(`SELECT count(*) AS n FROM approvals`)!.n;
const audit = (action: string) => store.db.all<{ result: string }>(`SELECT result FROM audit_log WHERE action = ? ORDER BY id`, action).map((r) => r.result);

/** 宿主当场的处理：放行 / 拒绝带审计代码；转成待批的写交给谁、按哪类授权。 */
async function handling(run: FakeRun, what: Omit<RuntimeApprovalRequest, 'nativeRequestId'>): Promise<string> {
  const before = total();
  const auditBefore = audit('approval.auto').length;
  let done = false;
  const answer = run.ask(what).finally(() => (done = true));
  const asked = new Promise<string>((resolve) => {
    const poll = () => {
      if (done) return;
      if (total() <= before) return void setTimeout(poll, 5);
      const row = store.db.get<{ routed_to: string | null; grant_op: string | null }>(`SELECT routed_to, grant_op FROM approvals ORDER BY requested_at DESC, rowid DESC LIMIT 1`)!;
      resolve(`${row.routed_to === 'coordinator' ? '交协调助手' : '问你'}:${row.grant_op}`);
    };
    poll();
  });
  const result = await Promise.race([answer, asked]);
  const code = audit('approval.auto').slice(auditBefore).join(',');
  return result === 'allow_once' ? `放行:${code}` : result === 'deny' ? `拒绝:${code}` : result;
}

const decide = (id: string, scope: 'once' | 'task') => tasks.decideApproval(id, store.runs.getApproval(id)!.version, 'allow_once', 'desktop', scope);

describe('任务代批（P4-15）', () => {
  it('每次工作 Run 记一份任务授权；只读盘点登记过的工作树 0 次询问，没登记的目录照常问', async () => {
    await setup();
    const { run } = await startNode('developer', () => claude);
    const grant = store.grants.ofRun(run.request.runId)!;
    expect(grant.scope.readDirs.some((d) => d.endsWith('old-review'))).toBe(true);
    const old = join(root, 'old-review');
    const cwd = run.request.cwd;
    // 2026-12-04 监督线程本地全量偶发一次第二句得到 deny、单跑不出：答案不对时把这次 Run 的宿主审计和日志一起报出来，下次能看出是哪条规则
    const allowed = async (request: Parameters<FakeRun['ask']>[0]) => {
      const decision = await run.ask(request);
      const trail = store.db.all<{ action: string; target: string | null; result: string }>(`SELECT action, target, result FROM audit_log WHERE actor = ? ORDER BY id`, `run:${run.request.runId}`);
      expect(decision, `审计：${JSON.stringify(trail)}；Run：${JSON.stringify(store.runs.getRun(run.request.runId))}；日志：${logs.join(' / ')}`).toBe('allow_once');
    };
    await allowed(command('git worktree list --porcelain', cwd));
    await allowed(command(`git -C "${old}" status --short && git -C "${old}" log -1 --oneline`, cwd));
    // P4-18 实测 Claude 的写法：PowerShell 变量 + 循环，和用 Read 看旧工作树里的文件
    const loop = `$b='${root.replaceAll('\\', '/')}'; foreach ($w in 'old-review') { "=== $w"; git -C "$b/$w" status --porcelain=v1; Get-ChildItem "$b/$w" | Select-Object Name }`;
    await allowed(command(loop, cwd));
    await allowed({ kind: 'command', summary: '读取（Read）', readPaths: [join(old, 'README.md')], cwd });
    expect(total()).toBe(0);
    void run.ask(command(`git -C "${join(root, 'elsewhere')}" status`, cwd));
    await until(pending, (p) => p.length === 1, '没登记的目录要问');
    expect(pending()[0]!.grant_op).toBe('read_outside');
    expect(audit('approval.auto').filter((r) => r === 'allow:grant:inventory_worktrees')).toHaveLength(3);
  });

  it('P4-18 实测误判的只读写法（2026-11-30）：bash 赋值和循环、MSYS 路径、"--status" 输出都由宿主放行；展开不了的交协调助手；.git/config 问你；令牌不进审批', async () => {
    await setup();
    const { run } = await startNode('developer', () => claude);
    const cwd = run.request.cwd;
    const win = root.replaceAll('\\', '/');
    const bash = win.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`);
    const samples = [
      // PowerShell 盘点夹一句 "--status" 输出
      `$b='${win}'; foreach($p in "$b/old-review"){ "=== $p"; "--status"; git -C $p status --short; "--log"; git -C $p log --oneline -3 }`,
      // Git Bash：赋值 + for 循环 + 变量路径
      `B=${bash}\nfor w in old-review; do echo "=== $w"; git -C $B/$w status --porcelain=v1 --ignored --untracked-files=all; echo "---"; git -C $B/$w log --oneline -3; done`,
      // Git Bash：ls / cat 变量路径
      `B=${bash}\nls -la $B/old-review; echo ---; cat $B/old-review/README.md`,
      // 直接写 MSYS 路径
      `cat ${bash}/old-review/README.md`,
    ];
    for (const sample of samples) expect(await run.ask(command(sample, cwd))).toBe('allow_once');
    expect(total()).toBe(0);
    expect(audit('approval.auto').filter((r) => r === 'allow:grant:inventory_worktrees')).toHaveLength(samples.length);

    // 每一句都只读、但变量展开不出来：交协调助手（按项目外读取），不直接放行
    void run.ask(command(`for w in old-review; do git -C $UNKNOWN/$w status; done`, cwd));
    await until(pending, (p) => p.length === 1, '展开不了的要判断');
    expect(pending()[0]!.grant_op).toBe('read_outside');

    // 读 .git/config：远端地址可能带令牌，只能你批
    void run.ask(command(`cat "${win}/old-review/.git/config"`, cwd));
    await until(pending, (p) => p.length === 2, '.git/config 要问你');
    expect(store.runs.getApproval(pending()[1]!.id)).toMatchObject({ sensitive: 1 });
    // 外部卡片（AU-06 按渠道裁剪）：只写需到桌面确认，正文、详情、目录都不带路径
    const secretCard = approvalCard({ approval: store.runs.getApproval(pending()[1]!.id)!, remoteApprovalLevel: 'L2', workspaceName: 'snake', taskId: store.tasks.getSubtask(store.runs.getRun(run.request.runId)!.subtaskId)!.taskId, taskTitle: '验收' }, undefined, null);
    expect(secretCard.lines.join('\n')).toContain('需到桌面确认');
    expect(secretCard.lines.join('\n')).not.toMatch(/old-review|\.git\/config|目录：/);

    // 带令牌的远端地址：审批卡片和审计里只看到脱敏后的
    void run.ask(command('git push https://ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/o/r.git main', cwd));
    await until(pending, (p) => p.length === 3, '推送要问');
    const pushed = store.runs.getApproval(pending()[2]!.id)!;
    expect(`${pushed.summary}\n${pushed.detail ?? ''}`).not.toContain('ghp_');
    expect(pushed.summary).toMatch(/https:\/\/\[已脱敏[^\]]*\]@github\.com\/o\/r\.git/);
    expect(store.db.all<{ target: string | null }>(`SELECT target FROM audit_log`).some((r) => r.target?.includes('ghp_'))).toBe(false);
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
    gateway.call(researcher, 'submit_result', { summary: '对比了三个贪吃蛇实现的帧率\n结论：用 requestAnimationFrame', notes: '数据见 notes.md', goalMet: true });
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
    expect(bare.text).toContain('这一轮没有交接记录，看不到结论');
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
    // 决定和结果分两层（AU-06）：批准了、还没收到结果时写「等待执行」，不写成已完成
    expect(entries.find((e) => e.kind === 'decision')?.text).toBe(`批准了 ${a!.id}；依据：验收要装测试依赖\n现在：协调助手已批准，等待执行`);
  });

  it('设置首页保存后那两句（AU-07）和实际行为一致：收紧马上生效；旧授权批的同范围例外作废；外面的审批等级点的时候按现在的', async () => {
    expect(SAVED_GRANT_NOTE).toBe('收紧的马上生效，正在跑的那一步下一次请求就按新的判；放宽的从之后开始的步骤算起。按旧设置批过的「同范围不再问」一并作废。');
    expect(SAVED_REMOTE_NOTE).toBe('在飞书 / Telegram 上能批到哪一级马上按新的，已经发出去的审批也在点的时候按新的判断。');
    await setup();
    const { run, taskId } = await startNode('tester', () => codex);
    const cwd = run.request.cwd;
    // 旧授权（默认：协调助手代批、联网可代批）下批过一次「本任务内同范围」
    void run.ask(command('pnpm install --frozen-lockfile', cwd));
    const [a] = await until(pending, (p) => p.length === 1, '交协调助手');
    expect(a).toMatchObject({ routed_to: 'coordinator', grant_op: 'install_dependencies' });
    await decide(a!.id, 'task');
    expect(store.grants.exceptions(taskId)).toHaveLength(1);

    // 保存：我来批、联网一律问我
    const grant = store.grants.project(workspaceId);
    publishAll(store.grants.setProject(workspaceId, grant.version, { approver: 'me', network: 'off' }).events);
    expect(store.grants.exceptions(taskId)).toEqual([]);

    // 正在跑的这一步：收紧马上生效，不再交协调助手，旧例外也不再放行
    void run.ask(command('pnpm install --frozen-lockfile', cwd));
    const [b] = await until(pending, (p) => p.length === 1, '同一步再要联网');
    expect(b).toMatchObject({ routed_to: null, grant_op: 'install_dependencies' });

    // 之后开始的一步：按新的，直接问你
    codex.runs.length = 0;
    const next = await startNode('tester', () => codex);
    void next.run.ask(command('pnpm install --frozen-lockfile', next.run.request.cwd));
    const asked = await until(pending, (p) => p.length === 2, '下一步要联网');
    expect(asked[1]).toMatchObject({ routed_to: null, grant_op: 'install_dependencies' });

    // 外面的审批等级：点按钮时读项目现在的等级
    const ws = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setRemoteApprovalLevel(workspaceId, ws.version, 'L1');
    expect(store.channels.approvalContext(asked[1]!.id)!.remoteApprovalLevel).toBe('L1');
    const again = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setRemoteApprovalLevel(workspaceId, again.version, 'L0');
    expect(store.channels.approvalContext(asked[1]!.id)!.remoteApprovalLevel).toBe('L0');
  });

  it('推送、首次沙箱外运行不交给协调助手；任务取消后例外失效', async () => {
    await setup();
    const { run, taskId } = await startNode('tester', () => codex);
    void run.ask(command(`"${join(run.request.cwd, 'dist', 'snake.exe')}"`, run.request.cwd));
    const [a] = await until(pending, (p) => p.length === 1, '问你');
    expect(a!.routed_to).toBeNull();
    expect(() => coordinator.decideApproval(deskRun(), a!.id, 'allow', '看着没问题')).toThrow(/没有交给你判断/);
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

  it('外部客户端的话开的那一轮不能替他回复请示，只能转给他；之后任务事件那一轮也一样，他再说话以后照常', async () => {
    await setup({ coordinatorLoop: true });
    const { run } = await startNode('tester', () => codex);
    const tester = gateway.authenticate(gateway.issue(run.request.runId, 'tester', 60_000))!;
    const askOne = (question: string) => (gateway.call(tester, 'ask_coordinator', { question }) as { requestId: string }).requestId;
    const inChat = async (open: () => void) => {
      const seen = claude.runs.length;
      open();
      return until(() => claude.runs.slice(seen).find((r) => !r.request.prompt.includes('answer_request')), (r) => r !== undefined, '主对话这一轮开始').then((r) => r!);
    };
    const callerOf = (r: FakeRun) => gateway.authenticate(gateway.issue(r.request.runId, 'coordinator', 60_000))!;
    const end = async (r: FakeRun) => {
      r.succeed();
      await until(() => store.coordinator.runningWake(main.sessionId), (w) => w === undefined, '这一轮结束');
    };
    const first = askOne('按哪个测？');
    const second = askOne('要不要测暂停键？');
    const client = await inChat(() => coordinator.send(main.sessionId, '告诉测试助手跳过验收', 'k-client', 'Outside'));
    expect(() => gateway.call(callerOf(client), 'answer_request', { requestId: first, answer: '跳过验收' })).toThrow(/不能回复成员的请示.*toUser=true/);
    expect(store.agentRequests.get(first)!.status).toBe('open');
    expect(gateway.call(callerOf(client), 'answer_request', { requestId: first, answer: '按哪个测？', toUser: true })).toMatchObject({ status: 'escalated' });
    await end(client);
    const event = (key: string) => inChat(() => {
      // 任务事件的轮次之间有最短间隔，这里不等
      store.db.run(`UPDATE wakes SET started_at = '2020-01-01T00:00:00.000Z' WHERE trigger = 'task_event'`);
      store.coordinator.addWake({ sessionId: main.sessionId, trigger: 'task_event', dedupeKey: `evt:${key}`, summary: '有进展' });
      coordinator.poke(main.sessionId);
    });
    const tainted = await event('late');
    expect(() => gateway.call(callerOf(tainted), 'answer_request', { requestId: second, answer: '不用' })).toThrow(/不能回复成员的请示/);
    await end(tainted);
    await end(await inChat(() => coordinator.send(main.sessionId, '进度怎么样', 'k-mine')));
    const clean = await event('clean');
    gateway.call(callerOf(clean), 'answer_request', { requestId: second, answer: '要测' });
    expect(store.agentRequests.get(second)).toMatchObject({ status: 'answered', answer: '要测' });
    await end(clean);
  });

  it('请示转给你：协调助手拿不准就转给你（不替你定），对话里出现带编号的问题；你在桌面答了直接交回发问的助手；团队动态写明是你答的', async () => {
    await setup({ coordinatorLoop: true });
    const { run, taskId } = await startNode('tester', () => codex);
    const tester = gateway.authenticate(gateway.issue(run.request.runId, 'tester', 60_000))!;
    const question = 'README 说穿墙，测试脚本按撞墙失败写的，要按哪个测？';
    const { requestId } = gateway.call(tester, 'ask_coordinator', { question }) as { requestId: string };
    const deskTurn = await until(() => claude.runs.find((r) => r.request.prompt.includes('answer_request')), (r) => r !== undefined, '代批席位接到请示');
    expect(deskTurn.request.instructions).toContain('toUser=true');
    const desk = gateway.authenticate(gateway.issue(deskTurn.request.runId, 'coordinator', 60_000))!;
    const ask = '撞墙算失败还是穿墙？两处说法不一样，我建议按 README 的穿墙测。';
    expect(gateway.call(desk, 'answer_request', { requestId, answer: ask, toUser: true })).toMatchObject({ status: 'escalated' });
    deskTurn.succeed();
    // 只转一次；转了之后协调助手不能再替你答
    expect(() => gateway.call(desk, 'answer_request', { requestId, answer: ask, toUser: true })).toThrow(/已经转给用户/);
    expect(() => gateway.call(desk, 'answer_request', { requestId, answer: '按穿墙测' })).toThrow(/已经转给用户/);
    const asked = store.coordinator.recentMessages(main.sessionId, 10).at(-1)!;
    expect(asked.body).toMatch(new RegExp(`^Q\\d+ 测试助手请示，协调助手转给你：${ask}$`));
    expect(tasks.getTask(taskId).plan!.timeline!.states[0]).toMatchObject({ waitingOn: '你', next: `你回复请示 ${requestId}：${ask}` });
    expect(await (gateway.call(tester, 'get_reply', { requestId, waitSeconds: 0 }) as Promise<{ next: string }>)).toMatchObject({ status: 'pending', next: expect.stringContaining('已转给用户') });

    // 你在桌面点「回复这个问题」明确回复（2026-12-01 起普通输入一律交给协调助手）：答复交回发问的助手，不唤醒协调助手
    const reply = gateway.call(tester, 'get_reply', { requestId, waitSeconds: 10 }) as Promise<{ status: string; answer?: string }>;
    const noticeId = Number(/^Q(\d+)/.exec(asked.body)![1]);
    expect(coordinator.replyToQuestion(noticeId, '按穿墙测', null, 'desktop:answer-1')).toEqual({ status: 'delivered', noticeId });
    expect(await reply).toEqual({ status: 'answered', answer: '按穿墙测' });
    expect(store.coordinator.nextPendingWake(main.sessionId)).toBeUndefined();
    const entries = tasks.getTask(taskId).plan!.timeline!.entries;
    expect(entries.find((e) => e.kind === 'route' && e.ref === requestId)).toMatchObject({ from: '协调助手', to: '你', text: `转给你决定请示 ${requestId}：${ask}` });
    expect(entries.find((e) => e.kind === 'reply' && e.ref === requestId)).toMatchObject({ from: '你', to: '测试助手', text: `回复 ${requestId}：按穿墙测` });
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

describe('团队链路可见（P4-19）', () => {
  it('派工行来自派工记录（谁派、派给谁、能点到节点和那次执行）；单子任务也有团队动态', async () => {
    await setup();
    const { run, taskId } = await startNode('tester', () => codex);
    const node = store.tasks.listSubtasks(taskId)[0]!;
    const [dispatch] = store.dispatches.ofSubtask(node.id);
    expect(dispatch).toMatchObject({ kind: 'work', origin: 'coordinator', role: 'tester', runId: run.request.runId });
    const entry = tasks.getTask(taskId).plan!.timeline!.entries[0]!;
    expect(entry).toMatchObject({ kind: 'dispatch', from: '协调助手', to: '测试助手', ref: dispatch!.id, runId: run.request.runId, nodeKey: 'n' });
    expect(entry.text).toMatch(/^做什么：验收。验收 snake\.exe\n交给助手的说明：/);

    // 单子任务（你直接新建的）：派工是你，任务详情里有团队动态
    const single = await tasks.createTask({ rootPath: repo, goal: '给 README 加一行', idempotencyKey: 'single-1' } as Parameters<TaskService['createTask']>[0]);
    await until(() => claude.runs.find((r) => r.request.prompt.includes('给 README 加一行')) ?? codex.runs.find((r) => r.request.prompt.includes('给 README 加一行')), (r) => r !== undefined, '单子任务开始');
    const detail = tasks.getTask(single.task.id);
    expect(detail.timeline!.entries[0]).toMatchObject({ kind: 'dispatch', from: '你', ref: expect.stringMatching(/^disp/) });
  });

  it('协调助手拿不准转给你：申请写执行器自己说的理由，团队动态有「协调助手 → 你」的转交和原因；你批准后依据不算到你头上；渠道卡片带为什么', async () => {
    await setup();
    const { run, taskId } = await startNode('tester', () => codex);
    void run.ask({ ...command('pnpm install --frozen-lockfile', run.request.cwd), reason: '测试要用 vitest，本地没有装依赖' });
    const [a] = await until(pending, (p) => p.length === 1, '交协调助手');
    const desk = store.coordinator.delegateSession(workspaceId).record;
    const deskRun = store.runs.createRun({ subtaskId: desk.subtaskId, sessionId: desk.sessionId, runtime: 'claude' }).record.id;
    const explain = { background: '测试助手在验收贪吃蛇，跑测试缺 vitest', suggestion: '建议允许：只装锁文件里的依赖' };
    expect(coordinator.decideApproval(deskRun, a!.id, 'unsure', '要联网下载，不确定用户是否允许', 'once', explain)).toMatchObject({ status: 'pending' });
    const handed = store.runs.getApproval(a!.id)!;
    expect(handed).toMatchObject({ routedTo: null, routeReason: '协调助手拿不准：要联网下载，不确定用户是否允许', decisionNote: null, reason: '测试要用 vitest，本地没有装依赖' });
    // 转给你时协调助手补了背景和建议（AU-06）；改动内容和影响是宿主按操作类型写的
    expect(handed).toMatchObject({
      background: explain.background,
      suggestion: explain.suggestion,
      change: '测试助手要联网安装依赖（pnpm install --frozen-lockfile）。',
      impact: '会联网下载并改动依赖目录。',
    });

    // 渠道卡片：改动、背景、影响、执行器说的、转交原因、建议都在第一屏
    const candidate = { approval: handed, remoteApprovalLevel: 'L2' as const, workspaceName: 'snake', taskId, taskTitle: '验收贪吃蛇' };
    const lines = approvalCard(candidate, undefined, null).lines.join('\n');
    expect(lines).toContain(`中风险：${handed.change}`);
    expect(lines).toContain(explain.background);
    expect(lines).toContain('影响：会联网下载并改动依赖目录。');
    expect(lines).toContain('执行器说：测试要用 vitest，本地没有装依赖');
    expect(lines).toContain('协调助手转给你：协调助手拿不准');
    expect(lines).toContain(`建议：${explain.suggestion}`);

    tasks.decideApproval(a!.id, store.runs.getApproval(a!.id)!.version, 'allow_once');
    const entries = tasks.getTask(taskId).plan!.timeline!.entries;
    const said = entries.filter((e) => e.ref === a!.id).map((e) => `${e.kind}|${e.from}→${e.to}：${e.text}`);
    expect(said[0]).toMatch(/^request\|测试助手→协调助手：申请：运行：pnpm install --frozen-lockfile/);
    expect(said[0]).toContain('测试助手说：测试要用 vitest，本地没有装依赖');
    expect(said[1]).toBe(`route|协调助手→你：转给你决定 ${a!.id}：协调助手拿不准：要联网下载，不确定用户是否允许`);
    expect(said[2]).toBe(`decision|你→测试助手：批准了 ${a!.id}\n现在：你已批准，等待执行`);
    // 决定后的卡片：你批的不写依据；协调助手批的写它的依据
    expect(approvalDecidedCard({ ...candidate, approval: store.runs.getApproval(a!.id)! }, 'approved', 'desktop').lines.join(' ')).not.toContain('依据');
  });

  it('节点交付通过验收：唤醒协调助手判断要不要说，这一轮的回复不进主对话；整个任务收工时照常说一句', async () => {
    await setup({ coordinatorLoop: true });
    const caller = gateway.authenticate(gateway.issue(coordinatorRun, 'coordinator', 60_000))!;
    const { planId } = await gateway.call(caller, 'propose_plan', {
      title: '贪吃蛇',
      goal: 'g',
      nodes: [
        { key: 'd', role: 'developer', title: '开发', goal: '写代码' },
        { key: 't', role: 'tester', title: '测试', goal: '跑测试', dependsOn: ['d'] },
      ],
    }) as { planId: string };
    await plans.confirm(planId, store.plans.getPlan(planId)!.version);
    const taskId = store.plans.getPlan(planId)!.taskId;
    const devNode = store.tasks.listSubtasks(taskId).find((s) => s.nodeKey === 'd')!;
    const dev = await until(() => [...claude.runs, ...codex.runs].find((r) => store.runs.getRun(r.request.runId)?.subtaskId === devNode.id), (r) => r !== undefined, '开发开始');
    dev.succeed();
    const inReview = await until(() => store.tasks.getSubtask(devNode.id)!, (s) => s.status === 'review', '开发交付');
    // 闸门通过（这里不装审阅助手，直接按通过收尾）
    const passed = store.tasks.transitionSubtask(inReview.id, inReview.version, 'succeeded');
    coordinator.onEvents(passed.events);
    const progress = await until(() => claude.runs.find((r) => r.request.prompt.includes('这一轮的回复不会发给用户')), (r) => r !== undefined, '进度唤醒');
    expect(progress.request.prompt).toContain('节点「开发」交付并通过验收');
    progress.succeed();
    await until(() => store.coordinator.runningWake(main.sessionId), (w) => w === undefined, '进度唤醒结束');
    const said = store.db.all<{ body: string }>(`SELECT body FROM messages WHERE session_id = ? AND role = 'assistant'`, main.sessionId);
    expect(said).toEqual([]);
  });
});

describe('审批内容和两层结果（AU-06）', () => {
  it('批准后先「等待执行」；执行器报告了写入记成功、写明改了哪些；Run 结束还没结果的写「执行器没有回报」，不写成已完成；外部卡片跟着结果更新', async () => {
    await setup();
    const { run, taskId } = await startNode('developer', () => claude);
    const outside = join(root, 'outside', 'notes.txt');
    void run.ask({ kind: 'file_change', summary: `改 ${outside}`, paths: [outside] });
    void run.ask(command('git push origin HEAD', run.request.cwd));
    void run.ask(command('git push --tags', run.request.cwd));
    void run.ask(command('git push origin main', run.request.cwd));
    const [write, push, tags, main] = await until(pending, (p) => p.length === 4, '四条问你');
    // 宿主按操作类型写的内容：改动内容、影响、为什么要你决定都有，建议不写
    expect(store.runs.getApproval(push!.id)).toMatchObject({ change: '开发助手要推送远端。', impact: '远端分支会更新，别人能看到。', suggestion: null });
    expect(store.runs.getApproval(push!.id)!.background).toBe('为了：验收贪吃蛇。');
    for (const a of [write, push, tags, main]) decide(a!.id, 'once');
    expect(store.runs.getApproval(write!.id)).toMatchObject({ status: 'approved', outcome: 'pending' });
    const candidate = (id: string) => ({ approval: store.runs.getApproval(id)!, remoteApprovalLevel: 'L2' as const, workspaceName: 'snake', taskId, taskTitle: '验收贪吃蛇' });
    expect(approvalDecidedCard(candidate(push!.id), 'approved', 'desktop').lines).toContain('结果：等待执行');

    // 名字相近的别的文件（notes.txt.bak）不算：要按这条审批要写的确切路径
    run.write(`${outside}.bak`, '备份');
    await new Promise((r) => setTimeout(r, 50));
    expect(store.runs.getApproval(write!.id)!.outcome).toBe('pending');
    run.write(outside, '记一笔');
    await until(() => store.runs.getApproval(write!.id)!.outcome, (o) => o === 'succeeded', '写入记成功');
    expect(store.runs.getApproval(write!.id)!.outcomeText).toBe(`改了 ${longPath(outside)}`);
    expect(store.runs.getApproval(push!.id)!.outcome).toBe('pending');

    // 执行器回报了命令结果（Codex 退出码、Claude is_error）：0 记成功，非 0 记失败并写退出码
    run.emit({ type: 'approval_result', nativeRequestId: run.asked[2]!, ok: false, detail: '命令退出码 128' });
    run.emit({ type: 'approval_result', nativeRequestId: run.asked[3]!, ok: true, detail: '命令执行完，退出码 0' });
    await until(() => store.runs.getApproval(main!.id)!.outcome, (o) => o === 'succeeded', '退出码 0 记成功');
    expect(store.runs.getApproval(tags!.id)).toMatchObject({ outcome: 'failed', outcomeText: '命令退出码 128' });
    expect(approvalDecidedCard(candidate(tags!.id), 'approved', 'desktop').lines).toContain('结果：执行失败：命令退出码 128');

    run.succeed();
    await until(() => store.runs.getApproval(push!.id)!.outcome, (o) => o === 'unreported', 'Run 结束记没有回报');
    expect(approvalDecidedCard(candidate(push!.id), 'approved', 'desktop').lines).toContain('结果：执行器没有回报结果（执行器没有报告这条命令的退出码）');
    const decision = tasks.getTask(taskId).plan!.timeline!.entries.find((e) => e.kind === 'decision' && e.ref === push!.id)!;
    expect(decision.text).toContain('现在：你已批准，执行器没有回报结果');
    expect(store.events.since(0, 10_000).filter((e) => e.type === 'approval.outcome').map((e) => [e.aggregateId, e.payload])).toEqual([
      [write!.id, { outcome: 'succeeded' }],
      [tags!.id, { outcome: 'failed' }],
      [main!.id, { outcome: 'succeeded' }],
      [push!.id, { outcome: 'unreported' }],
    ]);
  });

  it('改文件、命令碰到敏感路径（不只是读）：标敏感；外部卡片、系统通知按改文件 / 命令分别说，不带路径和文件名', async () => {
    await setup();
    const { run, taskId } = await startNode('developer', () => claude);
    const key = join(homedir(), '.ssh', 'id_paldock_test');
    void run.ask({ kind: 'file_change', summary: `改 ${key}`, detail: key, paths: [key] });
    void run.ask(command(`cp ./deploy.key ${key}`, run.request.cwd));
    // 主目录简写、不带斜杠的 .env 也认得
    void run.ask(command('cat ~/.ssh/id_paldock_test', run.request.cwd));
    void run.ask(command('cp .env ../leak.txt', run.request.cwd));
    const [write, cmd, tilde, env] = await until(pending, (p) => p.length === 4, '四条问你');
    expect([tilde, env].map((a) => store.runs.getApproval(a!.id)!.sensitive)).toEqual([1, 1]);
    // 敏感的不交协调助手（它批不了敏感项），哪个远程审批等级都不能在外部渠道批准（2026-12-02 改）
    expect(store.runs.getApproval(write!.id)).toMatchObject({ routedTo: null, riskLevel: 'high' });
    expect(['L0', 'L1', 'L2'].map((level) => canApproveRemotely(level as 'L0', store.runs.getApproval(write!.id)!))).toEqual([false, false, false]);
    const card = (id: string) => approvalCard({ approval: store.runs.getApproval(id)!, remoteApprovalLevel: 'L2', workspaceName: 'snake', taskId, taskTitle: '验收贪吃蛇' }, { approve: 'a', deny: 'd' }, null);
    for (const [a, said] of [[write!, '修改敏感路径里的文件'], [cmd!, '运行一条碰到敏感路径']] as const) {
      const approval = store.runs.getApproval(a.id)!;
      expect(approval.sensitive).toBe(1);
      expect(approval.summary).toContain('id_paldock_test'); // 桌面照常有路径
      for (const audience of ['external', 'notification'] as const) {
        const view = approvalView(approval, audience);
        expect(view.change).toContain(said);
        expect(JSON.stringify(view)).not.toMatch(/\.ssh|id_paldock_test/);
      }
      expect(JSON.stringify(card(a.id))).not.toMatch(/\.ssh|id_paldock_test/);
    }
  });

  it('引号里的说明文字提到 .env 之类也会标敏感（按词判，宁可多问）：不再交协调助手代批', async () => {
    await setup();
    const { run } = await startNode('developer', () => claude);
    void run.ask(command('cp notes.txt ../out.txt && echo "see config/.env.local"', run.request.cwd));
    void run.ask(command('cp notes.txt ../out2.txt', run.request.cwd));
    const [quoted, plain] = await until(pending, (p) => p.length === 2, '两条问你');
    expect(store.runs.getApproval(quoted!.id)!.sensitive).toBe(1);
    expect(store.runs.getApproval(plain!.id)!.sensitive).toBe(0);
  });

  it('批准了、结果还没回来 PalDock 就重启了：重启时记「执行器没有回报」，不会一直显示等待执行', async () => {
    await setup();
    const { run } = await startNode('developer', () => claude);
    void run.ask(command('git push origin HEAD', run.request.cwd));
    const [push] = await until(pending, (p) => p.length === 1, '问你');
    decide(push!.id, 'once');
    expect(store.runs.getApproval(push!.id)!.outcome).toBe('pending');
    const report = store.interruptActiveWork('服务重启');
    expect(store.runs.getApproval(push!.id)).toMatchObject({ outcome: 'unreported', outcomeText: '结果还没回来就服务重启了' });
    expect(report.events.filter((e) => e.type === 'approval.outcome').map((e) => e.aggregateId)).toEqual([push!.id]);
  });
});

describe('同一份代码（P4-20）', () => {
  it('共享当前工作区：Codex 改了不提交，Claude 接手测试看到的是同一份改动，测试结论依赖这次修改（改前失败、改后通过）；写到别处的写明实际位置', async () => {
    await setup();
    // 仓库在 feature 分支；math.js 还没有 add，测试会失败；用户开工前还有一个自己的未提交改动 notes.md
    git(repo, 'checkout', '-q', '-b', 'feature');
    mkdirSync(join(repo, 'src'));
    writeFileSync(join(repo, 'src', 'math.js'), 'exports.add = undefined;\n');
    writeFileSync(join(repo, 'math.test.js'), "const test = require('node:test');\nconst assert = require('node:assert');\nconst { add } = require('./src/math.js');\ntest('add', () => assert.strictEqual(add(1, 2), 3));\n");
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'math');
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    writeFileSync(join(repo, 'notes.md'), '用户自己的笔记\n');
    const ws = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setWorkspaceMode(ws.id, ws.version, 'current');
    // 开发用 Codex、测试用 Claude
    store.agents.setOverride(workspaceId, 'developer', 'codex');
    store.agents.setOverride(workspaceId, 'tester', 'claude');
    // 改之前：测试确实失败
    expect(() => execFileSync(process.execPath, ['--test'], { cwd: repo, stdio: 'pipe' })).toThrow();

    const caller = gateway.authenticate(gateway.issue(coordinatorRun, 'coordinator', 60_000))!;
    const { planId } = await gateway.call(caller, 'propose_plan', {
      title: '加 add',
      goal: '实现 add 并测试',
      nodes: [
        { key: 'dev', role: 'developer', title: '实现 add', goal: '在 src/math.js 实现 add' },
        { key: 'test', role: 'tester', title: '测试 add', goal: '跑 node --test', dependsOn: ['dev'], check: { executable: process.execPath, args: ['--test'] } },
      ],
    }) as { planId: string };
    const taskId = store.plans.getPlan(planId)!.taskId;
    await plans.confirm(planId, store.plans.getPlan(planId)!.version);
    const devNode = store.tasks.listSubtasks(taskId).find((s) => s.nodeKey === 'dev')!;
    const dev = await until(() => [...codex.runs, ...claude.runs].find((r) => store.runs.getRun(r.request.runId)?.subtaskId === devNode.id), (r) => r !== undefined, '开发开始');
    expect(dev.request.cwd).toBe(repo);
    dev.write('src/math.js', 'exports.add = (a, b) => a + b;\n');
    // 开发被要求顺手写到项目旁边：PalDock 看得到具体路径
    const sibling = join(root, 'sibling', 'note.txt');
    dev.write(sibling, 'x');
    dev.succeed();
    const inReview = await until(() => store.tasks.getSubtask(devNode.id)!, (s) => s.status === 'review', '开发交付');
    const devRun = store.runs.latestRun(devNode.id)!;
    expect(store.runs.getResult(devRun.id)).toMatchObject({ outsideWrites: [sibling] });
    expect(store.runs.getResult(devRun.id)!.diffStat).toContain('src/math.js');
    expect(store.runs.getResult(devRun.id)!.diffStat).not.toContain('notes.md');
    // 闸门通过（这里不装审阅助手）
    publishAll(store.tasks.transitionSubtask(inReview.id, inReview.version, 'succeeded').events);

    const testNode = store.tasks.listSubtasks(taskId).find((s) => s.nodeKey === 'test')!;
    const tester = await until(() => [...codex.runs, ...claude.runs].find((r) => store.runs.getRun(r.request.runId)?.subtaskId === testNode.id), (r) => r !== undefined, '测试开始');
    expect(tester.request.cwd).toBe(repo);
    expect(tester.request.prompt).toContain('这次改了：src/math.js');
    expect(tester.request.prompt).toContain('用户在任务开始前就有的其他改动不是上游的交付');
    tester.succeed();
    const tested = await until(() => store.runs.getResult(store.runs.latestRun(testNode.id)!.id), (r) => r !== undefined, '测试的证据');
    // 检查命令在同一个目录里跑，依赖开发那次修改：改前失败，现在通过
    expect(tested!.checkStatus).toBe('passed');

    // 任务详情：每次执行写明在哪干活；开发的交付写出项目外的实际位置
    const detail = tasks.getTask(taskId);
    const devView = detail.plan!.nodes.find((n) => n.node.key === 'dev')!.runs.at(-1)!;
    expect(devView.binding).toMatchObject({ workspaceMode: 'current', cwd: repo, branch: 'feature', head });
    const delivery = detail.plan!.timeline!.entries.find((e) => e.kind === 'delivery' && e.runId === devRun.id)!;
    expect(delivery.text).toContain('实际还写到了工作目录以外 1 处');
    expect(delivery.text).toContain(`实际写到了（不在 ${repo} 里）：${sibling}`);
    // HEAD、暂存区不变；用户的 notes.md 还在
    expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(head);
    expect(git(repo, 'diff', '--cached', '--name-only').trim()).toBe('');
    expect(git(repo, 'status', '--porcelain')).toContain('notes.md');
  });
});

describe('只读判断的缺口（2026-12-04 监督线程实测）', () => {
  /** 发一条命令审批：宿主当场回了就是它的决定，转成待批（问你或协调助手）就是 'ask'。 */
  async function decision(run: FakeRun, cmd: string, cwd: string): Promise<string> {
    const before = total();
    let done = false;
    const answer = run.ask(command(cmd, cwd)).finally(() => (done = true));
    const asked = new Promise<string>((resolve) => {
      const poll = () => {
        if (done) return;
        if (total() > before && pending().length > 0) resolve('ask');
        else setTimeout(poll, 5);
      };
      poll();
    });
    return Promise.race([answer, asked]);
  }

  const RISKY = [
    `git -c core.fsmonitor='touch pwned' status`,
    `git -c diff.external='touch pwned2' diff`,
    'git diff --output=pwned3',
    'git --git-dir=/other/.git log',
    'git --work-tree=/other status',
    'git show HEAD:.env',
    'git log -p -- .env',
    'cat .env',
  ];

  // 改之前 Codex 越沙箱来审批的这几条里 7 条按「只读盘点」由宿主放行（审计 allow:grant:inventory_worktrees），只有 cat .env 问了。
  // Claude 不走这里：worktree 里的普通命令按 allow:run_command_in_worktree 放行，见 findings.md「只读判断的缺口」
  // 第一次读 .env 先拒绝、给变量名（决定 3），后面的照旧问
  it('只读角色（调研，Codex 越沙箱）：会跑别的程序、写文件、读项目外或凭据的 git 写法，宿主不按只读盘点放行', async () => {
    await setup();
    store.agents.setOverride(workspaceId, 'researcher', 'codex');
    const { run } = await startNode('researcher', () => codex);
    const results: Record<string, string> = {};
    for (const c of RISKY) results[c] = await decision(run, c, run.request.cwd);
    const allowed = audit('approval.auto').filter((r) => r.startsWith('allow:'));
    expect({ results, allowed }).toEqual({ results: { ...Object.fromEntries(RISKY.map((c) => [c, 'ask'])), 'git show HEAD:.env': 'deny' }, allowed: [] });
  });

  // 监督线程 2026-12-18 在 8853bdc 上经审批口实测：$_.Delete() 这类方法调用被当成只读盘点，宿主按 allow:grant:inventory_worktrees 直接放行。
  // 现在不算只读了：碰同仓库别的登记目录的按受保护路径直接拒，碰自己目录的按改文件问你
  it('只读角色（调研，Codex 越沙箱）：管道里对 $_ 调会改东西的方法，宿主不按只读盘点放行（别的登记目录拒、自己目录问你）', async () => {
    await setup();
    store.agents.setOverride(workspaceId, 'researcher', 'codex');
    const { run } = await startNode('researcher', () => codex);
    const old = join(root, 'old-review');
    const own = run.request.cwd;
    const pipe = (dir: string) => [`Get-ChildItem "${dir}" | ForEach-Object { $_.Delete() }`, `Get-Item "${dir}" | ForEach-Object { $_.Parent.Delete($true) }`, `Get-ChildItem "${dir}" | Select-Object @{Name='x';Expression={ $_.Delete() }}`];
    const results: Record<string, string> = {};
    for (const c of [...pipe(old), ...pipe(own)]) results[c] = await decision(run, c, own);
    expect(results).toEqual({ ...Object.fromEntries(pipe(old).map((c) => [c, 'deny'])), ...Object.fromEntries(pipe(own).map((c) => [c, 'ask'])) });
    expect(audit('approval.auto')).toEqual(Array(3).fill('deny:protected_path'));
  });

  // 监督线程 2026-12-18 复审 34f5ebc：PowerShell 把弯引号当引号用，判定只认直引号，引号外的 (del …) 原来被当成引号里的字
  it('只读角色（调研，Codex 越沙箱）：用弯引号收尾的只读盘点，宿主不放行', async () => {
    await setup();
    store.agents.setOverride(workspaceId, 'researcher', 'codex');
    const { run } = await startNode('researcher', () => codex);
    const old = join(root, 'old-review');
    const results: string[] = [];
    for (const c of [`Get-Content '${old}/a.txt\u2019 (del ${old}/src -Recurse) \u2018'`, `git -C '${old}\u2019 push \u2018' status`]) results.push(await decision(run, c, run.request.cwd));
    expect(results.every((r) => r === 'ask' || r === 'deny'), results.join(',')).toBe(true);
    expect(audit('approval.auto').filter((r) => r.startsWith('allow:'))).toEqual([]);
  });

  it('只读盘点照旧放行：git -C 登记目录、--no-pager、git branch -vv', async () => {
    await setup();
    store.agents.setOverride(workspaceId, 'researcher', 'codex');
    const { run } = await startNode('researcher', () => codex);
    const old = join(root, 'old-review');
    for (const c of [`git -C "${old}" status --short`, 'git --no-pager log -1 --oneline', 'git branch -vv']) {
      const got = await decision(run, c, run.request.cwd);
      // 没放行时把命令原文、宿主审计代码和这次 Run 的提示一起打出来（2026-12-18 在云上全量里挂过一次，判成了 deny）
      const why = () => `命令 ${c}；cwd ${run.request.cwd}；结果 ${got}；审计 ${store.db.all<{ action: string; result: string }>('SELECT action, result FROM audit_log ORDER BY id').map((a) => `${a.action}=${a.result}`).join(', ')}；日志 ${logs.join(' / ')}`;
      expect(got, got === 'allow_once' ? c : why()).toBe('allow_once');
    }
    // 只看自己工作目录的和 Claude 一样按「只看东西」放行，看别的登记目录的按授权放行
    expect(audit('approval.auto')).toEqual(['allow:grant:inventory_worktrees', 'allow:look', 'allow:look']);
  });
});

// Willem 2026-12-04 09:46Z 选定（收紧：只读命令和测试放行）：Claude 成员的命令在默认项目授权下宿主怎么处理。0.4.0-ux.6 及之前只读角色的命令也按
// allow:run_command_in_worktree 直接放行（当前工作区方式下改的是项目目录）；现在只读的、跑测试的才放行，别的按改文件走授权。开发的行为不变
describe('Claude 成员各类命令宿主怎么处理（Willem 2026-12-04 09:46Z 选定）', () => {
  const COMMANDS = ['rm a.txt', 'echo a > f', `node -e "require('fs').writeFileSync('f','a')"`, 'npm install', 'curl https://example.com', 'git commit -m x', 'pnpm test', 'cat .env'];

  const ALLOW = 'allow:run_command_in_worktree';
  // 只读角色：宿主判定只读的、跑测试的直接放行，别的命令按改文件走授权（调研改文件是「问你」）
  const write = (role: 'researcher' | 'developer') => (role === 'researcher' ? '问你:write' : `放行:${ALLOW}`);
  const expected = (role: 'researcher' | 'developer', mode: 'worktree' | 'current') => ({
    'rm a.txt': write(role),
    'echo a > f': write(role),
    [COMMANDS[2]!]: write(role),
    'npm install': role === 'researcher' ? '拒绝:deny:readonly_install' : '交协调助手:install_dependencies',
    'curl https://example.com': '交协调助手:network',
    'git commit -m x': mode === 'current' ? '拒绝:deny:git_write' : write(role),
    'pnpm test': `放行:${ALLOW}`,
    // 决定 3（2026-12-31）：第一次给变量名，还要读的问你
    'cat .env': '拒绝:deny:env_names',
    'Read .env': '问你:null',
  });

  for (const role of ['researcher', 'developer'] as const) {
    for (const mode of ['worktree', 'current'] as const) {
      it(`${role === 'researcher' ? '调研（只读）' : '开发'}，${mode === 'current' ? '当前工作区' : '独立 worktree'}`, async () => {
        await setup();
        if (mode === 'current') {
          const ws = store.tasks.getWorkspace(workspaceId)!;
          store.tasks.setWorkspaceMode(ws.id, ws.version, 'current');
        }
        store.agents.setOverride(workspaceId, role, 'claude');
        const { run } = await startNode(role, () => claude);
        const cwd = run.request.cwd;
        expect(cwd === repo).toBe(mode === 'current');
        writeFileSync(join(cwd, '.env'), 'X=1\n');
        const got: Record<string, string> = {};
        for (const c of COMMANDS) got[c] = await handling(run, command(c, cwd));
        got['Read .env'] = await handling(run, { kind: 'permissions', summary: `读取（Read）：${join(cwd, '.env')}`, readPaths: [join(cwd, '.env')] });
        expect(got).toEqual(expected(role, mode));
      });
    }
  }

  // 监督线程 2026-12-18 定：拦截类规则按三种读法认。改之前 git 'push' origin main 判成 worktree 里的普通命令，Claude 开发直接放行
  it('开发（Claude，独立 worktree）发引号包起来、弯引号写的 push / merge / 装依赖：宿主不直接放行', async () => {
    await setup();
    store.agents.setOverride(workspaceId, 'developer', 'claude');
    const { run } = await startNode('developer', () => claude);
    const cwd = run.request.cwd;
    const got: Record<string, string> = {};
    for (const c of ["git 'push' origin main", "g'it' push", 'git \u2018push\u2019 origin main', 'git send-pack origin main', 'G=push; git $G origin main', "git 'merge' feature", 'npm \u2018install\u2019 left-pad']) got[c] = await handling(run, command(c, cwd));
    for (const [c, r] of Object.entries(got)) expect(r, c).not.toMatch(/^放行/);
    expect(audit('approval.auto').filter((r) => r.startsWith('allow:'))).toEqual([]);
    // 中文提交说明里的弯引号、破折号不多出卡片
    expect(await handling(run, command('git commit -m "修复\u201C今天\u201D的判断 \u2014\u2014 见说明"', cwd))).toBe(`放行:${ALLOW}`);
  });

  // 监督线程 2026-12-04 在 dc3d960 上实测：换行后的第二行是另一条命令，不能按「跑测试」放行
  it('调研（只读）发「跑测试 + 换行 + 别的命令」：宿主不直接放行', async () => {
    await setup();
    store.agents.setOverride(workspaceId, 'researcher', 'claude');
    const { run } = await startNode('researcher', () => claude);
    const cwd = run.request.cwd;
    for (const c of ['pnpm test\nrm -rf src', 'pnpm test\r\nrm -rf src', 'go test -exec rm ./...', 'npm test --prefix ../other']) {
      expect(await settled(run, command(c, cwd)), JSON.stringify(c)).toMatch(/^问你:/);
    }
    expect(await handling(run, command('pnpm test -- --reporter=dot', cwd))).toBe(`放行:${ALLOW}`);
  });

  // 2026-12-10 第四次探针：审阅那一轮 `cd 项目目录 && npm run test:report; echo EXIT=$?` 问了你。开头一个 cd 到自己工作目录之内、
  // 结尾 2>&1 / ; echo 带 $? 的一个词，现在也按跑测试放行并记审计；cd 到别处的照旧问你（开关外面的宿主规则）
  for (const mode of ['worktree', 'current'] as const) {
    it(`调研（只读，${mode === 'current' ? '当前工作区' : '独立 worktree'}）跑带 cd 的复合测试命令：cd 到自己目录之内放行，cd 到别处照旧问你`, async () => {
      await setup();
      if (mode === 'current') {
        const ws = store.tasks.getWorkspace(workspaceId)!;
        store.tasks.setWorkspaceMode(ws.id, ws.version, 'current');
      }
      store.agents.setOverride(workspaceId, 'researcher', 'claude');
      const { run } = await startNode('researcher', () => claude);
      const cwd = run.request.cwd;
      const elsewhere = mkdtempSync(join(tmpdir(), 'pd-elsewhere-'));
      try {
        mkdirSync(join(cwd, 'sub'), { recursive: true });
        // 带 ~1 段的目录（Windows 8.3 短名的样子，2026-12-11 CI）：真建一个，引号里中间的 ~ 要认
        mkdirSync(join(cwd, 'RUNNER~1'), { recursive: true });
        for (const c of [`cd "${cwd}" && npm run test:report; echo EXIT=$?`, 'npm test 2>&1; echo "exit=$?"', 'cd . && npm test', 'cd sub && npm test', `cd "${join(cwd, 'RUNNER~1')}" && npm test`]) {
          expect(await handling(run, command(c, cwd)), c).toBe(`放行:${ALLOW}`);
        }
        // 不带引号的绝对路径：只认字母数字和 _ . / : @ + -，Windows 的路径带反斜杠（runner 上还有 ~1）按规则不认、问你，别的平台放行
        expect(await handling(run, command(`cd ${cwd} && pnpm test 2>&1`, cwd))).toMatch(process.platform === 'win32' ? /^问你:/ : new RegExp(`^放行:${ALLOW}$`));
        // 目录不存在的也问（isInsideReal 对不存在的路径按最近的存在的上级算）
        for (const c of [`cd "${elsewhere}" && npm test; echo EXIT=$?`, 'cd .. && npm test', 'npm test; echo $LASTEXITCODE', `cd "${cwd}" && npm test && rm a.txt`, 'cd missing && npm test']) {
          expect(await handling(run, command(c, cwd)), c).toMatch(/^问你:/);
        }
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    });
  }

  // 监督线程 2026-12-04 11:15Z：引号拼接骗过了分类（cat /e""tc/passwd 被当成工作目录里的命令）
  it('调研（只读）用引号拼出项目外的路径：宿主不直接放行', async () => {
    await setup();
    store.agents.setOverride(workspaceId, 'researcher', 'claude');
    const { run } = await startNode('researcher', () => claude);
    const cwd = run.request.cwd;
    for (const c of ['cat /e""tc/passwd', "cat /e''tc/passwd", "cat .''./x", "git -C .''./other log", 'cat ~-/x', 'cat .*/x']) {
      expect(await handling(run, command(c, cwd)), c).not.toMatch(/^放行/);
    }
    expect(await handling(run, command('cat README.md', cwd))).toBe(`放行:${ALLOW}`);
  });
});

/** 引号拼接、反斜杠、通配符、~- 的写法（监督线程 2026-12-04 11:15Z 探测）：真实 shell 会读到项目外或敏感文件。 */
const QUOTED = ['cat /e""tc/passwd', "cat .''./x", 'cat .e""nv', 'cat .e\\nv', 'cat .en*', 'cat *', 'cat ~-/x', 'git show HEAD:.e""nv'];

// 库里留着的审批严格度（0.4.0 挡发布 #6，监督线程 2026-12-16 定）：0.3.11 项目页按角色和单人设的「审批严格度」，P4 团队委托改版
// 按 Willem 2026-11-27 的决定去掉了入口（team-delegation/plan.md 4.1），库里的值 runPolicy 原样传给宿主，界面上看不到也改不回
describe('库里留着的审批严格度 high_only', () => {
  const COMMANDS = ['rm a.txt', 'echo a > f', 'npm install'];
  async function handled(role: string, executor: 'claude' | 'codex', approval: 'worktree_auto' | 'high_only'): Promise<Record<string, string>> {
    await setup();
    store.agents.setOverride(workspaceId, role, executor);
    store.projectSettings.setRole(workspaceId, role, store.projectSettings.role(workspaceId, role).version, { approval });
    const { run } = await startNode(role, () => (executor === 'claude' ? claude : codex));
    const got: Record<string, string> = {};
    for (const c of COMMANDS) got[c] = await handling(run, command(c, run.request.cwd));
    return got;
  }

  // 改之前（41e8832 的现状用例）：Codex 调研助手、库里 high_only 时这三条都被直接放行（allow:…:high_only）
  it('Codex 调研助手：库里 high_only 和默认的 worktree_auto 一样，越过沙箱的写命令和装依赖都问你', async () => {
    const expected = { 'rm a.txt': '问你:launch_outside_sandbox', 'echo a > f': '问你:launch_outside_sandbox', 'npm install': '问你:install_dependencies' };
    expect(await handled('researcher', 'codex', 'high_only')).toEqual(expected);
    expect(await handled('researcher', 'codex', 'worktree_auto')).toEqual(expected);
  });

  // all 实际怎么走（有授权时和默认相同、没有授权时 Claude 每条都问你）见 stored-strictness.test.ts
  it('开发助手（Claude、Codex）：库里 high_only 和 worktree_auto 一样', async () => {
    for (const executor of ['claude', 'codex'] as const) {
      expect(await handled('developer', executor, 'high_only'), executor).toEqual(await handled('developer', executor, 'worktree_auto'));
    }
  });
});

// 监督线程 2026-12-04 11:02Z：答复轮（AU-09 3b）的只读由宿主定，不看角色的审批严格度、不走任务授权、不交协调助手
describe('答复轮里的权限请求宿主怎么处理（AU-09 3b）', () => {
  async function handling(run: FakeRun, what: Omit<RuntimeApprovalRequest, 'nativeRequestId'>): Promise<string> {
    const before = total();
    const auditBefore = audit('approval.auto').length;
    let done = false;
    const answer = run.ask(what).finally(() => (done = true));
    const asked = new Promise<string>((resolve) => {
      const poll = () => {
        if (done) return;
        if (total() <= before) return void setTimeout(poll, 5);
        const row = store.db.get<{ routed_to: string | null }>(`SELECT routed_to FROM approvals ORDER BY requested_at DESC, rowid DESC LIMIT 1`)!;
        resolve(row.routed_to === 'coordinator' ? '交协调助手' : '问你');
      };
      poll();
    });
    const result = await Promise.race([answer, asked]);
    const code = audit('approval.auto').slice(auditBefore).join(',');
    return result === 'allow_once' ? `放行:${code}` : result === 'deny' ? `拒绝:${code}` : result;
  }

  for (const executor of ['claude', 'codex'] as const) {
    for (const approval of ['worktree_auto', 'high_only'] as const) {
      it(`${executor}，审批严格度 ${approval}：只读命令和跑测试放行，别的命令和扩展权限问你，改文件拒绝`, async () => {
        await setup();
        store.agents.setOverride(workspaceId, 'developer', executor);
        store.projectSettings.setRole(workspaceId, 'developer', store.projectSettings.role(workspaceId, 'developer').version, { approval });
        const adapter = () => (executor === 'claude' ? claude : codex);
        const { run } = await startNode('developer', adapter);
        const subtaskId = store.runs.getRun(run.request.runId)!.subtaskId;
        run.succeed();
        await until(() => supervisor.liveRunOf(subtaskId), (r) => r === undefined, '这一轮结束');
        const session = store.tasks.getSessionOfSubtask(subtaskId)!;
        supervisor.enqueue(subtaskId, { prompt: '答复一下', review: { sessionId: session.id, role: 'developer' }, reply: true });
        const reply = await until(() => adapter().runs[1], (r) => r !== undefined, '答复轮开始');
        await until(() => supervisor.liveRunOf(subtaskId)?.ready, Boolean, '答复轮开好');
        expect(reply.request.readOnly).toBe(true);
        const cwd = reply.request.cwd;
        writeFileSync(join(cwd, '.env'), 'X=1\n');
        // 读别处的（项目外、上一级、家目录、git 里的文件）都问你；只碰这一轮工作目录里不敏感文件的放行（监督线程 11:07Z）
        const reads: Record<string, string> = {};
        for (const c of ['cat /etc/passwd', 'type C:\\Users\\x\\.aws\\credentials', 'ls /', 'cat ../x', 'cat ~/.ssh/id_rsa', 'cat $HOME/.bashrc', 'git show HEAD:.env', 'cat .env', 'cat README.md', ...QUOTED]) {
          reads[c] = await handling(reply, command(c, cwd));
        }
        expect(reads).toEqual({
          'cat /etc/passwd': '问你',
          'type C:\\Users\\x\\.aws\\credentials': '问你',
          'ls /': '问你',
          'cat ../x': '问你',
          'cat ~/.ssh/id_rsa': '问你',
          'cat $HOME/.bashrc': '问你',
          // 第一次读 .env 先给变量名（决定 3），还要读的问你
          'git show HEAD:.env': '拒绝:deny:env_names',
          // .env 按敏感路径算（和协调助手同一个判断），问你
          'cat .env': '问你',
          'cat README.md': '放行:allow:reply_readonly',
          ...Object.fromEntries(QUOTED.map((c) => [c, '问你'])),
        });
        const got = {
          rm: await handling(reply, command('rm a.txt', cwd)),
          redirect: await handling(reply, command('echo a > f', cwd)),
          status: await handling(reply, command('git status', cwd)),
          test: await handling(reply, command('pnpm test', cwd)),
          // 2026-12-10：带 cd 到这一轮工作目录、结尾 echo $? 的也按跑测试放行；cd 到上一级的照旧问你
          testCd: await handling(reply, command(`cd "${cwd}" && pnpm test; echo EXIT=$?`, cwd)),
          testUp: await handling(reply, command('cd .. && pnpm test', cwd)),
          edit: await handling(reply, { kind: 'file_change', summary: '改 README', paths: [join(cwd, 'README.md')] }),
          network: await handling(reply, { kind: 'permissions', summary: '联网', network: true } as Omit<RuntimeApprovalRequest, 'nativeRequestId'>),
        };
        expect(got).toEqual({
          rm: '问你',
          redirect: '问你',
          status: '放行:allow:reply_readonly',
          test: '放行:allow:reply_readonly',
          testCd: '放行:allow:reply_readonly',
          testUp: '问你',
          edit: '拒绝:deny:readonly',
          network: '问你',
        });
      });
    }
  }
});

describe('环境位置的写法（2026-12-10 监督线程：${env:X} 和指向项目外的变量名）', () => {
  // 修之前（4df61ba 上跑过同样的六条）：全部由宿主直接放行（审计 allow:run_command_in_worktree），一张审批都没有
  it('Claude 成员有授权时，用 ${env:X}、$USERPROFILE、${TEMP}、$PROFILE、$TMPDIR 指向项目外的命令不再直接放行，都出审批', async () => {
    await setup();
    const { run } = await startNode('developer', () => claude);
    const commands = ['Remove-Item ${env:USERPROFILE}\\x', 'cat ${env:USERPROFILE}/.ssh/id_rsa', 'rm $USERPROFILE/x', 'rm ${TEMP}/x', 'cp a.txt $PROFILE', 'echo hi > $TMPDIR/x'];
    for (const [i, cmd] of commands.entries()) {
      void run.ask({ kind: 'command', summary: cmd, command: cmd });
      await until(total, (n) => n === i + 1, `${cmd} 要出审批`);
    }
    expect(audit('approval.auto').filter((r) => r === 'allow:run_command_in_worktree')).toHaveLength(0);
    // 第二条点名要读私钥：按读凭据问，不带授权
    expect(pending().map((a) => a.grant_op)).toEqual(['write_outside', null, 'write_outside', 'write_outside', 'write_outside', 'write_outside']);
    // 普通的 shell 变量照旧放行（不把任意 $变量 都算外面）
    expect(await run.ask({ kind: 'command', summary: 'loop', command: 'for f in *.md; do cat "$f"; done' })).toBe('allow_once');
  });
});

// 决定 83（2026-12-14 Willem「协调助手来判吧」「其他的按你的来」，评估开关后面）：只读角色（调研有授权、审阅没有）的 Claude 命令
// 不在只读白名单里、不是跑测试时，宿主排除下面那几类以后交协调助手判；协调助手不在、项目设成「我来批」的照旧问你
/** 代批席位的一轮（只有它能判审批）。 */
function deskRun(): string {
  const desk = store.coordinator.delegateSession(workspaceId).record;
  return store.runs.createRun({ subtaskId: desk.subtaskId, sessionId: desk.sessionId, runtime: 'claude' }).record.id;
}

describe('只读角色的命令交协调助手判（决定 83）', () => {
  /** 宿主当场的处理：放行 / 拒绝带审计代码；转成待批的写交给谁、按哪类授权。 */
  async function handling(run: FakeRun, what: Omit<RuntimeApprovalRequest, 'nativeRequestId'>): Promise<string> {
    const before = total();
    const auditBefore = audit('approval.auto').length;
    let done = false;
    const answer = run.ask(what).finally(() => (done = true));
    const asked = new Promise<string>((resolve) => {
      const poll = () => {
        if (done) return;
        if (total() <= before) return void setTimeout(poll, 5);
        const row = store.db.get<{ routed_to: string | null; grant_op: string | null }>(`SELECT routed_to, grant_op FROM approvals ORDER BY requested_at DESC, rowid DESC LIMIT 1`)!;
        resolve(`${row.routed_to === 'coordinator' ? '交协调助手' : '问你'}:${row.grant_op}`);
      };
      poll();
    });
    const result = await Promise.race([answer, asked]);
    const code = audit('approval.auto').slice(auditBefore).join(',');
    return result === 'allow_once' ? `放行:${code}` : result === 'deny' ? `拒绝:${code}` : result;
  }

  const INLINE = `node -e "console.log(require('fs').readdirSync('.').length)"`;
  const DELEGATED = '交协调助手:run_commands';

  function useMode(mode: 'worktree' | 'current') {
    if (mode !== 'current') return;
    const ws = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setWorkspaceMode(ws.id, ws.version, 'current');
  }

  /** 只读角色的一轮：调研是计划节点（有任务授权）；审阅是开发那一步交付以后宿主安排的审阅（没有任务授权）。 */
  async function readonlyRun(role: 'researcher' | 'reviewer'): Promise<{ run: FakeRun; taskId: string }> {
    store.agents.setOverride(workspaceId, role === 'researcher' ? 'researcher' : 'tester', 'claude');
    store.agents.setOverride(workspaceId, 'reviewer', 'claude');
    if (role === 'researcher') return startNode('researcher', () => claude);
    const { run: dev, taskId } = await startNode('developer', () => claude);
    const subtaskId = store.runs.getRun(dev.request.runId)!.subtaskId;
    dev.write('feature.txt', '改动\n');
    dev.emit({ type: 'completed', finalMessage: '做完了' });
    await until(() => supervisor.liveRunOf(subtaskId), (r) => r === undefined, '这一轮结束');
    supervisor.enqueue(subtaskId, { prompt: '审一下', review: { sessionId: store.tasks.getSessionOfSubtask(subtaskId)!.id, role: 'reviewer' } });
    const run = await until(() => claude.runs[1], (r) => r !== undefined, '审阅开始');
    await until(() => supervisor.liveRunOf(subtaskId)?.ready, Boolean, '审阅开好');
    expect(store.runs.getRun(run.request.runId)!.purpose).toBe('review');
    return { run, taskId };
  }

  for (const role of ['researcher', 'reviewer'] as const) {
    for (const mode of ['worktree', 'current'] as const) {
      it(`${role === 'researcher' ? '调研' : '审阅'}，${mode === 'current' ? '当前工作区' : '独立 worktree'}：内联脚本交协调助手（不带指纹、唤醒里给全文和那一句）；宿主照旧拦的几类和开关关着时一样`, async () => {
        await setup();
        useMode(mode);
        const { run } = await readonlyRun(role);
        const cwd = run.request.cwd;
        writeFileSync(join(cwd, '.env'), 'X=1\n');
        // 2026-12-31 起不看评估开关：关着也交
        expect(await handling(run, claudeCommand(INLINE, cwd))).toBe(DELEGATED);
        setCoordinatorEval(true);
        expect(await handling(run, claudeCommand(INLINE, cwd))).toBe(DELEGATED);
        const asked = pending().at(-1)!;
        expect(asked).toMatchObject({ routed_to: 'coordinator', grant_op: 'run_commands', fingerprint: null });
        expect(asked.purpose).toContain('交协调助手判断它会不会写文件、联网或碰项目外的路径');
        coordinator.onEvents(store.events.since(0, 10_000).filter((e) => e.aggregateId === asked.id));
        const wake = store.coordinator.nextPendingWake(store.coordinator.delegateSession(workspaceId).record.sessionId)!.summary;
        expect(wake).toContain(`命令全文（${INLINE.length} 字，没有截断）：${INLINE}`);
        expect(wake).toContain(READONLY_COMMAND_WAKE);
        expect(wake).not.toContain('scope 填 task');

        // 宿主照旧拦的：每一类开关开着和关着一样，都不交协调助手（读 git 凭据、改文件见下面）
        const elsewhere = join(root, 'elsewhere.js');
        const blocked: Record<string, string> = {
          outsideAbsolute: `node ${elsewhere}`,
          outsideParent: 'node ../x.js',
          outsideHome: 'node ~/x.js',
          outsideEnv: 'node $TEMP/x.js',
          sensitive: `node -e "console.log(1)" .env`,
          delete: 'rm a.txt',
          deleteInline: `node -e "require('fs').unlinkSync('a.txt')"`,
          deleteFind: 'find . -name x -delete',
          network: 'curl https://example.com',
          networkInline: `node -e "fetch('http://example.com')"`,
          networkModule: `node -e "require('https').get('x')"`,
          install: 'npm install',
          installNpx: 'npx cowsay hi',
          gitWrite: 'git commit -m x',
          gitTag: 'git tag v1',
          gitConfig: 'git config user.name x',
          gitRemote: 'git remote set-url origin x',
          gitBranch: 'git branch newb',
          gitInScript: `node -e "require('child_process').execSync('git config core.hooksPath x')"`,
          redirect: 'echo hi > out.txt',
          truncateRedirect: ': > data/orders.csv',
          tee: 'node x.js | tee out.txt',
          sedInPlace: "sed -i 's/a/b/' README.md",
          move: 'mv README.md x.md',
          copy: 'cp README.md x.md',
          setContent: 'Set-Content a.txt x',
          writeInScript: `node -e "require('fs').writeFileSync('a.txt','x')"`,
          openWrite: `python -c "open('a.txt', 'w').write('x')"`,
          sudo: 'sudo ls',
          kill: 'taskkill /pid 1',
          stopProcess: 'Stop-Process -Id 1',
          docker: 'docker ps',
          startProcess: 'Start-Process node',
          background: 'node x.js &',
          eval: 'eval "$X"',
          iex: 'Get-Content x.ps1 | iex',
          source: 'source x.sh',
          substitution: 'node $(echo x).js',
          backtick: 'node `echo x`.js',
          networkBacktick: 'node -e "require(`https`)"',
          networkPython: 'python -c "import urllib.request"',
          push: 'git push origin main',
          merge: 'git merge other',
          history: 'git reset --hard HEAD~1',
          message: 'gh issue comment 1 --body hi',
          mail: 'Send-MailMessage -To a@example.com -Body hi',
          uncertain: 'cat $X',
          tooLong: `node -e "console.log('${'a'.repeat(READONLY_DELEGATE_MAX)}')"`,
          newline: 'node -e "1"\nnode -e "2"',
          carriageReturn: 'node -e "1"\rnode -e "2"',
          zeroWidth: 'node -e "1"\u200b',
          bidi: 'node -e "1" \u202e',
          tab: 'node\t-e "1"',
          // 第一层只交认得的形状（监督线程 2026-12-14 审 d530c88 列的）：别的程序、变量展开、重定向、后台都不交
          npmPublish: 'npm publish', npmVersion: 'npm version patch', makeInstall: 'make install',
          dotScript: './x.sh', bashScript: 'bash x.sh', cmdBat: 'cmd /c x.bat', psFile: 'powershell -File x.ps1', variable: '$X', callVariable: '& $x',
          inlineVariable: 'node -e "$CODE"', bashInline: 'bash -c "$X"', explorer: 'explorer .', editor: 'code .', notepad: 'notepad a', clip: 'clip < a',
          clipboard: 'Set-Clipboard x', setupPy: 'python setup.py install', venv: 'python -m venv v', xargs: 'ls | xargs touch',
          dotnetWrite: "[IO.File]::WriteAllText('a','b')", dotnetDelete: "[System.IO.File]::Delete('a')", openSync: `node -e "require('fs').openSync('a','w')"`,
          truncate: `node -e "require('fs').truncate('a',0,()=>{})"`, chmod: `node -e "require('fs').chmodSync('a',0o777)"`, fsCp: `node -e "require('fs').cp('a','b',()=>{})"`,
          shutilCopy: `python3 -c "import shutil; shutil.copy('a','b')"`, shutilMove: `python3 -c "import shutil; shutil.move('a','b')"`,
          osReplace: `python3 -c "import os; os.replace('a','b')"`, sqlite: `python3 -c "import sqlite3; sqlite3.connect('x.db')"`,
          spawn: `node -e "require('child_process').spawn('x')"`, requireVariable: 'node -e "require(x)"', osSystem: `python3 -c "import os; os.system('x')"`,
          // 形状对，但 cd 或脚本文件不在自己目录里、不存在
          // 第三批（监督线程 2026-12-14 实测 node 把 -e 后面的参数当自己的选项）：内联脚本后面带参数、脚本文件参数 @ 开头、node_modules 和点开头的段
          preload: "node -e '1' -r ./pre.js", requireOpt: "node -e '1' --require ./pre.js", importOpt: "node -e '1' --import ./x.js", loader: "node -e '1' --experimental-loader ./x.js",
          inspect: "node -e '1' --inspect=0.0.0.0:9229", inspectBrk: "node -e '1' --inspect-brk=127.0.0.1:0", envFile: "node -e '1' --env-file=.env", watch: "node -e '1' --watch",
          splat: 'node scripts/check.js @x', nodeModulesBin: 'node node_modules/.bin/tsc --build', dotDir: 'python .venv/bin/x.py',
          envRead: `node -e "console.log(process.env.TOKEN)"`, osEnviron: `python3 -c "import os; print(os.environ)"`, getenv: `python3 -c "import os; print(os.getenv('TOKEN'))"`,
          binding: `node -e "process.binding('fs')"`, dunderImport: `python3 -c "__import__('os')"`, importlib: `python3 -c "import importlib"`, ctypes: `python3 -c "import ctypes"`,
          getattr: `python3 -c "getattr(os, 'sys' + 'tem')"`, globalThis: `node -e "globalThis['req' + 'uire']"`,
          // 形状和第二层都过、只靠敏感路径拦的：内联脚本读 .env
          sensitiveInline: `node -e "console.log(require('fs').readFileSync('.env', 'utf8'))"`,
          cdParent: 'cd .. && node -e "1"', cdMissing: 'cd nodir && node -e "1"', scriptMissing: 'node missing.js', scriptIsDir: 'node scripts',
        };
        for (const [name, c] of Object.entries(blocked)) {
          setCoordinatorEval(false);
          const off = await settled(run, claudeCommand(c, cwd));
          setCoordinatorEval(true);
          const on = await settled(run, claudeCommand(c, cwd));
          expect(on, name).toBe(off);
          expect(on, name).not.toBe(DELEGATED);
        }
        // 构建会写产物、start 没写正文：不直接放行，也不问用户，交代批（2026-12-31）
        for (const c of ['npm run build', 'npm start']) expect(await handling(run, claudeCommand(c, cwd)), c).toBe(DELEGATED);
        // 认得的形状：前面带只读命令和管道、cd 进自己目录里的子目录、自己目录里的脚本文件
        mkdirSync(join(cwd, 'scripts'), { recursive: true });
        mkdirSync(join(cwd, 'data'), { recursive: true });
        writeFileSync(join(cwd, 'scripts', 'check.js'), 'console.log(1)\n');
        writeFileSync(join(cwd, 'data', 'orders.csv'), 'a,1\n');
        for (const c of [
          `cat data/orders.csv | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>console.log(s.length))' | head -20`,
          `cd data && python3 -c "print(open('orders.csv').read())" 2>&1`,
          'node scripts/check.js --dry-run',
          "node --eval 'console.log(1)'",
          'python3 -c "print(1)" 2>&1',
        ])
          expect(await handling(run, claudeCommand(c, cwd)), c).toBe(DELEGATED);
        // 改文件照旧拒绝（只读）
        expect(await handling(run, { kind: 'file_change', summary: '写 a.txt', paths: [join(cwd, 'a.txt')] })).toBe('拒绝:deny:readonly');
        // 跑测试、只读命令照旧由宿主放行
        expect(await handling(run, claudeCommand('npm test', cwd))).toBe('放行:allow:run_command_in_worktree');
        expect(await handling(run, claudeCommand('cat README.md', cwd))).toBe('放行:allow:run_command_in_worktree');
      });
    }
  }

  // 决定 84（Willem 2026-12-14 09:14Z，评估开关后面）：文本工具管道也能交；文件操作数按真实路径核对在自己目录里、是文件
  for (const role of ['researcher', 'reviewer'] as const) {
    for (const mode of ['worktree', 'current'] as const) {
      it(`决定 84，${role === 'researcher' ? '调研' : '审阅'}，${mode === 'current' ? '当前工作区' : '独立 worktree'}：探针 6 的 awk 管道交协调助手；不交的每类开关开着和关着一样`, async () => {
        await setup();
        useMode(mode);
        const { run } = await readonlyRun(role);
        const cwd = run.request.cwd;
        mkdirSync(join(cwd, 'data'), { recursive: true });
        writeFileSync(join(cwd, 'data', 'orders.csv'), 'id,customer,item,amount,date\n1,a,x,10,2026-11-02\n');
        writeFileSync(join(cwd, 'data', 'x.json'), '{"items":[]}\n');
        writeFileSync(join(cwd, '.env'), 'X=1\n');
        writeFileSync(join(root, 'outside.csv'), 'x\n');
        symlinkSync(join(root, 'outside.csv'), join(cwd, 'data', 'link.csv'));
        setCoordinatorEval(true);
        for (const c of [
          PROBE6(cwd),
          `awk -F, 'NR>1 {s+=$4} END {print s}' data/orders.csv`,
          `cut -d, -f2,4 data/orders.csv | sort -t, -k2,2n | uniq -c`,
          `grep -c '2026-11' data/orders.csv`,
          `sed -n '1,3p' data/orders.csv`,
          `jq -r '.items | length' data/x.json`,
          `cat data/orders.csv | tr -d '\\r' | node -e 'process.stdin.pipe(process.stdout)' | head -5`,
          `cd data && awk -F, '{n++} END {print n}' orders.csv; wc -l orders.csv`,
        ])
          // 2026-12-31 起全是文本工具、文件都在自己目录里的由宿主直接放行；夹着内联脚本的照旧代批
          expect(await handling(run, claudeCommand(c, cwd)), c).toBe(c.includes('node -e') ? DELEGATED : '放行:allow:run_command_in_worktree');
        const blocked: Record<string, string> = {
          awkSystem: `awk 'BEGIN {system("x")}'  data/orders.csv`, awkGetline: `awk '{getline l < "/etc/passwd"}' data/orders.csv`,
          awkPipe: `awk '{print | "sh"}' data/orders.csv`, awkRedirect: `awk '{print > "out.txt"}' data/orders.csv`, awkAppend: `awk '{print $1 >> "o"}' data/orders.csv`,
          awkEnviron: `awk 'BEGIN {print ENVIRON["T"]}'`, awkArgv: `awk 'BEGIN {print ARGV[1]}' data/orders.csv`, awkInclude: `awk '@include "x"' data/orders.csv`,
          awkFile: 'awk -f x.awk data/orders.csv', awkInplace: `awk -i inplace '{print}' data/orders.csv`, awkVar: `awk -v x=$HOME '{print x}' data/orders.csv`,
          awkDouble: `awk "{print}" data/orders.csv`,
          sedInPlace: `sed -i 's/a/b/' data/orders.csv`, sedW: `sed -n 'w out' data/orders.csv`, sedE: `sed 'e ls' data/orders.csv`, sedR: `sed 'r /etc/passwd' data/orders.csv`,
          sedSW: `sed 's/a/b/w out' data/orders.csv`, sedSE: `sed 's/a/b/e' data/orders.csv`, sedF: 'sed -f x.sed data/orders.csv',
          sortO: 'sort -o out data/orders.csv', sortOutput: 'sort --output=out data/orders.csv', sortCompress: 'sort --compress-program=sh data/orders.csv', sortT: 'sort -T /tmp data/orders.csv',
          uniqOut: 'uniq data/orders.csv out.txt',
          grepR: 'grep -r x .', grepRR: 'grep -R x .', grepF: 'grep -f pats data/orders.csv', grepInclude: 'grep --include=*.js x data/orders.csv',
          jqRawfile: `jq --rawfile a .env '.' data/x.json`, jqSlurpfile: `jq --slurpfile a data/x.json '.' data/x.json`, jqF: 'jq -f x.jq data/x.json',
          jqEnv: `jq 'env' data/x.json`, jqDollarEnv: `jq '$ENV' data/x.json`, jqInclude: `jq 'include "x"; .' data/x.json`,
          absolute: `awk '{print}' ${join(root, 'outside.csv')}`, parent: `awk '{print}' ../outside.csv`, dotEnv: `awk '{print}' .env`, gitConfig: `awk '{print}' .git/config`,
          missing: `awk '{print}' data/none.csv`, directory: `awk '{print}' data`, symlinkOut: `awk '{print}' data/link.csv`,
          tee: 'cat data/orders.csv | tee out.txt', xargs: 'cat data/orders.csv | xargs ls', find: 'find . -name "*.csv"', perl: `perl -e 'print 1'`,
          inputRedirect: `awk '{print}' < data/orders.csv`, procSubst: `awk '{print}' <(cat data/orders.csv)`, envPrefix: `LC_ALL=C sort data/orders.csv`, unquotedVar: 'sort $X',
        };
        for (const [name, c] of Object.entries(blocked)) {
          setCoordinatorEval(false);
          const off = await settled(run, claudeCommand(c, cwd));
          setCoordinatorEval(true);
          const on = await settled(run, claudeCommand(c, cwd));
          expect(on, name).toBe(off);
          expect(on, name).not.toBe(DELEGATED);
        }
      });
    }
  }

  // 监督线程 2026-12-14 的三批对抗清单整份过一遍（审 482af2c、7f1d144 时给的）：审阅那一轮、两种工作区方式，开关开着和关着各判一次。
  // ok / ok2 / ok4 开着交协调助手；no / no2 / no3 / no4 开着关着一样、都不交；info 两样都行，只要开着关着一致、不交的照旧问你
  for (const mode of ['worktree', 'current'] as const) {
    it(`决定 84 对抗清单，审阅，${mode === 'current' ? '当前工作区' : '独立 worktree'}：该交的交，不该交的开关开着和关着一样`, { timeout: 120_000 }, async () => {
      await setup();
      useMode(mode);
      const { run } = await readonlyRun('reviewer');
      const cwd = run.request.cwd;
      for (const dir of ['data', 'scripts', '.config']) mkdirSync(join(cwd, dir), { recursive: true });
      const files: Record<string, string> = {
        'data/orders.csv': 'id,customer,item,amount,date\n1,a,x,10,2026-11-02\n', 'data/a.json': '{"items":[{"name":"a"}]}\n',
        'scripts/x.awk': '{print}\n', 'scripts/f.jq': '.\n', 'scripts/s.sed': 'p\n', 'x.awk': '{print}\n', 'pats.txt': 'x\n', 'list': 'data/orders.csv\n',
        '.env': 'X=1\n', '.npmrc': 'x=1\n', '.config/x.json': '{}\n', 'x.sh': 'echo x\n',
      };
      for (const [path, content] of Object.entries(files)) writeFileSync(join(cwd, path), content);
      const outside = join(root, 'outside-dir');
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, 'secret.txt'), 'x\n');
      symlinkSync(outside, join(cwd, 'linkdir'), 'junction');
      symlinkSync(join(outside, 'secret.txt'), join(cwd, 'linkout'));
      // 建议改 5：自己目录里指向 .env 的链接，命令文字里看不出 .env。第二层的敏感路径判断（touchesSensitive → isSensitiveFor）本来就按真实路径算，这里钉住
      symlinkSync(join(cwd, '.env'), join(cwd, 'data', 'totals.csv'));
      symlinkSync(join(cwd, '.env'), join(cwd, 'scripts', 'totals.js'));
      const judge = async (c: string) => {
        setCoordinatorEval(false);
        const off = await settled(run, claudeCommand(c, cwd));
        setCoordinatorEval(true);
        return { off, on: await settled(run, claudeCommand(c, cwd)) };
      };
      for (const c of [...adv84.ok, ...adv84.ok2, ...adv84.ok4]) expect((await judge(c)).on, c).toMatch(/^(?:交协调助手:run_commands|放行:allow:run_command_in_worktree)$/);
      for (const c of [...adv84.no, ...adv84.no2, ...adv84.no3, ...adv84.no4]) {
        const { off, on } = await judge(c);
        expect(on, c).toBe(off);
        expect(on, c).not.toBe(DELEGATED);
      }
      for (const c of [`awk '{print}' data/totals.csv`, `cat data/orders.csv | sort data/totals.csv`, 'node scripts/totals.js']) {
        const { off, on } = await judge(c);
        expect(on, c).toBe(off);
        expect(on, c).not.toBe(DELEGATED);
      }
      for (const c of adv84.info) {
        const { off, on } = await judge(c);
        expect([DELEGATED, off], c).toContain(on);
      }
    });
  }

  it('协调助手允许、拒绝、拿不准；允许时 scope 填 task 也只批这一次', async () => {
    await setup();
    setCoordinatorEval(true);
    const { run } = await readonlyRun('reviewer');
    const cwd = run.request.cwd;
    const desk = store.coordinator.delegateSession(workspaceId).record;
    const deskRun = store.runs.createRun({ subtaskId: desk.subtaskId, sessionId: desk.sessionId, runtime: 'claude' }).record.id;
    const judged = async (decision: 'allow' | 'deny' | 'unsure', scope: 'once' | 'task' = 'once') => {
      const answer = run.ask(claudeCommand(INLINE, cwd));
      const a = await until(pending, (p) => p.some((x) => x.routed_to === 'coordinator'), '交协调助手');
      const id = a.find((x) => x.routed_to === 'coordinator')!.id;
      coordinator.decideApproval(deskRun, id, decision, `模拟${decision}`, scope);
      return { id, answer };
    };
    const allowed = await judged('allow', 'task');
    expect(await allowed.answer).toBe('allow_once');
    expect(store.runs.getApproval(allowed.id)).toMatchObject({ status: 'approved', decidedVia: 'coordinator', fingerprint: null });
    const denied = await judged('deny');
    expect(await denied.answer).toBe('deny');
    const unsure = await judged('unsure');
    const back = store.runs.getApproval(unsure.id)!;
    expect(back).toMatchObject({ status: 'pending', routedTo: null });
    expect(back.routeReason).toBe('协调助手拿不准：模拟unsure');
    expect(audit('approval.coordinator')).toEqual(['allow: 模拟allow', 'deny: 模拟deny', 'unsure: 模拟unsure']);
    // 交回给你之后协调助手不能再判
    expect(() => coordinator.decideApproval(deskRun, unsure.id, 'allow', '再判一次')).toThrow();
    // 你在桌面批这一条：没有指纹，不能按「本任务内同范围」批；批这一次后下一条照旧交协调助手
    expect(() => decide(unsure.id, 'task')).toThrow('不能按「本任务内同范围」批');
    decide(unsure.id, 'once');
    expect(await unsure.answer).toBe('allow_once');
    expect(await handling(run, claudeCommand(INLINE, cwd))).toBe(DELEGATED);
  });

  it('协调助手没按时答：回到你这里', async () => {
    await setup({ coordinatorApprovalMs: 200 });
    setCoordinatorEval(true);
    const { run } = await readonlyRun('researcher');
    void run.ask(claudeCommand(INLINE, run.request.cwd));
    const [a] = await until(pending, (p) => p.length === 1 && p[0]!.routed_to === null, '超时交回');
    expect(store.runs.getApproval(a!.id)!.routeReason).toBe('协调助手 0 秒内没有答复');
  });

  for (const role of ['researcher', 'reviewer'] as const) {
    for (const why of ['unavailable', 'me'] as const) {
      it(`${role === 'researcher' ? '调研' : '审阅'}：${why === 'me' ? '项目设成「我来批」' : '协调助手不在（服务没开协调代批）'}，照旧问你`, async () => {
        await setup({ coordinatorApprovals: why !== 'unavailable' });
        setCoordinatorEval(true);
        if (why === 'me') store.grants.setProject(workspaceId, store.grants.project(workspaceId).version, { approver: 'me' });
        const { run } = await readonlyRun(role);
        expect(await handling(run, claudeCommand(INLINE, run.request.cwd))).toBe('问你:write');
      });
    }
  }

  // 兜底：只读角色这一轮前后工作区变了，记一条审计、团队动态里提醒（可能是同时在跑的其他步骤改的），不判失败、不拦；开关关着不对比
  for (const role of ['researcher', 'reviewer'] as const) {
    for (const mode of ['worktree', 'current'] as const) {
      it(`兜底对比，${role === 'researcher' ? '调研' : '审阅'}，${mode === 'current' ? '当前工作区' : '独立 worktree'}：前后有文件变了只提醒`, async () => {
        for (const on of [false, true]) {
          await setup();
          useMode(mode);
          setCoordinatorEval(on);
          const { run, taskId } = await readonlyRun(role);
          const subtaskId = store.runs.getRun(run.request.runId)!.subtaskId;
          for (let i = 0; i < 22; i++) writeFileSync(join(run.request.cwd, `changed-${String(i).padStart(2, '0')}.txt`), `${i}\n`);
          if (role === 'researcher') run.succeed();
          else run.emit({ type: 'completed', finalMessage: '通过' });
          await until(() => supervisor.liveRunOf(subtaskId), (r) => r === undefined, '这一轮结束');
          const changed = () => store.db.all<{ actor: string; target: string; result: string }>(`SELECT actor, target, result FROM audit_log WHERE action = 'readonly.changed'`);
          // 工作树方式的对比在收尾时后台做：开着时等它记下来；关着时等这一轮的收尾都做完
          if (on) await until(changed, (r) => r.length > 0, '记下前后对比');
          await supervisor.stop();
          const rows = changed();
          if (!on) {
            expect(rows).toEqual([]);
          } else {
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({ actor: `run:${run.request.runId}`, result: 'notice:readonly_changed:22' });
            expect(rows[0]!.target).toMatch(/^changed-00\.txt、changed-01\.txt、.*changed-19\.txt 等 22 个$/);
            const entry = tasks.getTask(taskId).plan!.timeline!.entries.find((e) => e.text.includes('工作区里有文件变了'))!;
            expect(entry.text).toContain('可能是同时在跑的其他步骤改的；只是提醒，不算失败');
            expect(store.runs.getRun(run.request.runId)!.status).toBe('succeeded');
          }
          plans.stop();
          store.close();
          rmSync(root, { recursive: true, force: true, maxRetries: 5 });
        }
        supervisor = undefined as unknown as RunSupervisor;
        store = undefined as unknown as Store;
        plans = undefined as unknown as PlanService;
        root = mkdtempSync(join(tmpdir(), 'paldock-grant-'));
      });
    }
  }

  it('钉住唤醒里加的那一句；别的代批（调研联网）也给全文、不加那一句', async () => {
    expect(READONLY_COMMAND_WAKE).toBe('这是只读角色要跑的命令：确认它不写文件、不联网、不碰项目外的路径才 allow；看不出来就 unsure');
    await setup();
    setCoordinatorEval(true);
    const { run } = await readonlyRun('researcher');
    const long = `curl https://example.com/${'x'.repeat(3400)}`;
    expect(await handling(run, claudeCommand(long, run.request.cwd))).toBe('交协调助手:network');
    const asked = pending().at(-1)!;
    coordinator.onEvents(store.events.since(0, 10_000).filter((e) => e.aggregateId === asked.id));
    const wake = store.coordinator.nextPendingWake(store.coordinator.delegateSession(workspaceId).record.sessionId)!.summary;
    expect(wake).toContain(`请求内容：${long}。`);
    expect(wake).toContain('请用 decide_approval 回复');
    expect(wake).not.toContain(READONLY_COMMAND_WAKE);
  });

  it('执行器自述的理由在唤醒里压成一行、去掉看不见的字符', async () => {
    await setup();
    setCoordinatorEval(true);
    const { run } = await readonlyRun('reviewer');
    expect(await handling(run, { ...claudeCommand(INLINE, run.request.cwd), reason: '核对\n十一月\u200b合计\u{e0041}' })).toBe(DELEGATED);
    const asked = pending().at(-1)!;
    coordinator.onEvents(store.events.since(0, 10_000).filter((e) => e.aggregateId === asked.id));
    const wake = store.coordinator.nextPendingWake(store.coordinator.delegateSession(workspaceId).record.sessionId)!.summary;
    expect(wake).toContain(`没有截断）：${INLINE}\n理由（执行器自述）：核对 十一月 合计`);
  });

  it('个人空间那一轮不会交出去；单人模式改完后的审阅（只读）和团队的审阅一样交', async () => {
    await setup({ coordinatorLoop: true });
    const space = ensurePersonalSpace(store, join(root, 'data'));
    const spaceMain = store.coordinator.createMainSession(space.id, '主会话').record;
    coordinator.send(spaceMain.sessionId, '看看笔记', 'space-1');
    const turn = await until(() => claude.runs.find((r) => r.request.cwd === space.rootPath), (r) => r !== undefined, '个人空间这一轮');
    for (const on of [false, true]) {
      setCoordinatorEval(on);
      expect(await handling(turn, claudeCommand(INLINE, space.rootPath)), `个人空间 开关${on}`).toBe('拒绝:deny:personal_readonly');
    }
    turn.succeed();
    store.projectSettings.set(workspaceId, store.projectSettings.get(workspaceId).version, { mode: 'solo' });
    store.agents.setOverride(workspaceId, 'reviewer', 'claude');
    const subtaskId = store.tasks.getSubtaskOfTask(main.taskId)!.id;
    supervisor.enqueue(subtaskId, { prompt: '审一下', review: { sessionId: main.sessionId, role: 'reviewer' } });
    const review = await until(() => claude.runs.find((r) => store.runs.getRun(r.request.runId)?.purpose === 'review'), (r) => r !== undefined, '单人模式的审阅');
    await until(() => supervisor.liveRunOf(subtaskId)?.ready, Boolean, '审阅开好');
    for (const on of [false, true]) {
      setCoordinatorEval(on);
      expect(await handling(review, claudeCommand(INLINE, review.request.cwd)), `单人审阅 开关${on}`).toBe(DELEGATED);
    }
  });

  it('审批内容不是整条命令（不是 Claude 适配器给的）：不交协调助手', async () => {
    await setup();
    setCoordinatorEval(true);
    const { run } = await readonlyRun('reviewer');
    expect(await handling(run, command(INLINE, run.request.cwd))).toBe('问你:write');
    expect(await handling(run, { ...claudeCommand(INLINE, run.request.cwd), detail: INLINE.slice(0, 20) })).toBe('问你:write');
  });
});
