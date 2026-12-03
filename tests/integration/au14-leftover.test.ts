/**
 * AU-14 第 5 个提交：这一轮正常结束、执行器结束自己的进程树之前，宿主记下还活着、将随之被结束的进程（runs.leftover）。
 * 进程表是构造的（不起真实进程）：执行器链 cmd → node → codex.exe，下面挂 PalDock 的 MCP 桥（及其子进程）、
 * 控制台宿主和一个助手自己起的开发服务器。只有开发服务器算这一轮留下的；单人模式另由宿主在对话里说怎么才能一直运行。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoordinatorService, leftoverOf, McpGateway, PlanService, RunSupervisor, SOLO_LEFTOVER_HINT, TaskGraphScheduler, type ProcessOps } from '@paldock/application';
import type { MainSessionRecord, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeEvent } from '@paldock/contracts';
import type { ProcessInfo, ProcessList } from '@paldock/platform';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

const T0 = '2026-12-03T10:00:00.000Z';
const proc = (pid: number, ppid: number, name: string): ProcessInfo => ({ pid, ppid, name, startedAt: T0 });
const ROOT = 1000;
const BRIDGE = 1003;
const TABLE: ProcessInfo[] = [
  proc(1, 0, 'paldock.exe'),
  proc(ROOT, 1, 'cmd.exe'),
  proc(1001, ROOT, 'node.exe'),
  proc(1002, 1001, 'codex.exe'),
  proc(BRIDGE, 1002, 'node.exe'),
  proc(1006, BRIDGE, 'node.exe'),
  proc(1005, ROOT, 'conhost.exe'),
  proc(1004, 1002, 'node.exe'),
  proc(2000, 1, 'explorer.exe'),
];

/** 构造的进程表：fail 为真时列不出；dev 为假时开发服务器已经自己退出。 */
class FakeProcesses implements ProcessOps {
  fail = false;
  dev = true;
  /** 列进程卡住（Windows 上 PowerShell 慢的时候）：只有根进程身份那一次照常回。 */
  stuck = false;
  private calls = 0;
  list(): Promise<ProcessList> {
    if (this.stuck && this.calls++ > 0) return new Promise<never>(() => {});
    if (this.fail) return Promise.resolve({ ok: false, reason: 'list_failed', detail: '测试里列不出' });
    return Promise.resolve({ ok: true, processes: TABLE.filter((p) => this.dev || p.pid !== 1004) });
  }
  kill() {
    return Promise.resolve(true);
  }
  exists() {
    return true;
  }
}

