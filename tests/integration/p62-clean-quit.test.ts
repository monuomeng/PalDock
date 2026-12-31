/**
 * 正常退出再打开（0.6.0-p6.2，A1）：整个本地服务，走真的退出和启动。停在那时候的不自己接着花额度，提醒一次停着哪几件，他点了才接着；
 * 崩溃后重启照旧自己续。模拟执行器，不花额度。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandArgsOf, CommandName, CommandResultOf, EphemeralEvent, RunStartRequest, RuntimeAdapter, RuntimeEvent } from '@paldock/contracts';
import { reviewUnfinished } from '@paldock/domain';
import { LocalService } from '@paldock/local-service';
import { createIpcPath, createToken, IpcClient, type ProcessInfo } from '@paldock/platform';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expectSendableEvents } from './sendable-events.js';
import { userRound } from './user-round.js';

/** 起来以后报不报是哪一段会话。 */
let reports = true;
class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  readonly runs: { request: RunStartRequest; end(event: RuntimeEvent): void }[] = [];
  async discover() {
    return { runtime: this.name, available: true, capabilities: { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false } };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    this.runs.push({ request, end: onEvent });
    setImmediate(() => reports && onEvent({ type: 'thread', threadId: request.resumeThreadId ?? `thr_${request.runId}` }));
    return { cancel: async () => onEvent({ type: 'interrupted' }), respondApproval: () => {}, dispose: async () => {} };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

let root: string;
let dataRoot: string;
let repo: string;
let runtime: FakeRuntime;
let logs: string[];
/**
 * 核实上次的执行器退没退时看到的别的进程。这里的执行器是模拟的，没有自己的进程，本来就什么都没留下。
 * 不看这台机器上真的在跑什么：Windows 上旁边随便哪个程序正好在那会儿起来、父进程又先退了，就会算成来路不明，那两步照规矩不接着做。
 */
let nearby: ProcessInfo[];
const oldRuns = { processes: { list: async () => ({ ok: true as const, processes: nearby }), kill: async () => false, exists: (pid: number) => nearby.some((p) => p.pid === pid) }, windows: true, pollMs: 20 };
let popups: Extract<EphemeralEvent, { type: 'delivery.interrupt' }>[];
let service: LocalService | undefined;
let client: IpcClient | undefined;
/** 做到一半的一步、在审的一步、它们的任务，提出它们的对话。 */
let ids: { work: string; review: string; reviewTask: string; session: string; workspace: string; round: string };

const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const call = <N extends CommandName>(name: N, args: CommandArgsOf<N>): Promise<CommandResultOf<N>> => client!.request(name, args) as Promise<CommandResultOf<N>>;
const store = () => (service as unknown as { store: Store }).store;
const step = (id: string) => store().tasks.getSubtask(id)!;
const recover = (id: string, action: 'resume' | 'restart' | 'review') => call('run.recover', { subtaskId: id, expectedVersion: step(id).version, action });
/** 起来的都是什么。 */
const started = () => runtime.runs.map(({ request }) => {
  const run = store().runs.getRun(request.runId)!;
  return run.subtaskId === ids.work ? `干活:${run.resumesRunId ? '续' : '新'}` : run.subtaskId === ids.review ? `${run.purpose === 'review' ? '审阅' : '干活'}` : run.purpose === 'kickoff' ? '开工会' : step(run.subtaskId).planId ? '别的步骤' : '协调助手';
}).sort();
/** 对话里 PalDock 说的「上次退出……」。 */
const told = () => store().coordinator.recentMessages(ids.session, 50).filter((m) => m.role === 'system' && m.body.startsWith('上次退出 PalDock 时停下了')).map((m) => m.body);

async function until(ok: () => boolean, what: string): Promise<void> {
  for (const end = Date.now() + 6_000; !ok(); await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) throw new Error(`等不到：${what}（起来的：${started().join('、')}；日志 ${logs.join(' / ')}）`);
}
const settle = () => new Promise((r) => setTimeout(r, 300));

/** 协调助手这会儿在说话。 */
const talking = () => store().db.get(`SELECT 1 FROM runs WHERE session_id = ? AND ended_at IS NULL`, ids.session) !== undefined;

/** 改库里的东西：服务没开着的时候。 */
async function edit<T>(change: (s: Store) => T): Promise<T> {
  const s = await openStore(dataRoot);
  try {
    return change(s);
  } finally {
    s.close();
  }
}

async function start(more: { restoreGuardPath?: string } = {}): Promise<void> {
  runtime = new FakeRuntime();
  popups = [];
  const token = createToken();
  const ipcPath = createIpcPath(dataRoot);
  service = await LocalService.start({ dataRoot, ipcPath, token, runtime, log: (m) => logs.push(m), oldRuns, ...more });
  // 和真的一样：桌面先报人在，后连上
  service.setPresence({ locked: false, idle: false });
  client = new IpcClient(() => {}, (event) => void (event.type === 'delivery.interrupt' && popups.push(event)));
  await client.connect(ipcPath, token);
}
/** 从现在起，仓库自己的代码建的定时器都记着：停掉的、到点跑过的划掉。left 说还剩哪些，并当场各跑一次看它报什么错。 */
function watchTimers(): { count(): number; left(): string[]; done(): void } {
  type Run = (...args: unknown[]) => void;
  const live = new Map<unknown, { where: string; run: Run }>();
  const real = { setInterval, setTimeout, clearInterval, clearTimeout };
  const made = (kind: 'setInterval' | 'setTimeout') => (run: Run, ms?: number, ...args: unknown[]) => {
    const where = new Error().stack!.split('\n').slice(1).find((line) => !line.includes('p62-clean-quit.test')) ?? '';
    const timer = (real[kind] as (run: Run, ms?: number) => NodeJS.Timeout)(() => {
      if (kind === 'setTimeout') live.delete(timer);
      run(...args);
    }, ms);
    if (/[\\/](packages|apps)[\\/][^\\/]+[\\/]src[\\/]/.test(where)) live.set(timer, { where: `${kind} ${where.trim().replace(/^.*[\\/](?=[^\\/]+$)/, '').replace(/[:)].*$/, '')}`, run: () => run(...args) });
    return timer;
  };
  const clear = (kind: 'clearInterval' | 'clearTimeout') => (timer?: NodeJS.Timeout) => {
    live.delete(timer);
    real[kind](timer);
  };
  Object.assign(globalThis, { setInterval: made('setInterval'), setTimeout: made('setTimeout'), clearInterval: clear('clearInterval'), clearTimeout: clear('clearTimeout') });
  return {
    count: () => live.size,
    left: () => [...live.values()].map(({ where, run }) => {
      try {
        run();
        return where;
      } catch (error) {
        return `${where}：${(error as Error).message}`;
      }
    }).sort(),
    done: () => {
      Object.assign(globalThis, real);
      for (const timer of live.keys()) real.clearTimeout(timer as NodeJS.Timeout);
    },
  };
}

async function quit(): Promise<void> {
  await client?.close();
  await service?.stop();
  client = service = undefined;
}
/** 服务没了、什么都没收尾：库照那一刻的样子留着。 */
async function crash(): Promise<void> {
  const copy = join(root, 'crash.db');
  store().db.run(`VACUUM INTO '${copy}'`);
  await quit();
  for (const tail of ['-wal', '-shm']) rmSync(join(dataRoot, `paldock.db${tail}`), { force: true });
  renameSync(copy, join(dataRoot, 'paldock.db'));
}
/** 收拾完了：恢复程序最后一件事做完。 */
const recovered = () => until(() => (service as unknown as { recovering: boolean }).recovering !== true, '启动收拾完');

function plan(s: Store, workspace: string, proposer: string, title: string, nodes = 1): { task: string; plan: string; steps: string[] } {
  const p = s.plans.propose({ workspaceId: workspace, title, goal: '做完', proposedByRunId: proposer, nodes: Array.from({ length: nodes }, (_, i) => ({ key: `n${i}`, role: 'developer' as const, title: `${title}第 ${i + 1} 步`, goal: `做${title}`, paths: [], dependsOn: i > 0 ? [`n${i - 1}`] : [] })) }).record;
  s.plans.confirm(p.id, s.plans.getPlan(p.id)!.version);
  s.db.run(`UPDATE tasks SET status = 'running' WHERE id = ?`, p.taskId);
  return { task: p.taskId, plan: p.id, steps: s.tasks.listSubtasks(p.taskId).map((t) => t.id) };
}

/** 库里：一步正做着，一步交付了正在审。第一次打开按崩溃走，两样都会自己起来，就成了「真的在跑」。 */
async function seed(): Promise<void> {
  await edit((s) => {
    const fresh = s.tasks.ensureWorkspace('repo', repo);
    const main = s.coordinator.createMainSession(fresh.id, '主对话').record;
    const round = s.runs.createRun({ subtaskId: main.subtaskId, sessionId: main.sessionId, runtime: 'claude' }).record;
    s.runs.transitionRun(round.id, round.version, 'failed', '测试');
    userRound(s, round.id);
    const a = plan(s, fresh.id, round.id, '写登录页');
    const b = plan(s, fresh.id, round.id, '写导出');
    for (const id of [a.steps[0]!, b.steps[0]!]) {
      const sub = s.tasks.getSubtask(id)!;
      s.tasks.transitionSubtask(sub.id, sub.version, 'running');
      const run = s.runs.createRun({ subtaskId: sub.id, sessionId: s.tasks.getSessionOfSubtask(sub.id)!.id, runtime: 'claude', nativeThreadId: `thr_${id}` }).record;
      const going = s.runs.transitionRun(run.id, run.version, 'running').record;
      if (id !== b.steps[0]) continue;
      s.runs.transitionRun(run.id, going.version, 'succeeded');
      s.runs.saveResult({ runId: run.id, finalMessage: '做完了', diffStat: null, checkStatus: 'not_configured', checkExitCode: null, checkDurationMs: null, checkOutputRef: null, commitSha: git('rev-parse', 'HEAD'), outOfScope: [] } as never);
      s.runs.submitHandoff(run.id, '做完了', null, true);
      const done = s.tasks.transitionSubtask(sub.id, s.tasks.getSubtask(sub.id)!.version, 'review').record;
      s.tasks.setGateStage(sub.id, done.version, 'review', { stage: 'check', outcome: 'passed', runId: run.id });
    }
    ids = { work: a.steps[0]!, review: b.steps[0]!, reviewTask: b.task, session: main.sessionId, workspace: fresh.id, round: round.id };
  });
  await start();
  await bothBack();
  // 协调助手被叫起来看了一眼「中断过」，说完了：剩下的就是这两样在跑
  for (const { request, end } of runtime.runs) if (store().runs.getRun(request.runId)!.sessionId === ids.session) end({ type: 'completed', finalMessage: '知道了' });
  await until(() => !talking(), '协调助手说完');
}
/** 起来的每一轮都知道是哪一段会话了。新开的要等它起来以后报；报之前就断了，下次没有可接的，只能重新开始。 */
const known = () => runtime.runs.every(({ request }) => store().runs.getRun(request.runId)!.nativeThreadId !== null);
/** 做到一半的和在审的都自己起来了（协调助手看一眼的那一轮不算），这时退出或崩溃，下次才有得接。 */
const bothBack = () => until(() => started().filter((x) => x !== '协调助手').join() === '审阅,干活:续' && known(), '两样都自己起来');

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'paldock-quit-'));
  dataRoot = join(root, 'data');
  repo = join(root, 'repo');
  mkdirSync(dataRoot);
  mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  logs = [];
  nearby = [];
  reports = true;
  await seed();
});
afterEach(async () => {
  if (service) expectSendableEvents(store());
  await quit();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe('正常退出再打开', () => {
  it('退出前问得到谁在干活', async () => {
    expect((await call('service.working', {})).sort()).toEqual(['「写导出第 1 步」的审阅', '「写登录页第 1 步」']);
  });

  it('停下的都不自己接着做，提醒一次；点了才接着，做完的不重做', async () => {
    await quit();
    await start();
    await recovered();
    await settle();
    expect(started()).toEqual([]);
    expect(step(ids.work)).toMatchObject({ status: 'blocked' });
    expect(step(ids.review)).toMatchObject({ status: 'review', gateStage: 'human' });
    expect(reviewUnfinished(step(ids.review).statusReason)).toBe(true);
    // 电脑上弹一句，对话里写一条，写着叫什么、怎么接着
    expect(popups).toHaveLength(1);
    expect(popups[0]).toMatchObject({ title: '上次退出时停下了 2 件事' });
    expect(told()).toHaveLength(1);
    expect(told()[0]).toContain('- 「写登录页第 1 步」：点「继续」接着做');
    expect(told()[0]).toContain('- 「写导出第 1 步」的审阅：点「再审一次」');
    // 不往手机发
    expect(store().db.all(`SELECT 1 FROM outbox`)).toEqual([]);

    await recover(ids.work, 'resume');
    await recover(ids.review, 'review');
    await until(() => started().length === 2, '点了的接着做');
    expect(started()).toEqual(['审阅', '干活:续']);
  });

  it('没点就再退出、再打开：不重复提醒，也还是不自己起', async () => {
    await quit();
    await start();
    await recovered();
    await quit();
    await start();
    await recovered();
    await settle();
    expect(started()).toEqual([]);
    expect(popups).toEqual([]);
    expect(told()).toHaveLength(1);
  });

  it('退出时上一步刚过、下一步还没放行：下一步停着等他点，不自己开工', async () => {
    await quit();
    const next = await edit((s) => {
      const p = plan(s, ids.workspace, ids.round, '写文档', 2);
      s.db.run(`UPDATE subtasks SET status = 'succeeded' WHERE id = ?`, p.steps[0]!);
      return p.steps[1]!;
    });
    await start();
    await recovered();
    await settle();
    expect(started()).toEqual([]);
    expect(step(next)).toMatchObject({ status: 'blocked' });
    expect(told()[0]).toContain('- 「写文档第 2 步」：点「重新开始」');
    await recover(next, 'restart');
    await until(() => started().length === 1, '点了的开工');
  });

  it('开工会开到一半：不自己接着问；在那一步上点「重新开始」，先把会开完，不跳过去直接干活', async () => {
    await quit();
    const held = await edit((s) => {
      const p = plan(s, ids.workspace, ids.round, '写文档');
      s.kickoffs.create({ taskId: p.task, planId: p.plan, held: p.steps, members: [{ role: 'developer', subtaskId: p.steps[0]! }] });
      const sub = s.tasks.getSubtask(p.steps[0]!)!;
      s.tasks.transitionSubtask(sub.id, s.tasks.transitionSubtask(sub.id, sub.version, 'running').record.version, 'blocked', '应用退出');
      return sub.id;
    });
    await start();
    await recovered();
    await settle();
    expect(started()).toEqual([]);
    await recover(held, 'restart');
    await until(() => started().length === 1, '开工会接着开');
    expect(started()).toEqual(['开工会']);
    expect(step(held).status).toBe('queued');
  });

  it('他说的话没回完就退出：不自己开一轮；在那段对话里再说话时一起处理', async () => {
    await call('chat.send', { sessionId: ids.session, text: '导出要带表头吗', idempotencyKey: 'quit-msg-0001' });
    await until(() => started().includes('协调助手'), '在回他');
    expect(await call('service.working', {})).toContain('协调助手正在回你的话');
    await quit();
    await start();
    await recovered();
    await settle();
    expect(started()).toEqual([]);
    expect(told()[0]).toContain('- 你最后说的那句话：还没回完，在这里说一声就一起处理');

    await call('chat.send', { sessionId: ids.session, text: '接着说', idempotencyKey: 'quit-msg-0002' });
    const asked = () => runtime.runs.map((r) => r.request.prompt).join('\n');
    await until(() => asked().includes('导出要带表头吗'), '上次那句也交给它');
    if (!asked().includes('接着说')) runtime.runs[0]!.end({ type: 'completed', finalMessage: '要' });
    await until(() => asked().includes('接着说'), '这一句也处理');
  });

  it('点了「继续」，提出它的那段对话里压着的也放开', async () => {
    await call('chat.send', { sessionId: ids.session, text: '导出要带表头吗', idempotencyKey: 'quit-msg-0001' });
    await until(() => started().includes('协调助手'), '在回他');
    await quit();
    await start();
    await recovered();
    await recover(ids.work, 'resume');
    await until(() => started().join() === '协调助手,干活:续', '两样都接着');
  });

  /** 三份简单计划：过了点的、没到点的、开工预检查到一半的。 */
  const simplePlans = () => edit((s) => {
    const { version, autoPolicy } = s.tasks.getWorkspace(ids.workspace)!;
    s.tasks.setAutoPolicy(ids.workspace, version, { ...autoPolicy, autoConfirmSimplePlans: true });
    return ['过了点的', '没到点的', '查到一半的'].map((title, i) => {
      const p = s.plans.propose({ workspaceId: ids.workspace, title, goal: '做完', proposedByRunId: ids.round, nodes: [{ key: 'a', role: 'developer', title, goal: `做${title}`, paths: [], dependsOn: [] }] }).record;
      s.plans.setPreflight(p.id, i === 2 ? 'pending' : 'clear', []);
      if (i < 2) s.plans.setAutoConfirm(p.id, s.plans.getPlan(p.id)!.version, new Date(Date.now() + (i === 0 ? -60_000 : 1_000)).toISOString());
      return p.id;
    });
  });

  it('排着的自动确认：过没过点都改回等他确认，查到一半的预检查完也不排；都写进那句提醒', async () => {
    await quit();
    const plans = await simplePlans();
    await start();
    await recovered();
    await until(() => plans.every((id) => store().plans.preflight(id)!.status !== 'pending'), '预检查完');
    // 没到点的那份原来 1 秒后开始
    await new Promise((r) => setTimeout(r, 1_200));
    expect(plans.map((id) => store().plans.getPlan(id))).toEqual(plans.map(() => expect.objectContaining({ status: 'proposed', autoConfirmAt: null })));
    expect(started()).toEqual([]);
    for (const title of ['过了点的', '没到点的', '查到一半的']) expect(told()[0]).toContain(`- 计划「${title}」：本来会自动开始，现在等你确认`);
    expect(popups[0]).toMatchObject({ title: '上次退出时停下了 5 件事' });
  });

  it('崩溃后重启，排着的自动确认照旧：过了点的马上开始，查到一半的查完照常排上', async () => {
    await quit();
    const [due, , checking] = await simplePlans();
    await edit((s) => s.db.run(`UPDATE audit_log SET action = 'app.opened' WHERE action = 'app.quit'`));
    await start();
    await until(() => store().plans.getPlan(due!)!.status === 'confirmed', '过了点的自动确认');
    await until(() => store().plans.getPlan(checking!)!.autoConfirmAt !== null, '查完排上');
    expect(told()).toEqual([]);
  });

  it('崩溃后重启照旧：都自己接着，不说「上次退出」', async () => {
    // 正常退出过、又打开、跑着的时候没了：上一次的退出记号不能算到这次头上
    await quit();
    await start();
    await recovered();
    await recover(ids.work, 'resume');
    await recover(ids.review, 'review');
    await until(() => started().length === 2, '都在跑');
    const before = told().length;
    await crash();
    await start();
    await bothBack();
    await recovered();
    expect(told()).toHaveLength(before);
    expect(popups).toEqual([]);
  });

  it('点了「继续」但这一步续不了：直说续不了，那段对话里压着的话也不跟着自己接着回；换成「重新开始」才放开', async () => {
    await call('chat.send', { sessionId: ids.session, text: '导出要带表头吗', idempotencyKey: 'quit-msg-0002' });
    await until(() => started().includes('协调助手'), '在回他');
    await quit();
    await edit((s) => s.db.run(`UPDATE runs SET native_thread_id = NULL WHERE subtask_id = ?`, ids.work));
    await start();
    await recovered();
    await expect(recover(ids.work, 'resume')).rejects.toThrow('这次执行无法续做，请选择重新开始或放弃');
    await settle();
    expect(started()).toEqual([]);
    await recover(ids.work, 'restart');
    await until(() => started().join() === '协调助手,干活:新', '重新开始，压着的话也接着回');
  });

  it('Windows 上系统关机、注销（只来得及关库）：和崩溃一样，下次打开自己接着，没回完的话也接着回', async () => {
    await call('chat.send', { sessionId: ids.session, text: '导出要带表头吗', idempotencyKey: 'quit-msg-0001' });
    await until(() => started().includes('协调助手'), '在回他');
    await client!.close();
    service!.closeNow();
    client = service = undefined;
    await start();
    await bothBack();
    await until(() => runtime.runs.some((r) => r.request.prompt.includes('导出要带表头吗')), '没回完的话自己接着回');
    expect(told()).toEqual([]);
  });

  it('刚起来、还没报是哪一段会话就崩溃：没有可接的，重新开始，要做什么照整份交给它，只起一个', async () => {
    await crash();
    await edit((s) => s.db.run(`UPDATE runs SET native_thread_id = NULL WHERE id = ?`, s.runs.latestRun(ids.work)!.id));
    await start();
    await until(() => started().filter((x) => x !== '协调助手').join() === '审阅,干活:新', '重新开始');
    await recovered();
    await settle();
    expect(started().filter((x) => x.startsWith('干活'))).toEqual(['干活:新']);
    expect(runtime.runs.find((r) => store().runs.getRun(r.request.runId)!.subtaskId === ids.work)!.request.prompt).toContain('做写登录页');
  });

  it('接着做的刚起来、还没报就又崩溃：接的那一段早就记着，照样接着它', async () => {
    const thread = store().runs.latestRun(ids.work)!.nativeThreadId;
    const again = () => runtime.runs.find((r) => store().runs.getRun(r.request.runId)!.subtaskId === ids.work)!.request;
    await crash();
    reports = false;
    await start();
    await until(() => started().includes('干活:续'), '接着做的起来了');
    expect(again().resumeThreadId).toBe(thread);
    await recovered();
    await crash();
    reports = true;
    await start();
    await bothBack();
    expect(again().resumeThreadId).toBe(thread);
  });

  it('崩溃后重启，旁边正好有个来路不明的进程：先都不接着；它一退，不用他点就都接着', async () => {
    const startedAt = runtime.runs.map((r) => store().runs.getRun(r.request.runId)!.startedAt).sort().at(-1)!;
    await crash();
    nearby = [{ pid: 1528, ppid: 1500, name: 'conhost.exe', startedAt }];
    await start();
    await until(() => logs.filter((m) => m.includes('unclear, conhost.exe')).length === 2, '两样都说不清');
    await recovered();
    await settle();
    expect(started()).toEqual([]);
    nearby = [];
    await bothBack();
  });

  it.each([
    ['系统关机、注销（只来得及关库）', () => service!.closeNow()],
    ['正常退出', () => service!.stop()],
  ])('%s：关了库，它起的定时器一个不剩，不会再去读关掉的库', async (_how, close) => {
    await crash();
    const timers = watchTimers();
    try {
      await start({ restoreGuardPath: join(root, 'restore-guard.json') });
      await bothBack();
      await recovered();
      await client!.close();
      // 真记着了，不是一个都没认出来
      expect(timers.count()).toBeGreaterThan(10);
      await close();
      // 没走到这里的，留给 afterEach 正常收掉：服务还开着，Windows 上删不掉它的目录
      client = service = undefined;
      expect(timers.left()).toEqual([]);
    } finally {
      timers.done();
    }
  });

  it('退出的记号对不上（锁没放掉）：按崩溃走', async () => {
    await quit();
    // 退出时被强行结束：记号写了，锁还在；一步被老办法记成正在跑
    await edit((s) => {
      const sub = s.tasks.getSubtask(ids.work)!;
      const queued = s.tasks.transitionSubtask(sub.id, sub.version, 'queued').record;
      s.tasks.transitionSubtask(sub.id, queued.version, 'running');
      const run = s.runs.createRun({ subtaskId: sub.id, sessionId: s.tasks.getSessionOfSubtask(sub.id)!.id, runtime: 'claude', nativeThreadId: 'thr_x' }).record;
      s.runs.transitionRun(run.id, run.version, 'running');
    });
    await start();
    await until(() => started().includes('干活:续'), '自己接着');
    expect(told()).toEqual([]);
  });
});
