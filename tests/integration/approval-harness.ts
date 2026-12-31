// 审批离线重放的公共部分（决定 84 的探针回归集、决定 85 的远程变更表共用）：起一个演示项目，让某个角色的某一轮来要审批，
// 看宿主当场怎么处理（放行 / 拒绝带审计代码，转成待批的写交给谁、按哪类授权）。执行器是假的，不花额度。
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoordinatorService, McpGateway, PlanService, RunSupervisor, TaskGraphScheduler, setCoordinatorEval } from '@paldock/application';
import type { AgentRole, MainSessionRecord, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeApprovalRequest, RuntimeEvent } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { expect } from 'vitest';
import { reportGoalMet } from './fake-handoff.js';

export type Ask = Omit<RuntimeApprovalRequest, 'nativeRequestId'>;
export type Executor = 'claude' | 'codex';
export type Round = 'work' | 'review' | 'kickoff' | 'reply';

export interface FakeRun {
  request: RunStartRequest;
  ask(what: Ask): Promise<string>;
  /** 拒绝时宿主给执行器的说明，按先后。 */
  notes: string[];
  /** 最近一条批准过的命令执行完了；shellReset 是 Claude Code 说的「Shell 退回了哪个目录」。 */
  ran(ok?: boolean, shellReset?: string): void;
  finish(): void;
}

