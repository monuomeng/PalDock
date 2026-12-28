import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { childEnv, realOrNearest } from '@paldock/platform';

/** 改动统计不截断长路径（默认 80 列会把路径缩成 .../x），柱状图限 20 列；下游按文件名列出上游改了什么（P4-20）。 */
const STAT = '--stat=1000,800,20';

/**
 * PalDock 对 git 的全部调用都经这里：参数数组、不经 shell；统一带 `-c core.longpaths=true`
 * （Windows 上删除含超长路径的 worktree 否则会失败并残留文件，P0-04 实测），不修改用户的全局配置。
 */
export function git(cwd: string, args: readonly string[], timeoutMs = 60_000, env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.longpaths=true', '-C', cwd, ...args],
      { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: childEnv({ GIT_TERMINAL_PROMPT: '0', ...env }) },
      (error, stdout, stderr) => (error ? reject(new GitError(args[0] ?? 'git', stderr.trim() || error.message)) : resolve(stdout)),
    );
  });
}

export class GitError extends Error {
  constructor(
    readonly command: string,
    readonly stderr: string,
  ) {
    super(`git ${command} 失败：${gitReason(stderr)}`);
    this.name = 'GitError';
  }
}

/**
 * git 报错里真正的原因：优先取 fatal: / error: 开头的那行（git worktree add 的第一行是「Preparing worktree」这种提示），
 * 没有时取最后一行非空的。远端说了话（remote: 开头，例如钩子拒绝推送的理由）一并带上：只有 error 那行看不出为什么（AU-06）。
 */
export function gitReason(stderr: string): string {
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const main = lines.find((l) => /^(?:fatal|error):/.test(l));
  if (!main) return lines.at(-1) ?? '';
  const remote = lines.flatMap((l) => (/^remote:/.test(l) ? [l.replace(/^remote:\s*/, '')] : [])).filter(Boolean);
  return remote.length > 0 ? `${main}（远端说：${remote.join(' ').slice(0, 300)}）` : main;
}

/**
 * 同一个仓库里改工作树登记的 git 命令（worktree add / remove）一个一个来：并行的节点同时开工时，
 * 并发的 worktree add 偶发失败（macOS CI，2026-12-02）。只串行建和删，建好之后各节点照样并行干活。
 */
const worktreeQueues = new Map<string, Promise<unknown>>();
export function withWorktreeLock<T>(repo: string, job: () => Promise<T>): Promise<T> {
  // 同一仓库的不同写法（相对 / 绝对、大小写、符号链接）排成一条队：和清理盘点认路径的办法一致
  const key = realOrNearest(resolve(repo)).toLowerCase();
  const run = (worktreeQueues.get(key) ?? Promise.resolve()).then(job, job);
  const tail = run.catch(() => {});
  worktreeQueues.set(key, tail);
  void tail.then(() => worktreeQueues.get(key) === tail && worktreeQueues.delete(key));
  return run;
}

/** 引用当前指向的提交；不存在时抛 GitError。 */
async function resolveCommit(repo: string, ref: string): Promise<string> {
  return (await git(repo, ['rev-parse', '--verify', `${ref}^{commit}`])).trim();
}

export const headCommit = (repo: string) => resolveCommit(repo, 'HEAD');
export const branchCommit = (repo: string, branch: string) => resolveCommit(repo, `refs/heads/${branch}`);

/**
 * 在 base 提交上新建分支并检出到 worktreePath，返回分支实际的起点。可重入：上次已建好分支
 * （例如建完 worktree 后、记录入库前进程退出）时复用该分支，起点取它与 base 的分叉点。
 */
export function addWorktree(repo: string, worktreePath: string, branch: string, base: string): Promise<string> {
  return withWorktreeLock(repo, () => addWorktreeNow(repo, worktreePath, branch, base));
}

