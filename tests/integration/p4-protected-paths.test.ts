/**
 * P4-17 宿主禁止写路径（2026-12-01 Willem 定）。离线，模拟执行器（Claude 形态：每个文件改动和命令都来审批），真实 git 仓库。
 * 按这次 Run 实际获准写入的工作树算：同仓库其他登记过的工作树、git 管理目录（主仓库 .git、独立 worktree 的 .git 文件
 * 和它指向的 <common>/worktrees/<名字>/）不许直接写；命中的由宿主直接拒绝（approval.auto deny:protected_path），不转给你。
 * 自己工作树里的编辑、普通命令、只读 git 查询、自己工作树里的 git add / commit 照旧，不新增审批。
 * 两种工作区方式都测：共享当前分支（current，Run 就在项目目录里）和独立 worktree（worktree，Run 在 data/worktrees/<id>）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, relative, resolve, win32 } from 'node:path';
import { CoordinatorService, IntegrationService, McpGateway, PlanService, protectedPathsOf, RunSupervisor, TaskGraphScheduler, TaskService } from '@paldock/application';
import type { MainSessionRecord, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeApprovalRequest, RuntimeEvent } from '@paldock/contracts';
import { protectedWriteHit } from '@paldock/domain';
import { fileSystemScope, toApprovalRequest } from '@paldock/runtime-codex';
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
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'paldock-protected-')));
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
  const { planId } = await gateway.call(caller, 'propose_plan', { title: '改代码', goal: 'g', nodes: [{ key: 'd', role: 'developer', title: '改', goal: '改代码' }] }) as { planId: string };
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

    it('路径写法：同一个文件相对 / 绝对结果一致；大小写不同、\\\\?\\ 前缀、.. 穿越、工作树里指向兄弟工作树的 junction 都认得；Codex 权限扩展里结构化的写范围也判断', async () => {
      const { sib, run, own, s } = await setup(mode);
      const common = git(own, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim();
      // 自己工作树里的普通文件：相对路径（Codex 原样传过来的写法）和绝对路径都放行
      for (const req of [edit('src/notes.md'), edit(join(own, 'src', 'notes.md')), edit(`.\\src\\notes.md`)]) expect(await run.ask(req), req.paths.join()).toBe('allow_once');
      // 兄弟工作树：各种写法都拒
      symlinkSync(sib, join(own, 'jlink'), 'junction');
      const sibFile = join(sib, 'README.md');
      const deniedPaths = [
        sibFile.toUpperCase(),
        sibFile.replace(/\\/g, '/').toLowerCase(),
        `\\\\?\\${sibFile}`,
        relative(own, sibFile),
        'jlink/README.md',
        // Codex 文件改动的 grantRoot（整个目录）覆盖了仓库和兄弟工作树
        root,
      ];
      for (const path of deniedPaths) expect(await run.ask(edit(path)), path).toBe('deny');
      // Codex 的权限扩展（item/permissions/requestApproval）：批准后会把请求的写权限授予这一轮，宿主按结构化的写范围判断
      const codex = (permissions: unknown) => {
        const { nativeRequestId: _, ...req } = toApprovalRequest('item/permissions/requestApproval', { cwd: own, reason: null, permissions }, 'x', new Map())!;
        return req;
      };
      const perms = [
        codex({ network: null, fileSystem: { read: null, write: [sib] } }),
        // 申请的目录覆盖了受保护目录：仓库和兄弟工作树的共同上级、整个盘、临时目录（这里的测试仓库都建在系统临时目录下，按实际位置判断）
        codex({ network: null, fileSystem: { read: null, write: [root] } }),
        codex({ network: null, fileSystem: { read: null, write: [parse(root).root] } }),
        codex({ network: null, fileSystem: { read: null, write: null, entries: [{ path: { type: 'special', value: { kind: 'tmpdir' } }, access: 'write' }] } }),
        codex({ network: null, fileSystem: { read: null, write: null, entries: [{ path: { type: 'path', path: join(common, 'refs') }, access: 'write' }] } }),
        codex({ network: null, fileSystem: { read: null, write: null, entries: [{ path: { type: 'glob_pattern', pattern: '**/*' }, access: 'write' }] } }),
      ];
      for (const req of perms) {
        expect(req.fileSystem, req.detail).toBeDefined();
        expect(await run.ask(req), req.detail).toBe('deny');
      }
      expect(audit(s).filter((r) => r === 'deny:protected_path')).toHaveLength(deniedPaths.length + perms.length);
      expect(audit(s).filter((r) => r.startsWith('allow:write_in_worktree'))).toHaveLength(3);
      expect(pendingCount(s)).toBe(0);
    });

    it('P4-08 F1 / F2：盘点含自己（数据目录下的任务工作树）和兄弟工作树、带 --no-optional-locks 的只读 git 都放行不问你；读 .git/config 转给你标敏感，不被直接拒', async () => {
      const { sib, run, own, s } = await setup(mode);
      const common = git(own, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim();
      const q = (x: string) => p(x);
      // Willem 报告里的原命令（盘点：PowerShell 循环；P4-08 隔离复现时就是这条被判成读敏感路径）
      const inventory = `$base='${q(join(own, '..'))}'; foreach ($p in "${q(own)}","${q(sib)}") { "=== $p"; "--- status"; git -C $p status --short; "--- log"; git -C $p log -1 --oneline }`;
      // R8 的原命令
      const revParse = `git --no-optional-locks -C ${sib} rev-parse --path-format=absolute --git-common-dir`;
      for (const cmd of [inventory, revParse]) expect(await run.ask(command(cmd)), cmd).toBe('allow_once');
      expect(audit(s)).not.toContain('deny:protected_path');
      expect(pendingCount(s)).toBe(0);
      // 读 .git/config（还带遮盖凭据的管道）：转给你、标敏感，不是宿主直接拒
      const readConfig = `git config --file ${q(join(common, 'config'))} --get-regexp '^remote\\.' | ForEach-Object { $_ -replace '(://)[^/@\\s]*@', '$1***@' }`;
      void run.ask(command(readConfig));
      const deadline = Date.now() + 5_000;
      let row: { sensitive: number; status: string; routed_to: string | null } | undefined;
      while (!row && Date.now() < deadline) {
        row = s.db.get(`SELECT sensitive, status, routed_to FROM approvals ORDER BY requested_at DESC LIMIT 1`);
        if (!row) await new Promise((r) => setTimeout(r, 50));
      }
      expect(row).toMatchObject({ sensitive: 1, status: 'pending' });
      expect(row!.routed_to === null || row!.routed_to === 'user').toBe(true);
      expect(audit(s)).not.toContain('deny:protected_path');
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
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'paldock-protected-')));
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
    const ctx = { cwd: 'C:/w/own', protectedPaths: ['C:/w/sib', 'C:/w/repo/.git'], isInside: (r: string, x: string) => p(x).toLowerCase().startsWith(`${p(r).toLowerCase()}/`) || p(x).toLowerCase() === p(r).toLowerCase(), resolve: (b: string, x: string) => p(win32.resolve(b, x)) };
    expect(protectedWriteHit(command('git -C C:/w/sib status'), ctx)).toBeNull();
    expect(protectedWriteHit(command('Get-Content C:/w/sib/README.md'), ctx)).toBeNull();
    expect(protectedWriteHit(command('rm -rf ../sib'), ctx)).toMatch(/受保护的位置/);
    expect(protectedWriteHit(command('rm -rf /c/w/sib/x'), ctx)).toMatch(/受保护的位置/);
    expect(protectedWriteHit(command('curl https://example.com/w/sib'), ctx)).toBeNull();
    expect(protectedWriteHit(command('npm test -- src/a.test.js'), ctx)).toBeNull();
    expect(protectedWriteHit(command('git remote prune origin'), ctx)).toMatch(/git 命令/);
    // P4-08 F3：原因里写受保护目录的路径，不是 [object Object]
    const reason = protectedWriteHit(command('rm -rf ../sib'), ctx)!;
    expect(reason).toBe('命令要动受保护的位置 C:/w/sib（在 C:/w/sib 里）');
    expect(reason).not.toContain('[object Object]');
    // P4-08 F2：全局参数剥离后按子命令判断；git config 的只读形态算只读，写形态照样拦
    expect(protectedWriteHit(command('git --no-optional-locks -C C:/w/sib rev-parse --git-common-dir'), ctx)).toBeNull();
    // 2026-12-04 监督线程定：--git-dir / --work-tree 不再算只读（项目外的路径不算进碰到的路径），提到 .git 就按受保护位置拦
    expect(protectedWriteHit(command('git --git-dir=C:/w/repo/.git --work-tree C:/w/sib status --short'), ctx)).toContain('C:/w/repo/.git');
    expect(protectedWriteHit(command('git config --file C:/w/repo/.git/config --get-regexp ^remote'), ctx)).toBeNull();
    expect(protectedWriteHit(command('git -C C:/w/sib config --list'), ctx)).toBeNull();
    expect(protectedWriteHit(command('git config --file C:/w/repo/.git/config user.name x'), ctx)).toMatch(/受保护的位置/);
    expect(protectedWriteHit(command('git config --file C:/w/repo/.git/config --unset remote.origin.url'), ctx)).toMatch(/受保护的位置/);
    expect(protectedWriteHit(command('git branch -vv'), ctx)).toBeNull();
    expect(protectedWriteHit(edit('C:/w/own/src/a.js'), ctx)).toBeNull();
    expect(protectedWriteHit(edit('C:/w/repo/.git/config'), ctx)).toMatch(/受保护的位置/);
    // 文件改动的相对路径按 cwd 解析：src/notes.md 是自己工作树里的，不是 .git 里的（2026-12-01 复核反例）
    expect(protectedWriteHit(edit('src/notes.md'), ctx)).toBeNull();
    expect(protectedWriteHit(edit('../sib/a.txt'), ctx)).toMatch(/受保护的位置/);
    // 权限扩展：只联网、或只写自己工作树，不在这里拦（照原策略）；写兄弟工作树、说不清范围的写，拦
    const perm = (write: string[], unresolvedWrite: string[] = []) => ({ kind: 'permissions' as const, fileSystem: { write, unresolvedWrite } });
    expect(protectedWriteHit({ kind: 'permissions' }, ctx)).toBeNull();
    expect(protectedWriteHit(perm(['C:/w/own/src']), ctx)).toBeNull();
    expect(protectedWriteHit(perm(['C:/w/sib']), ctx)).toMatch(/写受保护位置的权限/);
    expect(protectedWriteHit(perm([], ['通配 **/*']), ctx)).toMatch(/说不清范围的写权限/);
  });

  it('Codex 权限扩展的映射：旧的 read / write 列表和新的 entries 都保留成结构化范围；临时目录、项目根换成实际位置，整个根目录说不清', () => {
    const entries = [
      { path: { type: 'path', path: 'C:/e' }, access: 'write' },
      { path: { type: 'special', value: { kind: 'tmpdir' } }, access: 'write' },
      { path: { type: 'special', value: { kind: 'project_roots', subpath: 'src' } }, access: 'write' },
      { path: { type: 'special', value: { kind: 'minimal' } }, access: 'read' },
      { path: { type: 'special', value: { kind: 'root' } }, access: 'write' },
      { path: { type: 'path', path: 'C:/d' }, access: 'deny' },
    ];
    expect(fileSystemScope({ read: ['C:/r'], write: ['C:/w'], entries }, { cwd: 'C:/own', tmpdir: 'C:/real-tmp' })).toEqual({
      read: ['C:/r'],
      write: ['C:/w', 'C:/e', 'C:/real-tmp', join('C:/own', 'src')],
      unresolvedWrite: ['特殊位置 root'],
    });
    expect(fileSystemScope(null)).toBeUndefined();
  });

  it('范围重叠：申请的目录覆盖了受保护目录（上级目录）也拒；只覆盖自己工作树里的目录不拦', () => {
    const ctx = { cwd: 'C:/w/own', protectedPaths: ['C:/w/sib', 'C:/w/repo/.git'], isInside: (r: string, x: string) => p(x).toLowerCase().startsWith(`${p(r).toLowerCase()}/`) || p(x).toLowerCase() === p(r).toLowerCase(), resolve: (b: string, x: string) => p(win32.resolve(b, x)) };
    const perm = (write: string[]) => ({ kind: 'permissions' as const, fileSystem: { write, unresolvedWrite: [] } });
    expect(protectedWriteHit(perm(['C:/w']), ctx)).toMatch(/覆盖了 C:\/w\/(sib|repo\/\.git)/);
    expect(protectedWriteHit(perm(['C:/w/repo']), ctx)).toMatch(/覆盖了 C:\/w\/repo\/\.git/);
    expect(protectedWriteHit(perm(['C:/w/own/src', 'C:/w/own']), ctx)).toBeNull();
    // 文件改动的 grantRoot 是目录：覆盖了受保护目录也拒
    expect(protectedWriteHit(edit('C:/w'), ctx)).toMatch(/覆盖了/);
    // 共享当前分支时项目根就是自己工作树，里面有 .git：申请写项目根也覆盖了 git 管理目录
    const shared = { ...ctx, cwd: 'C:/w/repo' };
    const projectRoots = fileSystemScope({ entries: [{ path: { type: 'special', value: { kind: 'project_roots' } }, access: 'write' }] }, { cwd: 'C:/w/repo' })!;
    expect(protectedWriteHit({ kind: 'permissions', fileSystem: projectRoots }, shared)).toMatch(/覆盖了 C:\/w\/repo\/\.git/);
  });
});