/** 执行器：报根进程号；结束这一轮后、结束进程树前调 beforeExit（和真实执行器一样），桥在开始时报上自己的进程号。 */
class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  readonly exits: Promise<void>[] = [];
  disposed = 0;
  constructor(private readonly gateway: () => McpGateway) {}
  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const gateway = this.gateway();
    gateway.noteBridge(gateway.authenticate(request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!, BRIDGE);
    setImmediate(() => {
      onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
      onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
      // 等宿主记下根进程身份再结束（真实执行器一轮总要跑一会儿）
      setTimeout(() => {
        onEvent({ type: 'completed', finalMessage: '做完了' });
        // 和真实执行器一样：等 beforeExit 返回再结束进程树
        this.exits.push((request.beforeExit?.() ?? Promise.resolve()).finally(() => void this.disposed++));
      }, 50);
    });
    return { pid: ROOT, cancel: async () => {}, respondApproval: () => {}, dispose: async () => void this.disposed++ };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

let root = '';
let store: Store;
let runtime: FakeRuntime;
let processes: FakeProcesses;
let supervisor: RunSupervisor;
let coordinator: CoordinatorService;
let session: MainSessionRecord;
const events: PersistentEvent[] = [];
const logs: string[] = [];

async function setup(mode: 'solo' | 'team') {
  root = mkdtempSync(join(tmpdir(), 'paldock-au14-left-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  store = await openStore(':memory:');
  let scheduler!: TaskGraphScheduler;
  let plans!: PlanService;
  const publish = (batch: PersistentEvent[]) => {
    events.push(...batch);
    scheduler.onEvents(batch);
    coordinator.onEvents(batch);
  };
  const log = (message: string) => logs.push(message);
  const gateway: McpGateway = new McpGateway({ store, publish, plans: () => plans, coordinator: () => coordinator });
  runtime = new FakeRuntime(() => gateway);
  processes = new FakeProcesses();
  supervisor = new RunSupervisor({
    store,
    runtimes: { claude: runtime },
    mcp: { gateway, server: (token) => ({ name: 'paldock', command: 'node', args: [], env: { PALDOCK_MCP_TOKEN: token } }) },
    dataRoot: join(root, 'data'),
    publish,
    publishEphemeral: () => {},
    log,
    processes,
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  plans = new PlanService({ store, scheduler, publish });
  coordinator = new CoordinatorService({ store, supervisor, publish, log });
  coordinator.start();
  const workspaceId = store.tasks.ensureWorkspace('repo', repo).id;
  [session] = coordinator.sessions(workspaceId);
  store.projectSettings.set(workspaceId, store.projectSettings.get(workspaceId).version, { mode });
}

afterEach(async () => {
  if (!root) return;
  coordinator.stop();
  await supervisor.stop();
  store.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  root = '';
  logs.length = 0;
  events.length = 0;
});

/** 说一句话，等这一轮结束、beforeExit 跑完，返回这一轮的 Run。 */
async function oneRound(text: string) {
  coordinator.send(session.sessionId, text, `say-${text}`);
  const deadline = Date.now() + 10_000;
  while (runtime.exits.length === 0) {
    if (Date.now() > deadline) throw new Error(`这一轮没结束；日志 ${logs.join(' / ')}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  await Promise.all(runtime.exits);
  return store.runs.getRun(events.find((e) => e.type === 'run.created')!.aggregateId)!;
}

const noticesOf = (runId: string) => events.filter((e) => e.type === 'run.notice' && e.aggregateId === runId).map((e) => (e.payload as { code: string; detail: string }));
const hostLines = () => store.coordinator.recentMessages(session.sessionId, 20).filter((m) => m.source === 'paldock').map((m) => m.body);

describe('这一轮结束时还活着的进程（AU-14 第 5 个提交）', () => {
  it('分得出执行器自己：根、桥的祖先（执行器链）、桥和它的子进程、控制台宿主都不算；助手起的开发服务器算', () => {
    const members = TABLE.filter((p) => p.pid !== 1 && p.pid !== 2000);
    expect(leftoverOf(members, ROOT, new Set([BRIDGE]))).toEqual([{ pid: 1004, name: 'node.exe', startedAt: T0 }]);
    // 没有桥报上进程号时执行器链分不出来，只排除根和控制台宿主（findings 记了这个限制）
    expect(leftoverOf(members, ROOT, new Set()).map((p) => p.pid)).toEqual([1001, 1002, 1003, 1006, 1004]);
  });

  it('单人模式：记下开发服务器、记一条运行提示，宿主在对话里说「改用团队模式，由 PalDock 托管」', async () => {
    await setup('solo');
    const run = await oneRound('起一个开发服务器看看');
    expect(store.runs.getLeftover(run.id)).toEqual([{ pid: 1004, name: 'node.exe', startedAt: T0 }]);
    expect(noticesOf(run.id)).toEqual([{ code: 'leftover_killed', detail: '这一轮结束时还在运行、随这一轮一起结束的进程：node.exe（PID 1004）' }]);
    expect(hostLines()).toContain(SOLO_LEFTOVER_HINT);
  });

  it('团队模式只记录和提示，不在对话里说', async () => {
    await setup('team');
    const run = await oneRound('看一下');
    expect(store.runs.getLeftover(run.id)).toHaveLength(1);
    expect(noticesOf(run.id).map((n) => n.code)).toEqual(['leftover_killed']);
    expect(hostLines()).not.toContain(SOLO_LEFTOVER_HINT);
  });

  it('什么都没留下：不记、不提示', async () => {
    await setup('solo');
    processes.dev = false;
    const run = await oneRound('再看一下');
    expect(store.runs.getLeftover(run.id)).toBeNull();
    expect(noticesOf(run.id)).toEqual([]);
    expect(hostLines()).not.toContain(SOLO_LEFTOVER_HINT);
  });

  it('列不出进程：不记、不提示，这一轮照常结束', async () => {
    await setup('solo');
    processes.fail = true;
    const run = await oneRound('看一下');
    expect(store.runs.getLeftover(run.id)).toBeNull();
    expect(noticesOf(run.id)).toEqual([]);
    expect(run.status).toBe('succeeded');
  });
  it('服务停止时不等列进程：放手并直接结束执行器进程树（Windows 上列进程慢，不然进程还占着工作目录）', async () => {
    await setup('solo');
    processes.stuck = true;
    coordinator.send(session.sessionId, '看一下', 'say-stuck');
    const deadline = Date.now() + 10_000;
    while (runtime.exits.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(runtime.exits).toHaveLength(1);
    const startedAt = Date.now();
    coordinator.stop();
    await supervisor.stop();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(runtime.disposed).toBeGreaterThanOrEqual(1);
    await runtime.exits[0];
    const run = store.runs.getRun(events.find((e) => e.type === 'run.created')!.aggregateId)!;
    expect(store.runs.getLeftover(run.id)).toBeNull();
  });
});