async function addWorktreeNow(repo: string, worktreePath: string, branch: string, base: string): Promise<string> {
  const exists = await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).then(() => true, () => false);
  if (!exists) {
    await git(repo, ['worktree', 'add', '-b', branch, worktreePath, base]);
    return base;
  }
  // 目录没了、登记还在的：--force 只让 git 放过这一条（原位置的换成新的，别处的留着），不跑仓库级 prune：
  // 用户自己放在移动硬盘上、现在没插着的工作树，登记一丢就用不了了
  const own = (await worktreeEntries(repo)).filter((e) => e.branch === branch || samePath(e.path, worktreePath));
  if (!own.some((e) => e.branch === branch && existsSync(e.path))) {
    await git(repo, ['worktree', 'add', ...(own.some((e) => !existsSync(e.path)) ? ['--force'] : []), worktreePath, branch]);
  }
  return (await git(repo, ['merge-base', base, branch])).trim();
}

/** 暂存 worktree 内全部改动（含新文件），返回相对 base 的改动统计；没有改动时为空串。 */
export async function stageAndDiffStat(worktree: string, base: string): Promise<string> {
  await git(worktree, ['add', '-A']);
  return (await git(worktree, ['diff', '--cached', STAT, base])).trimEnd();
}

/**
 * 把收集证据时暂存的改动提交到 worktree 的分支；没有改动时返回 false。
 * 不再 `add -A`：验收的是证据里那份改动，检查命令之后生成的文件（构建产物、覆盖率）不应混进提交。
 */
export async function commitStaged(worktree: string, message: string): Promise<boolean> {
  const staged = await git(worktree, ['diff', '--cached', '--name-only']);
  if (staged.trim() === '') return false;
  await git(worktree, [...IDENTITY, 'commit', '--no-verify', '-m', message]);
  return true;
}

/** base 到 commit 之间改动的文件（相对仓库根，`/` 分隔），用于核对交付范围。 */
export async function changedFiles(worktree: string, base: string, commit: string): Promise<string[]> {
  const out = await git(worktree, ['diff', '--name-only', '-z', base, commit]);
  return out.split('\0').filter((f) => f !== '');
}

/** 用户没配提交人时 PalDock 的署名。 */
export const IDENTITY = ['-c', 'user.name=PalDock', '-c', 'user.email=paldock@localhost'];

