import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { addWorktree, gitReason, registeredWorktrees, removeWorktree, withWorktreeLock } from './git.js';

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
      // 已有分支的那条路径会 prune，和同时在建的不能互相踩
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
});
