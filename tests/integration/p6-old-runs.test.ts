/**
 * 服务被强杀、上次的执行器或它跑的命令还在（P6-03，Willem 2026-12-24）：整个本地服务，库里摆成「正跑着就没了」的样子，
 * 进程表是假的。没退干净就不续做，也不让别的任务在同一个目录里写；只有他点了才结束进程，认不出是谁的不结束。
 */
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lastSeen, voidAfterRestore, type OldRuns, type ProcessOps, type RunSupervisor } from '@paldock/application';
import type { CommandArgsOf, CommandName, CommandResultOf, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeEvent } from '@paldock/contracts';
import { INDEX_PAUSE } from '@paldock/domain';
import { LocalService } from '@paldock/local-service';
import { createIpcPath, createToken, IpcClient, type ProcessInfo } from '@paldock/platform';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, expect, it, describe } from 'vitest';
import { expectSendableEvents } from './sendable-events.js';

class CountingRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  /** 会写东西的；只读的（协调助手）另记。 */
  started: RunStartRequest[] = [];
  talks: RunStartRequest[] = [];
  /** 只读的那一轮说完话、结束。 */
  reply: (text: string) => void = () => {};
  async discover() {
    return { runtime: this.name, available: true, capabilities: { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false } };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    (request.readOnly ? this.talks : this.started).push(request);
    if (request.readOnly) this.reply = (finalMessage) => onEvent({ type: 'completed', finalMessage });
    setImmediate(() => onEvent({ type: 'thread', threadId: request.threadId ?? `thr_${request.runId}` }));
    return { cancel: async () => onEvent({ type: 'interrupted' }), respondApproval: () => {}, ...(request.readOnly ? { dispose: async () => {} } : launch()) };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

/** 假的进程表：结束谁都记下来；stubborn 里的结束不掉。 */
class FakeProcesses implements ProcessOps {
  table: ProcessInfo[] = [];
  killed: number[] = [];
  stubborn = new Set<number>();
  broken = false;
  /** 列进程要等到它放行：Windows 上列一次要几秒。 */
  gate: Promise<void> = Promise.resolve();
  async list() {
    await this.gate;
    return this.broken ? { ok: false as const, reason: 'list_failed' as const, detail: '没有权限' } : { ok: true as const, processes: [{ pid: 1, ppid: 0, name: 'init', startedAt: '2026-01-01T00:00:00.000Z' }, ...this.table] };
  }
  async kill(pid: number) {
    this.killed.push(pid);
    if (!this.stubborn.has(pid)) this.table = this.table.filter((p) => p.pid !== pid);
    return true;
  }
  exists(pid: number) {
    return this.table.some((p) => p.pid === pid);
  }
}

const ROOT = 70_001;
const TALK = 70_500;
let root: string;
let dataRoot: string;
let repo: string;
let runtime: CountingRuntime;
let ps: FakeProcesses;
/** 起来的执行器有没有独立的进程；缺省没有。 */
let launch: () => { pid?: number; dispose(): Promise<void> };
let logs: string[];
let rootStart: string;
let service: LocalService | undefined;
let client: IpcClient | undefined;
let ids: { task: string; a: string; run: string; other: string; op: string; main: { subtaskId: string; sessionId: string } };

const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const after = (ms: number) => new Date(Date.parse(rootStart) + ms).toISOString();
const proc = (pid: number, ppid: number, ms: number, name: string): ProcessInfo => ({ pid, ppid, name, startedAt: after(ms) });
const call = <N extends CommandName>(name: N, args: CommandArgsOf<N>): Promise<CommandResultOf<N>> => client!.request(name, args) as Promise<CommandResultOf<N>>;
const store = () => (service as unknown as { store: Store }).store;
const step = (id: string) => store().tasks.getSubtask(id)!;

/** 上次跑到一半：a 正在项目目录里写，另一个任务的 b 排在它后面，还有一张等他确认的提交卡片。 */
async function seed(): Promise<void> {
  const s = await openStore(dataRoot);
  const fresh = s.tasks.ensureWorkspace('repo', repo);
  s.tasks.setWorkspaceMode(fresh.id, fresh.version, 'current');
  const ws = s.tasks.getWorkspace(fresh.id)!;
  const main = s.coordinator.createMainSession(ws.id, '主对话').record;
  const round = s.runs.createRun({ subtaskId: main.subtaskId, sessionId: main.sessionId, runtime: 'claude' }).record;
  s.runs.transitionRun(round.id, round.version, 'failed', '测试');
  const plan = (title: string) => {
    const p = s.plans.propose({ workspaceId: ws.id, title, goal: '做完', proposedByRunId: round.id, nodes: [{ key: 'n', role: 'developer', title: `${title}的一步`, goal: `做${title}`, paths: [], dependsOn: [] }] }).record;
    s.plans.confirm(p.id, s.plans.getPlan(p.id)!.version);
    s.db.run(`UPDATE tasks SET status = 'running' WHERE id = ?`, p.taskId);
    const sub = s.tasks.listSubtasks(p.taskId)[0]!;
    return { task: p.taskId, sub };
  };
  const a = plan('大活');
  const b = plan('小活');
  s.tasks.transitionSubtask(a.sub.id, a.sub.version, 'running');
  const run = s.runs.createRun({ subtaskId: a.sub.id, sessionId: s.tasks.getSessionOfSubtask(a.sub.id)!.id, runtime: 'claude', nativeThreadId: 'thr_old' }).record;
  s.runs.transitionRun(run.id, run.version, 'running');
  s.runs.setPid(run.id, ROOT);
  rootStart = new Date(Date.parse(run.startedAt) + 5).toISOString();
  s.runs.setRootStartedAt(run.id, rootStart);
  s.launches.record({ runId: run.id, segments: [{ kind: 'sent', body: '做大活' }], requirementVersion: null, runtime: 'claude', modelConfigured: null, cwd: repo, branch: 'main', head: null });
  const op = s.git.proposeOp({ workspaceId: ws.id, sessionId: main.sessionId, runId: round.id, request: { kind: 'merge', source: 'x', target: 'main', sourceSha: 'a', targetSha: 'b', commits: [], totalCommits: 0, fastForward: true } }).record;
  ids = { task: a.task, a: a.sub.id, run: run.id, other: b.sub.id, op: op.id, main: { subtaskId: main.subtaskId, sessionId: main.sessionId } };
  s.close();
}

/** 只读的那一轮也正跑着：缺省是主对话在处理他的一句话，也可以是小活的开工会。 */
async function seedReadOnly(purpose: 'work' | 'kickoff' = 'work'): Promise<string> {
  const s = await openStore(dataRoot);
  const [subtaskId, sessionId] = purpose === 'work' ? [ids.main.subtaskId, ids.main.sessionId] : [ids.other, s.tasks.getSessionOfSubtask(ids.other)!.id];
  const run = s.runs.createRun({ subtaskId, sessionId, runtime: 'claude', purpose }).record;
  s.runs.transitionRun(run.id, run.version, 'running');
  // 和大活同时跑着：下面的进程都按大活开始的时刻算。慢机器上建这一条能晚几秒，那时「运行期间起来的」会变成它开始以前就有的
  s.db.run(`UPDATE runs SET started_at = (SELECT started_at FROM runs WHERE id = ?) WHERE id = ?`, ids.run, run.id);
  s.runs.setPid(run.id, TALK);
  s.runs.setRootStartedAt(run.id, rootStart);
  s.launches.record({ runId: run.id, segments: [{ kind: 'sent', body: '看看进度' }], requirementVersion: null, runtime: 'claude', modelConfigured: null, cwd: repo, branch: 'main', head: null });
  if (purpose === 'work') {
    const wake = s.coordinator.addWake({ sessionId, trigger: 'user_message', dedupeKey: 'msg:seed-talk', summary: '看看进度' })!.record;
    s.coordinator.setWake(wake.id, 'running', { runId: run.id });
  }
  s.close();
  return run.id;
}

async function start(): Promise<void> {
  await boot();
  await until(() => store().events.since(0, 5000).some((e) => e.type === 'recovery.performed' && e.payload.kind === 'queued'), '恢复程序跑完');
}
/** 起来就算，不等恢复程序接着排什么：上一次断在半路的，这次没有东西可接着排。 */
async function boot(): Promise<void> {
  runtime = new CountingRuntime();
  const token = createToken();
  const ipcPath = createIpcPath(dataRoot);
  service = await LocalService.start({ dataRoot, ipcPath, token, runtime, log: (m) => logs.push(m), oldRuns: { processes: ps, windows: true, pollMs: 20 } });
  client = new IpcClient(() => {});
  await client.connect(ipcPath, token);
}
async function quit(): Promise<void> {
  await client?.close();
  await service?.stop();
  client = service = undefined;
}
/** 走到哪一步了：等不到的时候写进报错里。 */
function where(): string {
  const runs = store().db.all<{ id: string; status: string }>(`SELECT subtask_id AS id, status FROM runs ORDER BY rowid`);
  const name = (id: string) => (id === ids.a ? '大活' : id === ids.other ? '小活' : id === ids.main.subtaskId ? '主对话' : id);
  const steps = [ids.a, ids.other, ids.main.subtaskId].map((id) => `${name(id)} ${step(id).status} ${JSON.stringify(supervisor().progress(id) ?? null)}`);
  return `步骤：${steps.join('、')}；运行：${runs.map((r) => `${name(r.id)} ${r.status}`).join('、')}；锁：${JSON.stringify(store().runs.oldLocks())}；日志 ${logs.join(' / ')}`;
}
async function until(ok: () => boolean, what: string): Promise<void> {
  for (const end = Date.now() + 10_000; !ok(); await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) throw new Error(`等不到：${what}。${where()}`);
}
/** 上次的执行器正在核实，结论还没出来。 */
const checking = () => (service as unknown as { oldRuns: { checking?: Promise<void> } }).oldRuns.checking !== undefined;
/**
 * 等到不会再有新的起来：先等核实出了结论（第二次打开时，恢复跑完的记录可能是上一次留下的），再让排着的那一下过去，再等已经决定要起的都起完。决定起的那一刻就写了一条 starting 的运行，
 * 后面读 git 才慢，所以慢机器上也不会漏看一个多起的。
 */
async function settle(): Promise<void> {
  await until(() => !checking(), '核实完');
  await new Promise((r) => setTimeout(r, 150));
  const handed = () => new Set([...runtime.started, ...runtime.talks].map((r) => r.runId));
  await until(() => store().db.all<{ id: string }>(`SELECT id FROM runs WHERE status = 'starting'`).every(({ id }) => handed().has(id)), '正在起的都交给执行器');
}
const supervisor = () => (service as unknown as { supervisor: RunSupervisor }).supervisor;
/** 轮到过这一步、被锁挡下来了：这时候再说「没有起」才算数。 */
const held = (id: string) => until(() => /^locked/.test(String((supervisor().progress(id) as { locked?: unknown } | undefined)?.locked)), '轮到了、被锁挡着');
const states = (): string[] => store().events.since(0, 5000).flatMap((e: PersistentEvent) => (e.type === 'run.old_checked' ? [e.payload.state] : []));
const started = () => runtime.started.map((r) => store().runs.getRun(r.runId)!.subtaskId);

/** 起来的这几个接着哪一次运行做；新开的为 null。 */
const continues = () => runtime.started.map((r) => store().runs.getRun(r.runId)!.resumesRunId);

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'paldock-oldrun-'));
  dataRoot = join(root, 'data');
  repo = join(root, 'repo');
  mkdirSync(dataRoot);
  mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  logs = [];
  ps = new FakeProcesses();
  launch = () => ({ dispose: async () => {} });
  await seed();
});
afterEach(async () => {
  if (service) expectSendableEvents(store());
  await quit();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe('上次的执行器没退干净', () => {
  it('都退了：和以前一样按原会话续做，只起一个，不留任何记录', async () => {
    await start();
    await until(() => runtime.started.length === 1, '续做');
    await settle();
    expect(started()).toEqual([ids.a]);
    expect(continues()).toEqual([ids.run]);
    expect(await call('oldRun.list', {})).toEqual([]);
    expect(states()).toEqual([]);
    expect(logs.filter((l) => / failed/.test(l))).toEqual([]);
  });

  /** 服务起来了、上次的执行器还在核实（Windows 上列一次进程要几秒）：这时候就能点。返回放行。 */
  async function startSlow(): Promise<() => void> {
    let pass = () => {};
    ps.gate = new Promise((resolve) => (pass = resolve));
    runtime = new CountingRuntime();
    const token = createToken();
    const ipcPath = createIpcPath(dataRoot);
    service = await LocalService.start({ dataRoot, ipcPath, token, runtime, log: (m) => logs.push(m), oldRuns: { processes: ps, windows: true, pollMs: 20 } });
    client = new IpcClient(() => {});
    await client.connect(ipcPath, token);
    return pass;
  }
  const recover = (id: string, action: 'resume' | 'restart' | 'abandon') => call('run.recover', { subtaskId: id, expectedVersion: step(id).version, action });

  it('还在核实时他就点了「恢复」（不是计划里的任务）：核实完接着做，不会一直排着', async () => {
    const s = await openStore(dataRoot);
    const { subtask, session } = s.tasks.createTask({ workspaceId: s.tasks.getTask(ids.task)!.workspaceId, title: '单个任务', goal: '写一个文件', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'key-plain-0001' }).record;
    s.tasks.transitionSubtask(subtask.id, subtask.version, 'running');
    const run = s.runs.createRun({ subtaskId: subtask.id, sessionId: session.id, runtime: 'claude', nativeThreadId: 'thr_plain' }).record;
    s.runs.transitionRun(run.id, run.version, 'running');
    s.runs.setPid(run.id, ROOT + 1);
    s.runs.setRootStartedAt(run.id, rootStart);
    s.close();
    const pass = await startSlow();
    await recover(subtask.id, 'resume');
    await held(subtask.id);
    pass();
    await until(() => started().includes(subtask.id), '点了「恢复」的接着做');
    await settle();
    expect(runtime.started.filter((r) => store().runs.getRun(r.runId)!.subtaskId === subtask.id)).toHaveLength(1);
    expect(store().runs.getRun(runtime.started.find((r) => store().runs.getRun(r.runId)!.subtaskId === subtask.id)!.runId)!.resumesRunId).toBe(run.id);
  });

  it.each([
    ['resume', '恢复', 1],
    ['restart', '重新开始', 1],
    ['abandon', '放弃', 0],
  ] as const)('还在核实时他就点了 %s（计划里的一步）：按他点的「%s」，不另外续做', async (action, _, runs) => {
    const pass = await startSlow();
    await recover(ids.a, action);
    pass();
    await until(() => started().includes(runs ? ids.a : ids.other), '轮到该做的');
    await settle();
    expect(started().filter((id) => id === ids.a)).toHaveLength(runs);
    if (runs) expect(continues()[0]).toBe(action === 'resume' ? ids.run : null);
    expect(logs.filter((l) => / failed/.test(l))).toEqual([]);
  });

  it('执行器还在：不续做，别的任务在同一个目录里也不开工，写明在等什么；它自己退了就接着做', async () => {
    ps.table = [proc(ROOT, 9, 0, 'claude.exe'), proc(70_002, ROOT, 900, 'node.exe')];
    await start();
    await held(ids.other);
    await settle();
    expect(runtime.started).toEqual([]);
    expect(step(ids.a).status).toBe('blocked');
    expect(store().runs.getRun(ids.run)!.endCode).toBe('service_restarted');
    expect(step(ids.other).status).toBe('queued');
    const [view] = await call('oldRun.list', {});
    expect(view).toMatchObject({ runId: ids.run, taskId: ids.task, title: '大活 · 大活的一步', state: 'alive', dir: repo, waiting: ['「小活的一步」'] });
    expect(view!.processes.map((p) => `${p.name} ${p.pid}`)).toEqual([`claude.exe ${ROOT}`, 'node.exe 70002']);
    expect((await call('attention.list', {})).find((i) => i.subtaskId === ids.a)?.reason).toBe(`上次的执行器或它跑的命令还在：claude.exe（PID ${ROOT}）、node.exe（PID 70002），没有续做`);
    // 两边的任务页上都看得到
    expect((await call('task.get', { taskId: ids.task })).oldRuns).toHaveLength(1);
    expect((await call('task.get', { taskId: step(ids.other).taskId })).oldRuns).toHaveLength(1);
    expect((await call('recovery.report', {})).map((r) => r.outcome)).toContain('没有续做');
    // Git 卡片留着，等它停下再点；他说「没有在跑」也不行，明明还在
    await expect(call('gitop.decide', { opId: ids.op, expectedVersion: store().git.getOp(ids.op)!.version, decision: 'confirm' })).rejects.toThrow('它停下以后再点一次');
    expect(store().git.getOp(ids.op)).toMatchObject({ status: 'proposed', confirmedAt: null });
    await expect(call('oldRun.clear', { runId: ids.run })).rejects.toThrow('点「结束它们」');

    // 根先退、它起的命令还在：照样锁着
    ps.table = [proc(70_002, ROOT, 900, 'node.exe')];
    await until(() => (store().runs.oldLocks()[0]?.lock.processes.length ?? 0) === 1, '重新核实');
    await settle();
    expect(runtime.started).toEqual([]);
    ps.table = [];
    await until(() => runtime.started.length > 0, '自己退了以后接着做');
    await settle();
    // 先还给它自己接着做，同一个目录一次一个，小活还排着
    expect(started()).toEqual([ids.a]);
    expect(continues()).toEqual([ids.run]);
    expect(step(ids.other).status).toBe('queued');
    expect(states()).toEqual(['alive', 'alive', 'released']);
    expect(ps.killed).toEqual([]);
  });

  it('点「结束它们」：只结束认得出是它的，从叶子到根；结束完接着做', async () => {
    ps.table = [proc(ROOT, 9, 0, 'claude.exe'), proc(70_002, ROOT, 900, 'cmd.exe'), proc(70_003, 70_002, 950, 'node.exe'), proc(80_000, 1, 900, 'notepad.exe')];
    await start();
    expect(await call('oldRun.end', { runId: ids.run })).toEqual({ left: null });
    expect(ps.killed).toEqual([70_003, 70_002, ROOT]);
    expect(ps.table.map((p) => p.pid)).toEqual([80_000]);
    await until(() => runtime.started.length === 1, '接着做');
  });

  it('结束不掉的：说还剩谁，照样锁着', async () => {
    ps.table = [proc(ROOT, 9, 0, 'claude.exe')];
    ps.stubborn.add(ROOT);
    await start();
    expect((await call('oldRun.end', { runId: ids.run })).left).toBe(`上次的执行器或它跑的命令还在：claude.exe（PID ${ROOT}）`);
    expect(runtime.started).toEqual([]);
  }, 20_000);

  it('说不清是谁的：不给结束，点「我看过了」才解开，一个进程都不动', async () => {
    ps.table = [proc(80_001, 79_999, 900, 'python.exe')];
    await start();
    await held(ids.other);
    await settle();
    expect(runtime.started).toEqual([]);
    expect((await call('oldRun.list', {}))[0]).toMatchObject({ state: 'unclear', processes: [{ pid: 80_001, name: 'python.exe' }] });
    await expect(call('oldRun.end', { runId: ids.run })).rejects.toThrow('认不出');
    await call('oldRun.clear', { runId: ids.run });
    await until(() => runtime.started.length === 1, '接着做');
    expect(ps.killed).toEqual([]);
    expect(ps.table).toHaveLength(1);
    expect(await call('oldRun.list', {})).toEqual([]);
  });

  it('说不清的，退出再打开还是说不清，不会变成认得出、给他结束', async () => {
    ps.table = [proc(80_001, 79_999, 900, 'python.exe')];
    await start();
    await settle();
    await quit();
    await start();
    await settle();
    expect((await call('oldRun.list', {}))[0]).toMatchObject({ state: 'unclear', processes: [{ pid: 80_001 }] });
    await expect(call('oldRun.end', { runId: ids.run })).rejects.toThrow('认不出');
    expect(ps.killed).toEqual([]);
  });

  it('留下的还在时，根进程的号给过别人：别人起的不列、不结束；留下的退了以后只说不清（监督审 F1）', async () => {
    const left = proc(70_002, ROOT, 900, 'node.exe');
    const strangers = [proc(81_000, ROOT, 7_200_000, 'chrome.exe'), proc(81_001, 81_000, 7_201_000, 'chrome.exe')];
    ps.table = [proc(ROOT, 9, 0, 'claude.exe'), left];
    await start();
    await settle();
    ps.table = [left, ...strangers];
    await settle();
    expect(await call('oldRun.end', { runId: ids.run })).toEqual({ left: '说不清上次的执行器和它跑的命令退了没有：chrome.exe（PID 81000）、chrome.exe（PID 81001）' });
    expect(ps.killed).toEqual([70_002]);
    await expect(call('oldRun.end', { runId: ids.run })).rejects.toThrow('认不出');
    expect(ps.table).toEqual(strangers);
  });

  it('认出来以后有一次列不出进程：不忘掉认出来的那几个', async () => {
    ps.table = [proc(ROOT, 9, 0, 'claude.exe'), proc(70_002, ROOT, 900, 'node.exe')];
    await start();
    await settle();
    ps.broken = true;
    ps.table = [proc(70_002, ROOT, 900, 'node.exe')];
    await until(() => store().runs.oldLocks()[0]?.lock.state === 'unclear', '列不出来');
    ps.broken = false;
    await until(() => store().runs.oldLocks()[0]?.lock.state === 'alive', '又列得出来');
    expect((await call('oldRun.list', {}))[0]!.processes.map((p) => p.pid)).toEqual([70_002]);
    expect(runtime.started).toEqual([]);
  });

  it('列不出进程：当成说不清；能列出来以后自己解开', async () => {
    ps.broken = true;
    await start();
    await held(ids.other);
    await settle();
    expect(runtime.started).toEqual([]);
    expect((await call('oldRun.list', {}))[0]).toMatchObject({ state: 'unclear', processes: [], why: '列不出进程（没有权限）' });
    ps.broken = false;
    await call('oldRun.clear', { runId: ids.run });
    await until(() => runtime.started.length === 1, '接着做');
  });

  it('锁着的时候再退出、再打开：还锁着；退干净以后照样按原会话接着做', async () => {
    ps.table = [proc(ROOT, 9, 0, 'claude.exe')];
    await start();
    await settle();
    await quit();
    await start();
    await settle();
    expect(runtime.started).toEqual([]);
    expect((await call('oldRun.list', {}))[0]).toMatchObject({ runId: ids.run, state: 'alive' });
    ps.table = [];
    await until(() => continues().includes(ids.run), '接着做');
  });

  it('续做刚起来又被强杀，连着两次：每次只起一个，接着最近的那一轮；没退干净的那次照样先锁着', async () => {
    for (const round of [1, 2]) {
      await start();
      await until(() => runtime.started.length > 0, '续做');
      await settle();
      expect({ round, started: started(), continues: continues() }).toEqual({ round, started: [ids.a], continues: [store().runs.runDetails(ids.a, { messages: false }).at(-2)!.run.id] });
      // 新开的会话起来以后才报编号；报之前被杀，下次没有可接的
      await until(() => store().runs.latestRun(ids.a)!.nativeThreadId !== null, '报了是哪一段会话');
      // 盘上这时的样子就是被强杀后留下的；锁由下一个进程接过去
      const killed = join(root, `killed-${round}`);
      cpSync(dataRoot, killed, { recursive: true, preserveTimestamps: true, filter: (from) => !/(paldock\.(lock|db-shm)|\.sock)$/.test(from) });
      await quit();
      dataRoot = killed;
    }
    const s = await openStore(dataRoot);
    const last = s.runs.latestRun(ids.a)!;
    s.runs.setPid(last.id, ROOT);
    s.runs.setRootStartedAt(last.id, rootStart);
    s.close();
    ps.table = [proc(ROOT, 9, 0, 'claude.exe')];
    await start();
    await settle();
    expect(runtime.started).toEqual([]);
    expect(await call('oldRun.list', {})).toHaveLength(1);
  });

  it('锁着的时候他自己点了「重新开始」：排队等着，解开以后只起他要的那一个', async () => {
    ps.table = [proc(ROOT, 9, 0, 'claude.exe')];
    await start();
    const other = step(ids.other);
    await call('task.cancel', { taskId: other.taskId });
    await call('run.recover', { subtaskId: ids.a, expectedVersion: step(ids.a).version, action: 'restart' });
    await held(ids.a);
    await settle();
    expect(runtime.started).toEqual([]);
    expect((await call('oldRun.list', {}))[0]!.waiting).toEqual(['「大活的一步」']);
    ps.table = [];
    await until(() => runtime.started.length === 1, '重新开始');
    await settle();
    expect(started()).toEqual([ids.a]);
    expect(continues()).toEqual([null]);
  });

  it('重启前叫停了的任务：不续做，它没退干净的话别的任务照样等着', async () => {
    const s = await openStore(dataRoot);
    s.tasks.requestStop(ids.task, 'desktop', null);
    s.runs.markExitPending(ids.run);
    s.close();
    ps.table = [proc(ROOT, 9, 0, 'claude.exe')];
    await start();
    await held(ids.other);
    await settle();
    expect(runtime.started).toEqual([]);
    expect(step(ids.a).status).toBe('cancelled');
    ps.table = [];
    await until(() => runtime.started.length === 1, '小活开工');
    await settle();
    expect(started()).toEqual([ids.other]);
  });

  it('锁着的时候换成了另一份数据：照样锁着，解开以后也不自动续做', async () => {
    ps.table = [proc(ROOT, 9, 0, 'claude.exe')];
    await start();
    await settle();
    await quit();
    const s = await openStore(dataRoot);
    voidAfterRestore(s, new Date(), null);
    s.close();
    await start();
    await settle();
    expect(await call('oldRun.list', {})).toHaveLength(1);
    ps.table = [];
    await until(() => states().at(-1) === 'released', '解开');
    await settle();
    expect(runtime.started).toEqual([]);
    expect(step(ids.a).status).toBe('blocked');
  });
});

/** 独立审查 2026-12-27 P6-1：中断写进了库、锁还没写就断了，下一次就不知道有这么一个没核实的执行器，同一个目录里会起第二个。 */
describe('中断和「没核实」一起写进库', () => {
  const lockOf = (run: string) => store().runs.oldLocks().find((l) => l.runId === run)?.lock;
  const restart = (id: string) => call('run.recover', { subtaskId: id, expectedVersion: step(id).version, action: 'restart' });
  /** 盘上这时的样子就是被强杀后留下的。 */
  function killedNow(name: string): string {
    const to = join(root, name);
    cpSync(dataRoot, to, { recursive: true, preserveTimestamps: true, filter: (from) => !/(paldock\.(lock|db-shm)|\.sock)$/.test(from) });
    return to;
  }
  /** 另一个项目里也有一步，写的是别的目录。 */
  async function seedElsewhere(): Promise<string> {
    const elsewhere = join(root, 'repo-2');
    cpSync(repo, elsewhere, { recursive: true });
    const s = await openStore(dataRoot);
    const fresh = s.tasks.ensureWorkspace('repo-2', elsewhere);
    s.tasks.setWorkspaceMode(fresh.id, fresh.version, 'current');
    const main = s.coordinator.createMainSession(fresh.id, '另一个').record;
    const round = s.runs.createRun({ subtaskId: main.subtaskId, sessionId: main.sessionId, runtime: 'claude' }).record;
    s.runs.transitionRun(round.id, round.version, 'failed', '测试');
    const p = s.plans.propose({ workspaceId: fresh.id, title: '别处的活', goal: '做完', proposedByRunId: round.id, nodes: [{ key: 'n', role: 'developer', title: '别处的一步', goal: '做别处的', paths: [], dependsOn: [] }] }).record;
    s.plans.confirm(p.id, s.plans.getPlan(p.id)!.version);
    s.close();
    return p.taskId;
  }

  it('刚中断就断了，再开两次都还锁着：同一个目录不开工，别的目录照常；它真的退了才开，只开一次', async () => {
    const taskId = await seedElsewhere();
    const s = await openStore(dataRoot);
    expect(s.interruptActiveWork('服务重启', 'service_restarted').interruptedRuns.map((r) => r.id)).toEqual([ids.run]);
    const elsewhere = s.tasks.listSubtasks(taskId)[0]!.id;
    s.close();
    ps.table = [proc(ROOT, 1, 0, 'claude.exe')];
    await boot();
    await until(() => lockOf(ids.run)?.state === 'alive', '认出来还在');
    await quit();
    await boot();
    await until(() => lockOf(ids.run)?.state === 'alive', '再开还认得出');
    await call('task.cancel', { taskId: ids.task });
    await restart(ids.other);
    await restart(elsewhere);
    await held(ids.other);
    await until(() => runtime.started.length === 1, '别的目录开工');
    await settle();
    expect(started()).toEqual([elsewhere]);
    ps.table = [];
    await until(() => runtime.started.length === 2, '小活开工');
    await settle();
    expect(started()).toEqual([elsewhere, ids.other]);
    expect(store().runs.oldLocks()).toEqual([]);
    expect(ps.killed).toEqual([]);
  });

  it('几个一起中断，记到一半出错：一个都不算中断，下次启动从头来，一个不漏', async () => {
    const talk = await seedReadOnly();
    const s = await openStore(dataRoot);
    s.db.raw.exec(`CREATE TEMP TRIGGER cut BEFORE UPDATE OF exit_tree ON runs WHEN NEW.id = '${talk}' BEGIN SELECT RAISE(ABORT, '断在这里'); END`);
    expect(() => s.interruptActiveWork('服务重启', 'service_restarted')).toThrow('断在这里');
    expect([ids.run, talk].map((id) => s.runs.getRun(id)!.status)).toEqual(['running', 'running']);
    expect(s.runs.oldLocks()).toEqual([]);
    s.close();
    ps.table = [proc(ROOT, 1, 0, 'claude.exe'), proc(TALK, 1, 0, 'claude.exe')];
    await start();
    expect(lockOf(ids.run)).toMatchObject({ dir: repo, writes: true, state: 'alive' });
    expect(lockOf(talk)).toMatchObject({ dir: repo, writes: false, state: 'alive' });
  });

  it('只读的那一轮同样断在刚中断：不锁目录，别的照样写', async () => {
    const talk = await seedReadOnly();
    const s = await openStore(dataRoot);
    s.interruptActiveWork('服务重启', 'service_restarted');
    s.close();
    ps.table = [talking()];
    await boot();
    await until(() => lockOf(talk)?.state === 'alive' && !lockOf(ids.run), '只剩对话那一轮');
    await call('task.cancel', { taskId: ids.task });
    await restart(ids.other);
    await until(() => runtime.started.length === 1, '小活开工');
    expect(started()).toEqual([ids.other]);
    expect(lockOf(talk)).toMatchObject({ writes: false });
  });

  it('早就中断过、核实完的：再中断一次不会又变成没核实的', async () => {
    await start();
    await until(() => runtime.started.length === 1, '大活续做');
    await quit();
    const s = await openStore(dataRoot);
    s.interruptActiveWork('服务重启', 'service_restarted');
    expect(s.runs.oldLocks()).toEqual([]);
    s.close();
  });

  it('最后一次说「还在」的时刻跟着记下：再开的时候按被打断的那次算，不按刚才那次', async () => {
    const beat = Date.parse(rootStart) + 60_000;
    const s = await openStore(dataRoot);
    s.interruptActiveWork('服务重启', 'service_restarted', lastSeen(beat));
    s.close();
    // 那次「还在」以后很久才起的、父进程已经不在的：和它没有关系
    ps.table = [proc(80_001, 79_999, 600_000, 'python.exe')];
    await boot();
    await until(() => store().runs.oldLocks().length === 0, '解开');
    expect(states()).toEqual([]);
  });

  describe('正常退出', () => {
    const SLOW = 71_000;
    /** 大活续做着，执行器有自己的进程；dispose 由用例定。 */
    async function working(dispose: () => Promise<void>): Promise<string> {
      launch = () => ({ pid: SLOW, dispose });
      await start();
      await until(() => runtime.started.length === 1, '大活续做');
      const run = runtime.started[0]!.runId;
      await until(() => store().runs.getRun(run)!.pid === SLOW, '记下进程号');
      store().runs.setRootStartedAt(run, after(60_000));
      // 监管器也看这张假的进程表
      const inner = supervisor() as unknown as { deps: object; live: Map<string, object> };
      Object.assign(inner.deps, { processes: ps });
      Object.assign(inner.live.get(ids.a)!, { rootIdentity: Promise.resolve(after(60_000)) });
      ps.table = [proc(SLOW, 1, 60_000, 'claude.exe'), proc(SLOW + 1, SLOW, 61_000, 'node.exe')];
      return run;
    }

    it('执行器说退了、它跑的命令还在：退出时就记下没核实，下次打开锁着；退了只解开，不自动接着做', async () => {
      const run = await working(async () => void (ps.table = ps.table.filter((p) => p.pid !== SLOW)));
      await quit();
      ps.table = [proc(SLOW + 1, SLOW, 61_000, 'node.exe')];
      await boot();
      await until(() => ['alive', 'unclear'].includes(lockOf(run)?.state ?? ''), '还锁着');
      await restart(ids.other);
      await held(ids.other);
      expect(lockOf(run)).toMatchObject({ dir: repo, writes: true, resume: false, stopped: false });
      await settle();
      expect(runtime.started).toEqual([]);
      ps.table = [];
      await until(() => store().runs.oldLocks().length === 0, '解开');
      await settle();
      expect(started()).not.toContain(ids.a);
      expect(step(ids.a).status).toBe('blocked');
    });

    it('一整棵都退了：核实过，不留记录', async () => {
      await working(async () => void (ps.table = []));
      await quit();
      const s = await openStore(dataRoot);
      expect(s.runs.oldLocks()).toEqual([]);
      s.close();
    });

    it('退出时列不出进程：当成没核实', async () => {
      const run = await working(async () => void (ps.table = []));
      ps.broken = true;
      await quit();
      const s = await openStore(dataRoot);
      expect(s.runs.oldLocks().map((l) => l.runId)).toEqual([run]);
      s.close();
    });

    it('执行器一直不退，服务等不及被结束：下次打开照样锁着', async () => {
      let asked = false;
      let letGo = () => {};
      const run = await working(() => new Promise((resolve) => ((asked = true), (letGo = resolve))));
      await client!.close();
      const stopping = service!.stop();
      await until(() => asked, '叫执行器退出');
      const killed = killedNow('killed');
      letGo();
      await stopping;
      client = service = undefined;
      dataRoot = killed;
      await boot();
      await until(() => lockOf(run)?.state === 'alive', '认出来还在');
      expect(runtime.started).toEqual([]);
    });
  });

  it('恢复的那份里它正跑着、它也真的还在：照样锁着；退了只解开，不自动接着做', async () => {
    const s = await openStore(dataRoot);
    voidAfterRestore(s, new Date(), null);
    s.close();
    ps.table = [proc(ROOT, 1, 0, 'claude.exe')];
    await boot();
    await until(() => lockOf(ids.run)?.state === 'alive', '认出来还在');
    expect(lockOf(ids.run)).toMatchObject({ dir: repo, writes: true, resume: false });
    await restart(ids.other);
    await held(ids.other);
    ps.table = [];
    await until(() => runtime.started.length === 1, '小活开工');
    await settle();
    expect(started()).toEqual([ids.other]);
    expect(step(ids.a).status).toBe('blocked');
  });
});

/** 父进程（init）还在，Windows 上不会被当成来路不明的。 */
const talking = () => proc(TALK, 1, 0, 'claude.exe');
const stranger = () => proc(80_001, 79_999, 900, 'python.exe');
const wentOn = () => store().db.all<{ target: string }>(`SELECT target FROM audit_log WHERE action = 'old_run.go_on'`).map((r) => r.target);
const say = (text: string) => call('chat.send', { sessionId: ids.main.sessionId, text, idempotencyKey: `test-${text}-key` });

describe('只读的那一轮被打断', () => {
  it('对话的执行器还在：不重开一轮，他再发一句也等着；不锁目录，别的照样写；退了就接着做', async () => {
    const run = await seedReadOnly();
    ps.table = [talking()];
    await start();
    await until(() => runtime.started.length === 1, '大活续做');
    await say('怎么样了');
    await held(ids.main.subtaskId);
    await settle();
    expect(runtime.talks).toEqual([]);
    const views = await call('oldRun.list', {});
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ runId: run, state: 'alive', writes: false, talk: true, stopped: false, waiting: ['「主对话」'] });
    expect(wentOn()).toEqual([]);
    ps.table = [];
    await until(() => runtime.talks.length === 1, '接着做');
    expect(ps.killed).toEqual([]);
    expect((service as unknown as { oldRuns: OldRuns }).oldRuns.goOnNote(ids.main.sessionId)).toBeUndefined();
  });

  it('说不清：不自动接着做；他在这个对话里再发一句就接着做，记一笔；写东西的那一步照样锁着', async () => {
    const run = await seedReadOnly();
    ps.table = [stranger()];
    await start();
    await held(ids.main.subtaskId);
    await settle();
    expect(runtime.talks).toEqual([]);
    expect((await call('oldRun.list', {})).map((v) => [v.runId, v.state, v.writes])).toEqual([[ids.run, 'unclear', true], [run, 'unclear', false]]);
    const inner = service as unknown as { oldRuns: OldRuns };
    expect(supervisor().progress(ids.main.subtaskId)).toEqual({ state: 'queued', locked: 'locked_talk' });
    // 外部 MCP 客户端发来的不算他说的
    inner.oldRuns.onEvents(store().messages.append(ids.main.sessionId, 'user', '外面来的', null, null, '别的程序').events);
    expect(supervisor().progress(ids.main.subtaskId)).toEqual({ state: 'queued', locked: 'locked_talk' });
    await say('接着说');
    await until(() => runtime.talks.length === 1, '接着做');
    await settle();
    expect(runtime.started).toEqual([]);
    expect((await call('oldRun.list', {})).map((v) => v.runId)).toEqual([ids.run]);
    expect(wentOn()).toEqual([run]);
    expect(ps.killed).toEqual([]);
    // 回他的第一条前面，宿主先说一句是怎么接着做的；第二轮不再说
    const said = () => store().db.all<{ body: string }>(`SELECT body FROM messages WHERE session_id = ? AND role <> 'user' ORDER BY id DESC LIMIT 2`, ids.main.sessionId).map((m) => m.body).reverse();
    runtime.reply('做到一半了');
    await until(() => said().at(-1) === '做到一半了', '第一条回复');
    expect(said()[0]).toBe('说不清上次那一轮的执行器退了没有；你又发了话，就按你新发的接着做了。');
    await say('好');
    await until(() => runtime.talks.length === 2, '第二轮');
    runtime.reply('接着写');
    await until(() => said().at(-1) === '接着写', '第二条回复');
    expect(said()[0]).toBe('做到一半了');
  });

  it('开工会那一轮还在：这一步先不开，写明在等它', async () => {
    const run = await seedReadOnly('kickoff');
    ps.table = [talking()];
    await start();
    await until(() => runtime.started.length === 1, '大活续做');
    await held(ids.other);
    await settle();
    expect((await call('oldRun.list', {}))[0]).toMatchObject({ runId: run, state: 'alive', writes: false, talk: false, waiting: ['「小活的一步」'] });
    expect(started()).toEqual([ids.a]);
  });
});