class FakeRuntime implements RuntimeAdapter {
  constructor(
    readonly name: Executor,
    private readonly gateway: () => McpGateway,
  ) {}
  readonly runs: FakeRun[] = [];
  async discover() {
    return { runtime: this.name, available: true, capabilities: { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false } };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const decisions = new Map<string, (decision: string) => void>();
    let last = '';
    const run: FakeRun = {
      request,
      notes: [],
      ask: (what) =>
        new Promise<string>((resolve) => {
          const id = `perm_${Math.random()}`;
          decisions.set((last = id), resolve);
          onEvent({ type: 'approval_request', request: { ...what, nativeRequestId: id } });
        }),
      ran: (ok = true, shellReset) => onEvent({ type: 'approval_result', nativeRequestId: last, ok, detail: '', ...(shellReset ? { shellReset } : {}) }),
      finish: () => {
        reportGoalMet(this.gateway(), request);
        onEvent({ type: 'completed', finalMessage: '完成' });
      },
    };
    this.runs.push(run);
    onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
    onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
    return { respondApproval: (id: string, decision: string, note?: string) => {
        if (note) run.notes.push(note);
        decisions.get(id)?.(decision);
      }, cancel: async () => onEvent({ type: 'interrupted' }), dispose: async () => {} };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

/** 演示项目（和探针里的 shopdemo 同样的几个文件，内容是编的）。 */
export const DEMO: Record<string, string> = {
  'README.md': '# shopdemo\n',
  'package.json': '{"scripts":{"test":"node --test","test:report":"node scripts/check-report.mjs"}}\n',
  'data/orders.csv': 'id,customer,amount_cents,paid,created_at\n1,客户 A,1200,yes,2026-11-02T08:00:00Z\n2,客户 D,800,no,2026-11-20T08:00:00Z\n',
  'docs/report.md': '# 11 月报告\n',
  'scripts/check-report.mjs': 'console.log("ok")\n',
  'packages/report/src/index.js': 'export {}\n',
  'packages/api/src/orders.js': 'export {}\n',
  'db/schema.sql': 'create table orders(id int);\n',
};

export async function until<T>(read: () => T, ok: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}（当前 ${JSON.stringify(value)}）`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const command = (cmd: string, cwd: string): Ask => ({ kind: 'command', summary: `运行：${cmd.slice(0, 80)}`, command: cmd, cwd, detail: cmd });

/** Codex 真的报上来的样子：整个进程拼成一行（shlex 的引号规则），shell 套在外面，目录总是报。 */
export function codexCommand(script: string, cwd: string, shell: 'posix' | 'powershell' = 'posix'): Ask {
  const words = shell === 'posix' ? ['/bin/bash', '-lc', script] : ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-NoProfile', '-Command', script];
  return command(words.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", `'"'"'`)}'`)).join(' '), cwd);
}

export interface Harness {
  root: string;
  repo: string;
  dataRoot: string;
  store: Store;
  supervisor: RunSupervisor;
  workspaceId: string;
  main: MainSessionRecord;
  /** 某个角色的某一轮（role 的执行器按 executor）：干活是节点自己的一轮；审阅、开工会、答复轮先让一个开发节点做完，再在它的子任务上起这一轮。 */
  roundOf(round: Round, role: AgentRole, executor: Executor): Promise<FakeRun>;
  /** 协调助手自己的一轮（在 session 这个主对话里说一句，缺省是演示项目的主对话；source 是谁说的，不写是用户本人）。 */
  coordinatorTurn(executor: Executor, session?: MainSessionRecord, source?: string): Promise<FakeRun>;
  /** 演示项目的主对话。 */
  main: MainSessionRecord;
  /** 某个执行器到现在起过的每一轮。 */
  runsOf(executor: Executor): readonly FakeRun[];
  /** 协调助手服务（代批审批用）。 */
  coordinator(): CoordinatorService;
  /** 宿主当场的处理：「放行:审计代码」「拒绝:审计代码」，转成待批的是「交协调助手:授权类」或「问你:授权类」。 */
  handling(run: FakeRun, what: Ask): Promise<string>;
  /** 最近一条待批。 */
  lastApproval(): { id: string; routed_to: string | null; grant_op: string | null; fingerprint: string | null; risk_level: string; purpose: string | null };
  close(): Promise<void>;
}

/** 起一个演示项目：mode 是工作区方式；solo 为 true 时是单人模式（主对话里的那个助手自己干活）。 */
export async function harness(mode: 'worktree' | 'current', options: { solo?: boolean; scripts?: Record<string, string> } = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'paldock-approvals-'));
  const repo = join(root, 'repo');
  const dataRoot = join(root, 'data');
  for (const d of [repo, dataRoot]) mkdirSync(d);
  git(repo, 'init', '-q', '-b', 'main');
  for (const [path, content] of Object.entries(DEMO)) {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  if (options.scripts) writeFileSync(join(repo, 'package.json'), `${JSON.stringify({ scripts: options.scripts })}\n`);
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  const store = await openStore(':memory:');
  let gateway!: McpGateway;
  const runtimes = { claude: new FakeRuntime('claude', () => gateway), codex: new FakeRuntime('codex', () => gateway) };
  let scheduler!: TaskGraphScheduler;
  let plans!: PlanService;
  let coordinator: CoordinatorService | undefined;
  const publish = (events: PersistentEvent[]) => {
    scheduler.onEvents(events);
    coordinator?.onEvents(events);
  };
  gateway = new McpGateway({ store, publish, plans: () => plans });
  const supervisor = new RunSupervisor({ store, runtimes, dataRoot, publish, publishEphemeral: () => {}, log: () => {}, coordinatorApprovals: true });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log: () => {} });
  plans = new PlanService({ store, scheduler, publish });
  const workspaceId = store.tasks.ensureWorkspace('shopdemo', repo).id;
  const main = store.coordinator.createMainSession(workspaceId, '主会话').record;
  if (mode === 'current') {
    const ws = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setWorkspaceMode(ws.id, ws.version, 'current');
  }
  if (options.solo) store.projectSettings.set(workspaceId, store.projectSettings.get(workspaceId).version, { mode: 'solo' });

  async function startNode(role: AgentRole, executor: Executor): Promise<FakeRun> {
    store.agents.setOverride(workspaceId, role, executor);
    const coordinatorRun = store.runs.createRun({ subtaskId: store.tasks.getSubtaskOfTask(main.taskId)!.id, sessionId: main.sessionId, runtime: 'claude' }).record.id;
    const caller = gateway.authenticate(gateway.issue(coordinatorRun, 'coordinator', 60_000))!;
    const { planId } = (await gateway.call(caller, 'propose_plan', { title: '11 月报告', goal: '写 11 月的客户下单报告', nodes: [{ key: 'n', role, title: '写报告', goal: '写 docs/report.md' }] })) as { planId: string };
    await plans.confirm(planId, store.plans.getPlan(planId)!.version);
    const before = runtimes[executor].runs.length;
    return until(() => runtimes[executor].runs[before], (r) => r !== undefined, '节点开始');
  }

  const h: Harness = {
    root,
    repo,
    dataRoot,
    store,
    supervisor,
    workspaceId,
    main,
    main,
    async roundOf(round, role, executor) {
      if (round === 'work') return startNode(role, executor);
      const dev = await startNode('developer', 'claude');
      const subtaskId = store.runs.getRun(dev.request.runId)!.subtaskId;
      dev.finish();
      await until(() => supervisor.liveRunOf(subtaskId), (r) => r === undefined, '开发那一轮结束');
      // 开发那一步做完再定这一轮的执行器（开工会、答复轮按成员的角色选执行器，和开发那一步是同一个角色）
      store.agents.setOverride(workspaceId, round === 'review' ? 'reviewer' : role, executor);
      const session = round === 'review' ? store.tasks.getSessionOfSubtask(subtaskId)!.id : store.tasks.createSession(role).id;
      const before = runtimes[executor].runs.length;
      const extra = round === 'kickoff' ? { kickoff: true as const } : round === 'reply' ? { reply: true as const } : {};
      supervisor.enqueue(subtaskId, { prompt: round === 'review' ? '审一下' : '回答一下', review: { sessionId: session, role: round === 'review' ? 'reviewer' : role }, ...extra });
      const run = await until(() => runtimes[executor].runs[before], (r) => r !== undefined, `${round} 开始`);
      await until(() => supervisor.liveRunOf(subtaskId)?.ready, Boolean, `${round} 开好`);
      expect(store.runs.getRun(run.request.runId)!.purpose).toBe(round);
      return run;
    },
    runsOf: (executor) => runtimes[executor].runs,
    coordinator: () => (coordinator ??= new CoordinatorService({ store, supervisor, publish, log: () => {} })),
    async coordinatorTurn(executor, session = main, source) {
      store.agents.setOverride(session.workspaceId, 'coordinator', executor);
      const before = runtimes[executor].runs.length;
      h.coordinator().send(session.sessionId, '看看现在怎么样了', `k-${Math.random()}`, source ?? null);
      return until(() => runtimes[executor].runs[before], (r) => r !== undefined, '协调助手开始');
    },
    async handling(run, what) {
      const total = () => store.db.get<{ n: number }>(`SELECT count(*) AS n FROM approvals`)!.n;
      const audit = () => store.db.all<{ result: string }>(`SELECT result FROM audit_log WHERE action = 'approval.auto' ORDER BY id`).map((r) => r.result);
      const before = total();
      const auditBefore = audit().length;
      let done = false;
      const answer = run.ask(what).finally(() => (done = true));
      const asked = new Promise<string>((resolve) => {
        const poll = () => {
          if (done) return;
          if (total() <= before) return void setTimeout(poll, 5);
          const row = h.lastApproval();
          resolve(`${row.routed_to === 'coordinator' ? '交协调助手' : '问你'}:${row.grant_op}`);
        };
        poll();
      });
      const result = await Promise.race([answer, asked]);
      const code = audit().slice(auditBefore).join(',');
      return result === 'allow_once' ? `放行:${code}` : result === 'deny' ? `拒绝:${code}` : result;
    },
    lastApproval: () => store.db.get(`SELECT id, routed_to, grant_op, fingerprint, risk_level, purpose FROM approvals ORDER BY requested_at DESC, rowid DESC LIMIT 1`)!,
    async close() {
      setCoordinatorEval(false);
      coordinator?.stop();
      await supervisor.stop();
      plans.stop();
      store.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };
  return h;
}
