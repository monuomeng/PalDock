import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addWorktree, forgetWorktree, gitReason, registeredWorktrees, removeWorktree, withWorktreeLock } from './git.js';

describe('git 报错和并发建工作树', () => {
  let root: string | undefined;
  afterEach(() => root && rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  it('报错取真正的原因：优先 fatal: / error: 那行，没有时取最后一行', () => {
    expect(gitReason("Preparing worktree (new branch 'paldock/x-d1')\nfatal: could not create directory of '.git/worktrees/x-d1': File exists\n")).toBe(
      "fatal: could not create directory of '.git/worktrees/x-d1': File exists",
    );
    expect(gitReason('hint: one\r\nerror: pathspec did not match\r\n')).toBe('error: pathspec did not match');
    expect(gitReason('first\nlast line\n\n')).toBe('last line');
    expect(gitReason('')).toBe('');
    // 钩子拒绝推送：error 那行看不出原因，远端说的话一并带上
    // 没有 error 行时照旧取最后一行，不重复带远端的话
    expect(gitReason('remote: Repository not found.\n')).toBe('remote: Repository not found.');
    expect(gitReason("remote: 这个远端不收推送        \nerror: failed to push some refs to '../r.git'\n")).toBe("error: failed to push some refs to '../r.git'（远端说：这个远端不收推送）");
  });

  it('同一个仓库同时建、删很多工作树：一个一个来，全部成功', async () => {
    root = mkdtempSync(join(tmpdir(), 'pd-wt-race-'));
    const repo = join(root, 'repo');
    execFileSync('git', ['init', '-q', repo]);
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    execFileSync('git', ['-C', repo, 'add', '-A']);
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
    for (let round = 0; round < 3; round++) {
      const paths = Array.from({ length: 6 }, (_, i) => join(root!, `wt-${round}-${i}`));
      await Promise.all(paths.map((path, i) => addWorktree(repo, path, `b-${round}-${i}`, 'HEAD')));
      // 已有分支的那条路径要先看登记，和同时在建的不能互相踩
      await Promise.all([...paths.slice(0, 3).map((path) => removeWorktree(repo, path)), addWorktree(repo, paths[0]!, `b-${round}-0`, 'HEAD')]);
    }
    expect((await registeredWorktrees(repo)).length).toBeGreaterThanOrEqual(1 + 3 * 3);
  });

  it('同一个仓库的不同写法排同一条队：前一个没做完，后一个不开始', async () => {
    root = mkdtempSync(join(tmpdir(), 'pd-wt-key-'));
    const order: string[] = [];
    let release!: () => void;
    const first = withWorktreeLock(root, () => new Promise<void>((r) => (release = () => (order.push('first'), r()))));
    const second = withWorktreeLock(`${root}/sub/..`, async () => void order.push('second'));
    const viaRelative = withWorktreeLock(relative(process.cwd(), root), async () => void order.push('relative'));
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual([]);
    release();
    await Promise.all([first, second, viaRelative]);
    expect(order).toEqual(['first', 'second', 'relative']);
  });

  /** 监督核对 2026-12-27：以前跑仓库级 prune，用户放在移动硬盘上、当时没插着的工作树会一起丢掉登记。 */
  describe('只动 PalDock 自己那一条登记', () => {
    let repo: string;
    const g = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const branches = () => g('worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('branch ')).map((l) => l.slice('branch refs/heads/'.length));
    const own = () => join(root!, 'wt-own');
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'pd-wt-own-'));
      repo = join(root, 'repo');
      execFileSync('git', ['init', '-q', '-b', 'main', repo]);
      g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
      g('worktree', 'add', '-q', '-b', 'mine', join(root, 'usb', 'mine'));
      renameSync(join(root, 'usb'), join(root, 'usb-offline'));
    });
    /** 硬盘插回来还能用。 */
    const mineWorks = () => {
      expect(branches()).toContain('mine');
      renameSync(join(root!, 'usb-offline'), join(root!, 'usb'));
      expect(execFileSync('git', ['-C', join(root!, 'usb', 'mine'), 'branch', '--show-current'], { encoding: 'utf8' }).trim()).toBe('mine');
    };

    it('分支已经在、工作树还没建：建起来，返回起点', async () => {
      g('branch', 'paldock/x');
      expect(await addWorktree(repo, own(), 'paldock/x', 'HEAD')).toBe(g('rev-parse', 'HEAD').trim());
      expect(branches()).toEqual(['main', 'mine', 'paldock/x']);
      mineWorks();
    });

    it('自己的目录没了、登记还在：在原位置重建；期间换过分支的也一样', async () => {
      await addWorktree(repo, own(), 'paldock/x', 'HEAD');
      rmSync(own(), { recursive: true });
      await addWorktree(repo, own(), 'paldock/x', 'HEAD');
      expect(existsSync(join(own(), '.git'))).toBe(true);
      execFileSync('git', ['-C', own(), 'switch', '-q', '-c', 'other']);
      rmSync(own(), { recursive: true });
      await addWorktree(repo, own(), 'paldock/x', 'HEAD');
      expect(branches()).toEqual(['main', 'mine', 'paldock/x']);
      mineWorks();
    });

    it('分支登记在别处而那里现在不在（数据目录搬过家）：照样能建，那一条登记不动', async () => {
      await addWorktree(repo, join(root!, 'old-data', 'wt'), 'paldock/x', 'HEAD');
      rmSync(join(root!, 'old-data'), { recursive: true });
      await addWorktree(repo, own(), 'paldock/x', 'HEAD');
      expect(existsSync(join(own(), '.git'))).toBe(true);
      expect(branches().sort()).toEqual(['main', 'mine', 'paldock/x', 'paldock/x']);
      mineWorks();
    });

    it('名字只是前面一样的分支有工作树，不当成这个分支的', async () => {
      await addWorktree(repo, join(root!, 'wt-x-a'), 'paldock/x-a', 'HEAD');
      g('branch', 'paldock/x');
      await addWorktree(repo, own(), 'paldock/x', 'HEAD');
      expect(existsSync(join(own(), '.git'))).toBe(true);
    });

    it('删临时工作树：没登记过的、目录先没了的都能收拾干净，不碰别的', async () => {
      await removeWorktree(repo, join(root!, 'never'));
      await addWorktree(repo, own(), 'paldock/x', 'HEAD');
      rmSync(own(), { recursive: true });
      await removeWorktree(repo, own());
      expect(branches()).toEqual(['main', 'mine']);
      mineWorks();
    });

    it('自己那一条注销不掉（被锁住）：抛出原因、登记留着，由调用方记日志', async () => {
      await addWorktree(repo, own(), 'paldock/x', 'HEAD');
      g('worktree', 'lock', own());
      await expect(removeWorktree(repo, own())).rejects.toThrow(/locked/);
      expect(existsSync(own())).toBe(false);
      expect(branches()).toEqual(['main', 'mine', 'paldock/x']);
      mineWorks();
    });

    it('forgetWorktree：目录还在的不动它；没登记过的什么都不做；目录没了的只注销这一条', async () => {
      await addWorktree(repo, own(), 'paldock/x', 'HEAD');
      await expect(forgetWorktree(repo, own())).rejects.toThrow('目录还在');
      expect(existsSync(own())).toBe(true);
      await forgetWorktree(repo, join(root!, 'never'));
      rmSync(own(), { recursive: true });
      await forgetWorktree(repo, own());
      expect(branches()).toEqual(['main', 'mine']);
      mineWorks();
    });
  });
});