/** 未解决冲突的文件。 */
async function unmergedFiles(worktree: string): Promise<string[]> {
  return (await git(worktree, ['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter((f) => f !== '');
}

/** 在 worktree 里把 source 合进当前 HEAD（总是生成合并提交）；冲突时中止合并、恢复原状，返回冲突文件。 */
export async function mergeInto(worktree: string, source: string, message: string): Promise<{ ok: true } | { ok: false; files: string[] }> {
  try {
    await git(worktree, [...IDENTITY, 'merge', '--no-ff', '--no-edit', '-m', message, source]);
    return { ok: true };
  } catch (error) {
    const files = await unmergedFiles(worktree);
    await git(worktree, ['merge', '--abort']).catch(() => {});
    if (files.length === 0) throw error;
    return { ok: false, files };
  }
}

/** 把 commit 合进 worktree 但不提交：冲突文件留着冲突标记交给助手处理，返回冲突文件（没有冲突时为空）。 */
export async function mergeNoCommit(worktree: string, commit: string): Promise<string[]> {
  try {
    await git(worktree, [...IDENTITY, 'merge', '--no-commit', '--no-ff', commit]);
    return [];
  } catch (error) {
    const files = await unmergedFiles(worktree);
    if (files.length === 0) throw error;
    return files;
  }
}

/**
 * 删掉临时 worktree。Windows 上刚结束的进程（检查命令、杀毒扫描）可能还占着文件，`worktree remove` 偶尔失败：
 * 重试几次，仍不行就直接删目录，再注销它那一条登记；注销不掉的抛出，登记留着。
 */
export function removeWorktree(repo: string, path: string): Promise<void> {
  return withWorktreeLock(repo, () => removeWorktreeNow(repo, path));
}

async function removeWorktreeNow(repo: string, path: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await git(repo, ['worktree', 'remove', '--force', path]);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  await forgetWorktreeNow(repo, path);
}

/**
 * 目录已经没了的工作树，只注销它自己这一条登记；没登记过的什么都不做。不跑仓库级 `git worktree prune`：
 * 那会把用户暂时不在的工作树（移动硬盘、没连上的网络盘）的登记一起清掉。注销不掉（例如被锁住）抛 GitError，登记留着，调用方记日志。
 */
export function forgetWorktree(repo: string, path: string): Promise<void> {
  return withWorktreeLock(repo, () => forgetWorktreeNow(repo, path));
}

async function forgetWorktreeNow(repo: string, path: string): Promise<void> {
  if (existsSync(path)) throw new Error(`目录还在，不注销它的登记：${path}`);
  // 不带 --force：目录没了用不着；万一这时又出现了，里面有改动 git 会拒绝
  if ((await worktreeEntries(repo)).some((e) => samePath(e.path, path))) await git(repo, ['worktree', 'remove', path]);
}

export const samePath = (a: string, b: string) => realOrNearest(a).toLowerCase() === realOrNearest(b).toLowerCase();

/** 本仓库登记着的工作树（含主工作树）：路径和检出的分支（分离 HEAD 的没有）。只读。 */
async function worktreeEntries(repo: string): Promise<{ path: string; branch?: string }[]> {
  return (await git(repo, ['worktree', 'list', '--porcelain'])).split(/\n\n/).flatMap((entry) => {
    const lines = entry.split('\n').map((line) => line.trim());
    const field = (name: string) => lines.find((line) => line.startsWith(name))?.slice(name.length);
    const path = field('worktree ');
    const branch = field('branch refs/heads/');
    return path ? [{ path, ...(branch ? { branch } : {}) }] : [];
  });
}

/** 本仓库已登记的工作树的路径（含主工作树）。只读。 */
export async function registeredWorktrees(repo: string): Promise<string[]> {
  return (await worktreeEntries(repo)).map((e) => e.path);
}

/**
 * 工作区里有改动的文件（已跟踪的改动和未跟踪的新文件，相对仓库根，`/` 分隔）。只读：不暂存、不提交，
 * 用于「直接在项目目录里改」（改的是用户自己的工作区，不能动他的暂存区）。
 */
export async function dirtyFiles(repo: string): Promise<string[]> {
  const out = await git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const files: string[] = [];
  const entries = out.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    files.push(entry.slice(3));
    // 重命名 / 复制后面跟着原路径，跳过
    if (entry[0] === 'R' || entry[0] === 'C') i++;
  }
  return files;
}

/** 已跟踪文件相对 HEAD 的改动统计（不含未跟踪文件，它们单独列出）。只读。 */
export async function workingDiffStat(repo: string): Promise<string> {
  return (await git(repo, ['diff', STAT, 'HEAD'])).trimEnd();
}

/**
 * 工作区快照（默认在当前仓库协作，2026-11-26 已定）：把项目目录里的所有文件（含未跟踪的，尊重 .gitignore）写成一个 git tree。
 * 用一份临时索引（从当前索引复制过来，复用它的文件状态缓存）：只写对象库，不动用户的暂存区、工作区和分支。
 */
export async function snapshotTree(repo: string, scratchDir: string): Promise<string> {
  const gitDir = resolve(repo, (await git(repo, ['rev-parse', '--git-dir'])).trim());
  mkdirSync(scratchDir, { recursive: true });
  const index = join(scratchDir, `index-${randomUUID()}`);
  try {
    if (existsSync(join(gitDir, 'index'))) copyFileSync(join(gitDir, 'index'), index);
    const env = { GIT_INDEX_FILE: index };
    await git(repo, ['add', '-A'], 120_000, env);
    return (await git(repo, ['write-tree'], 60_000, env)).trim();
  } finally {
    rmSync(index, { force: true });
  }
}

/** 当前分支名（分离 HEAD 时为 null）和 HEAD 提交。 */
export async function branchAndHead(repo: string): Promise<{ branch: string | null; head: string }> {
  const branch = (await git(repo, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '')).trim() || null;
  return { branch, head: await headCommit(repo) };
}

/** 两个 tree 之间改动的文件（相对仓库根，`/` 分隔）。 */
/** 两个快照之间的改动统计（共享工作区的交付 diff：只算这一轮做的，不含开工前就有的未提交改动）。 */
export async function treeDiffStat(repo: string, from: string, to: string): Promise<string> {
  return (await git(repo, ['diff', STAT, from, to])).trimEnd();
}

export async function treeChangedFiles(repo: string, from: string, to: string): Promise<string[]> {
  return (await git(repo, ['diff', '--name-only', '-z', from, to])).split('\0').filter((f) => f !== '');
}

/** 撤回卡片真正撤了的内容留在哪（git-ops 在动手之前存，7 天）。 */
export const revertedPatchFile = (dataRoot: string, opId: string): string => join(dataRoot, 'reverted', `${opId}.patch`);

/** 带标准输入的 git 调用（update-index --index-info 之类）。 */
export function gitInput(cwd: string, args: readonly string[], input: string, env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      'git',
      ['-c', 'core.longpaths=true', '-C', cwd, ...args],
      { encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, env: childEnv({ GIT_TERMINAL_PROMPT: '0', ...env }) },
      (error, stdout, stderr) => (error ? reject(new GitError(args[0] ?? 'git', stderr.trim() || error.message)) : resolvePromise(stdout)),
    );
    child.stdin?.end(input);
  });
}

