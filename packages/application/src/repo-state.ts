import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseUnmerged, type RepoOperation, type RepoState } from '@paldock/domain';
import { git } from './git.js';

/**
 * 只读地看项目目录（P5 收尾第 1 项）：有没有没合完的文件、合并 / 变基 / 拣选 / 撤销做到一半。
 * - 冲突文件读索引（`git ls-files -u -z`），不刷新索引、不跑 status；带 GIT_OPTIONAL_LOCKS=0，不拿可选的锁。
 * - 做到一半的操作看 git 目录里的标记文件，路径由 `git rev-parse --git-path` 给（worktree、子目录都对）。
 * 读不了（目录不存在、不是 git 仓库、git 起不来）为 readable: false。
 */
const READ_ENV = { GIT_OPTIONAL_LOCKS: '0' };
const TIMEOUT_MS = 10_000;

/** 每种操作在 git 目录里留的标记（有一个就算做到一半）。 */
const MARKS: ReadonlyArray<[RepoOperation, string]> = [
  ['rebase', 'rebase-merge'],
  ['rebase', 'rebase-apply'],
  ['merge', 'MERGE_HEAD'],
  ['cherry-pick', 'CHERRY_PICK_HEAD'],
  ['revert', 'REVERT_HEAD'],
];

/** `git rev-parse --git-path` 给的路径（相对项目目录或绝对，可能是正斜杠）按项目目录解开。 */
export function resolveGitPath(rootPath: string, gitPath: string, platform: 'win32' | 'posix' = process.platform === 'win32' ? 'win32' : 'posix'): string {
  return path[platform].resolve(rootPath, gitPath.trim());
}

export async function repoStateOf(rootPath: string): Promise<RepoState> {
  const read = (args: string[]) => git(rootPath, args, TIMEOUT_MS, READ_ENV);
  try {
    const marks = (await read(['rev-parse', ...MARKS.flatMap(([, mark]) => ['--git-path', mark])])).split('\n').filter(Boolean);
    const conflicts = parseUnmerged(await read(['ls-files', '-u', '-z']));
    const found = MARKS.find((_, i) => marks[i] !== undefined && existsSync(resolveGitPath(rootPath, marks[i]!)));
    return { readable: true, conflicts, inProgress: found?.[0] ?? null };
  } catch {
    return { readable: false, conflicts: [], inProgress: null };
  }
}
