import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasConfusableChars, joinHunks, readOnlyCheck, shellWords, splitDiff } from '@paldock/domain';
import { copyWithLinks, filesOnDisk, isInsideReal, nodeModulesDirs, removeWithLinks, type LinkCopyStats } from '@paldock/platform';
import type { GitOpRecord } from '@paldock/contracts';
import { branchAndHead, forgetWorktree, git, IDENTITY, registeredWorktrees, samePath, snapshotTree, treeChangedFiles, withWorktreeLock } from './git.js';
import { SENSITIVE_GIT } from './sensitive-path.js';
import { errorText } from './util.js';

/**
 * 审阅副本（第二段原型，review_copy 组，评估开关后面；设计 isolation/review-in-copy-design-2026-12-16.md，监督线程 2026-12-16 定）：
 * 计划节点的审阅那一轮不在开发助手的目录或项目目录里跑，而在数据目录 copies/<审阅 Run 编号> 下的一次性副本里跑，跑完整个删掉。
 * 副本是同一仓库的 detached worktree（共用 .git，所以副本里的 git 写由宿主一律拒绝）；依赖目录认链接地复制进来。
 */

/** 审阅副本改动的审计 action：run-supervisor 记，review-gate 按它判、团队动态按它显示。 */
export const REVIEW_COPY_CHANGED = 'review_copy.changed';
/** 审阅前后，副本外面（被审那一步自己的目录、项目目录）变了的审计 action。只能事后发现，拦不住。 */
export const REVIEW_COPY_ESCAPED = 'review_copy.escaped';
/** 审阅在副本里时拒绝改文件工具的那句话（监督线程 2026-12-16 定）。 */
export const REVIEW_COPY_EDIT_DENIED = 'PalDock 拒绝了这次改文件：审阅不能用改文件的工具。要临时文件就用命令在副本里建。';

/** 副本里这条规则拒绝时给执行器的话（监督复审 dd796b8 B6）。 */
export const REVIEW_COPY_GIT_DENIED = 'PalDock 拒绝了这条命令：副本里的 git 只能查看（status、diff、log、show、ls-files、rev-parse、branch 列表）。命令里带 git 这个词的其他写法也会被拒，换个写法。';

/**
 * 程序名是 git 的写法（监督复审 dd796b8 B1）：git、带后缀的 git.exe / git.cmd / git.bat、git-lfs、git-receive-pack 这类 git-<名字>，还有 gitk；
 * 前面紧挨着字母数字、. - 的不算（.gitignore、.github、simple-git、digit），后面紧跟字母数字的也不算（github）。
 */