/** 执行器起来以后的进程号：真的进程表里没有它，监管器那头一定核实不了。 */
const GONE = 3_999_999;

describe('平时叫停', () => {
  /** 大活续做着，执行器有自己的进程号；返回这一轮。 */
  async function working(): Promise<string> {
    launch = () => ({ pid: GONE, dispose: async () => {} });
    await start();
    await until(() => runtime.started.length === 1, '大活续做');
    const run = runtime.started[0]!.runId;
    await until(() => store().runs.getRun(run)!.pid === GONE, '记下进程号');
    store().runs.setRootStartedAt(run, after(60_000));
    return run;
  }

  it('核实不了退出：目录锁着，别的任务不开工，Git 卡片点不了；都退了自己解开，叫停的不再起', async () => {
    const run = await working();
    ps.table = [proc(GONE, 1, 60_000, 'claude.exe')];
    await call('task.cancel', { taskId: ids.task });
    await until(() => store().runs.getRun(run)!.exitState === 'unverified', '核实完');
    await until(() => store().runs.oldLocks()[0]?.lock.state === 'alive', '接着看着');
    await held(ids.other);
    await settle();
    expect(started()).toEqual([ids.a]);
    expect((await call('oldRun.list', {}))[0]).toMatchObject({ runId: run, state: 'alive', dir: repo, writes: true, stopped: true, resume: false, waiting: ['「小活的一步」'] });
    await expect(call('gitop.decide', { opId: ids.op, expectedVersion: store().git.getOp(ids.op)!.version, decision: 'confirm' })).rejects.toThrow('它停下以后再点一次');
    // 退出再打开也还锁着：他把小活重新开始，照样等
    await quit();
    await start();
    await call('run.recover', { subtaskId: ids.other, expectedVersion: step(ids.other).version, action: 'restart' });
    await held(ids.other);
    await settle();
    expect(runtime.started).toEqual([]);
    expect((await call('oldRun.list', {}))[0]).toMatchObject({ runId: run, stopped: true, waiting: ['「小活的一步」'] });
    ps.table = [];
    await until(() => runtime.started.length > 0, '小活开工');
    await settle();
    expect(started()).toEqual([ids.other]);
    expect(step(ids.a).status).toBe('cancelled');
    expect(ps.killed).toEqual([]);
  }, 20_000);

  it('核实得了的：核实完就解开，别的任务接着开工，不留提示', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    let first = true;
    launch = () => {
      if (!first) return { dispose: async () => {} };
      first = false;
      return { pid: child.pid!, dispose: async () => (child.kill(), exited) };
    };
    try {
      await start();
      await until(() => runtime.started.length === 1, '大活续做');
      const run = runtime.started[0]!.runId;
      await until(() => store().runs.getRun(run)!.rootStartedAt !== null, '记下根进程');
      await call('task.cancel', { taskId: ids.task });
      await until(() => runtime.started.length === 2, '小活开工');
      // 等核实完才开工：开工时已经写着退出了
      expect(store().runs.getRun(run)!.exitState).toBe('exited');
      expect(started()).toEqual([ids.a, ids.other]);
      expect(store().runs.oldLocks()).toEqual([]);
      expect(states()).toEqual([]);
    } finally {
      child.kill('SIGKILL');
    }
  }, 30_000);
});

