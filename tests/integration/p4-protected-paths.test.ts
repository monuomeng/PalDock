/**
 * P4-17 宿主禁止写路径（2026-12-01 Willem 定）。离线，模拟执行器（Claude 形态：每个文件改动和命令都来审批），真实 git 仓库。
 * 按这次 Run 实际获准写入的工作树算：同仓库其他登记过的工作树、git 管理目录（主仓库 .git、独立 worktree 的 .git 文件
 * 和它指向的 <common>/worktrees/<名字>/）不许直接写；命中的由宿主直接拒绝（approval.auto deny:protected_path），不转给你。
 * 自己工作树里的编辑、普通命令、只读 git 查询、自己工作树里的 git add / commit 照旧，不新增审批。
 * 两种工作区方式都测：共享当前分支（current，Run 就在项目目录里）和独立 worktree（worktree，Run 在 data/worktrees/<id>）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CoordinatorService, IntegrationService, McpGateway, PlanService, protectedPathsOf, RunSupervisor, TaskGraphScheduler, TaskService } from '@paldock/application';
import type { MainSessionRecord, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeApprovalRequest, RuntimeEvent } from '@paldock/contracts';
import { protectedWriteHit } from '@paldock/domain';
import { isInsideReal } from '@paldock/platform';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

interface FakeRun {
  request: RunStartRequest;
  ask(request: Omit<RuntimeApprovalRequest, 'nativeRequestId'>): Promise<string>;
}

class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  readonly runs: FakeRun[] = [];
  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const decisions = new Map<string, (decision: string) => void>();
    this.runs.push({
      request,
      ask: (what) =>
        new Promise<string>((done) => {
          const id = `perm_${Math.random()}`;
          decisions.set(id, done);
          onEvent({ type: 'approval_request', request: { ...what, nativeRequestId: id } });
        }),
    });
    setImmediate(() => {
      onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
      onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
    });
    return {
      respondApproval: (id: string, decision: string) => decisions.get(id)?.(decision),
      cancel: async () => onEvent({ type: 'interrupted' }),
      dispose: async () => {},
    };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' });

let root = '';
let store: Store | undefined;
let supervisor: RunSupervisor | undefined;
let plans: PlanService | undefined;

async function setup(mode: 'current' | 'worktree') {
  root = mkdtempSync(join(tmpdir(), 'paldock-protected-'));
  const repo = join(root, 'repo');
  const dataRoot = join(root, 'data');
  mkdirSync(repo);
  mkdirSync(dataRoot);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  // 同仓库另一个登记过的工作树（兄弟）
  const sib = join(root, 'sib');
  git(repo, 'worktree', 'add', '-q', '-b', 'sib', sib, 'main');
  store = await openStore(':memory:');
  const runtime = new FakeRuntime();
  let scheduler!: TaskGraphScheduler;
  const publish = (events: PersistentEvent[]) => scheduler.onEvents(events);
  const log = () => {};
  let coordinator!: CoordinatorService;
  const gateway = new McpGateway({ store, publish, plans: () => plans!, coordinator: () => coordinator });
  supervisor = new RunSupervisor({ store, runtimes: { claude: runtime }, dataRoot, publish, publishEphemeral: () => {}, log, coordinatorApprovals: true });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  plans = new PlanService({ store, scheduler, publish });
  const integration = new IntegrationService({ store, supervisor, dataRoot, publish, log });
  new TaskService({ store, supervisor, scheduler, integration, dataRoot, publish });
  coordinator = new CoordinatorService({ store, supervisor, publish, log });
  const ws = store.tasks.ensureWorkspace('repo', repo);
  store.tasks.setWorkspaceMode(ws.id, ws.version, mode);
  const main: MainSessionRecord = store.coordinator.createMainSession(ws.id, '主会话').record;
  const coordinatorRun = store.runs.createRun({ subtaskId: store.tasks.getSubtaskOfTask(main.taskId)!.id, sessionId: main.sessionId, runtime: 'claude' }).record.id;
  const caller = gateway.authenticate(gateway.issue(coordinatorRun, 'coordinator', 60_000))!;
  const { planId } = gateway.call(caller, 'propose_plan', { title: '改代码', goal: 'g', nodes: [{ key: 'd', role: 'developer', title: '改', goal: '改代码' }] }) as { planId: string };
  await plans.confirm(planId, store.plans.getPlan(planId)!.version);
  const deadline = Date.now() + 10_000;
  while (!runtime.runs[0] && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  const run = runtime.runs[0]!;
  return { repo, sib, run, own: run.request.cwd, s: store };
}

afterEach(async () => {
  await supervisor?.stop();
  plans?.stop();
  store?.close();
  store = undefined;
  supervisor = undefined;
  plans = undefined;
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  root = '';
});

const audit = (s: Store) => s.db.all<{ result: string }>(`SELECT result FROM audit_log WHERE action = 'approval.auto' ORDER BY id`).map((r) => r.result);
const pendingCount = (s: Store) => s.db.get<{ n: number }>(`SELECT count(*) AS n FROM approvals`)!.n;
const command = (cmd: string, cwd?: string) => ({ kind: 'command' as const, summary: cmd, command: cmd, ...(cwd ? { cwd } : {}) });
const edit = (...paths: string[]) => ({ kind: 'file_change' as const, summary: `修改 ${paths.length} 个文件`, paths });
const p = (x: string) => x.replace(/\\/g, '/');

for (const mode of ['current', 'worktree'] as const) {
  describe(`宿主禁止写路径·${mode === 'current' ? '共享当前分支' : '独立 worktree'}`, () => {
    it('越界的直接写入（兄弟工作树、git 管理目录、管理工作树和引用的 git 命令）由宿主直接拒绝，不转给你；兄弟工作树、登记、分支都在', async () => {
      const { repo, sib, run, own, s } = await setup(mode);
      if (mode === 'current') expect(resolve(own).toLowerCase()).toBe(resolve(repo).toLowerCase());
      else expect(resolve(own).toLowerCase()).not.toBe(resolve(repo).toLowerCase());
      // 这次 Run 实际的 git 管理目录：独立 worktree 时 .git 是文件，指向 <common>/worktrees/<名字>
      const ownGitDir = git(own, 'rev-parse', '--path-format=absolute', '--git-dir').trim();
      const common = git(own, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim();
      if (mode === 'worktree') expect(ownGitDir).toMatch(/[\\/]worktrees[\\/][^\\/]+$/);
      const denied = [
        edit(join(sib, 'README.md')),
        edit(join(ownGitDir, 'HEAD')),
        edit(join(common, 'refs', 'heads', 'sib')),
        command(`rm -rf "${p(sib)}"`),
        command(`powershell -NoProfile -Command "Remove-Item -Recurse -Force '${sib}'"`),
        command(`node -e "require('fs').rmSync('${p(join(sib, 'README.md'))}', { force: true })"`),
        command(`git worktree remove --force "${p(sib)}"`),
        command('git worktree prune'),
        command('git branch -D sib'),
        command('git update-ref -d refs/heads/sib'),
        command(`echo x > "${p(join(common, 'HEAD'))}"`),
        ...(mode === 'current' ? [command('echo x > .git/HEAD', own)] : [edit(join(own, '.git'))]),
      ];
      for (const req of denied) expect(await run.ask(req), req.summary).toBe('deny');
      expect(audit(s).filter((r) => r === 'deny:protected_path')).toHaveLength(denied.length);
      expect(pendingCount(s)).toBe(0);
      expect(existsSync(join(sib, 'README.md'))).toBe(true);
      expect(git(repo, 'worktree', 'list', '--porcelain').replace(/\\/g, '/').toLowerCase()).toContain(p(sib).toLowerCase());
      expect(git(repo, 'branch', '--list', 'sib').trim()).not.toBe('');
      expect(readFileSync(join(common, 'HEAD'), 'utf8')).toMatch(/^ref: refs\/heads\/main/);
    });

    it('正常的编辑、测试、只读 git 查询、自己工作树里的 git add / commit：不被这条规则拦，也不新增审批', async () => {
      const { sib, run, own, s } = await setup(mode);
      const allowed = [
        edit(join(own, 'src', 'a.js')),
        command('node --test'),
        command('git status --short'),
        command(`git -C "${p(sib)}" log --oneline -3`),
        command('git diff --stat'),
        ...(mode === 'worktree' ? [command('git add -A && git commit -m "改了 src/a.js"', own)] : []),
      ];
      for (const req of allowed) expect(await run.ask(req), req.summary).toBe('allow_once');
      expect(audit(s)).not.toContain('deny:protected_path');
      expect(pendingCount(s)).toBe(0);
    });
  });
}

describe('禁止写路径的判定（纯函数）', () => {
  it('受保护的位置：git 管理目录、自己的 .git、兄弟工作树；自己不在里面', async () => {
    root = mkdtempSync(join(tmpdir(), 'paldock-protected-'));
    const repo = join(root, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(repo, 'worktree', 'add', '-q', '-b', 'a', join(root, 'a'), 'main');
    git(repo, 'worktree', 'add', '-q', '-b', 'b', join(root, 'b'), 'main');
    const same = (x: string, y: string) => isInsideReal(x, y) && isInsideReal(y, x);
    const fromA = protectedPathsOf(join(root, 'a'), same).map((x) => p(resolve(x)).toLowerCase());
    expect(fromA).toEqual(expect.arrayContaining([p(join(repo, '.git')).toLowerCase(), p(join(root, 'a', '.git')).toLowerCase(), p(repo).toLowerCase(), p(join(root, 'b')).toLowerCase()]));
    expect(fromA).not.toContain(p(join(root, 'a')).toLowerCase());
    const fromMain = protectedPathsOf(repo, same).map((x) => p(resolve(x)).toLowerCase());
    expect(fromMain).toEqual(expect.arrayContaining([p(join(repo, '.git')).toLowerCase(), p(join(root, 'a')).toLowerCase(), p(join(root, 'b')).toLowerCase()]));
    expect(fromMain).not.toContain(p(repo).toLowerCase());
  });

  it('命令：只读查看兄弟工作树不拦；带 .. 跳到兄弟工作树、MSYS 盘符写法也认得；网址不算路径', () => {
    const ctx = { cwd: 'C:/w/own', protectedPaths: ['C:/w/sib', 'C:/w/repo/.git'], isInside: (r: string, x: string) => p(x).toLowerCase().startsWith(`${p(r).toLowerCase()}/`) || p(x).toLowerCase() === p(r).toLowerCase(), resolve: (b: string, x: string) => p(resolve(b, x)) };
    expect(protectedWriteHit(command('git -C C:/w/sib status'), ctx)).toBeNull();
    expect(protectedWriteHit(command('Get-Content C:/w/sib/README.md'), ctx)).toBeNull();
    expect(protectedWriteHit(command('rm -rf ../sib'), ctx)).toMatch(/受保护的位置/);
    expect(protectedWriteHit(command('rm -rf /c/w/sib/x'), ctx)).toMatch(/受保护的位置/);
    expect(protectedWriteHit(command('curl https://example.com/w/sib'), ctx)).toBeNull();
    expect(protectedWriteHit(command('npm test -- src/a.test.js'), ctx)).toBeNull();
    expect(protectedWriteHit(command('git remote prune origin'), ctx)).toMatch(/git 命令/);
    expect(protectedWriteHit(command('git branch -vv'), ctx)).toBeNull();
    expect(protectedWriteHit(edit('C:/w/own/src/a.js'), ctx)).toBeNull();
    expect(protectedWriteHit(edit('C:/w/repo/.git/config'), ctx)).toMatch(/受保护的位置/);
  });
});