const GIT_TEXT = /(?<![\w.-])gitk?(?!\w)/i;
/** 去掉续行、转义符和引号以后的样子（B3：PowerShell 反引号、cmd 的 ^、bash 的 \ 和续行、拆开的引号拼起来的 git）。 */
const joined = (text: string): string => text.replace(/[\\`^][ \t]*\r?\n/g, '');
/** 去掉引号、转义、弯引号和看不见的格式字符再看（g‘i’t、gi\u200bt 都算带 git）。 */
const unescaped = (text: string): string => joined(text).replace(/[`^"'\\\u2018-\u201f\p{Cf}]/gu, '');
const mentionsGit = (text: string): boolean => GIT_TEXT.test(text) || GIT_TEXT.test(unescaped(text));
/** 变量赋值那一段（B2）：bash 的 NAME=、export NAME=，PowerShell 的 $name =，cmd 的 set NAME=。带 git 的一律拒。 */
const ASSIGNMENT = /^\s*(?:export\s+|set\s+(?:\/a\s+)?|\$)?[A-Za-z_][\w:]*\s*=/i;
/** 只扔掉错误输出的尾巴（B5）：2>&1、2>/dev/null、2>nul、2>$null，后面是这一段的结尾。去掉再判，别的重定向照旧拒。 */
const QUIET_TAIL = /\s+2>(?:&1|\/dev\/null|nul|\$null)(?=[ \t]*(?:$|[;&|\r\n]))/gim;
/** 只看版本（B5）：整段恰好是 git --version 或 git version。 */
const GIT_VERSION = /^\s*git\s+(?:--version|version)\s*$/i;

/** 按不在引号里的 ; & | 和各种换行（含单独的回车、换页、行分隔符，B4）切成几段（只用来找出带 git 的那几段，判断本身仍用只读判定）。 */
function segments(command: string): string[] {
  const out: string[] = [];
  let quote: string | null = null;
  let current = '';
  for (const c of command) {
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (/[;&|\n\r\f\v\u2028\u2029]/.test(c)) {
      out.push(current);
      current = '';
      continue;
    }
    current += c;
  }
  out.push(current);
  return out.filter((s) => s.trim() !== '');
}

/** 带 git 的一段能不能放：只看版本的；或者不是赋值、只读判定认作只读、不碰 git 配置和远端地址的。 */
const readonlyGit = (segment: string): boolean =>
  GIT_VERSION.test(segment) || (!ASSIGNMENT.test(segment) && readOnlyCheck(segment).kind === 'readonly' && !SENSITIVE_GIT.test(segment));

/**
 * 副本里的 git 只放只读的（白名单，监督复审 a5ce68c 第 1、2 条，dd796b8 B1–B5）：副本和项目共用 .git，
 * branch、remote add、notes、replace、lfs install 这类会改到共用的仓库、副本删了也还在。
 * 带 git 的每一段（去掉转义和引号再找一次）都要只读判定认作只读，且不碰 git 配置和远端地址（git config 读的也拒，不问你）；
 * 带 git 的赋值段直接拒；命令里有说不准的写法（通配符、反引号、$'…' 等）又带 git 的也拒。fetch 不是只读，在这里拒。
 * 返回 true = 拒绝（deny:copy_git）。认不出的写法（git 拆成两半拼起来、别的程序在里面调 git）见 findings 的已知限制。
 */
export function copyGitDenied(command: string): boolean {
  // 续行先接上（不然 g\⏎it 切段时被拆成两半）
  const text = joined(command).replace(QUIET_TAIL, '');
  if (!mentionsGit(text)) return false;
  // 读不准的（shell 规则说不准，或有 PowerShell 当真用的弯引号、长横线、看不见的字符）：带 git 的一律拒（监督线程 2026-12-18 复审 34f5ebc）
  if (shellWords(text).uncertain || hasConfusableChars(command)) return true;
  return segments(text).some((segment) => mentionsGit(segment) && !readonlyGit(segment));
}

/** 数据目录下放副本的目录。启动时整个清掉（没有审阅在跑）。 */
export const copiesDir = (dataRoot: string): string => join(dataRoot, 'copies');

/** 副本里放什么：独立 worktree 方式是被审的提交；当前工作区方式是那次工作 Run 开工和交付时的两份快照。 */
export type ReviewCopySource = { commit: string } | { head: string; startTree: string; endTree: string };

export interface ReviewCopy {
  path: string;
  repo: string;
  /** 交付时的树：结束时拿副本的快照和它比，看审阅改了什么。 */
  deliveredTree: string;
  /** 复制进来的依赖目录（相对路径）和复制统计；一个都没有时 stats 为 null。 */
  deps: { dirs: string[]; stats: LinkCopyStats | null };
}

/** 审阅在副本里改了什么：已跟踪的文件改了或删了（第一类），新建的文件（第二类）。都是相对副本根目录、`/` 分隔。 */
export interface CopyChanges {
  tracked: string[];
  added: string[];
}

/**
 * 建副本：独立 worktree 方式在被审的提交上建 detached worktree；当前工作区方式把开工时的工作区做成一个基线提交
 * （commit-tree，不动任何分支，没有引用，以后 gc 会清掉），在它上面建 worktree，再把工作区换成交付时的树
 * （read-tree -u --reset 再 reset：带上改动、删除和未跟踪文件，不带被忽略的文件）。
 * 然后把 depsFrom 里被 git 忽略的 node_modules（各层）认链接地复制进来。中途出错删掉已经建了的部分再抛出。
 */
export async function createReviewCopy(input: { repo: string; dataRoot: string; runId: string; source: ReviewCopySource; depsFrom: string | null }): Promise<ReviewCopy> {
  const { repo, source } = input;
  const path = join(copiesDir(input.dataRoot), input.runId);
  mkdirSync(copiesDir(input.dataRoot), { recursive: true });
  if (existsSync(path)) await removeReviewCopy(repo, path);
  try {
    let deliveredTree: string;
    if ('commit' in source) {
      await withWorktreeLock(repo, () => git(repo, ['worktree', 'add', '--detach', path, source.commit]));
      deliveredTree = (await git(repo, ['rev-parse', `${source.commit}^{tree}`])).trim();
    } else {
      const base = (await git(repo, [...IDENTITY, 'commit-tree', source.startTree, '-p', source.head, '-m', 'paldock: review copy base'])).trim();
      await withWorktreeLock(repo, () => git(repo, ['worktree', 'add', '--detach', path, base]));
      await git(path, ['read-tree', '-u', '--reset', source.endTree]);
      await git(path, ['reset', '-q']);
      deliveredTree = source.endTree;
    }
    const dirs = input.depsFrom ? await ignoredDependencyDirs(input.depsFrom, path) : [];
    const stats = dirs.length > 0 ? await copyWithLinks(input.depsFrom!, path, dirs) : null;
    return { path, repo, deliveredTree, deps: { dirs, stats } };
  } catch (error) {
    await removeReviewCopy(repo, path).catch(() => {});
    throw error;
  }
}

/**
 * 要复制的依赖目录：来源里各层的 node_modules，只要被 git 忽略的（没被忽略的本来就随快照进了副本，
 * 再复制一份会被结束时的快照当成新文件整份写进对象库），副本里已经有同名目录的不复制。
 */
async function ignoredDependencyDirs(from: string, copy: string): Promise<string[]> {
  const out: string[] = [];
  for (const dir of await nodeModulesDirs(from)) {
    if (existsSync(join(copy, dir))) continue;
    const ignored = await git(from, ['check-ignore', '-q', '--', dir]).then(
      () => true,
      () => false,
    );
    if (ignored) out.push(dir);
  }
  return out;
}

/** 审阅结束时副本里改了什么：拿副本现在的快照（不含被忽略的文件）和交付时的树比。 */
export async function copyChanges(copy: ReviewCopy, scratchDir: string): Promise<CopyChanges> {
  const end = await snapshotTree(copy.path, scratchDir);
  const fields = (await git(copy.path, ['diff', '--name-status', '--no-renames', '-z', copy.deliveredTree, end])).split('\0').filter((f) => f !== '');
  const changes: CopyChanges = { tracked: [], added: [] };
  for (let i = 0; i + 1 < fields.length; i += 2) (fields[i] === 'A' ? changes.added : changes.tracked).push(fields[i + 1]!);
  return changes;
}

/** 审阅开始时拍下的一处目录。own：被审那一步自己的工作树，没有别人会写；project：项目目录，别的步骤、你自己也可能在写。 */
export interface OutsideBaseline {
  place: 'own' | 'project';
  dir: string;
  branch: string | null;
  head: string;
  tree: string;
  /** 被 git 忽略的文件：相对路径 → 大小和修改时间。太多时为 null，不比。 */
  ignored: Map<string, string> | null;
}

/** 忽略的文件最多比这么多个。 */
const IGNORED_MAX = 100_000;

/** 拍副本外面的两处目录。current 方式没有自己的工作树，只拍项目目录。被 git 忽略的文件只记大小和修改时间，另外比。 */
export async function watchOutside(repo: string, own: string | null, scratchDir: string): Promise<OutsideBaseline[]> {
  const out: OutsideBaseline[] = [];
  for (const [place, dir] of [['own', own], ['project', repo]] as const) if (dir) out.push({ place, dir, ...(await branchAndHead(dir)), tree: await snapshotTree(dir, scratchDir), ignored: await ignoredFiles(dir) });
  return out;
}

/** 被 git 忽略的文件；链接（指到别处的依赖目录之类）不跟进去，也不算。 */
async function ignoredFiles(dir: string): Promise<Map<string, string> | null> {
  const listed = (await git(dir, ['ls-files', '-o', '-i', '--exclude-standard', '--directory', '-z'])).split('\0').filter(Boolean);
  return filesOnDisk(dir, listed, IGNORED_MAX);
}

/** 忽略的文件审阅前后变了哪些；太多、没比为 null。单独记，不影响闸门：测试缓存、日志常会变。 */
export async function ignoredChanges(before: OutsideBaseline): Promise<string[] | null> {
  const now = before.ignored && (await ignoredFiles(before.dir));
  if (!before.ignored || !now) return null;
  return [...new Set([...before.ignored.keys(), ...now.keys()])].filter((p) => before.ignored!.get(p) !== now.get(p)).sort();
}

/**
 * 审阅期间这处目录里变了什么，减掉 PalDock 自己按卡片做的（ops：期间做完的提交 / 合并 / 撤回）。
 * 合并换进来的文件只减内容和新 HEAD 一致的，合并以后又被改过的照样列；HEAD 或分支变了、又没有卡片说得清的，列成「HEAD」。
 * 撤回的文件只减内容恰好等于「审阅前的样子去掉真撤了的那几块」的；revertedPatch 给出一张卡片真撤了什么，找不到的不减。
 */
export async function outsideChanges(before: OutsideBaseline, ops: readonly GitOpRecord[], scratchDir: string, revertedPatch: (opId: string) => string | null = () => null): Promise<string[]> {
  const { dir } = before;
  const now = await branchAndHead(dir);
  const tree = await snapshotTree(dir, scratchDir);
  const changed = new Set(await treeChangedFiles(dir, before.tree, tree));
  const moved = now.head !== before.head || now.branch !== before.branch;
  const explained = now.branch === before.branch && ops.some((op) => op.kind === 'commit' || op.kind === 'merge');
  if (moved && explained && changed.size > 0) {
    const unlikeHead = new Set(await treeChangedFiles(dir, now.head, tree));
    for (const path of await treeChangedFiles(dir, before.head, now.head)) if (!unlikeHead.has(path)) changed.delete(path);
  }
  const patches = ops.filter((op) => op.kind === 'revert').flatMap((op) => revertedPatch(op.id) ?? []);
  if (patches.length > 0 && changed.size > 0) for (const path of await onlyReverted(before, patches, tree, scratchDir)) changed.delete(path);
  return [...(moved && !explained ? ['HEAD'] : []), ...changed].sort();
}

/** 撤回过的文件里，现在的内容恰好是「审阅前的样子依次去掉这几张卡片撤的块」的那些。在临时索引里算，不动工作区和暂存区。 */
async function onlyReverted(before: OutsideBaseline, patches: readonly string[], tree: string, scratchDir: string): Promise<string[]> {
  const { dir } = before;
  const id = randomUUID();
  const env = { GIT_INDEX_FILE: join(scratchDir, `index-revert-${id}`) };
  const file = join(scratchDir, `revert-${id}.patch`);
  const paths = new Set<string>();
  try {
    await git(dir, ['read-tree', before.tree], 60_000, env);
    for (const patch of patches) {
      // 一块一块、从后往前撤（前面的行号不变）；打不上的是审阅期间才有的改动，跳过，下面按内容比
      for (const hunk of splitDiff(patch).reverse()) {
        paths.add(hunk.path);
        writeFileSync(file, joinHunks([hunk]));
        await git(dir, ['apply', '-R', '--cached', '--whitespace=nowarn', file], 60_000, env).catch(() => {});
      }
    }
    const expected = (await git(dir, ['write-tree'], 60_000, env)).trim();
    const unlike = new Set(await treeChangedFiles(dir, expected, tree));
    return [...paths].filter((p) => !unlike.has(p));
  } finally {
    for (const f of [env.GIT_INDEX_FILE, file]) rmSync(f, { force: true });
  }
}

/** 删副本：先删链接本身再删其余（不用 git worktree remove --force，不对含链接的目录直接递归删），再注销它自己的登记（注销不掉抛出）。 */
export async function removeReviewCopy(repo: string, path: string): Promise<void> {
  await removeWithLinks(path);
  await forgetWorktree(repo, path);
}

/**
 * 启动时清掉上次留下的副本（启动时没有审阅在跑）；返回清掉的路径和没清掉的（带原因）。
 * 登记按 repos 里各仓库自己记的找：是谁的副本就只在那个仓库注销那一条；目录早没了、上次没注销掉的也在这里再试。
 * keep 是上次没退干净的执行器还占着的目录，在里面的副本留着，等它退了、下次启动再清。
 * 一项删不掉不影响别的项（监督复审 a5ce68c 第 3 条：copies 下的文件、链接、删不掉的目录都不能让整个清理停下）。
 */
export async function cleanCopies(dataRoot: string, repos: Iterable<string>, keep: readonly string[] = []): Promise<{ removed: string[]; failed: { path: string; error: string }[] }> {
  const dir = copiesDir(dataRoot);
  const removed: string[] = [];
  const failed: { path: string; error: string }[] = [];
  if (!existsSync(dir)) return { removed, failed };
  const owned: { repo: string; path: string }[] = [];
  // 读不出登记的（项目目录不在、不是 git 仓库）这次不管，下次启动再看
  for (const repo of new Set(repos)) for (const path of await registeredWorktrees(repo).catch(() => [])) if (isInsideReal(dir, path)) owned.push({ repo, path });
  const names = readdirSync(dir).map((name) => join(dir, name));
  for (const path of [...names, ...owned.map((o) => o.path).filter((p) => !names.some((n) => samePath(n, p)))]) {
    if (keep.some((k) => isInsideReal(path, k))) continue;
    const owner = owned.find((o) => samePath(o.path, path));
    try {
      await removeWithLinks(path);
      if (owner) await forgetWorktree(owner.repo, path);
      removed.push(path);
    } catch (error) {
      failed.push({ path, error: errorText(error) });
    }
  }
  return { removed, failed };
}
