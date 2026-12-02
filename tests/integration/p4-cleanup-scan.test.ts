/**
 * P4-17 工作树清理·第一步：只读盘点和四类判定（2026-11-30 Willem 批准）。离线，临时仓库。
 * 验收 A：只问「哪些能清」时零审批、零改动——盘点前后 git worktree list、branch -avv、各工作树 status --ignored、
 * stash list、所有文件（含 .git 目录里的索引）的修改时间和哈希完全一致。
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { classify, scanWorktrees } from '@paldock/application';
import type { CleanupItem } from '@paldock/contracts';
import { afterEach, describe, expect, it } from 'vitest';

let root: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' });
const commit = (cwd: string, message: string) => git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
const write = (path: string, text: string) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};

/**
 * 主工作树 main，加六个工作树：
 * - old-clean：分支已合进 main；old-ignored：只有被忽略的 node_modules；old-dirty：改了 README，同样的内容 main 里有；
 * - old-unique：未跟踪的 src/only-here.js，别处没有；old-commits：分支有一个独有提交；old-active：还没结束的任务在用。
 */
function setup(): { repo: string; dir: (name: string) => string } {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'paldock-p4-cleanup-')));
  const repo = join(root, 'snake');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  write(join(repo, 'README.md'), '# snake\n');
  write(join(repo, '.gitignore'), 'node_modules/\n');
  write(join(repo, 'src', 'game.js'), 'export const speed = 1;\n');
  git(repo, 'add', '-A');
  commit(repo, 'init');
  const dir = (name: string) => join(root, name);
  for (const name of ['old-clean', 'old-ignored', 'old-dirty', 'old-unique', 'old-commits', 'old-active']) git(repo, 'worktree', 'add', '-q', '-b', name, dir(name), 'main');
  // old-clean：在分支上提交一次，再合进 main（提交在 main 里能找到）
  write(join(dir('old-clean'), 'src', 'menu.js'), 'export const menu = [];\n');
  git(dir('old-clean'), 'add', '-A');
  commit(dir('old-clean'), 'menu');
  git(repo, 'merge', '-q', '--ff-only', 'old-clean');
  // old-ignored：只有被忽略的依赖目录
  write(join(dir('old-ignored'), 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');
  // old-dirty：README 改成 main 里已有的内容（main 后来也这么改了）
  write(join(repo, 'README.md'), '# snake\n\n已更新\n');
  git(repo, 'add', '-A');
  commit(repo, 'readme');
  write(join(dir('old-dirty'), 'README.md'), '# snake\n\n已更新\n');
  // old-unique：一份别处都没有的源码
  write(join(dir('old-unique'), 'src', 'only-here.js'), 'export const secretSauce = 42;\n');
  // old-commits：分支上一个独有提交
  write(join(dir('old-commits'), 'src', 'ai.js'), 'export const ai = "snake";\n');
  git(dir('old-commits'), 'add', '-A');
  commit(dir('old-commits'), 'ai');
  return { repo, dir };
}

afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

/** 盘点前后要完全一致的东西：git 的各种列表，以及根目录下所有文件（含 .git）的修改时间和内容哈希。 */
function snapshot(repo: string, dirs: string[]): string {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, name.name);
      if (name.isDirectory()) walk(p);
      else files.push(`${relative(root, p)} ${statSync(p).mtimeMs} ${createHash('sha1').update(readFileSync(p)).digest('hex')}`);
    }
  };
  walk(root);
  return [
    git(repo, 'worktree', 'list', '--porcelain'),
    git(repo, 'branch', '-avv'),
    git(repo, 'stash', 'list'),
    ...dirs.map((d) => git(d, '--no-optional-locks', 'status', '--porcelain=v1', '--ignored', '--untracked-files=all')),
    files.sort().join('\n'),
  ].join('\n----\n');
}

const byName = (items: CleanupItem[], name: string) => items.find((i) => i.path.replace(/\\/g, '/').endsWith(`/${name}`))!;

