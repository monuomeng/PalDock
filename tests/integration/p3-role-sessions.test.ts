/**
 * 角色会话复用（2026-11-26 已定）：计划节点按（项目，角色，执行器）复用原生会话，并行用会话池，
 * 用久了先写摘要再换新会话（换下的归档），续用失败时换新会话重试。离线，模拟执行器。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { McpGateway, PlanService, RunSupervisor, TaskGraphScheduler, TaskService, assignSteps, coordinatorMember, hasRolePrompt, refreshPlan, requestRefresh, rolePromptView, saveRolePrompt } from '@paldock/application';
import type { PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeEvent } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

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
const logs: string[] = [];

async function setup(options: { maxRunsPerTask?: number; maxTurns?: number } = {}) {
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
    fullPrompt: (subtask) => scheduler.promptFor(subtask),
    limits: options.maxRunsPerTask ? { maxRunsPerTask: options.maxRunsPerTask } : {},
    ...(options.maxTurns ? { roleSessionLimits: { roleSessionMaxTurns: options.maxTurns, roleSessionMaxTokens: 1e12 } } : {}),
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  plans = new PlanService({ store, scheduler, publish });
  workspaceId = store.tasks.ensureWorkspace('repo', repo).id;
}

afterEach(async () => {
  await supervisor?.stop();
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

describe('角色会话复用', () => {
  it('使用者档案（AU-20）：专业助手新开会话的说明末尾带上档案', async () => {
    await setup({ maxRunsPerTask: 1 });
    store.userProfile.set('汇报：三行以内');
    await runPlan([{ key: 'x1', role: 'developer' }]);
    const x1 = await started('x1');
    expect(x1.request.instructions).toContain('你是 PalDock 的开发助手');
    expect(x1.request.instructions).toMatch(/\n\n使用者档案（[^\n]*\n汇报：三行以内$/);
    x1.succeed();
  });

  it('同一角色的多个子任务在同一个原生会话里开新 turn：角色说明只发一次，每轮带这一轮的工作目录', async () => {
    await setup({ maxRunsPerTask: 1 });
    await runPlan([
      { key: 'x1', role: 'developer' },
      { key: 'x2', role: 'developer' },
    ]);
    const x1 = await started('x1');
    expect(x1.request.resumeThreadId).toBeUndefined();
    expect(x1.request.instructions).toContain('你是 PalDock 的开发助手');
    expect(x1.request.prompt).toContain(`工作方式：独立 worktree。工作目录是 ${x1.request.cwd}`);
    x1.succeed();

    const x2 = await started('x2');
    expect(x2.request.resumeThreadId).toBe(x1.threadId);
    expect(x2.request.instructions).toBeUndefined();
    expect(x2.request.cwd).not.toBe(x1.request.cwd);
    expect(x2.request.prompt).toContain(`工作方式：独立 worktree。工作目录是 ${x2.request.cwd}`);
    x2.succeed();
    await idle();
    expect(sessions()).toEqual([{ role: 'developer', status: 'idle', turns: 2, native_thread_id: x1.threadId, summary: null }]);
    // 两次 Run 都记着用的是这个角色会话
    const roleSessionIds = store.db.all<{ role_session_id: string }>(`SELECT DISTINCT role_session_id FROM runs WHERE role_session_id IS NOT NULL`);
    expect(roleSessionIds).toHaveLength(1);
    // 运行快照（AU-03）：发了什么记什么；续用会话那一轮角色说明没有重新下发，如实写「沿用」
    const segment = (runId: string, kind: string) => store.launches.get(runId)!.segments.find((x) => x.kind === kind)!;
    const first = store.launches.get(x1.request.runId)!;
    expect(first).toMatchObject({ runtime: 'claude', modelConfigured: null, modelReported: 'claude-fake', cwd: x1.request.cwd });
    expect(first.head).toMatch(/^[0-9a-f]{40}$/);
    expect(segment(x1.request.runId, 'role').body).toBe(x1.request.instructions);
    expect(segment(x1.request.runId, 'sent').body).toBe(x1.request.prompt);
    expect(segment(x1.request.runId, 'task').body).toContain('你负责的子任务：x1');
    expect(segment(x1.request.runId, 'brief').body).toContain('工作方式：独立 worktree');
    expect(segment(x1.request.runId, 'background')).toMatchObject({ body: null, note: '无', source: '项目规则 / 上次确认单' });
    expect(segment(x2.request.runId, 'role')).toMatchObject({
      body: null,
      hash: null,
      note: '沿用会话开始时的角色说明，这一轮没有重新下发',
      ref: { runId: x1.request.runId, hash: segment(x1.request.runId, 'role').hash },
    });
    // 权限：指向这次 Run 的授权快照（P4-14 的 run_grants）
    expect(segment(x1.request.runId, 'grant')).toEqual({ kind: 'grant', body: null, hash: null, note: '见这次 Run 的授权快照', ref: { runId: x1.request.runId } });
    expect(store.grants.ofRun(x1.request.runId)).toBeDefined();
    expect(segment(x1.request.runId, 'wake')).toMatchObject({ body: null, note: '派工或你直接发起' });
    expect(segment(x2.request.runId, 'sent').body).toBe(x2.request.prompt);
    // 同一份角色说明只存一份
    expect(store.db.all(`SELECT hash FROM prompt_blobs WHERE body = ?`, x1.request.instructions!)).toHaveLength(1);
  });

  it('不同角色用不同的会话；并行时按角色的并发上限建会话池，满了就排队，空出来再复用', async () => {
    await setup();
    // 测试助手的并发上限是 2：三个独立的测试节点只开两个会话，第三个等前面的放回
    await runPlan([
      { key: 't1', role: 'tester' },
      { key: 't2', role: 'tester' },
      { key: 't3', role: 'tester' },
      { key: 'd1', role: 'developer' },
    ]);
    const [t1, t2, d1] = await Promise.all([started('t1'), started('t2'), started('d1')]);
    expect(new Set([t1.threadId, t2.threadId, d1.threadId]).size).toBe(3);
    await new Promise((r) => setTimeout(r, 100));
    expect(runtime.started('t3')).toBeUndefined();
    t2.succeed();
    const t3 = await started('t3');
    expect(t3.request.resumeThreadId).toBe(t2.threadId);
    t1.succeed();
    t3.succeed();
    d1.succeed();
    await idle();
    expect(sessions().map((s) => `${s.role}:${s.turns}`).sort()).toEqual(['developer:1', 'tester:1', 'tester:2']);
    // 交付后都在等审阅（这里没有审阅闸门放行）
    // 任务群成员（AU-04）：三个互不依赖的测试步骤可能同时进行，分成三个测试成员；派工和 Run 都挂着步骤归属的成员
    const taskId = store.tasks.getSubtask(store.runs.getRun(t1.request.runId)!.subtaskId)!.taskId;
    const members = store.members.ofTask(taskId);
    expect(members.map((m) => `${m.role}:${m.seq}`)).toEqual(['coordinator:1', 'developer:1', 'tester:1', 'tester:2', 'tester:3']);
    const owner = new Map(store.members.steps(taskId).map((s) => [s.nodeKey, s.memberId]));
    for (const [key, run] of [['t1', t1], ['t2', t2], ['t3', t3], ['d1', d1]] as const) {
      expect(store.runs.getRun(run.request.runId)!.memberId).toBe(owner.get(key));
      expect(store.dispatches.ofSubtask(store.runs.getRun(run.request.runId)!.subtaskId)[0]!.memberId).toBe(owner.get(key));
    }
    const detail = new TaskService({ store, supervisor, dataRoot: root, publish: () => {} }).getTask(taskId);
    expect(detail.plan!.members!.map((m) => [m.role, m.name.endsWith(' A') || m.name.endsWith(' B') || m.name.endsWith(' C'), m.steps, m.status])).toEqual([
      ['coordinator', false, [], 'idle'],
      ['developer', false, ['d1'], 'waiting'],
      ['tester', true, ['t1'], 'waiting'],
      ['tester', true, ['t2'], 'waiting'],
      ['tester', true, ['t3'], 'waiting'],
    ]);
    // 团队动态的派工行：协调助手 → 那一步的成员
    const dispatchLine = detail.plan!.timeline!.entries.find((e) => e.kind === 'dispatch' && e.nodeKey === 't2')!;
    expect([dispatchLine.fromMember, dispatchLine.toMember]).toEqual([members[0]!.id, owner.get('t2')]);
    // 改显示名：和同任务别的成员重名的不收；改成功发 task.member_renamed，界面据此重画
    const published: string[] = [];
    const tasks = new TaskService({ store, supervisor, dataRoot: root, publish: (events) => published.push(...events.map((e) => e.type)) });
    const [testerA, testerB] = detail.plan!.members!.filter((m) => m.role === 'tester');
    expect(() => tasks.renameMember(testerB!.id, testerA!.name)).toThrow(/已经有叫/);
    tasks.renameMember(testerB!.id, '小测');
    expect(published).toEqual(['task.member_renamed']);
    expect(tasks.members(taskId).find((m) => m.id === testerB!.id)!.name).toBe('小测');
  });

  it('任务群成员（AU-04）：串行的几步同角色只有一个成员；计划改版后原成员 ID 不变，新步骤按规则分', async () => {
    await setup();
    await runPlan([
      { key: 'a', role: 'developer' },
      { key: 'b', role: 'developer', dependsOn: ['a'] },
    ]);
    const a = await started('a');
    const taskId = store.tasks.getSubtask(store.runs.getRun(a.request.runId)!.subtaskId)!.taskId;
    const before = store.members.ofTask(taskId).filter((m) => m.role === 'developer');
    expect(before).toHaveLength(1);
    expect(Object.fromEntries(store.members.steps(taskId).map((s) => [s.nodeKey, s.memberId]))).toEqual({ a: before[0]!.id, b: before[0]!.id });
    // 计划第 2 版（运行中改版确认后，下一次派工时分配新步骤）：加一步和 b 并行的 c
    assignSteps(store, taskId, [
      { key: 'a', role: 'developer', dependsOn: [] },
      { key: 'b', role: 'developer', dependsOn: ['a'] },
      { key: 'c', role: 'developer', dependsOn: ['a'] },
    ]);
    const after = Object.fromEntries(store.members.steps(taskId).map((s) => [s.nodeKey, s.memberId]));
    expect(after.a).toBe(before[0]!.id);
    expect(after.b).toBe(before[0]!.id);
    expect(after.c).not.toBe(before[0]!.id);
    expect(store.members.ofTask(taskId).filter((m) => m.role === 'developer').map((m) => m.seq)).toEqual([1, 2]);
    // 改版前的任务（没有成员记录）一旦有了协调助手、审阅成员的记录就不再推断：这时先把步骤分好存库，步骤成员不丢
    store.db.run('UPDATE runs SET member_id = NULL WHERE subtask_id IN (SELECT id FROM subtasks WHERE task_id = ?)', taskId);
    store.db.run('UPDATE dispatches SET member_id = NULL WHERE task_id = ?', taskId);
    store.db.run('DELETE FROM member_steps WHERE task_id = ?', taskId);
    store.db.run('DELETE FROM task_members WHERE task_id = ?', taskId);
    coordinatorMember(store, taskId);
    // 已确认的计划是 a → b（上面的 c 是手动分的，不在计划里）
    const developer = store.members.ofTask(taskId).find((m) => m.role === 'developer')!;
    expect(store.members.ofTask(taskId).map((m) => `${m.role}:${m.seq}`)).toEqual(['coordinator:1', 'developer:1']);
    expect(store.members.steps(taskId)).toEqual(expect.arrayContaining([{ nodeKey: 'a', memberId: developer.id }, { nodeKey: 'b', memberId: developer.id }]));
  });

  it('成员资料（AU-05）：点成员是现在的资料，点历史发言是那次 Run 的；旧 Run 逐项「当时未记录」，对话删了写「随对话删除」', async () => {
    await setup();
    // 协调助手在对话里提出计划（它的回合有运行快照）
    const session = store.coordinator.createMainSession(workspaceId, '会话 1').record;
    const coordRun = store.runs.createRun({ subtaskId: session.subtaskId, sessionId: session.sessionId, runtime: 'claude' }).record;
    store.launches.record({ runId: coordRun.id, segments: [{ kind: 'wake', body: '你说：先做 a，再测' }], requirementVersion: null, runtime: 'claude', modelConfigured: null, cwd: null, branch: null, head: null });
    const caller = gateway.authenticate(gateway.issue(coordRun.id, 'coordinator', 60_000))!;
    const { planId } = (await gateway.call(caller, 'propose_plan', {
      title: '计划',
      goal: '目标',
      nodes: [
        { key: 'a', role: 'developer', title: 'a', goal: '做 a', dependsOn: [] },
        { key: 't', role: 'tester', title: 't', goal: '测 a', dependsOn: ['a'] },
      ],
    })) as { planId: string };
    await plans.confirm(planId, store.plans.getPlan(planId)!.version);
    const a = await started('a');
    a.succeed();
    await idle();
    const first = store.runs.getRun(a.request.runId)!;
    const taskId = store.tasks.getSubtask(first.subtaskId)!.taskId;
    const tasks = new TaskService({ store, supervisor, dataRoot: root, publish: () => {} });
    const byRole = (role: string) => tasks.members(taskId).find((m) => m.role === role)!;
    const developer = byRole('developer');

    // 点历史发言：那次 Run 的快照和授权快照
    const then = tasks.memberProfile(taskId, developer.id, first.id);
    expect([then.basis, then.note, then.run!.id, then.run!.nodeKey]).toEqual(['run', null, first.id, 'a']);
    expect([then.work, then.run!.status]).toEqual(['a', 'succeeded']);
    expect(then.runtime).toEqual({ value: { runtime: 'claude', modelConfigured: null, modelReported: 'claude-fake' } });
    expect('value' in then.workplace && then.workplace.value.cwd).toBe(a.request.cwd);
    expect('value' in then.segments && then.segments.value.map((x) => x.kind)).toContain('task');
    const permissions = 'value' in then.permissions ? then.permissions.value : null;
    expect(permissions!.workspaceMode).toBe('worktree');
    expect(permissions!.lines.some((l) => l.startsWith('助手直接做：'))).toBe(true);
    expect(permissions!.rules.find((r) => r.op === 'push')!.route).not.toBe('allow');
    expect(permissions!.exceptions).toEqual([]);
    // 交付给谁：先送审阅，再给依赖它的下一步的成员；没有下一步的交给你。角色默认说明给现在的
    const tester = byRole('tester');
    expect(then.deliversTo).toEqual([
      { memberId: null, name: '审阅助手', why: '交付先送审阅' },
      { memberId: tester.id, name: tester.name, why: '接着做「t」' },
    ]);
    expect(tasks.memberProfile(taskId, tester.id).deliversTo.at(-1)).toEqual({ memberId: null, name: '你', why: '没有下一步：合入任务分支后由你验收' });
    expect(then.roleTemplate).toContain('你是 PalDock 的开发助手');
    // 这个任务里批过的例外：看那次 Run 只列它结束前批的，并写进权限的话里
    store.grants.addException(taskId, { op: 'network', fingerprint: 'f1', label: '下载依赖', decidedBy: 'you' });
    store.grants.addException(taskId, { op: 'network', fingerprint: 'f2', label: '之后才批的', decidedBy: 'you' });
    store.db.run(`UPDATE grant_exceptions SET created_at = ? WHERE fingerprint = 'f1'`, first.startedAt);
    const withException = tasks.memberProfile(taskId, developer.id, first.id);
    const granted = 'value' in withException.permissions ? withException.permissions.value : null;
    expect(granted!.exceptions.map((e) => [e.label, e.decidedBy, e.applies])).toEqual([['下载依赖', 'you', true]]);
    expect(granted!.lines).toContain('这个任务里批过、同范围不再问：其他联网「下载依赖」（你批的）。');
    // 任务结束时例外一并撤销：那次 Run 结束前还没撤销的照样列
    store.db.run(`UPDATE grant_exceptions SET revoked_at = ? WHERE task_id = ?`, new Date(Date.parse(first.endedAt!) + 1).toISOString(), taskId);
    const afterEnd = tasks.memberProfile(taskId, developer.id, first.id).permissions;
    expect('value' in afterEnd && afterEnd.value.exceptions.map((e) => e.label)).toEqual(['下载依赖']);

    // 改版前的 Run（没有成员、没有快照）：按步骤归属认成员；点成员给的是它，逐项「当时未记录」，执行器取 Run 自己记的
    const old = store.runs.createRun({ subtaskId: first.subtaskId, sessionId: first.sessionId!, runtime: 'claude', model: 'm-old' }).record;
    store.db.run(`UPDATE runs SET started_at = ?, status = 'succeeded' WHERE id = ?`, new Date(Date.parse(first.startedAt) + 1000).toISOString(), old.id);
    const now = tasks.memberProfile(taskId, developer.id);
    expect([now.basis, now.run!.id, now.work]).toEqual(['current', old.id, developer.statusText]);
    expect(now.runtime).toEqual({ value: { runtime: 'claude', modelConfigured: 'm-old', modelReported: null } });
    for (const item of [now.workplace, now.requirementVersion, now.segments, now.permissions]) expect(item).toEqual({ missing: '当时未记录' });

    // 历史发言的 Run 不是这个成员的：给它现在的资料并说明；还没开工的成员逐项「还没开工」
    const mismatch = tasks.memberProfile(taskId, tester.id, first.id);
    expect([mismatch.basis, mismatch.run, mismatch.note]).toEqual(['current', null, expect.stringContaining('不在这个成员自己的某次运行里')]);
    expect(mismatch.segments).toEqual({ missing: '还没开工' });

    // 协调助手：提出计划的那次对话回合；它不领任务授权。对话删了，快照随对话删除
    const coordinator = byRole('coordinator');
    const lead = tasks.memberProfile(taskId, coordinator.id);
    expect(lead.run!.id).toBe(coordRun.id);
    expect('value' in lead.segments && lead.segments.value[0]!.body).toBe('你说：先做 a，再测');
    expect(lead.permissions).toEqual({ missing: '协调助手不领任务授权' });
    store.transaction(() => (store.launches.deleteForSubtask(session.subtaskId), store.coordinator.deleteMainSession(session.sessionId)));
    const gone = tasks.memberProfile(taskId, coordinator.id);
    for (const item of [gone.workplace, gone.requirementVersion, gone.segments]) expect(item).toEqual({ missing: '随对话删除' });
    // 代批席位的回合挂在协调助手名下：比提计划的回合新，就是它现在的资料
    const delegate = store.runs.createRun({ subtaskId: first.subtaskId, sessionId: first.sessionId!, runtime: 'claude', memberId: coordinator.id }).record;
    store.db.run('UPDATE runs SET started_at = ? WHERE id = ?', new Date(Date.parse(first.startedAt) + 2000).toISOString(), delegate.id);
    expect(tasks.memberProfile(taskId, coordinator.id).run!.id).toBe(delegate.id);
    expect(tasks.memberProfile(taskId, developer.id).run!.id).toBe(old.id);
    // 较早的代批回合不是它现在的资料，点那条发言照样给那次的
    store.db.run('UPDATE runs SET started_at = ? WHERE id = ?', new Date(Date.parse(first.startedAt) + 3000).toISOString(), (
      store.runs.createRun({ subtaskId: first.subtaskId, sessionId: first.sessionId!, runtime: 'claude', memberId: coordinator.id }).record
    ).id);
    const earlier = tasks.memberProfile(taskId, coordinator.id, delegate.id);
    expect([earlier.basis, earlier.run!.id, earlier.run!.nodeKey, earlier.note]).toEqual(['run', delegate.id, null, null]);
    // 改版后的 Run 还在启动：快照还没写；没下发就结束了的照实说，不当成改版前
    expect(earlier.segments).toEqual({ missing: '还在启动' });
    store.db.run(`UPDATE runs SET status = 'failed' WHERE id = ?`, delegate.id);
    expect(tasks.memberProfile(taskId, coordinator.id, delegate.id).segments).toEqual({ missing: '没下发就结束了' });
    expect(() => tasks.memberProfile(taskId, 'nobody')).toThrow(/没有这个成员/);
  });

  it('跑满阈值：下一轮要求写角色摘要，结束后换下并归档；新会话首轮注入摘要和角色说明', async () => {
    await setup({ maxRunsPerTask: 1, maxTurns: 1 });
    await runPlan([
      { key: 'r1', role: 'developer' },
      { key: 'r2', role: 'developer' },
      { key: 'r3', role: 'developer' },
    ]);
    const r1 = await started('r1');
    r1.succeed();
    const r2 = await started('r2');
    expect(r2.request.resumeThreadId).toBe(r1.threadId);
    expect(r2.request.prompt).toContain('调用 write_summary');
    // 开发助手在这一轮里写摘要（经 MCP，写在它占用的角色会话上）
    const caller = gateway.authenticate(gateway.issue(r2.request.runId, 'developer', 60_000))!;
    expect(gateway.call(caller, 'write_summary', { summary: '测试用 node --test；入口在 main.py' })).toMatchObject({ saved: true });
    r2.succeed();
    const r3 = await started('r3');
    expect(r3.request.resumeThreadId).toBeUndefined();
    expect(r3.request.instructions).toContain('你是 PalDock 的开发助手');
    expect(r3.request.prompt).toContain('测试用 node --test；入口在 main.py');
    expect(store.launches.get(r3.request.runId)!.segments.find((x) => x.kind === 'handoff')!.body).toContain('测试用 node --test；入口在 main.py');
    r3.succeed();
    await idle();
    expect(sessions().map((s) => [s.status, s.turns])).toEqual([
      ['retired', 2],
      ['idle', 1],
    ]);
    await until(() => runtime.archived, (a) => a.length === 1, '换下的会话归档');
    expect(runtime.archived).toEqual([r1.threadId]);
  });

  it('现在就让助手换新会话（AU-20）：正在跑的一轮不打断；下一轮先写摘要，再换新会话、说明带上新档案', async () => {
    await setup({ maxRunsPerTask: 1 });
    await runPlan([
      { key: 'r1', role: 'developer' },
      { key: 'r2', role: 'developer' },
      { key: 'r3', role: 'developer' },
    ]);
    const r1 = await started('r1');
    // 还没开过原生会话的不在范围里；这一轮开了以后在，正在跑写明
    await until(() => refreshPlan(store).projects, (p) => p.length === 1, '开过会话');
    expect(refreshPlan(store).projects[0]).toMatchObject({ conversations: 0, roles: [{ role: 'developer', name: '开发助手', busy: true }] });
    store.userProfile.set('汇报：三行以内');
    expect(requestRefresh(store).sessions).toBe(1);
    r1.succeed();
    const r2 = await started('r2');
    expect(r2.request.resumeThreadId).toBe(r1.threadId);
    expect(r2.request.prompt).toContain('调用 write_summary');
    r2.succeed();
    const r3 = await started('r3');
    expect(r3.request.resumeThreadId).toBeUndefined();
    expect(r3.request.instructions).toMatch(/汇报：三行以内$/);
    r3.succeed();
    await idle();
    expect(sessions().map((s) => s.status)).toEqual(['retired', 'idle']);
  });

  it('按项目改助手提示词（AU-21）：存了以后这个助手下一轮写小结、再下一轮新会话用新的；快照里是新的全文；别的角色不受影响', async () => {
    await setup({ maxRunsPerTask: 1 });
    await runPlan([
      { key: 'r1', role: 'developer' },
      { key: 'r2', role: 'developer' },
      { key: 'r3', role: 'developer' },
    ]);
    const r1 = await started('r1');
    const before = r1.request.instructions!;
    // 三段都空时和没有这个功能一样
    expect(rolePromptView(store, workspaceId, 'developer').final).toBe(before);
    const saved = saveRolePrompt(store, { workspaceId, role: 'developer', duty: '只动和目标有关的文件', habits: '', reporting: '先说结果', expectedVersion: 0 });
    expect(saved.prompt).toMatchObject({ version: 1 });
    expect(saved.final.startsWith(`${before}\n\n`)).toBe(true);
    expect(rolePromptView(store, workspaceId, 'tester').final).not.toContain('只动和目标有关的文件');
    r1.succeed();
    const r2 = await started('r2');
    expect(r2.request.resumeThreadId).toBe(r1.threadId);
    expect(r2.request.prompt).toContain('调用 write_summary');
    r2.succeed();
    const r3 = await started('r3');
    expect(r3.request.resumeThreadId).toBeUndefined();
    expect(r3.request.instructions).toBe(saved.final);
    expect(store.launches.get(r3.request.runId)!.segments.find((x) => x.kind === 'role')!.body).toBe(saved.final);
    r3.succeed();
    await idle();
  });

  it('改助手提示词（AU-21 审阅）：项目不存在报 not_found；单人模式下协调助手那一行叫单人助手；三段都空不算改过', async () => {
    await setup();
    expect(() => rolePromptView(store, 'no-such-project', 'developer')).toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(rolePromptView(store, workspaceId, 'coordinator').roleName).toBe('协调助手');
    store.projectSettings.set(workspaceId, 0, { mode: 'solo' });
    expect(rolePromptView(store, workspaceId, 'coordinator').roleName).toBe('单人助手');
    expect(hasRolePrompt(null)).toBe(false);
    expect(hasRolePrompt(saveRolePrompt(store, { workspaceId, role: 'tester', duty: '  ', habits: '', reporting: '', expectedVersion: 0 }).prompt)).toBe(false);
    expect(hasRolePrompt(saveRolePrompt(store, { workspaceId, role: 'tester', duty: '', habits: '先读测试', reporting: '', expectedVersion: 1 }).prompt)).toBe(true);
    await idle();
  });

  it('续用失败（原生会话没了）：换下这个会话，开新会话重试，带角色说明', async () => {
    await setup({ maxRunsPerTask: 1 });
    await runPlan([
      { key: 'f1', role: 'developer' },
      { key: 'f2', role: 'developer' },
    ]);
    const f1 = await started('f1');
    runtime.broken.add(f1.threadId);
    f1.succeed();
    const f2 = await started('f2');
    expect(f2.request.resumeThreadId).toBeUndefined();
    expect(f2.request.instructions).toContain('你是 PalDock 的开发助手');
    // 快照以最后真正发出去的为准（新会话、带角色说明），不是续用失败的那次
    const retried = store.launches.get(f2.request.runId)!.segments;
    expect(retried.find((x) => x.kind === 'role')!.body).toBe(f2.request.instructions);
    expect(retried.find((x) => x.kind === 'sent')!.body).toBe(f2.request.prompt);
    f2.succeed();
    await idle();
    expect(sessions().map((s) => s.status)).toEqual(['retired', 'idle']);
    expect(store.db.all(`SELECT seq FROM events WHERE type = 'run.notice' AND json_extract(payload, '$.code') = 'resume_failed'`)).toHaveLength(1);
    logs.length = 0; // 「续不上」的日志是预期的
  });
});

describe('独立审查 6add282 第 20、21 条', () => {
  const correct = (run: FakeRun) => supervisor.correct(store.runs.getRun(run.request.runId)!.subtaskId, run.request.runId);
  const nth = (n: number) => until(() => runtime.runs[n], (r) => r !== undefined, `第 ${n + 1} 轮`).then((r) => r!);
  const begun = (run: FakeRun) => until(() => store.runs.getRun(run.request.runId)?.status, (s) => s === 'running', '在跑');

  it('第 20 条：打断并纠偏时原会话还在，照旧只发那句短的；续不上换了新会话，先给整份节点提示词、再说接着做什么，快照里也是', async () => {
    await setup();
    await runPlan([{ key: 'x1', role: 'developer' }]);
    const x1 = await started('x1');
    await begun(x1);
    correct(x1);
    const resumed = await nth(1);
    expect(resumed.request.resumeThreadId).toBe(x1.threadId);
    expect(resumed.request.prompt).toContain('用户打断了你上一轮');
    expect(resumed.request.prompt).not.toContain('做 x1');
    await begun(resumed);
    runtime.broken.add(x1.threadId);
    correct(resumed);
    const fresh = await nth(2);
    expect(fresh.request.resumeThreadId).toBeUndefined();
    const { prompt } = fresh.request;
    expect(prompt).toContain('你负责的子任务：x1');
    expect(prompt).toContain('做 x1');
    expect(prompt.indexOf('做 x1')).toBeLessThan(prompt.indexOf('用户打断了你上一轮'));
    expect(prompt).toContain('不要从头重做');
    expect(store.launches.get(fresh.request.runId)!.segments.find((x) => x.kind === 'task')!.body).toContain('做 x1');
    fresh.succeed();
    await idle();
    logs.length = 0; // 「续不上」的日志是预期的
  });

  it('第 21 条：执行器起来的途中切了分支：起来以后马上中断并结束，项目已暂停、这一轮没有在跑', async () => {
    await setup();
    const repo = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setWorkspaceMode(repo.id, repo.version, 'current');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const calls: string[] = [];
    const start = runtime.start.bind(runtime);
    let entered = false;
    runtime.start = async (request, onEvent) => {
      entered = true;
      await gate;
      const handle = await start(request, onEvent);
      return { ...handle, cancel: async () => (calls.push('cancel'), handle.cancel()), dispose: async () => void calls.push('dispose') };
    };
    await runPlan([{ key: 'x1', role: 'developer' }]);
    await until(() => entered, (x) => x, '执行器在启动');
    git(repo.rootPath, 'checkout', '-q', '-b', 'other');
    await until(() => store.tasks.getWorkspace(workspaceId)!.pausedReason, (r) => !!r, '项目暂停');
    release();
    const run = await nth(0);
    await until(() => store.runs.getRun(run.request.runId)?.status, (s) => s === 'interrupted', '这一轮停下');
    expect(run.ended).toBe(true);
    await until(() => calls.includes('dispose'), (x) => x, '进程结束');
    expect(calls[0]).toBe('cancel');
    const subtask = store.tasks.getSubtask(store.runs.getRun(run.request.runId)!.subtaskId)!;
    expect([subtask.status, subtask.statusReason]).toEqual(['blocked', '分支变了，已暂停']);
    logs.length = 0; // 分支变化的日志是预期的
  });
});

describe('项目级助手设置（2026-11-26 已定）', () => {
  const repo = () => store.tasks.getWorkspace(workspaceId)!.rootPath;
  const setRole = (role: string, patch: Parameters<Store['projectSettings']['setRole']>[3]) =>
    store.projectSettings.setRole(workspaceId, role, store.projectSettings.role(workspaceId, role).version, patch);
  const pending = () => store.db.all<{ kind: string; risk_level: string }>(`SELECT kind, risk_level FROM approvals WHERE status = 'pending'`);
  const auto = () => store.db.all<{ result: string }>(`SELECT result FROM audit_log WHERE action = 'approval.auto' ORDER BY id`).map((r) => r.result);

  it('你撤掉的角色计划又用到（AU-22 改了 2026-11-26 的「不能派单」）：提计划不拦，确认时加回来、来源记这个任务，照常派单', async () => {
    await setup();
    setRole('tester', { enabled: true });
    setRole('tester', { enabled: false });
    await runPlan([{ key: 't', role: 'tester' }, { key: 'd', role: 'developer' }]);
    const t = await started('t');
    expect(store.projectSettings.role(workspaceId, 'tester')).toMatchObject({ enabled: true, source: 'task', sourceTaskId: store.tasks.getSubtask(store.runs.getRun(t.request.runId)!.subtaskId)!.taskId });
    t.succeed();
    (await started('d')).succeed();
    await idle();
  });

  it('直接在项目目录里改：工作目录是项目根目录，不建 worktree、不动你的暂存区；同一时刻只有一个写入者；交付按新改动核对，不提交', async () => {
    await setup();
    setRole('developer', { isolation: 'direct' });
    // 你自己还没提交的改动：不算交付
    writeFileSync(join(repo(), 'README.md'), '# demo\n我自己的改动\n');
    await runPlan([
      { key: 'd1', role: 'developer' },
      { key: 'd2', role: 'developer' },
    ]);
    const first = await until(() => runtime.runs[0], (r) => r !== undefined, '第一个写入者开始');
    expect(first.request.cwd).toBe(repo());
    await new Promise((r) => setTimeout(r, 100));
    expect(runtime.runs).toHaveLength(1); // 另一个直接写入者在排队
    // 改项目目录里的文件：工作目录内自动批准
    expect(await first.ask({ kind: 'file_change', path: join(repo(), `${first.title}.txt`) })).toBe('allow_once');
    first.succeed();
    const second = await until(() => runtime.runs[1], (r) => r !== undefined, '第二个写入者开始');
    expect(second.request.cwd).toBe(repo());
    const subtask = store.tasks.listSubtasks(store.tasks.getSubtask(store.runs.getRun(first.request.runId)!.subtaskId)!.taskId).find((s) => s.nodeKey === first.title)!;
    expect(subtask.worktreePath).toBeNull();
    const result = store.runs.getResult(first.request.runId)!;
    expect(result).toMatchObject({ commitSha: null, outOfScope: [] });
    expect(git(repo(), 'diff', '--cached', '--name-only').trim()).toBe('');
    expect(git(repo(), 'status', '--porcelain')).toContain('README.md');
    second.succeed();
    await idle();
  });

  it('只读：Codex 用只读沙箱，写文件的请求一律拒绝并记审计', async () => {
    await setup();
    await runPlan([
      { key: 'r', role: 'researcher' },
      { key: 'x', role: 'developer' },
    ]);
    const r = await started('r');
    expect(r.request.readOnly).toBe(true);
    expect(await r.ask({ kind: 'file_change', path: join(r.request.cwd, 'notes.md') })).toBe('deny');
    expect(auto()).toContain('deny:readonly');
    const x = await started('x');
    expect(x.request.readOnly).toBeUndefined();
  });

  it('审批严格度：工作目录内自动批准（默认）、每条都审批；库里留着的「只审批高风险」按默认算', async () => {
    await setup({ maxRunsPerTask: 1 });
    await runPlan([
      { key: 'a', role: 'developer' },
      { key: 'b', role: 'developer' },
      { key: 'c', role: 'developer' },
    ]);
    // 默认：工作目录内的改动和普通命令自动批准，装依赖要审批
    const a = await started('a');
    expect(await a.ask({ kind: 'file_change', path: join(a.request.cwd, 'a.ts') })).toBe('allow_once');
    expect(await a.ask({ kind: 'command', command: 'node --test' })).toBe('allow_once');
    void a.ask({ kind: 'command', command: 'pnpm install' });
    await until(pending, (p) => p.length === 1, '装依赖要审批');
    setRole('developer', { approval: 'all' });
    a.succeed();

    // 升级前的「每条都审批」（2026-11-27）：项目授权已经是「我来批」，工作目录里的改动和命令照常放行（实测 mkdir -p 被转成审批），
    // 可以代批的（装依赖）仍然问你
    const b = await started('b');
    expect(await b.ask({ kind: 'file_change', path: join(b.request.cwd, 'b.ts') })).toBe('allow_once');
    expect(await b.ask({ kind: 'command', command: `cd "${b.request.cwd.replaceAll('\\', '/')}" && mkdir -p utils tests` })).toBe('allow_once');
    void b.ask({ kind: 'command', command: 'pnpm install' });
    await until(pending, (p) => p.filter((x) => x.kind === 'command').length === 1, '装依赖仍然问你');
    setRole('developer', { approval: 'high_only' });
    b.succeed();

    // 库里留着的「只审批高风险」（0.3.11 项目页设的，P4 团队委托改版去掉了入口）：监督线程 2026-12-16 定按默认（工作目录内自动批准）算，
    // 0.4.0 挡发布 #6。以前这里装依赖（中风险）被自动批准（allow:install_dependencies:high_only），现在和默认一样要审批；写到工作目录外照样要问
    const c = await started('c');
    expect(await c.ask({ kind: 'file_change', path: join(c.request.cwd, 'c.ts') })).toBe('allow_once');
    void c.ask({ kind: 'command', command: 'pnpm install' });
    await until(pending, (p) => p.filter((x) => x.kind === 'command').length === 1, '装依赖要审批');
    void c.ask({ kind: 'file_change', path: join(root, 'outside.txt') });
    await until(pending, (p) => p.some((x) => x.risk_level === 'high'), '高风险要问');
    expect(auto()).toEqual(['allow:write_in_worktree', 'allow:run_command_in_worktree', 'allow:grant:write', 'allow:grant:run_commands', 'allow:write_in_worktree']);
    c.succeed();
  });
});

describe('Codex 复审的修复（0.3.5）', () => {
  const repo = () => store.tasks.getWorkspace(workspaceId)!.rootPath;
  const setRole = (role: string, patch: Parameters<Store['projectSettings']['setRole']>[3]) =>
    store.projectSettings.setRole(workspaceId, role, store.projectSettings.role(workspaceId, role).version, patch);

  it('依赖两端一个直接改项目目录、一个用 worktree：提出时拒绝；提出后才改设置的，确认时拒绝', async () => {
    await setup();
    setRole('developer', { isolation: 'direct' });
    await expect(proposeOnly([{ key: 'd', role: 'developer' }, { key: 't', role: 'tester', dependsOn: ['d'] }])).rejects.toThrow(/拿不到上游的改动：d → t/);
    // 没有依赖的可以混用
    await expect(proposeOnly([{ key: 'd', role: 'developer' }, { key: 't', role: 'tester' }])).resolves.toBeDefined();

    setRole('developer', { isolation: 'worktree' });
    const [planId, version] = await proposeOnly([{ key: 'd', role: 'developer' }, { key: 't', role: 'tester', dependsOn: ['d'] }]);
    setRole('developer', { isolation: 'direct' });
    await expect(plans.confirm(planId, version)).rejects.toThrow(/拿不到上游的改动/);
    setRole('tester', { isolation: 'direct' });
    await expect(plans.confirm(planId, version)).resolves.toBeUndefined();
  });

  it('你改过的文件助手又改了：按内容比对，算进这次的交付并核对范围', async () => {
    await setup({ maxRunsPerTask: 1 });
    writeFileSync(join(repo(), 'config.ts'), 'export const a = 1;\n');
    git(repo(), 'add', 'config.ts');
    git(repo(), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'config');
    writeFileSync(join(repo(), 'config.ts'), 'export const a = 2; // 我自己的改动\n');
    setRole('docs', { isolation: 'direct' });
    await runPlan([
      { key: 'g1', role: 'docs' },
      { key: 'g2', role: 'docs' },
    ]);
    // 只改了文档：你原有的 config.ts 改动不算越界
    const g1 = await started('g1');
    g1.succeed({ 'docs/guide.md': '# 用法\n' });
    await until(() => store.runs.getResult(g1.request.runId), (r) => r !== undefined, 'g1 交付');
    expect(store.runs.getResult(g1.request.runId)).toMatchObject({ commitSha: null, outOfScope: [] });
    // 又改了你改过的 config.ts：内容变了，算这次的改动，越出文档助手的交付范围
    const g2 = await started('g2');
    g2.succeed({ 'config.ts': 'export const a = 3;\n' });
    await until(() => store.runs.getResult(g2.request.runId), (r) => r !== undefined, 'g2 交付');
    expect(store.runs.getResult(g2.request.runId)!.outOfScope).toEqual(['config.ts']);
  });

  it('角色会话续用失败：强制新建会话，不借池里另一个空闲会话，首轮带角色说明', async () => {
    await setup();
    // 两个开发会话都空闲下来
    await runPlan([
      { key: 'p1', role: 'developer' },
      { key: 'p2', role: 'developer' },
    ]);
    const [p1, p2] = await Promise.all([started('p1'), started('p2')]);
    p1.succeed();
    p2.succeed();
    await idle();
    // 池子会优先续用最近用过的那个会话（释放时间取决于收尾快慢，不靠两次结束之间的间隔）：从库里读出是哪一个，让它续不上
    const picked = store.db.get<{ native_thread_id: string }>(
      `SELECT native_thread_id FROM role_sessions WHERE role = 'developer' AND status = 'idle' ORDER BY last_used_at DESC, created_at LIMIT 1`,
    )!.native_thread_id;
    const other = picked === p1.threadId ? p2.threadId : p1.threadId;
    runtime.broken.add(picked);
    await runPlan([{ key: 'q1', role: 'developer' }, { key: 'q2', role: 'tester' }]);
    const q1 = await started('q1');
    expect(q1.request.resumeThreadId).toBeUndefined();
    expect(q1.request.instructions).toContain('你是 PalDock 的开发助手');
    // 不借池里另一个空闲会话
    expect(q1.threadId).not.toBe(other);
    q1.succeed();
    (await started('q2')).succeed();
    await idle();
    const developer = sessions().filter((x) => x.role === 'developer');
    expect(new Map(developer.map((x) => [x.native_thread_id, x.status]))).toEqual(
      new Map([
        [other, 'idle'],
        [picked, 'retired'],
        [q1.threadId, 'idle'],
      ]),
    );
    logs.length = 0;
  });

  it('当前工作区方式：助手自己运行 git commit / push 之类的命令一律拒绝并记审计，普通命令照旧', async () => {
    await setup();
    const ws = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setWorkspaceMode(ws.id, ws.version, 'current');
    await runPlan([{ key: 'g', role: 'developer' }, { key: 'h', role: 'developer' }]);
    const g = await until(() => runtime.runs[0], (r) => r !== undefined, '开始');
    expect(g.request.cwd).toBe(repo());
    expect(await g.ask({ kind: 'command', command: 'git commit -am "顺手提交"' })).toBe('deny');
    expect(await g.ask({ kind: 'command', command: 'git push origin HEAD' })).toBe('deny');
    // 暂存区也是你的（0.3.7）：git add / rm / restore --staged / reset 都拒绝
    for (const command of ['git add -A', 'git add src/a.ts', 'git rm --cached a', 'git restore --staged a', 'git reset HEAD a', 'git update-index --add a'])
      expect(await g.ask({ kind: 'command', command })).toBe('deny');
    expect(await g.ask({ kind: 'command', command: 'node --test' })).toBe('allow_once');
    expect(store.db.all<{ result: string }>(`SELECT result FROM audit_log WHERE result = 'deny:git_write'`)).toHaveLength(8);
    g.succeed();
    (await until(() => runtime.runs[1], (r) => r !== undefined, '第二个')).succeed();
  });
});
