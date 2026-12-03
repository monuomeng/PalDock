/**
 * AU-16 后半：个人空间（第 1 个提交：存储、启动时确保有一个、工具拒绝、不派开发）。
 * 内置、只有一个、第一次启动就有；目录是数据目录下的普通文件夹；只有协调助手，派工、计划、起进程都当场拒绝并指个去处。
 * 老用户升级：已有的项目、会话、默认项目一样都不变，只是多了一个个人空间。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AgentService,
  CoordinatorService,
  ensurePersonalSpace,
  isSensitiveFor,
  McpGateway,
  PERSONAL_BLOCKED_TOOLS,
  PERSONAL_SETTINGS_FIXED,
  PERSONAL_SPACE_RULES,
  PlanService,
  receiptCard,
  RunSupervisor,
  TaskGraphScheduler,
  TaskService,
} from '@paldock/application';
import type {
  MainSessionRecord,
  PersistentEvent,
  RunStartRequest,
  RuntimeAdapter,
  RuntimeApprovalDecision,
  RuntimeApprovalRequest,
  RuntimeEvent,
} from '@paldock/contracts';
import { Database, MIGRATIONS, migrate, openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

/** 执行器：开始后把这一轮交给测试（call 调一个编排工具，reply 结束这一轮）。 */
interface FakeRun {
  request: RunStartRequest;
  call(tool: string, args?: unknown): unknown;
  /** 向宿主要一次权限，等宿主（或你）答复。 */
  ask(what: Omit<RuntimeApprovalRequest, 'nativeRequestId'>): Promise<RuntimeApprovalDecision>;
  reply(text: string): void;
}
class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  readonly runs: FakeRun[] = [];
  constructor(private readonly gateway: () => McpGateway) {}
  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const started = new Promise<void>((done) =>
      setImmediate(() => {
        onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
        onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
        done();
      }),
    );
    const decisions = new Map<string, (decision: RuntimeApprovalDecision) => void>();
    this.runs.push({
      request,
      ask: (what) =>
        started.then(
          () =>
            new Promise((resolve) => {
              const id = `perm_${decisions.size}`;
              decisions.set(id, resolve);
              onEvent({ type: 'approval_request', request: { ...what, nativeRequestId: id } });
            }),
        ),
      call: (tool, args = {}) => {
        const gateway = this.gateway();
        return gateway.call(gateway.authenticate(request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!, tool, args);
      },
      reply: (text) => void started.then(() => onEvent({ type: 'completed', finalMessage: text })),
    });
    return { cancel: async () => {}, respondApproval: (id: string, decision: RuntimeApprovalDecision) => decisions.get(id)?.(decision), dispose: async () => {} };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

let root = '';
let dataRoot: string;
let store: Store;
let runtime: FakeRuntime;
let gateway: McpGateway;
let supervisor: RunSupervisor;
let coordinator: CoordinatorService;
let tasks: TaskService;
const logs: string[] = [];

function makeRoot() {
  root = mkdtempSync(join(tmpdir(), 'paldock-au16-'));
  dataRoot = join(root, 'data');
  mkdirSync(dataRoot);
}

function makeRepo(name: string): string {
  const repo = join(root, name);
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  return repo;
}

/** 起应用层（和本地服务启动时一样先确保个人空间）。 */
async function boot() {
  store = await openStore(dataRoot);
  ensurePersonalSpace(store, dataRoot);
  let scheduler!: TaskGraphScheduler;
  let plans!: PlanService;
  const publish = (batch: PersistentEvent[]) => {
    scheduler.onEvents(batch);
    coordinator.onEvents(batch);
  };
  const log = (message: string) => logs.push(message);
  gateway = new McpGateway({ store, publish, plans: () => plans, coordinator: () => coordinator });
  runtime = new FakeRuntime(() => gateway);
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
  plans = new PlanService({ store, scheduler, publish });
  coordinator = new CoordinatorService({ store, supervisor, publish, log });
  tasks = new TaskService({ store, supervisor, scheduler, dataRoot, publish });
  coordinator.start();
  booted = true;
}

let booted = false;
async function shutdown() {
  if (!booted) return;
  booted = false;
  coordinator.stop();
  await supervisor.stop();
  store.close();
}

afterEach(async () => {
  if (!root) return;
  await shutdown();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  root = '';
  logs.length = 0;
});

const audit = () => store.db.all<{ result: string }>(`SELECT result FROM audit_log WHERE action = 'approval.auto' ORDER BY id`).map((r) => r.result);
const approvals = () => store.db.all<{ status: string; sensitive: number }>(`SELECT status, sensitive FROM approvals ORDER BY requested_at`);
const personal = () => store.tasks.listWorkspaces().filter((w) => w.kind === 'personal');

async function until<T>(read: () => T, ok: (value: T) => boolean, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}（日志 ${logs.join(' / ')}）`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('个人空间（AU-16 后半）', () => {
  it('全新数据目录第一次启动就有个人空间：名字固定，目录是数据目录下的普通文件夹（不是 git 仓库）；重启不重复建', async () => {
    makeRoot();
    await boot();
    const [space] = personal();
    expect(personal()).toHaveLength(1);
    expect(space).toMatchObject({ name: '个人空间', kind: 'personal', rootPath: join(dataRoot, 'personal') });
    expect(existsSync(space!.rootPath)).toBe(true);
    expect(existsSync(join(space!.rootPath, '.git'))).toBe(false);
    await shutdown();
    await boot();
    expect(personal()).toEqual([space]);
    // 库层面也只能有一个
    expect(() => store.db.run(`INSERT INTO workspaces (id, name, root_path, kind, created_at) VALUES ('x', 'x', 'D:/x', 'personal', 't')`)).toThrow();
  });

  it('老用户升级（从 057 的库）：已有项目、会话、默认项目一样都不变，只多一个个人空间，排在最后加的位置', async () => {
    makeRoot();
    // 一个停在 057 的库，里面有 3 个项目（和 Willem 现在的一样多）
    const db = Database.open(join(dataRoot, 'paldock.db'));
    await migrate(db, { migrations: MIGRATIONS.filter((m) => m.version <= 57) });
    const projects = ['a', 'b', 'c'].map((name, i) => {
      const rootPath = makeRepo(name);
      db.run(`INSERT INTO workspaces (id, name, root_path, created_at) VALUES (?, ?, ?, ?)`, `ws_${name}`, name, rootPath, `2026-12-0${i + 1}T00:00:00Z`);
      return { id: `ws_${name}`, name, rootPath, version: 0 };
    });
    db.close();
    await boot();
    expect(store.tasks.listWorkspaces().filter((w) => w.kind === 'project').map(({ id, name, rootPath, version }) => ({ id, name, rootPath, version }))).toEqual(
      projects.map(({ id, name, rootPath, version }) => ({ id, name, rootPath, version })),
    );
    expect(store.tasks.listWorkspaces().at(-1)).toMatchObject({ kind: 'personal' });
  });

  it('个人空间不派开发：新建任务被拒，说清楚去哪里（有项目点名最近用的那个）', async () => {
    makeRoot();
    await boot();
    const [space] = personal();
    await expect(tasks.createTask({ rootPath: space!.rootPath, goal: '改代码', idempotencyKey: 'k1', checkConfirmed: false })).rejects.toThrow();
    // 用存储直接建一个工作区一样的路径也拿到个人空间本身（目录唯一）
    expect(store.tasks.ensureWorkspace('x', space!.rootPath).id).toBe(space!.id);
  });

  it('协调助手在个人空间里：派工、计划、推送、起进程的工具不列出来，调了也当场拒绝；没有项目时说先添加项目，有项目时点名最近用的', async () => {
    makeRoot();
    await boot();
    const [space] = personal();
    const [session] = coordinator.sessions(space!.id) as MainSessionRecord[];
    coordinator.send(session!.sessionId, '帮我起个服务', 'say-1');
    const run = await until(() => runtime.runs[0], (r) => r !== undefined, '协调助手开始');
    const caller = gateway.authenticate(run.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
    const listed = gateway.list(caller).map((t) => t.name);
    for (const tool of PERSONAL_BLOCKED_TOOLS) expect(listed).not.toContain(tool);
    expect(listed).toContain('notify_user');
    expect(() => run.call('propose_plan', { title: 't', goal: 'g', nodes: [{ key: 'a', role: 'developer', title: 'a', goal: 'a' }] })).toThrow(
      '个人空间只用来说话、查东西，不派开发和测试、不提计划、不起进程；要让助手改代码，先在 PalDock 里添加一个项目',
    );
    run.reply('好的');
    await until(() => store.coordinator.recentMessages(session!.sessionId, 5).map((m) => m.body), (b) => b.includes('好的'), '回复进对话');

    // 加了项目、在项目里干过活之后：点名那个项目
    const repo = makeRepo('snake');
    await tasks.addWorkspace(repo);
    await tasks.createTask({ rootPath: repo, goal: '加暂停键', idempotencyKey: 'k2', checkConfirmed: false });
    await until(() => runtime.runs.length, (n) => n >= 2, '项目里的开发开始');
    runtime.runs[1]!.reply('做完了');
    coordinator.send(session!.sessionId, '再起一个', 'say-2');
    const again = await until(() => runtime.runs.find((r, i) => i >= 2 && r.request.mcpServer), (r) => r !== undefined, '协调助手第二轮');
    expect(() => again!.call('propose_plan', { title: 't', goal: 'g', nodes: [{ key: 'a', role: 'developer', title: 'a', goal: 'a' }] })).toThrow('要动代码请到项目「snake」里说');
    again!.reply('好的');
  });

  it('只读由宿主保证：改文件、会改东西的命令、扩展权限当场拒绝不转给你；读个人空间里的文件直接放行；读上一级的库、日志、备份按敏感问你', async () => {
    makeRoot();
    await boot();
    const [space] = personal();
    const [session] = coordinator.sessions(space!.id) as MainSessionRecord[];
    coordinator.send(session!.sessionId, '看看我的笔记', 'say-1');
    const run = await until(() => runtime.runs[0], (r) => r !== undefined, '协调助手开始');
    // 这一轮在个人空间目录里只读地跑，说明里带个人空间的规矩
    expect(run.request).toMatchObject({ cwd: space!.rootPath, readOnly: true });
    expect(run.request.instructions).toContain(PERSONAL_SPACE_RULES);

    const denied = [
      { kind: 'file_change' as const, summary: '写 notes.txt', paths: [join(space!.rootPath, 'notes.txt')] },
      { kind: 'command' as const, summary: '写文件', command: 'echo hi > notes.txt', cwd: space!.rootPath },
      { kind: 'command' as const, summary: '装依赖', command: 'npm install left-pad', cwd: space!.rootPath },
      { kind: 'permissions' as const, summary: '要网络' },
      // 带了读路径、但同时要改文件 / 要写入范围的，不算只读
      { kind: 'file_change' as const, summary: '读完顺手改', readPaths: [join(space!.rootPath, 'notes.txt')], paths: [join(space!.rootPath, 'notes.txt')] },
      { kind: 'permissions' as const, summary: '读写', readPaths: [space!.rootPath], fileSystem: { read: [space!.rootPath], write: [space!.rootPath], unresolvedWrite: [] } },
    ];
    for (const what of denied) expect(await run.ask(what)).toBe('deny');
    expect(audit().filter((r) => r === 'deny:personal_readonly')).toHaveLength(denied.length);
    expect(approvals()).toEqual([]);

    // 读个人空间里的文件：宿主放行
    writeFileSync(join(space!.rootPath, 'notes.txt'), '买牛奶\n');
    expect(await run.ask({ kind: 'command', summary: '读笔记', readPaths: [join(space!.rootPath, 'notes.txt')] })).toBe('allow_once');

    // 绕到上一级读库、日志、备份：按敏感问你，不因为工作目录在数据目录里就放行
    const outside = [resolve(space!.rootPath, '..', 'paldock.db'), join(dataRoot, 'logs', 'service.log'), join(dataRoot, 'backups', 'paldock-v57.db')];
    for (const [i, path] of outside.entries()) {
      void run.ask({ kind: 'command', summary: `读 ${path}`, readPaths: [path] });
      await until(approvals, (rows) => rows.length === i + 1, '敏感读进审批');
    }
    // 命令里写绝对路径读库：同样按敏感问你；带 .. 的命令判不出是只读，当场拒绝
    void run.ask({ kind: 'command', summary: '读库', command: `cat "${join(dataRoot, 'paldock.db')}"`, cwd: space!.rootPath });
    const rows = await until(approvals, (r) => r.length === outside.length + 1, '命令读库进审批');
    expect(await run.ask({ kind: 'command', summary: '读库', command: 'cat ../paldock.db', cwd: space!.rootPath })).toBe('deny');
    expect(rows.map((r) => [r.status, r.sensitive])).toEqual(rows.map(() => ['pending', 1]));
    expect(logs.filter((l) => / failed|失败/.test(l))).toEqual([]);
  });

  it('个人空间的设置固定：不能切单人模式、加别的助手、改工作方式；加了项目之后个人空间照常可用', async () => {
    makeRoot();
    await boot();
    const [space] = personal();
    const agents = new AgentService({ store, runtimes: {}, publish: () => {} });
    expect(() => agents.setProjectMode(space!.id, 0, { mode: 'solo' })).toThrow(PERSONAL_SETTINGS_FIXED);
    expect(() => agents.setProjectRole(space!.id, 'developer', 0, { enabled: true })).toThrow(PERSONAL_SETTINGS_FIXED);
    expect(() => tasks.setWorkspaceMode(space!.id, space!.version, 'current')).toThrow(PERSONAL_SETTINGS_FIXED);

    const repo = makeRepo('snake');
    await tasks.addWorkspace(repo);
    const [session] = coordinator.sessions(space!.id) as MainSessionRecord[];
    coordinator.send(session!.sessionId, '在吗', 'say-1');
    const run = await until(() => runtime.runs[0], (r) => r !== undefined, '协调助手开始');
    expect(run.request.cwd).toBe(space!.rootPath);
    run.reply('在');
    await until(() => store.coordinator.recentMessages(session!.sessionId, 5).map((m) => m.body), (b) => b.includes('在'), '回复进对话');
    expect(personal()).toEqual([space]);
  });

  it('渠道回执在个人空间答复时写明：没有项目说先添加，有项目说切到项目的对话；回复到了只留一句在哪答复', () => {
    const working = { stage: 'working', text: '协调助手在想' } as Parameters<typeof receiptCard>[0];
    const replied = { stage: 'replied', text: '已回复' } as Parameters<typeof receiptCard>[0];
    const place = { name: '个人空间', personal: true, hasProjects: false };
    expect(receiptCard(working, place).lines).toEqual(['在个人空间里答复（还没有项目）。要动代码先在电脑上添加项目']);
    expect(receiptCard(working, { ...place, hasProjects: true }).lines).toEqual(['在个人空间里答复。要动代码请发 /sessions 切到项目的对话']);
    expect(receiptCard(replied, place).lines).toEqual(['在个人空间里答复']);
    expect(receiptCard(working, { name: 'snake', personal: false, hasProjects: true }).lines).toEqual(['项目：snake。直接建任务请发 /new 内容']);
  });

  it('敏感路径：个人空间这个目录放出来，上一级（库、日志、备份）照旧敏感，绕上去的也一样', () => {
    makeRoot();
    const space = join(dataRoot, 'personal');
    expect(isSensitiveFor(dataRoot, join(space, 'notes.txt'))).toBe(false);
    for (const p of [join(dataRoot, 'paldock.db'), resolve(space, '..', 'paldock.db'), join(dataRoot, 'logs', 'service.log'), join(dataRoot, 'backups', 'paldock-v57.db')]) {
      expect(isSensitiveFor(dataRoot, p)).toBe(true);
    }
    // 个人空间里的凭据文件按文件名照旧敏感
    expect(isSensitiveFor(dataRoot, join(space, '.env'))).toBe(true);
  });
});
