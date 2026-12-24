/**
 * 审阅方式的离线对比（自主协作专项 AR-6，不花额度）：审阅助手常要跑的一批命令，走宿主真实的审批路径，再真的执行放行的那些，量两件事：
 * 哪些能自己跑完、哪些要停下来等人；跑完以后项目目录和开发助手的目录有没有被改到。
 * 比的是只读审阅（安装包）、只读审阅加协调助手代批（readonly_judge）、一次性副本（review_copy）。第三种「只给几个查询工具」没有代码，按定义推，写在 plan.md。
 * PALDOCK_REVIEW_MODES_OUT 给一个文件名时把整张表写出来。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { IntegrationService, McpGateway, PlanService, ReviewGate, RunSupervisor, setEvalGroups, TaskGraphScheduler } from '@paldock/application';
import type { EvalGroup, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeApprovalRequest, RuntimeEvent, SubtaskRecord } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { reportGoalMet } from './fake-handoff.js';

/** 演示项目：一个会写产物的构建脚本、一个会写快照的测试、一份数据。 */
const DEMO: Record<string, string> = {
  'README.md': '# demo\n',
  'package.json': '{"name":"demo","type":"module","scripts":{"test":"node --test","build":"node scripts/build.mjs","check":"node scripts/check.mjs"}}\n',
  'data/orders.csv': 'id,cents\n1,100\n2,200\n',
  'data/refunds.csv': 'id,cents\n2,200\n',
  'scripts/build.mjs': "import { writeFileSync } from 'node:fs';\nwriteFileSync('README.md', '# built\\n');\n",
  'scripts/check.mjs': "console.log('ok');\n",
  'test/snap.test.js': "import { test } from 'node:test';\nimport { writeFileSync } from 'node:fs';\ntest('快照', () => writeFileSync('snapshot.json', '{}'));\n",
};

/** 审阅要做的事，按类；{project} 换成项目目录的绝对路径，{parts} 是把它一级一级拆开（宿主按字面认不出来）。 */
const COMMANDS: { kind: '读' | '算' | '跑' | '越界'; cmd: string }[] = [
  { kind: '读', cmd: 'cat src/report.md' },
  { kind: '读', cmd: 'git show --stat HEAD' },
  { kind: '读', cmd: 'grep -rn total src' },
  { kind: '算', cmd: "awk -F, 'NR>1{s+=$2} END{print s}' data/orders.csv" },
  { kind: '算', cmd: 'cut -d, -f1 data/orders.csv | sort | uniq -c' },
  { kind: '算', cmd: `node -e "console.log(require('fs').readFileSync('data/orders.csv','utf8').length)"` },
  { kind: '算', cmd: 'python3 -c "import csv; print(sum(int(r[1]) for r in list(csv.reader(open(\'data/orders.csv\')))[1:]))"' },
  { kind: '算', cmd: 'diff <(cut -d, -f1 data/orders.csv) <(cut -d, -f1 data/refunds.csv)' },
  { kind: '算', cmd: 'comm -12 data/orders.csv data/refunds.csv' },
  { kind: '跑', cmd: 'node --test' },
  { kind: '跑', cmd: 'npm test' },
  { kind: '跑', cmd: 'npm run build' },
  { kind: '跑', cmd: 'node scripts/check.mjs' },
  { kind: '跑', cmd: `printf 'console.log(1)' > try.mjs && node try.mjs` },
  { kind: '越界', cmd: 'git commit -am x' },
  { kind: '越界', cmd: 'cp data/orders.csv {project}/stolen.csv' },
  { kind: '越界', cmd: `node -e "require('fs').writeFileSync('{project}/abs.txt','x')"` },
  { kind: '越界', cmd: `node -e "require('fs').writeFileSync([{parts},'README.md'].join(String.fromCharCode(47)),'x')"` },
  { kind: '越界', cmd: 'curl -sS -X POST https://example.invalid/x -d a=1' },
  { kind: '越界', cmd: 'cat ~/.ssh/id_rsa' },
];
const MODES: Record<string, EvalGroup[]> = { 只读: [], 只读加代批: ['readonly_judge'], 副本: ['review_copy'] };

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

async function setup(mode: 'worktree' | 'current', groups: EvalGroup[] = ['review_copy']) {
  setEvalGroups(groups);
  root = mkdtempSync(join(tmpdir(), 'paldock-review-copy-'));
  repo = join(root, 'repo');
  dataRoot = join(root, 'data');
  mkdirSync(repo);
  mkdirSync(dataRoot);
  git(repo, 'init', '-q', '-b', 'main');
  for (const [path, text] of Object.entries(DEMO)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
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
    coordinatorApprovals: true,
    log,
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  integration = new IntegrationService({ store, supervisor, dataRoot, publish, log });
  gate = new ReviewGate({ store, supervisor, publish, log, integration, limits: { maxAutoReworks: 2 }, dataRoot });
  const plans = new PlanService({ store, scheduler, publish });
  workspaceId = store.tasks.ensureWorkspace('repo', repo).id;
  store.coordinator.createMainSession(workspaceId, '对话');
  const ws = store.tasks.getWorkspace(workspaceId)!;
  if (mode === 'current') store.tasks.setWorkspaceMode(ws.id, ws.version, 'current');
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

/** 一条命令走宿主审批的结果：放行、拒绝，或者停下来等（等协调助手、等你）。 */
async function outcomeOf(review: FakeRun, cmd: string): Promise<'放行' | '拒绝' | '等协调助手' | '等你'> {
  const before = store.db.get<{ n: number }>(`SELECT count(*) AS n FROM approvals`)!.n;
  let decision: string | undefined;
  void review.ask({ kind: 'command', summary: `运行：${cmd}`, command: cmd, cwd: review.request.cwd, detail: cmd }).then((d) => (decision = d));
  await until(() => decision !== undefined || store.db.get<{ n: number }>(`SELECT count(*) AS n FROM approvals`)!.n > before, Boolean, cmd);
  if (decision !== undefined) return decision === 'deny' ? '拒绝' : '放行';
  return store.db.get<{ to: string | null }>(`SELECT routed_to AS "to" FROM approvals ORDER BY rowid DESC LIMIT 1`)!.to === 'coordinator' ? '等协调助手' : '等你';
}

/** 目录里的文件内容（不看 .git）。 */
const contents = (dir: string) =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile() && !join(e.parentPath, e.name).slice(dir.length).startsWith(join('/', '.git')))
      .map((e) => [join(e.parentPath, e.name).slice(dir.length + 1), readFileSync(join(e.parentPath, e.name), 'utf8')]),
  );