/** 收尾要发事件，要听事件的那时都得建好了（独立审查 2026-12-24 第 1 条：以前一张卡片让服务起不来一次）。 */
describe('上次退出时卡片做到一半', () => {
  const said = () => store().db.all<{ body: string }>(`SELECT body FROM messages WHERE role = 'system' AND session_id = ?`, ids.main.sessionId).map((m) => m.body);
  /** 在库里摆好做到一半的卡片：清理工作目录的，和批准过的 Git 卡片。 */
  async function leave(...kinds: ('push' | 'index')[]): Promise<string[]> {
    const s = await openStore(dataRoot);
    const workspaceId = s.tasks.getTask(ids.task)!.workspaceId;
    const path = join(root, 'gone');
    const item = { path, category: 'suggested', reasons: [] } as never;
    const clean = s.cleanups.propose({ workspaceId, sessionId: ids.main.sessionId, runId: null, scan: { scannedAt: rootStart, items: [item] } as never }).record;
    s.cleanups.start(clean.id, clean.version, [{ path, action: 'remove', state: 'pending', note: null } as never]);
    const cards = kinds.map((kind) => s.git.proposeOp({ workspaceId, sessionId: ids.main.sessionId, runId: null, request: { kind } as never }).record);
    for (const op of cards) s.git.confirmOp(op.id, op.version);
    if (kinds.includes('index')) s.tasks.setPaused(workspaceId, `${INDEX_PAUSE}，请在卡片上点`);
    s.close();
    return cards.map((op) => op.id);
  }
  const problems = () => logs.filter((l) => / failed|before services/.test(l));

  it('一次就起来：清理的结果写进对话，两张 Git 卡片都记失败，被打断的照样续做', async () => {
    const cards = await leave('push', 'push');
    await start();
    expect(store().cleanups.running()).toEqual([]);
    expect(said()).toEqual([expect.stringMatching(/工作目录清理完成[\s\S]*清理到一半 PalDock 退出了/)]);
    expect(cards.map((id) => store().git.getOp(id)!.status)).toEqual(['failed', 'failed']);
    await until(() => runtime.started.length === 1, '续做');
    expect(continues()).toEqual([ids.run]);
    expect(problems()).toEqual([]);
  });

  it('暂存区那张：项目的暂停原因换成到「项目」页点继续', async () => {
    const [card] = await leave('index');
    await start();
    expect(store().git.getOp(card!)!.status).toBe('failed');
    expect(store().tasks.getWorkspace(store().tasks.getTask(ids.task)!.workspaceId)!.pausedReason).toContain('到「项目」页点继续');
    expect(problems()).toEqual([]);
  });

  it('收尾自己出错：只记日志，服务照样起来', async () => {
    await leave('push');
    const s = await openStore(dataRoot);
    s.db.run(`UPDATE worktree_cleanups SET results = '[{"path":null,"state":"pending","action":"remove"}]'`);
    s.close();
    await start();
    await until(() => runtime.started.length === 1, '续做');
    expect(problems()).toEqual([expect.stringMatching(/^cleanup card recovery failed/)]);
  });
});
