import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { repoStateOf, resolveGitPath } from './repo-state.js';

describe('git 给的路径按项目目录解开（P5 收尾第 1 项）', () => {
  it('Windows 盘符、中文、空格、正反斜杠、worktree 的绝对路径', () => {
    expect(resolveGitPath('D:\\项目 甲', '.git/rebase-merge', 'win32')).toBe('D:\\项目 甲\\.git\\rebase-merge');
    expect(resolveGitPath('D:\\项目 甲\\子 目录', '../.git/MERGE_HEAD', 'win32')).toBe('D:\\项目 甲\\.git\\MERGE_HEAD');
    expect(resolveGitPath('D:\\项目 甲', 'D:/项目 甲/.git/worktrees/x/rebase-apply', 'win32')).toBe('D:\\项目 甲\\.git\\worktrees\\x\\rebase-apply');
    expect(resolveGitPath('/srv/项目 甲', '.git/MERGE_HEAD', 'posix')).toBe('/srv/项目 甲/.git/MERGE_HEAD');
    expect(resolveGitPath('/srv/项目 甲', '/srv/项目 甲/.git/worktrees/x/MERGE_HEAD\n', 'posix')).toBe('/srv/项目 甲/.git/worktrees/x/MERGE_HEAD');
  });
});

describe('只读地看本地仓库：冲突文件、做到一半的操作（真 git，目录名带中文和空格）', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  const run = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' }).toString();
  const runMaybe = (cwd: string, ...args: string[]) => {
    try {
      run(cwd, ...args);
    } catch {
      // 合并冲突时 git 以非 0 退出，这里要的就是那个状态
    }
  };

  /** 两条分支改同一行：main 上合 other 会冲突。 */
  function repo(): string {
    const base = mkdtempSync(join(tmpdir(), 'pd-repo-'));
    dirs.push(base);
    const root = join(base, '商城 后台');
    mkdirSync(join(root, '文档'), { recursive: true });
    run(root, 'init', '-q', '-b', 'main');
    for (const f of ['a.ts', '文档/说明 甲.md', 'c.ts', 'd.ts']) writeFileSync(join(root, f), 'one\n');
    writeFileSync(join(root, 'free.ts'), 'free\n');
    run(root, 'add', '-A');
    run(root, 'commit', '-q', '-m', 'base');
    run(root, 'checkout', '-q', '-b', 'other');
    for (const f of ['a.ts', '文档/说明 甲.md', 'c.ts', 'd.ts']) writeFileSync(join(root, f), 'other\n');
    run(root, 'commit', '-q', '-am', 'other');
    run(root, 'checkout', '-q', 'main');
    for (const f of ['a.ts', '文档/说明 甲.md', 'c.ts', 'd.ts']) writeFileSync(join(root, f), 'main\n');
    run(root, 'commit', '-q', '-am', 'main');
    return root;
  }

  const snapshot = (root: string) => ({ index: readFileSync(join(root, '.git', 'index')).toString('base64'), mtime: statSync(join(root, '.git', 'index')).mtimeMs, head: run(root, 'rev-parse', 'HEAD') });

  it('干净的仓库：没有冲突、没有做到一半的操作', async () => {
    expect(await repoStateOf(repo())).toEqual({ readable: true, conflicts: [], inProgress: null });
  });

  it('合并冲突：四个文件（含中文和空格的路径），合并做到一半；看的过程不动索引、不留锁', async () => {
    const root = repo();
    runMaybe(root, 'merge', 'other');
    const before = snapshot(root);
    const state = await repoStateOf(root);
    expect(state).toEqual({ readable: true, conflicts: ['a.ts', 'c.ts', 'd.ts', '文档/说明 甲.md'], inProgress: 'merge' });
    expect(snapshot(root)).toEqual(before);
    expect(existsSync(join(root, '.git', 'index.lock'))).toBe(false);
  });

  it('解决以后（加进索引并提交）回到干净', async () => {
    const root = repo();
    runMaybe(root, 'merge', 'other');
    run(root, 'add', '-A');
    run(root, 'commit', '-q', '--no-edit');
    expect(await repoStateOf(root)).toEqual({ readable: true, conflicts: [], inProgress: null });
  });

  it('合并做到一半但没有冲突文件（--no-commit）；变基、拣选停在冲突上', async () => {
    const root = repo();
    run(root, 'checkout', '-q', '-b', 'side', 'main~1');
    writeFileSync(join(root, 'free.ts'), 'side\n');
    run(root, 'commit', '-q', '-am', 'side');
    run(root, 'checkout', '-q', 'main');
    run(root, 'merge', '--no-commit', '--no-ff', 'side');
    expect(await repoStateOf(root)).toEqual({ readable: true, conflicts: [], inProgress: 'merge' });
    run(root, 'merge', '--abort');
    runMaybe(root, 'cherry-pick', 'other');
    expect(await repoStateOf(root)).toMatchObject({ inProgress: 'cherry-pick' });
    run(root, 'cherry-pick', '--abort');
    runMaybe(root, 'rebase', 'other');
    expect(await repoStateOf(root)).toMatchObject({ inProgress: 'rebase' });
    expect((await repoStateOf(root)).conflicts.length).toBeGreaterThan(0);
  });

  it('子目录、worktree 里也认得', async () => {
    const root = repo();
    const tree = join(root, '..', '副本 一');
    run(root, 'worktree', 'add', '-q', tree, 'other');
    runMaybe(tree, 'merge', 'main');
    expect(await repoStateOf(tree)).toMatchObject({ inProgress: 'merge', conflicts: ['a.ts', 'c.ts', 'd.ts', '文档/说明 甲.md'] });
    expect(await repoStateOf(join(tree, '文档'))).toMatchObject({ inProgress: 'merge' });
    expect(await repoStateOf(root)).toEqual({ readable: true, conflicts: [], inProgress: null });
  });

  it('读不了：目录不存在、不是 git 仓库', async () => {
    const base = mkdtempSync(join(tmpdir(), 'pd-repo-'));
    dirs.push(base);
    expect(await repoStateOf(join(base, '没有 这个'))).toEqual({ readable: false, conflicts: [], inProgress: null });
    expect(await repoStateOf(base)).toEqual({ readable: false, conflicts: [], inProgress: null });
  });
});