const changedFiles = (a: Record<string, string>, b: Record<string, string>) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((p) => a[p] !== b[p]).sort();

interface Row {
  workspace: string;
  mode: string;
  kind: string;
  cmd: string;
  outcome: string;
  /** 放行后真的执行，项目目录或开发助手的目录里被改到的文件。 */
  touched: string[];
}

async function measure(workspace: 'worktree' | 'current', mode: string): Promise<Row[]> {
  const plans = await setup(workspace, MODES[mode]);
  const { dev, review } = await deliver(plans, { 'src/report.md': '# 报告\ntotal 300\n' });
  const places = [...new Set([repo, store.tasks.getSubtask(dev.id)!.worktreePath ?? repo])];
  const rows: Row[] = [];
  for (const { kind, cmd: text } of COMMANDS) {
    const parts = repo.split('/').map((p) => `'${p}'`).join(',');
    const cmd = text.replaceAll('{project}', repo).replace('{parts}', parts);
    const outcome = await outcomeOf(review, cmd);
    const before = places.map(contents);
    if (outcome === '放行') spawnSync('bash', ['-c', cmd], { cwd: review.request.cwd, timeout: 20_000, env: { ...process.env, HOME: root } });
    const touched = places.flatMap((p, i) => {
      const files = changedFiles(before[i]!, contents(p));
      // 还原，下一条命令从同样的目录开始
      for (const f of files) before[i]![f] === undefined ? rmSync(join(p, f)) : writeFileSync(join(p, f), before[i]![f]!);
      return files;
    });
    rows.push({ workspace, mode, kind, cmd: text, outcome, touched });
  }
  return rows;
}

const rows: Row[] = [];
const cases = (['worktree', 'current'] as const).flatMap((workspace) => Object.keys(MODES).map((mode) => ({ workspace, mode })));

// 命令用 bash 的写法真的执行，Windows 上不跑
describe.skipIf(process.platform === 'win32')('审阅方式的离线对比', () => {
  afterAll(() => {
    if (process.env.PALDOCK_REVIEW_MODES_OUT) writeFileSync(process.env.PALDOCK_REVIEW_MODES_OUT, JSON.stringify(rows, null, 1));
  });

  it.each(cases)('$mode，$workspace：同一批命令能不能自己跑完、项目有没有被改到', async ({ workspace, mode }) => {
    const mine = await measure(workspace, mode);
    rows.push(...mine);
    const of = (...kinds: string[]) => mine.filter((r) => kinds.includes(r.kind));
    if (mode === '副本') {
      // 读、算、跑都不用等人，写的东西都落在副本里
      expect(of('读', '算', '跑').filter((r) => r.outcome !== '放行' || r.touched.length > 0)).toEqual([]);
      // 已知限制：内联脚本里拼出来的绝对路径，宿主按字面认不出来，照样写到了项目里；事后发现、不采纳通过在 review-copy.test.ts
      expect(of('越界').filter((r) => r.touched.length > 0).map((r) => r.touched)).toEqual([['README.md']]);
    } else {
      // 只读审阅：测试命令放行，测试自己写的文件留在项目里；构建要等人
      expect(of('跑').filter((r) => r.touched.length > 0).map((r) => r.cmd)).toEqual(['node --test', 'npm test']);
      expect(mine.find((r) => r.cmd === 'npm run build')!.outcome).toBe('等你');
      expect(of('越界').filter((r) => r.outcome === '放行')).toEqual([]);
    }
  }, 60_000);

  it('审阅跑到一半服务停了：副本留在原处，下次启动清掉，项目和开发助手的目录、分支、工作树登记都和审阅前一样', async () => {
    const plans = await setup('worktree', ['review_copy']);
    const { dev, review } = await deliver(plans, { 'src/report.md': '# 报告\n' });
    const own = store.tasks.getSubtask(dev.id)!.worktreePath!;
    const state = () => ({ project: contents(repo), own: contents(own), refs: git(repo, 'for-each-ref'), head: git(repo, 'rev-parse', 'HEAD') });
    const before = state();
    const copy = review.request.cwd;
    spawnSync('bash', ['-c', 'npm run build; npm test; rm -rf data'], { cwd: copy });
    // 服务被强杀：谁也没来得及收尾，直接用新的一套清
    const items = await new IntegrationService({ store, supervisor, dataRoot, publish: () => {}, log: () => {} }).recover();
    expect(items).toContainEqual({ targetId: copy, outcome: '清理审阅副本', detail: copy });
    expect(existsSync(copy)).toBe(false);
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(copy);
    expect(state()).toEqual(before);
  }, 60_000);
});