describe('P4-17 工作树清理·只读盘点和四类判定', () => {
  it('四类判定：每一项写明依据；唯一一份的未提交源码单独标出；还没结束的任务在用的、主工作树都要保留', async () => {
    const { repo, dir } = setup();
    const scan = await scanWorktrees(repo, new Map([[dir('old-active'), '还没结束的任务「贪吃蛇打包」正在用']]));
    expect(scan.items).toHaveLength(7);
    const main = scan.items[0]!;
    expect(main).toMatchObject({ category: 'keep', reasons: ['主工作树（项目目录本身）'] });

    expect(byName(scan.items, 'old-clean')).toMatchObject({ category: 'clean', uniqueCommits: 0, files: [], ignoredOnly: false });
    expect(byName(scan.items, 'old-clean').reasons.join('\n')).toMatch(/没有未提交的改动.*\n.*分支 old-clean 的提交在别的分支或远端都能找到/);

    const ignored = byName(scan.items, 'old-ignored');
    expect(ignored).toMatchObject({ category: 'clean', ignoredOnly: true });
    expect(ignored.reasons.join('\n')).toContain('可以重建的被忽略文件');

    const dirty = byName(scan.items, 'old-dirty');
    expect(dirty.category).toBe('dirty');
    // 同样的内容在主工作树（先找工作树）和 main 分支里都有，不是唯一一份
    expect(dirty.files).toEqual([{ path: 'README.md', state: 'modified', size: expect.any(Number), unique: false, foundIn: expect.stringMatching(/^工作树 .*snake$/), digest: expect.stringMatching(/^[0-9a-f]{64}$/) }]);

    const unique = byName(scan.items, 'old-unique');
    expect(unique.category).toBe('dirty');
    expect(unique.files).toEqual([{ path: 'src/only-here.js', state: 'untracked', size: 31, unique: true, foundIn: null, digest: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(unique.reasons[0]).toBe('有 1 个未提交的文件在别处找不到（唯一一份）：src/only-here.js');

    const commits = byName(scan.items, 'old-commits');
    expect(commits).toMatchObject({ category: 'commits', uniqueCommits: 1 });
    expect(commits.reasons[0]).toContain('只能删工作树、留分支');

    expect(byName(scan.items, 'old-active')).toMatchObject({ category: 'keep', reasons: ['还没结束的任务「贪吃蛇打包」正在用'] });
    // 指纹各不相同、稳定：再扫一次一样
    const again = await scanWorktrees(repo, new Map([[dir('old-active'), '还没结束的任务「贪吃蛇打包」正在用']]));
    expect(again.items.map((i) => i.fingerprint)).toEqual(scan.items.map((i) => i.fingerprint));
  });

  it('在用工作树记下的路径和 git 报的写法不同（中间经过 junction / 符号链接）：照样认出来、保留', async () => {
    const { repo, dir } = setup();
    const alias = join(root, 'alias');
    symlinkSync(root, alias, 'junction');
    try {
      const aliased = join(alias, 'old-active');
      expect(aliased).not.toBe(dir('old-active'));
      const scan = await scanWorktrees(repo, new Map([[aliased, '还没结束的任务「贪吃蛇打包」正在用']]));
      expect(byName(scan.items, 'old-active')).toMatchObject({ category: 'keep', reasons: ['还没结束的任务「贪吃蛇打包」正在用'] });
      expect(byName(scan.items, 'old-clean').category).toBe('clean');
    } finally {
      // 先拆链接，免得清理临时目录时顺着它走
      unlinkSync(alias);
    }
  });

  it('验收 A：只问「哪些能清」零改动——盘点前后 worktree list、branch -avv、stash、各工作树状态和所有文件（含 .git）的修改时间与哈希完全一致', async () => {
    const { repo, dir } = setup();
    // 加一个 stash，确认盘点也不碰它
    write(join(dir('old-commits'), 'src', 'ai.js'), 'export const ai = "draft";\n');
    git(dir('old-commits'), 'stash', 'push', '-q', '-m', 'draft');
    const dirs = [repo, ...['old-clean', 'old-ignored', 'old-dirty', 'old-unique', 'old-commits', 'old-active'].map(dir)];
    // 先让 git 把索引的状态缓存刷新一遍，之后的读取不会再有合理的理由去写它
    for (const d of dirs) git(d, 'status', '--porcelain');
    await new Promise((r) => setTimeout(r, 50));
    const before = snapshot(repo, dirs);
    const scan = await scanWorktrees(repo);
    expect(scan.items.length).toBe(7);
    expect(byName(scan.items, 'old-commits')).toMatchObject({ category: 'dirty', stashes: 1 });
    expect(snapshot(repo, dirs)).toBe(before);
  });

  it('分类规则（纯函数）：保留优先；未提交改动或 stash 先于独有提交；目录不在了只需注销这一条登记', () => {
    const base = { keepReason: null, files: [], stashes: 0, uniqueCommits: 0, ignored: 0, missing: false, branch: 'b' };
    expect(classify({ ...base, keepReason: '你标了保留', stashes: 2 }).category).toBe('keep');
    expect(classify({ ...base, stashes: 1, uniqueCommits: 3 })).toEqual({ category: 'dirty', reasons: ['分支 b 有 1 个 stash', '另外分支上有 3 个别处没有的提交'] });
    expect(classify({ ...base, missing: true }).reasons[0]).toBe('目录已经不在了，git 里还登记着：只需注销这一条登记');
    expect(classify({ ...base, branch: null }).reasons.at(-1)).toContain('分离的 HEAD');
  });
});