/** 仓库的 git 目录（项目本身是 worktree 时 `.git` 是指向 gitdir 的文件）。同步读，用于分支监视。 */
export function gitDirOf(repo: string): string {
  const dotGit = join(repo, '.git');
  try {
    const text = readFileSync(dotGit, 'utf8');
    const match = /^gitdir:\s*(.+)$/m.exec(text);
    if (match) return resolve(repo, match[1]!.trim());
  } catch {
    // .git 是目录
  }
  return dotGit;
}

/**
 * 这次 Run 不许直接写的位置（P4-17 宿主禁止写路径，2026-12-01 Willem 定），同步读文件、不起 git 进程：
 * - git 管理目录：主仓库的 .git（独立 worktree 的 .git 文件指向 <common>/worktrees/<名字>，再按 commondir 找到主管理目录，整个都算）；
 * - 自己工作树根下的 .git（独立 worktree 时是个文件）；
 * - 同仓库其他登记过的工作树（主工作树和 <common>/worktrees/*\/gitdir 记的目录），自己这个除外。
 * same(a, b) 判断两个目录是不是同一个（平台相关，由调用方注入）。
 */
export function protectedPathsOf(worktree: string, same: (a: string, b: string) => boolean): string[] {
  const gitDir = gitDirOf(worktree);
  let common = gitDir;
  try {
    const rel = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
    if (rel) common = resolve(gitDir, rel);
  } catch {
    // 主工作树：.git 就是管理目录
  }
  const out = [common, join(worktree, '.git')];
  const others: string[] = [];
  if (basename(common).toLowerCase() === '.git') others.push(dirname(common));
  let names: string[] = [];
  try {
    names = readdirSync(join(common, 'worktrees'));
  } catch {
    // 没有别的工作树
  }
  for (const name of names) {
    try {
      const pointer = readFileSync(join(common, 'worktrees', name, 'gitdir'), 'utf8').trim();
      if (pointer) others.push(dirname(resolve(common, 'worktrees', name, pointer)));
    } catch {
      // 登记坏了：跳过
    }
  }
  for (const other of others) if (!same(other, worktree)) out.push(other);
  return out;
}

/** HEAD 的内容（`ref: refs/heads/x` 或分离时的提交），同步读；读不到时为空串。 */
export function readHeadRef(gitDir: string): string {
  try {
    return readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * 暂存区（真实索引）的 tree：先把索引复制一份再 write-tree，不动你的索引文件（0.3.7，暂存区保护）。
 * 有未解决的合并冲突时 write-tree 会失败：照实抛出，调用方不能把它当成「暂存区没变」。
 */
export async function indexTree(repo: string, scratchDir: string): Promise<string> {
  const gitDir = resolve(repo, (await git(repo, ['rev-parse', '--git-dir'])).trim());
  mkdirSync(scratchDir, { recursive: true });
  const index = join(scratchDir, `index-copy-${randomUUID()}`);
  try {
    if (existsSync(join(gitDir, 'index'))) copyFileSync(join(gitDir, 'index'), index);
    return (await git(repo, ['write-tree'], 60_000, { GIT_INDEX_FILE: index })).trim();
  } catch (error) {
    const detail = error instanceof GitError ? error.stderr.split('\n')[0] : String(error);
    throw new Error(`读不出暂存区（git write-tree 失败：${detail}），可能有未解决的合并冲突`);
  } finally {
    rmSync(index, { force: true });
  }
}
