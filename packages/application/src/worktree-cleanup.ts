import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  CLEANUP_CHOICES,
  CodedError,
  type CleanupAction,
  type CleanupCategory,
  type CleanupFile,
  type CleanupItem,
  type CleanupRecord,
  type CleanupResult,
  type CleanupScan,
  type PersistentEvent,
  type StorePort,
} from '@paldock/contracts';
import { taskMachine } from '@paldock/domain';
import { isInsideReal, realOrNearest } from '@paldock/platform';
import { git, gitInput, withWorktreeLock } from './git.js';
import type { OldRuns } from './old-runs.js';
import { copiesDir } from './review-copy.js';
import { errorText } from './util.js';

/**
 * 工作树清理的只读盘点（P4-17，计划 docs/phases/p4-desktop-pet/p4-17-cleanup-plan.md）。
 * 全程只用只读的 git 命令，并且都带 --no-optional-locks（git status 默认会顺手刷新索引文件，这里连它也不写）：
 * 只问「哪些能清」时零审批、零改动（Willem 2026-11-30 的验收 A）。
 */

/** 看状态时不跑仓库自己配的监视程序（core.fsmonitor）：看一眼不该执行仓库里指定的命令。 */
const NO_MONITOR = ['-c', 'core.fsmonitor=false'] as const;
const READ_ONLY = ['--no-optional-locks', ...NO_MONITOR] as const;
/** 只读：不刷新索引、不拿可选的锁。 */
export const readGit = (cwd: string, args: readonly string[]) => git(cwd, [...READ_ONLY, ...args]);
/** 用 git 删一个工作目录、注销登记；有没提交的改动它自己会拒绝。它删之前也会看一遍状态。 */
export const dropWorktree = (repo: string, path: string) => git(repo, [...NO_MONITOR, 'worktree', 'remove', path], 300_000);

interface WorktreeEntry {
  path: string;
  head: string | null;
  branch: string | null;
  locked: boolean;
  prunable: boolean;
}

/** `git worktree list --porcelain`：空行分隔的块，第一块是主工作树。 */
export function parseWorktreeList(out: string): WorktreeEntry[] {
  return out
    .split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/).filter(Boolean))
    .filter((lines) => lines[0]?.startsWith('worktree '))
    .map((lines) => {
      const value = (key: string) => lines.find((l) => l === key || l.startsWith(`${key} `))?.slice(key.length + 1) ?? null;
      const branch = value('branch');
      return {
        path: value('worktree')!,
        head: value('HEAD'),
        branch: branch ? branch.replace(/^refs\/heads\//, '') : null,
        locked: lines.some((l) => l === 'locked' || l.startsWith('locked ')),
        prunable: lines.some((l) => l === 'prunable' || l.startsWith('prunable ')),
      };
    });
}

/** `git status --porcelain=v1 -z --untracked-files=all --ignored`：拆成已跟踪改动、未跟踪、被忽略。 */
export function parseStatus(out: string): { changed: { path: string; state: CleanupFile['state'] }[]; ignored: string[]; staged: string[] } {
  const changed: { path: string; state: CleanupFile['state'] }[] = [];
  const ignored: string[] = [];
  // 暂存区和 HEAD 不一样的（第一列不是空格）：本版备份不能恢复暂存区，这类工作树一律保留
  const staged: string[] = [];
  const entries = out.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    if (code === '!!') ignored.push(path);
    else if (code === '??') changed.push({ path, state: 'untracked' });
    else changed.push({ path, state: code.includes('D') ? 'deleted' : 'modified' });
    if (code !== '!!' && code !== '??' && code[0] !== ' ') staged.push(path);
    // 重命名 / 复制后面跟着原路径（第二列是 R / C 也一样：intent-to-add 加删除会被识别成工作区里的重命名）
    if ('RC'.includes(code[0]!) || 'RC'.includes(code[1]!)) i++;
  }
  return { changed, ignored, staged };
}

/** 一个 stash 属于哪个分支：消息形如「WIP on 分支: …」或「On 分支: …」。 */
export function stashBranches(out: string): string[] {
  return out
    .split(/\r?\n/)
    .map((line) => line.match(/^[^:]+:\s+(?:WIP on|On) ([^:]+):/)?.[1] ?? null)
    .filter((b): b is string => b !== null);
}

/**
 * 分类（纯函数，依据都写进 reasons）：保留 > 含未提交改动 > 有独有提交 > 可直接删。
 * keepReason 不为空就是「最终成果须保留」。
 */
export function classify(input: {
  keepReason: string | null;
  files: CleanupFile[];
  stashes: number;
  uniqueCommits: number;
  ignored: number;
  missing: boolean;
  branch: string | null;
}): { category: CleanupCategory; reasons: string[] } {
  const reasons: string[] = [];
  if (input.keepReason) return { category: 'keep', reasons: [input.keepReason] };
  if (input.missing && !input.branch && input.uniqueCommits > 0) {
    return { category: 'keep', reasons: [`目录已经不在了，但分离的 HEAD 上有 ${input.uniqueCommits} 个提交只靠这条登记引用，注销会让它们被 git 回收：保留登记`] };
  }
  if (input.missing) return { category: 'clean', reasons: ['目录已经不在了，git 里还登记着：只需注销这一条登记'] };
  const unique = input.files.filter((f) => f.unique);
  if (input.files.length > 0 || input.stashes > 0) {
    if (unique.length > 0) reasons.push(`有 ${unique.length} 个未提交的文件在别处找不到（唯一一份）：${unique.slice(0, 5).map((f) => f.path).join('、')}${unique.length > 5 ? ' 等' : ''}`);
    const copies = input.files.filter((f) => !f.unique);
    if (copies.length > 0) reasons.push(`有 ${copies.length} 个未提交的文件，同样的内容在别处有：${copies.slice(0, 3).map((f) => `${f.path}（${f.foundIn}）`).join('、')}${copies.length > 3 ? ' 等' : ''}`);
    if (input.stashes > 0) reasons.push(`分支 ${input.branch} 有 ${input.stashes} 个 stash`);
    if (input.uniqueCommits > 0) reasons.push(`另外分支上有 ${input.uniqueCommits} 个别处没有的提交`);
    return { category: 'dirty', reasons };
  }
  if (input.uniqueCommits > 0) {
    return {
      category: 'commits',
      reasons: [
        input.branch
          ? `分支 ${input.branch} 上有 ${input.uniqueCommits} 个提交在别的分支和远端都找不到：只能删工作目录、留分支`
          : `分离的 HEAD 上有 ${input.uniqueCommits} 个提交在别的分支和远端都找不到，也没有分支指向它们：默认保留；选「只删工作目录」会先建恢复分支 paldock/rescue/…并核实指向这个提交，再删工作目录`,
      ],
    };
  }
  reasons.push('没有未提交的改动，也没有 stash');
  if (input.ignored > 0) reasons.push(`只有 ${input.ignored} 个可以重建的被忽略文件（依赖目录、构建产物、缓存），删工作目录时一并删掉`);
  reasons.push(input.branch ? `分支 ${input.branch} 的提交在别的分支或远端都能找到` : '分离的 HEAD 的提交在别的分支或远端都能找到');
  return { category: 'clean', reasons };
}

// ---- 被忽略的文件（2026-11-30 Willem 定）：只有明确可以重建的产物才跟着工作树一起删 ----

/** 展开被忽略的目录时最多看这么多个文件；超过就按「无法判断」保留整个工作树。 */
export const IGNORED_EXPAND_LIMIT = 200_000;
/** 卡片上最多列出这么多个要保护的被忽略文件，其余只给总数。 */
export const IGNORED_SHOW_LIMIT = 20;

/** 明确可以重建的产物目录（依赖、构建输出、缓存）。.venv、vendor 这类可能装了本地东西的不算，按「无法判断」保留。 */
const REBUILDABLE_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'target', '.next', '.nuxt', '.turbo', '.cache', '.parcel-cache',
  'coverage', '.nyc_output', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.gradle', '.svelte-kit',
]);
/** 明确可以重建的单个文件：Python 字节码、系统生成的缩略图和目录信息。 */
const REBUILDABLE_FILE = /\.py[co]$|^(?:\.DS_Store|Thumbs\.db|desktop\.ini)$/i;
/** 敏感或只在本地有的文件：在任何位置出现（包括可重建目录里面）都保留整个工作树。 */
const SENSITIVE_IGNORED: readonly [RegExp, string][] = [
  [/^\.env$|^\.env\./i, '环境变量文件，可能含密钥'],
  [/^config\.local\.|\.local$|\.local\./i, '本地配置'],
  [/\.(?:pem|key|p12|pfx|jks|keystore)$/i, '证书或密钥'],
  [/^id_(?:rsa|dsa|ecdsa|ed25519)/i, 'SSH 密钥'],
  [/\.(?:db|sqlite|sqlite3|db3)$|\.(?:db|sqlite3?)-(?:wal|shm|journal)$/i, '数据库文件'],
  [/^(?:\.npmrc|\.netrc|_netrc|\.git-credentials|\.pypirc)$/i, '凭据配置'],
  [/^(?:credentials|secrets?)(?:\.|$)/i, '凭据'],
];

/**
 * 一个被忽略文件（相对工作树、/ 分隔）为什么要保护；能重建的返回 null。
 * root：这个文件最浅的被忽略的上级目录（例如 node_modules/、packages/a/dist/；文件自己被忽略、没有被忽略的上级目录时为 null）。
 * 给了 root 时，只有 root 本身是白名单里的产物目录才算能重建（2026-12-01 反例：private/ 里恰好有个子目录叫 out，不能因此算产物）；
 * 不给 root（旧调用）按路径里任何一级目录名判断。
 */
export function ignoredVerdict(path: string, root?: string | null): string | null {
  const parts = path.split('/').filter(Boolean);
  const name = parts.at(-1) ?? path;
  if (/^(?:Thumbs\.db)$/i.test(name)) return null;
  for (const [pattern, reason] of SENSITIVE_IGNORED) if (pattern.test(name)) return reason;
  if (REBUILDABLE_FILE.test(name)) return null;
  if (root !== undefined) {
    const top = root?.replace(/\/+$/, '').split('/').at(-1);
    return top && REBUILDABLE_DIRS.has(top) ? null : '无法判断用途，不能确定能否重建';
  }
  if (parts.slice(0, -1).some((p) => REBUILDABLE_DIRS.has(p)) || REBUILDABLE_DIRS.has(name)) return null;
  return '无法判断用途，不能确定能否重建';
}

/** rel 的上级目录里第一个是符号链接 / junction 的（相对路径）；没有返回 null。 */
export function linkAncestor(root: string, rel: string): string | null {
  const parts = rel.split('/').filter(Boolean);
  for (let i = 1; i < parts.length; i++) {
    const prefix = parts.slice(0, i).join('/');
    try {
      if (lstatSync(join(root, prefix)).isSymbolicLink()) return prefix;
    } catch {
      return null;
    }
  }
  return null;
}

/** 展开后的被忽略文件：links 是其中的符号链接 / junction，roots 是每个文件最浅的被忽略上级目录。 */
export interface IgnoredSet {
  files: string[];
  truncated: boolean;
  links?: string[];
  roots?: Record<string, string | null>;
}

/**
 * git status --ignored 有时只报目录名（例如 config/），这里只读地展开成一个个文件（不跟随链接），
 * 超过上限就停下并标 truncated。返回相对工作树、/ 分隔的路径，排好序；符号链接和 junction 另记在 links 里。
 */
export function expandIgnored(root: string, entries: readonly string[], limit = IGNORED_EXPAND_LIMIT): IgnoredSet {
  const files: string[] = [];
  const links: string[] = [];
  let truncated = false;
  const walk = (rel: string) => {
    if (truncated) return;
    const full = join(root, rel);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      return;
    }
    // Windows 上 junction 用 lstat 看也是符号链接：不跟进去，单独记下
    if (stat.isSymbolicLink()) {
      links.push(rel);
      files.push(rel);
    } else if (stat.isDirectory()) {
      for (const child of readdirSync(full)) {
        walk(rel ? `${rel}/${child}` : child);
        if (truncated) return;
      }
    } else {
      files.push(rel);
    }
    if (files.length > limit) truncated = true;
  };
  for (const entry of entries) {
    const rel = entry.replace(/\\/g, '/').replace(/\/+$/, '');
    // git 会顺着 junction 往里列（例如 node_modules 是 junction 时报 node_modules/p.txt）：上级目录是链接的，记链接本身，不往里走
    const via = linkAncestor(root, rel);
    if (via) {
      if (!links.includes(via)) {
        links.push(via);
        files.push(via);
      }
      continue;
    }
    walk(rel);
  }
  return { files: [...new Set(files)].sort(), truncated, links: links.sort() };
}

/** 被忽略的文件里要保护的（敏感、本地、无法判断用途、链接）和能重建的各有多少。 */
export function reviewIgnored(expanded: IgnoredSet): { protect: { path: string; reason: string }[]; total: number; rebuildable: number } {
  const protect: { path: string; reason: string }[] = [];
  const links = new Set(expanded.links ?? []);
  for (const path of expanded.files) {
    // 被忽略的符号链接 / junction：git worktree remove 会顺着 junction 删到工作树外面（2026-12-01 反例），一律保留
    const reason = links.has(path) ? '符号链接或 junction，删除时可能删到工作目录外面' : ignoredVerdict(path, expanded.roots ? (expanded.roots[path] ?? null) : undefined);
    if (reason) protect.push({ path, reason });
  }
  if (expanded.truncated) protect.unshift({ path: '（太多，没有逐个看）', reason: `被忽略的文件超过 ${IGNORED_EXPAND_LIMIT} 个，无法逐个判断` });
  return { protect: protect.slice(0, IGNORED_SHOW_LIMIT), total: protect.length, rebuildable: expanded.files.length - (protect.length - (expanded.truncated ? 1 : 0)) };
}

/** 每个被忽略文件最浅的被忽略上级目录（只读：git check-ignore --stdin，目录带结尾的 /）。 */
async function ignoreRoots(worktree: string, files: readonly string[]): Promise<Record<string, string | null>> {
  const prefixes = new Set<string>();
  for (const file of files) {
    const parts = file.split('/');
    for (let i = 1; i < parts.length; i++) prefixes.add(`${parts.slice(0, i).join('/')}/`);
  }
  const ignoredDirs = new Set<string>();
  if (prefixes.size > 0) {
    const out = await gitInput(worktree, [...READ_ONLY, 'check-ignore', '-z', '--stdin'], `${[...prefixes].join('\0')}\0`).catch(() => '');
    for (const p of out.split(/\0|\r?\n/).filter(Boolean)) ignoredDirs.add(p.replace(/\\/g, '/'));
  }
  const roots: Record<string, string | null> = {};
  for (const file of files) {
    const parts = file.split('/');
    let found: string | null = null;
    for (let i = 1; i < parts.length && !found; i++) {
      const prefix = `${parts.slice(0, i).join('/')}/`;
      if (ignoredDirs.has(prefix)) found = prefix;
    }
    roots[file] = found;
  }
  return roots;
}

/** 一个工作树现在的被忽略文件（展开后，带链接和每个文件最浅的被忽略上级目录）。 */
export async function ignoredNow(path: string, statusOut: string): Promise<IgnoredSet> {
  const expanded = expandIgnored(path, parseStatus(statusOut).ignored);
  return { ...expanded, roots: expanded.truncated ? {} : await ignoreRoots(path, expanded.files) };
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** 一个文件此刻的内容哈希（node 直接读，不写 git 对象库）；链接记链接目标，不是普通文件记类型，不在了返回 null。 */
function digestOf(full: string): string | null {
  let stat;
  try {
    stat = lstatSync(full);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink()) return `link:${readlinkSync(full)}`;
  if (!stat.isFile()) return 'not-a-file';
  try {
    return sha256(readFileSync(full));
  } catch {
    return 'unreadable';
  }
}

/**
 * 备份只支持经往返测试覆盖的状态（2026-12-01 Willem 定的白名单）：未跟踪新增、已跟踪修改、已跟踪删除（含二者并存）。
 * 其余一律保留整个工作树并写原因：未合并冲突、类型变化、重命名 / 复制、可执行位等权限变化、子模块改动、符号链接、
 * 不是普通文件（目录、嵌套仓库）、无法读取的文件。
 * status：git status --porcelain=v1 -z；diffRaw：git diff --raw -z --no-renames（工作区对暂存区）；contents：改动文件此刻的内容哈希。
 */
export function unsupportedChanges(status: string, diffRaw: string, contents: ReadonlyMap<string, string | null>, lsFilesV = ''): { path: string; reason: string }[] {
  const found = new Map<string, string>();
  const note = (path: string, reason: string) => void (found.has(path) || found.set(path, reason));
  const entries = status.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    if (['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(code)) note(path, '未合并的冲突');
    else if (code.includes('T')) note(path, '类型变化（例如文件和符号链接互换）');
    else if ('RC'.includes(code[0]!) || 'RC'.includes(code[1]!)) note(path, '重命名或复制');
    else if (code === ' A') note(path, 'intent-to-add（git add -N），还原后标记会丢');
    if ('RC'.includes(code[0]!) || 'RC'.includes(code[1]!)) i++;
  }
  const raw = diffRaw.split('\0');
  for (let i = 0; i + 1 < raw.length; i++) {
    const meta = raw[i]!;
    if (!meta.startsWith(':')) continue;
    const [oldMode, newMode] = meta.slice(1).split(' ');
    const path = raw[++i]!;
    if (oldMode === '160000' || newMode === '160000') note(path, '子模块改动');
    else if (oldMode === '120000' || newMode === '120000') note(path, '符号链接');
    else if (oldMode !== newMode && oldMode !== '000000' && newMode !== '000000') note(path, `权限变化（${oldMode} → ${newMode}，例如可执行位）`);
  }
  // git ls-files -v -z：小写标记是 assume-unchanged，S 是 skip-worktree；这类文件的改动 git status 看不见，备份会漏掉
  for (const line of lsFilesV.split('\0')) {
    if (line.length < 3) continue;
    const tag = line[0]!;
    const path = line.slice(2);
    if (tag === 'S') note(path, 'skip-worktree 标记（改动 git status 看不见）');
    else if (tag !== tag.toUpperCase()) note(path, 'assume-unchanged 标记（改动 git status 看不见）');
  }
  for (const path of contents.keys()) if (windowsUnsafeName(path)) note(path, 'Windows 无法安全读取的文件名（结尾带点或空格）');
  for (const [path, digest] of contents) {
    if (digest?.startsWith('link:')) note(path, '符号链接');
    else if (digest === 'not-a-file') note(path, '不是普通文件（目录或嵌套的仓库）');
    else if (digest === 'unreadable') note(path, '无法读取');
  }
  return [...found].map(([path, reason]) => ({ path, reason }));
}

/** Windows 上结尾带点或空格的路径段（git 和很多工具打不开；. 和 .. 本身不算）。其他系统上这类名字是正常的。 */
export function windowsUnsafeName(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return false;
  return path.split('/').some((seg) => seg !== '.' && seg !== '..' && seg.length > 0 && /[. ]$/.test(seg));
}

/** 不支持的状态写成一句依据。 */
const unsupportedText = (list: readonly { path: string; reason: string }[]) =>
  `有 ${list.length} 处改动的状态本版备份不支持（${list.slice(0, 3).map((u) => `${u.path}：${u.reason}`).join('、')}${list.length > 3 ? ' 等' : ''}）`;

/** 读一个工作树此刻不支持备份的改动（只读）。 */
async function unsupportedNow(path: string, status: string): Promise<{ path: string; reason: string }[]> {
  const [diffRaw, lsFilesV] = await Promise.all([
    readGit(path, ['diff', '--raw', '-z', '--no-renames']).catch(() => ''),
    readGit(path, ['ls-files', '-v', '-z']).catch(() => ''),
  ]);
  const changed = parseStatus(status).changed;
  // 上级目录是符号链接 / junction 的改动：按链接处理（内容在工作树外面）
  const contents = new Map(changed.map((f) => [f.path, linkAncestor(path, f.path) ? 'link:ancestor' : digestOf(join(path, f.path))] as const));
  return unsupportedChanges(status, diffRaw, contents, lsFilesV);
}

/**
 * 被忽略文件（展开后）的签名，只进指纹、不显示内容：
 * 要保护的（.env、本地配置、无法判断用途的）读内容算哈希；能重建的产物（node_modules 可能有几万个文件）看大小和修改时间。
 */
export function ignoredSignature(root: string, ignored: IgnoredSet): string {
  const hash = createHash('sha256').update(ignored.truncated ? 'truncated\n' : '\n');
  const links = new Set(ignored.links ?? []);
  for (const rel of ignored.files) {
    const full = join(root, rel);
    if (links.has(rel) || ignoredVerdict(rel, ignored.roots ? (ignored.roots[rel] ?? null) : undefined) !== null) {
      hash.update(`${rel}\0${digestOf(full) ?? 'gone'}\n`);
      continue;
    }
    try {
      const stat = lstatSync(full);
      hash.update(`${rel}\0${stat.size}\0${stat.mtimeMs}\n`);
    } catch {
      hash.update(`${rel}\0gone\n`);
    }
  }
  return hash.digest('hex');
}

/** 一个工作树此刻的只读快照：指纹的全部原料。 */
export interface WorktreeState {
  head: string | null;
  /** 实际检出的分支（symbolic-ref，例如 refs/heads/dev）；分离 HEAD 记 detached。 */
  checkedOut: string;
  status: string;
  stashes: readonly string[];
  /** 改动文件和未跟踪文件此刻的内容哈希。 */
  contents: ReadonlyMap<string, string | null>;
  /** 暂存区（git ls-files -s，只读，不 write-tree）的哈希。 */
  index: string;
  /** 被忽略文件（展开后）的签名。 */
  ignored: string;
}

/**
 * 指纹（2026-12-01 Willem 复核后补全）：HEAD、实际检出的分支、状态（含被忽略的文件）、这个分支的 stash、
 * 改动和未跟踪文件的内容、暂存区、被忽略文件（展开后，git status 对整个被忽略的目录只报目录名）的路径和内容。
 * 执行前重算，对不上就跳过（验收 B）：预览后再改同一个文件、改暂存内容、切到同一提交的另一分支都算变了。
 */
export function fingerprintOf(state: WorktreeState): string {
  const contents = [...state.contents].map(([p, d]) => `${p}\0${d ?? 'gone'}`).join('\n');
  return sha256(`${state.head ?? ''}\n${state.checkedOut}\n${state.status}\n${state.stashes.join('\n')}\n${contents}\n${state.index}\n${state.ignored}`).slice(0, 32);
}

/** 读快照（全部只读，带 --no-optional-locks）。 */
async function stateOf(path: string, head: string | null, status: string, stashes: readonly string[], ignored: IgnoredSet): Promise<WorktreeState> {
  const [checkedOut, index] = await Promise.all([
    readGit(path, ['symbolic-ref', '-q', 'HEAD']).then((r) => r.trim() || 'detached', () => 'detached'),
    readGit(path, ['ls-files', '-s', '-z']).then(sha256),
  ]);
  const contents = new Map(parseStatus(status).changed.map((f) => [f.path, digestOf(join(path, f.path))] as const));
  return { head, checkedOut, status, stashes, contents, index, ignored: ignoredSignature(path, ignored) };
}

/** 一个工作树现在的快照（只读）；目录不在了返回 null。 */
export async function currentState(path: string, branch: string | null): Promise<WorktreeState | null> {
  if (!existsSync(path)) return null;
  const [head, status, stashOut] = await Promise.all([
    readGit(path, ['rev-parse', '--verify', '--quiet', 'HEAD']).then((h) => h.trim(), () => null),
    readGit(path, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored']),
    readGit(path, ['stash', 'list']).catch(() => ''),
  ]);
  return stateOf(path, head, status, stashLinesOf(stashOut, branch), await ignoredNow(path, status));
}

/** 一个工作树现在的指纹（只读）。 */
export async function currentFingerprint(path: string, branch: string | null): Promise<string> {
  const state = await currentState(path, branch);
  return state ? fingerprintOf(state) : 'missing';
}

/** 本版备份不能恢复暂存区：有暂存改动的工作树一律保留（扫描时和执行前都查）。 */
export const STAGED_KEEP_REASON = '有暂存改动，备份暂不支持恢复暂存区';

const stashLinesOf = (out: string, branch: string | null) => (branch ? out.split(/\r?\n/).filter((l) => stashBranches(l)[0] === branch) : []);

/**
 * 只读盘点：列出本仓库登记的工作树，逐个看未提交改动、stash、独有提交，按四类分好并写明依据。
 * keep：PalDock 自己知道必须保留的目录（还没结束的任务正在用的工作树、你标了保留的），值是原因。
 */
export async function scanWorktrees(repo: string, keep: ReadonlyMap<string, string> = new Map(), now = () => new Date()): Promise<CleanupScan> {
  const entries = parseWorktreeList(await readGit(repo, ['worktree', 'list', '--porcelain']));
  const stashOut = await readGit(repo, ['stash', 'list']).catch(() => '');
  const refs = (await readGit(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'])).split(/\r?\n/).filter(Boolean);
  // 按真实路径比：PalDock 记下的写法和 git 报的写法可能不同（符号链接、junction、Windows 短文件名、macOS 的 /var 与 /private/var），
  // 对不上会把任务正在用的工作树判成「可直接删」（2026-12-02 CI 实测）
  const keepKey = (p: string) => realOrNearest(p).toLowerCase();
  const keepByKey = new Map([...keep].map(([path, reason]) => [keepKey(path), reason] as const));
  const keepOf = (path: string) => keepByKey.get(keepKey(path)) ?? null;
  const main = entries[0];
  // 先把每个工作树的状态读出来（后面判断「别处有没有同样的内容」要用到别的工作树）
  const states = await Promise.all(
    entries.map(async (entry) => {
      const missing = entry.prunable || !existsSync(entry.path);
      // 读状态出错只影响这一个工作树（下面归入保留），不让整次盘点失败
      let statusError: string | null = null;
      const status = missing
        ? ''
        : await readGit(entry.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored']).catch((error: unknown) => {
            statusError = errorText(error);
            return '';
          });
      return { entry, missing, status, parsed: parseStatus(status), statusError: statusError as string | null };
    }),
  );
  const items: CleanupItem[] = [];
  for (const { entry, missing, status, parsed, statusError } of states) {
    try {
      if (statusError) throw new Error(statusError);
      items.push(await scanOne(entry, missing, status, parsed));
    } catch (error) {
      // 一个工作树盘点出错（例如 git 打不开某个文件）：这一个归入保留并写原因，其他照常
      items.push({
        path: entry.path,
        branch: entry.branch,
        head: entry.head,
        category: 'keep',
        reasons: [`盘点这个工作目录时出错（${errorText(error)}），保留整个工作目录`],
        files: [],
        uniqueCommits: 0,
        stashes: 0,
        ignoredOnly: false,
        protectedIgnored: [],
        protectedIgnoredTotal: 0,
        missing,
        fingerprint: 'error',
      });
    }
  }
  return { repo, scannedAt: now().toISOString(), items };

  async function scanOne(entry: WorktreeEntry, missing: boolean, status: string, parsed: ReturnType<typeof parseStatus>): Promise<CleanupItem> {
    const stashes = stashLinesOf(stashOut, entry.branch);
    const fixedKeep =
      entry === main
        ? '项目目录本身'
        : (keepOf(entry.path) ?? (entry.locked ? 'git 里标了锁定（worktree lock）' : null));
    // 被忽略的文件展开逐个看（只读）：有敏感、本地或无法判断用途的，保留整个工作树。
    // 本来就保留的不展开（只能选保留，执行时不比指纹），省得把主工作树的依赖目录走一遍。
    const ignored: IgnoredSet = fixedKeep || missing ? { files: [], truncated: false } : await ignoredNow(entry.path, status);
    const review = reviewIgnored(ignored);
    // 本来就保留的不算快照（只能选保留，执行时不比指纹）
    const state = fixedKeep || missing ? null : await stateOf(entry.path, entry.head, status, stashes, ignored);
    const fingerprint = missing ? 'missing' : state ? fingerprintOf(state) : 'keep';
    const first = review.protect[0];
    const stagedPaths = parsed.staged;
    const unsupported = fixedKeep || missing ? [] : await unsupportedNow(entry.path, status);
    // Windows 上结尾带点或空格的文件名：git 打不开，备份和删除都不可靠（2026-12-01 反例）
    const unsafeNames = fixedKeep || missing ? [] : [...new Set([...parsed.changed.map((f) => f.path), ...ignored.files])].filter((p) => windowsUnsafeName(p));
    const keepReason =
      fixedKeep ??
      (unsafeNames.length > 0
        ? `含 Windows 无法安全读取的文件名（${unsafeNames.slice(0, 5).join('、')}${unsafeNames.length > 5 ? ` 等 ${unsafeNames.length} 个` : ''}），保留整个工作目录`
        : null) ??
      (unsupported.length > 0 ? `${unsupportedText(unsupported)}，保留整个工作目录` : null) ??
      (stagedPaths.length > 0
        ? `${STAGED_KEEP_REASON}（${stagedPaths.slice(0, 5).join('、')}${stagedPaths.length > 5 ? ` 等 ${stagedPaths.length} 个` : ''}），保留整个工作目录`
        : null) ??
      (first ? `有 ${review.total} 个被忽略的文件不能确定能否重建（例如 ${first.path}：${first.reason}），保留整个工作目录` : null);
    const files = keepReason || missing ? [] : await Promise.all(parsed.changed.map((f) => fileInfo(repo, entry, f, states, refs, state?.contents.get(f.path) ?? null)));
    // 目录不在了也要数（分离 HEAD 时这条登记可能是独有提交唯一的引用）
    const uniqueCommits = keepReason ? 0 : await uniqueCommitCount(repo, entry, refs);
    const { category, reasons } = classify({ keepReason, files, stashes: stashes.length, uniqueCommits, ignored: review.rebuildable, missing, branch: entry.branch });
    return {
      path: entry.path,
      branch: entry.branch,
      head: entry.head,
      category,
      reasons,
      files,
      uniqueCommits,
      stashes: stashes.length,
      ignoredOnly: parsed.changed.length === 0 && parsed.ignored.length > 0,
      protectedIgnored: review.protect,
      protectedIgnoredTotal: review.total,
      missing,
      fingerprint,
      ...(state ? { indexDigest: state.index, ignoredDigest: state.ignored } : {}),
    };
  }
}

/** 分支上别处到达不了的提交数：从别的分支和远端分支都到不了（分离 HEAD 按 HEAD 算）。 */
async function uniqueCommitCount(repo: string, entry: WorktreeEntry, refs: readonly string[]): Promise<number> {
  const self = entry.branch ? `refs/heads/${entry.branch}` : entry.head;
  if (!self) return 0;
  const others = refs.filter((r) => r !== self);
  if (others.length === 0) return 0;
  const out = await readGit(repo, ['rev-list', '--count', self, '--not', ...others]);
  return Number(out.trim()) || 0;
}

/** 一个未提交文件：大小，以及同一路径、同一内容在别的工作树或任何分支里有没有（有就不是唯一一份）。 */
async function fileInfo(
  repo: string,
  entry: WorktreeEntry,
  file: { path: string; state: CleanupFile['state'] },
  states: readonly { entry: WorktreeEntry; missing: boolean }[],
  refs: readonly string[],
  digest: string | null,
): Promise<CleanupFile> {
  const full = join(entry.path, file.path);
  if (file.state === 'deleted' || !existsSync(full)) return { path: file.path, state: file.state, size: null, unique: false, foundIn: '已跟踪的版本还在提交里', digest: null };
  const size = statSync(full).size;
  // 只算哈希、不写对象库（不带 -w）
  const blob = (await readGit(entry.path, ['hash-object', '--', file.path])).trim();
  for (const other of states) {
    if (other.entry === entry || other.missing) continue;
    const there = join(other.entry.path, file.path);
    if (!existsSync(there)) continue;
    const otherBlob = await readGit(other.entry.path, ['hash-object', '--', file.path]).then((b) => b.trim(), () => null);
    if (otherBlob === blob) return { path: file.path, state: file.state, size, unique: false, foundIn: `工作目录 ${other.entry.path}`, digest };
  }
  for (const ref of refs) {
    const inRef = await readGit(repo, ['rev-parse', '--verify', '--quiet', `${ref}:${file.path}`]).then((b) => b.trim(), () => null);
    if (inRef === blob) return { path: file.path, state: file.state, size, unique: false, foundIn: ref.replace(/^refs\/(heads|remotes)\//, (_, k: string) => (k === 'heads' ? '分支 ' : '远端分支 ')), digest };
  }
  return { path: file.path, state: file.state, size, unique: true, foundIn: null, digest };
}

// ---- 确认与执行（第二步）----

export interface CleanupDeps {
  store: StorePort;
  dataRoot: string;
  publish(events: PersistentEvent[]): void;
  log(message: string): void;
  /** 上次没退干净的执行器锁着的目录（P6-03）：不清。 */
  oldRuns?: Pick<OldRuns, 'dirs'>;
  /** 复制一个文件（默认 copyFileSync）。只给测试注入「复制到一半出错」用。 */
  copyFile?: (from: string, to: string) => void;
  /** 只给测试注入并发改动用：备份核对完（backed-up）、目录改名到隔离区之后（quarantined）。 */
  onStage?: (stage: 'backed-up' | 'quarantined', path: string) => void;
}

/** 删之前先改成的隔离名（同级）。 */
const quarantineOf = (id: string, path: string) => `${path.replace(/[\\/]+$/, '')}.paldock-removing-${id.slice(-8)}`;

/** 备份目录名里用的安全片段：只留字母数字和 . _ -，不以点开头，最长 60。 */
const safeSegment = (text: string) => text.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 60) || 'wt';

/**
 * 每个工作树独立的备份目录：<批次>/<序号>-<末两级目录名净化>-<完整路径短哈希>。
 * 同一批里 A/dev 和 B/dev 不会撞到一起（2026-12-01 Willem 复核 P1）。
 */
export function backupDirName(index: number, path: string): string {
  const norm = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const tail = norm.split('/').filter(Boolean).slice(-2).join('-');
  return `${String(index + 1).padStart(2, '0')}-${safeSegment(tail)}-${sha256(norm.toLowerCase()).slice(0, 8)}`;
}

/** 备份目录里：用户文件放 payload/，PalDock 的清单 paldock-backup.json 放在它的同级（永不同名）。 */
export const BACKUP_PAYLOAD = 'payload';
export const BACKUP_MANIFEST = 'paldock-backup.json';

/** 清单里的一项：新增（未跟踪）、修改、删除（未暂存的删除，只记路径和状态）。 */
export type BackupEntry = { path: string; state: 'added' | 'modified'; sha256: string } | { path: string; state: 'deleted' };

export interface BackupManifest {
  version: 1;
  worktree: string;
  branch: string | null;
  /** 还原的起点：从这个提交检出，再按清单逐项放回 / 删除。 */
  head: string | null;
  entries: BackupEntry[];
}

export function readBackupManifest(dir: string): BackupManifest {
  return JSON.parse(readFileSync(join(dir, BACKUP_MANIFEST), 'utf8')) as BackupManifest;
}

/**
 * 把一份备份还原到一个从清单 head 检出的工作树里：新增和修改的从 payload/ 复制回去（先核对哈希），删除的删掉。
 * 给验收和手动恢复用；清理流程本身不调用。
 */
export function applyBackup(dir: string, target: string): void {
  const manifest = readBackupManifest(dir);
  const base = resolve(target);
  const inside = (rel: string) => {
    const to = resolve(base, rel);
    if (isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.split(/[\\/]/).includes('..') || !to.startsWith(base + sep)) throw new Error(`清单里的路径不在工作目录里：${rel}`);
    return to;
  };
  // 动目标目录之前先把整份清单校验完：路径都在目标里、状态认得、每个要放回的文件都在 payload 里且哈希对得上。
  // 任何一项不对就整份拒绝，目标目录保持原样（2026-12-01 复核：原来先删后校验，失败时旧文件已经不在了）
  for (const entry of manifest.entries) {
    inside(entry.path);
    if (entry.state === 'deleted') continue;
    if (entry.state !== 'added' && entry.state !== 'modified') throw new Error(`清单里 ${String((entry as { path: string }).path)} 的状态不认得`);
    if (digestOf(join(dir, BACKUP_PAYLOAD, entry.path)) !== entry.sha256) throw new Error(`备份里的 ${entry.path} 缺失或和清单记的哈希对不上`);
  }
  // 先删：删掉的文件留下的空目录也清掉（例如 src/x.js 删了、原地换成了同名文件 src）
  for (const entry of manifest.entries.filter((e) => e.state === 'deleted')) {
    const to = inside(entry.path);
    rmSync(to, { force: true });
    for (let d = dirname(to); d !== base && d.startsWith(base + sep); d = dirname(d)) {
      try {
        if (readdirSync(d).length > 0) break;
        rmdirSync(d);
      } catch {
        break;
      }
    }
  }
  for (const entry of manifest.entries) {
    if (entry.state === 'deleted') continue;
    const to = inside(entry.path);
    const from = join(dir, BACKUP_PAYLOAD, entry.path);
    if (digestOf(from) !== entry.sha256) throw new Error(`备份里的 ${entry.path} 和清单记的哈希对不上`);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
}

/**
 * 清单 vs 工作树（不新建工作树，只比对）：工作树此刻改动的「路径 + 状态」集合和清单完全一致，
 * 新增和修改的文件逐字节（哈希）等于清单记的、也等于 payload 里的，删除项不在 payload 里。对不上就抛出。
 */
export async function verifyBackup(dir: string, worktree: string): Promise<void> {
  const manifest = readBackupManifest(dir);
  const now = parseStatus(await readGit(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all']));
  const kind = (state: CleanupFile['state']) => (state === 'untracked' ? 'added' : state);
  const expected = now.changed.map((f) => `${f.path}\0${kind(f.state)}`).sort();
  const recorded = manifest.entries.map((e) => `${e.path}\0${e.state}`).sort();
  if (expected.join('\n') !== recorded.join('\n')) throw new Error('备份清单和工作目录此刻的改动对不上');
  for (const entry of manifest.entries) {
    const inPayload = join(dir, BACKUP_PAYLOAD, entry.path);
    if (entry.state === 'deleted') {
      if (existsSync(inPayload) || existsSync(join(worktree, entry.path))) throw new Error(`${entry.path} 的删除状态对不上`);
      continue;
    }
    if (digestOf(join(worktree, entry.path)) !== entry.sha256 || digestOf(inPayload) !== entry.sha256) throw new Error(`${entry.path} 的备份和原件对不上`);
  }
}

/** 分离 HEAD 的恢复分支名：paldock/rescue/<工作树名>-<sha7>。 */
export const rescueBranchName = (path: string, sha: string) => `paldock/rescue/${safeSegment(basename(path.replace(/\\/g, '/').replace(/\/+$/, '')))}-${sha.slice(0, 7)}`;

export const CLEANUP_STATE_LABEL: Record<CleanupResult['state'], string> = { pending: '等待', done: '已处理', kept: '保留', skipped: '已跳过', failed: '出错' };

/** 执行前和盘点时比，变了什么（给你看的一句话）。 */
async function describeChange(item: CleanupItem): Promise<string> {
  const now = await currentState(item.path, item.branch);
  if (!now) return '确认后目录不见了';
  const parts: string[] = [];
  const head = now.head;
  const statusOut = now.status;
  const status = parseStatus(statusOut);
  const guarded = reviewIgnored(await ignoredNow(item.path, statusOut));
  const known = new Map(item.files.map((f) => [f.path, f]));
  const added = status.changed.filter((f) => f.state === 'untracked' && !known.has(f.path)).map((f) => f.path);
  const edited = status.changed.filter((f) => f.state !== 'untracked' && !known.has(f.path)).map((f) => f.path);
  // 盘点时就有的改动文件，确认后又改了内容（只说文件名）
  const rewritten = item.files.filter((f) => f.digest !== undefined && now.contents.has(f.path) && now.contents.get(f.path) !== f.digest).map((f) => f.path);
  const list = (paths: string[]) => `${paths.slice(0, 5).join('、')}${paths.length > 5 ? ` 等 ${paths.length} 个` : ''}`;
  if (added.length > 0) parts.push(`确认后新增未提交文件 ${list(added)}`);
  if (edited.length > 0) parts.push(`确认后改动了已跟踪的文件 ${list(edited)}`);
  if (rewritten.length > 0) parts.push(`确认后又改了 ${list(rewritten)} 的内容`);
  if (item.indexDigest !== undefined && now.index !== item.indexDigest) parts.push('确认后暂存区变了');
  const before = item.branch ? `refs/heads/${item.branch}` : 'detached';
  const short = (ref: string) => (ref === 'detached' ? '分离的 HEAD' : ref.replace(/^refs\/heads\//, ''));
  if (now.checkedOut !== before) parts.push(`确认后检出的分支变了（${short(before)} → ${short(now.checkedOut)}）`);
  if (guarded.total > (item.protectedIgnoredTotal ?? 0)) {
    const shown = guarded.protect.slice(0, 3).map((g) => `${g.path}（${g.reason}）`).join('、');
    parts.push(`确认后出现了不能确定能否重建的被忽略文件 ${shown}${guarded.total > 3 ? ` 等 ${guarded.total} 个` : ''}`);
  }
  const stashes = stashLinesOf(await readGit(item.path, ['stash', 'list']).catch(() => ''), item.branch).length;
  if (stashes > item.stashes) parts.push(`确认后新增了 ${stashes - item.stashes} 个 stash`);
  if (head !== item.head) parts.push(`确认后 HEAD 变了（${item.head?.slice(0, 7) ?? '无'} → ${head?.slice(0, 7) ?? '无'}）`);
  // 被忽略的文件只说变了，不显示内容
  if (parts.length === 0 && item.ignoredDigest !== undefined && now.ignored !== item.ignoredDigest) parts.push('确认后被忽略的文件有变化');
  return parts.length > 0 ? parts.join('；') : '确认后工作目录里的文件有变化';
}

/**
 * 工作树清理（P4-17）：盘点只读；你在桌面确认后由宿主执行。执行前逐项重算指纹，对不上就跳过这一项并写明原因
 * （验收 B：确认后新增了未提交源码，PalDock 保住它），其余照常。清理不新建工作树，不用 --force、不用 -D。
 */
export class WorktreeCleanupService {
  constructor(private readonly deps: CleanupDeps) {}

  /** 必须保留的目录：还没结束的任务在用的工作树和集成工作树、你上次清理时选了保留的。值是原因。 */
  keepMap(workspaceId: string): Map<string, string> {
    const { store } = this.deps;
    const keep = new Map<string, string>();
    for (const { task } of store.tasks.listTasksOfWorkspace(workspaceId, 500)) {
      if (taskMachine.isTerminal(task.status)) continue;
      if (task.integrationWorktree) keep.set(task.integrationWorktree, `还没结束的任务「${task.title}」的集成工作目录`);
      for (const s of store.tasks.listSubtasks(task.id)) if (s.worktreePath) keep.set(s.worktreePath, `还没结束的任务「${task.title}」正在用`);
    }
    // 审阅副本（review_copy）：审阅那一轮结束时 PalDock 自己删，启动时清残留，不交给清理卡片
    const copies = copiesDir(this.deps.dataRoot);
    for (const name of existsSync(copies) ? readdirSync(copies) : []) keep.set(join(copies, name), '审阅副本：这一轮审阅结束后 PalDock 自己删');
    // 有 PalDock 托管的进程在里面跑的（AU-14）：任务结束了也不清
    for (const p of store.processes.activeOfWorkspace(workspaceId)) {
      const dir = store.tasks.getSubtask(p.subtaskId)?.worktreePath;
      const path = dir && isInsideReal(dir, p.cwd) ? dir : p.cwd;
      if (!keep.has(path)) keep.set(path, `有 PalDock 托管的进程「${p.name}」在用`);
    }
    for (const dir of this.deps.oldRuns?.dirs() ?? []) if (!keep.has(dir)) keep.set(dir, '上次的执行器可能还在里面写');
    for (const record of store.cleanups.ofWorkspace(workspaceId, 10)) {
      for (const r of record.results) {
        const item = record.scan.items.find((i) => i.path === r.path);
        if (r.state === 'kept' && item && item.category !== 'keep' && !keep.has(r.path)) keep.set(r.path, `你上次清理时选了保留（${record.decidedAt?.slice(0, 10) ?? ''}）`);
      }
    }
    return keep;
  }

  /** 只读盘点（项目页「工作树」一节）：不写库、不写 git。 */
  async scan(workspaceId: string): Promise<CleanupScan> {
    const workspace = this.deps.store.tasks.getWorkspace(workspaceId);
    if (!workspace) throw new CodedError('not_found', '项目不存在');
    return scanWorktrees(workspace.rootPath, this.keepMap(workspaceId));
  }

  /** 提出一张清理卡片：盘点后存下来，在对话里等你确认。不写 git。 */
  async propose(input: { workspaceId: string; sessionId: string | null; runId: string | null }): Promise<CleanupRecord> {
    const scan = await this.scan(input.workspaceId);
    const { record, events } = this.deps.store.cleanups.propose({ ...input, scan });
    this.deps.publish(events);
    return record;
  }

  /** 协调助手经 propose_cleanup 提出（只协调助手能用）：卡片出在它所在的对话里。 */
  proposeFromRun(runId: string): Promise<CleanupRecord> {
    const { store } = this.deps;
    const run = store.runs.getRun(runId);
    const subtask = run && store.tasks.getSubtask(run.subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    if (!task || !run) throw new CodedError('not_found', '找不到这次 Run 所在的项目');
    return this.propose({ workspaceId: task.workspaceId, sessionId: run.sessionId, runId });
  }

  /**
   * 你在桌面上确认（或取消）。decisions 缺的项按默认处置；处置必须是这一类允许的。
   * 逐项执行：保留的不动；其余先重算指纹，对不上就跳过（写明变了什么），对得上才动手。
   */
  async decide(id: string, expectedVersion: number, decisions: readonly { path: string; action: CleanupAction }[] | 'cancel'): Promise<CleanupRecord> {
    const { store } = this.deps;
    const record = store.cleanups.get(id);
    if (!record) throw new CodedError('not_found', '清理卡片不存在');
    if (record.status !== 'proposed' || record.version !== expectedVersion) throw new CodedError('conflict', '这张清理卡片已经处理过或已被修改，请重新扫描');
    if (decisions === 'cancel') {
      const { record: done, events } = store.cleanups.finish(id, 'cancelled', []);
      this.deps.publish(events);
      return done;
    }
    // 路径写法不同（反斜杠、大小写、结尾斜杠）也认；卡片里没有的路径整张拒绝，免得「保留」被静默忽略
    const key = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const known = new Set(record.scan.items.map((i) => key(i.path)));
    for (const d of decisions) if (!known.has(key(d.path))) throw new CodedError('bad_request', `卡片里没有「${d.path}」`);
    const chosen = new Map(decisions.map((d) => [key(d.path), d.action]));
    const results: CleanupResult[] = record.scan.items.map((item) => {
      let action = chosen.get(key(item.path)) ?? CLEANUP_CHOICES[item.category].default;
      // 「必须保留」的（主工作树、任务在用、有暂存改动、有要保护的被忽略文件……）不管传来什么处置，宿主都按保留执行并写原因
      // （2026-12-01 Willem：绕过界面直接调用清理服务也得到同样结果）；其余类别传了不允许的处置仍整张拒绝
      if (item.category === 'keep') action = 'keep';
      else if (!CLEANUP_CHOICES[item.category].actions.includes(action)) throw new CodedError('bad_request', `「${item.path}」不能选这个处置`);
      return { path: item.path, action, state: 'pending', note: null };
    });
    const started = store.cleanups.start(id, expectedVersion, results);
    this.deps.publish(started.events);
    const repo = record.scan.repo;
    for (const [i, item] of record.scan.items.entries()) {
      const result = results[i]!;
      try {
        Object.assign(result, await this.execute(id, i, repo, item, result.action));
      } catch (error) {
        Object.assign(result, { state: 'failed', note: `出错了，没有处理完：${errorText(error)}` });
      }
    }
    const { record: done, events } = store.cleanups.finish(id, 'done', results);
    this.deps.publish(events);
    this.report(done);
    return done;
  }

  /**
   * 清理到一半进程退出的卡片：启动时照盘上看到的收尾，不接着删，也不挪东西。
   * 每一项做到哪了没有记下来，只能看目录还在不在；挪到隔离名下的可能已经删了一部分，完整的改动在备份里。
   */
  recoverUnfinished(): void {
    for (const record of this.deps.store.cleanups.running()) {
      const results = record.results.map((r, i): CleanupResult => {
        if (r.state !== 'pending') return r;
        if (r.action === 'keep') return { ...r, state: 'kept', note: '按你的选择保留' };
        const aside = quarantineOf(record.id, r.path);
        if (existsSync(aside)) return { ...r, state: 'failed', note: `清理到一半 PalDock 退出了。目录改名成了 ${aside}，里面可能已经删了一部分；完整的改动备份在 ${this.backupDir(record.id, i, r.path)}` };
        if (existsSync(r.path)) return { ...r, state: 'skipped', note: '清理到一半 PalDock 退出了，这个目录还在。要清就重新扫描' };
        return { ...r, state: 'done', note: '清理到一半 PalDock 退出了，目录已经不在了。git 里要是还有登记，重新扫描会列出来' };
      });
      const { record: done, events } = this.deps.store.cleanups.finish(record.id, 'done', results);
      this.deps.publish(events);
      this.report(done);
    }
  }

  private backupDir(id: string, index: number, path: string): string {
    return join(this.deps.dataRoot, 'cleanup-backups', id, backupDirName(index, path));
  }

  /** 执行一项。保留的不动；指纹对不上就跳过，原样保住目录、分支和文件。 */
  private async execute(id: string, index: number, repo: string, item: CleanupItem, action: CleanupAction): Promise<Pick<CleanupResult, 'state' | 'note'>> {
    if (action === 'keep') return { state: 'kept', note: item.category === 'keep' ? (item.reasons[0] ?? null) : '按你的选择保留' };
    // 盘点之后才有托管进程在里面起来的：照样保住（AU-14）
    const hosted = this.deps.store.processes.active().find((p) => isInsideReal(item.path, p.cwd));
    if (hosted) return { state: 'kept', note: `有 PalDock 托管的进程「${hosted.name}」在用` };
    if (item.missing) {
      // 盘点时不在、现在又回来了（例如被挪走又挪回来）：不能当失效登记处理，保留
      if (existsSync(item.path)) return { state: 'skipped', note: '盘点时目录不在，现在又出现了，已保留，请重新预览' };
      // 只剩登记的也要核实：注销登记前，预览时依赖的引用还在
      const refsChanged = await this.commitRefsChanged(repo, item);
      if (refsChanged) return { state: 'skipped', note: refsChanged };
      // 只注销这一条登记（目录已经不在，worktree remove 会清掉它的登记）；不跑仓库级 prune，别的失效登记不受影响
      await withWorktreeLock(repo, () => dropWorktree(repo, item.path));
      return { state: 'done', note: '目录已经不在了，注销了 git 里这一条登记' };
    }
    // 白名单外的状态、暂存改动由宿主强制保留：不管卡片上选了什么，也不管是盘点时就有还是预览后才出现的
    const statusNow = await readGit(item.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const unsupported = await unsupportedNow(item.path, statusNow);
    if (unsupported.length > 0) return { state: 'kept', note: `${unsupportedText(unsupported)}，已保留` };
    const staged = parseStatus(statusNow).staged;
    if (staged.length > 0) {
      return { state: 'kept', note: `${STAGED_KEEP_REASON}（${staged.slice(0, 5).join('、')}${staged.length > 5 ? ` 等 ${staged.length} 个` : ''}），已保留` };
    }
    if ((await currentFingerprint(item.path, item.branch)) !== item.fingerprint) {
      return { state: 'skipped', note: `${await describeChange(item)}，为保护你的改动已跳过，可以重新扫描` };
    }
    // 预览后能保住这些提交的引用可能变了（例如指向分离 HEAD 的临时分支被删）：按现在的引用重新数一次，对不上就保留
    const refsChanged = await this.commitRefsChanged(repo, item);
    if (refsChanged) return { state: 'skipped', note: refsChanged };
    // 分离 HEAD 上的独有提交：删目录之前先建恢复分支并核实，不然提交没人引用、可能被 git 回收
    let rescued: string | null = null;
    if (!item.branch && item.uniqueCommits > 0) {
      try {
        rescued = await this.rescue(repo, item);
      } catch (error) {
        return { state: 'skipped', note: `恢复分支没建成（${errorText(error)}），已保留工作目录` };
      }
    }
    const kept = item.branch ? `，分支 ${item.branch} 保留` : rescued ? `，独有提交留在恢复分支 ${rescued}` : '';
    if (action === 'backup_remove') {
      const dir = this.backupDir(id, index, item.path);
      // 备份期间别的进程改了工作树：保留并提示重新预览（这次的备份留着，不影响原目录）
      const changedSince = async (path: string) =>
        (await currentFingerprint(path, item.branch)) !== item.fingerprint ? `备份期间工作目录又有变化（${await describeChange({ ...item, path })}），已保留，请重新预览` : null;
      try {
        await this.backup(item, dir);
      } catch (error) {
        return { state: 'skipped', note: (await changedSince(item.path)) ?? `备份未完成，已保留（${errorText(error)}）` };
      }
      this.deps.onStage?.('backed-up', item.path);
      // 删除前对整个工作树再核对一次：和预览指纹比（含被忽略文件），和备份清单比
      const drift = await changedSince(item.path);
      if (drift) return { state: 'skipped', note: drift };
      try {
        await verifyBackup(dir, item.path);
      } catch (error) {
        return { state: 'skipped', note: `删除前核对备份没通过（${errorText(error)}），已保留，请重新预览` };
      }
      // 原子改名到同级的隔离名：改名之后再有进程往原路径写，写的是新目录，不会被删；
      // Windows 上目录里有文件被占用时改名会失败，这时也保留
      const quarantine = quarantineOf(id, item.path);
      try {
        renameSync(item.path, quarantine);
      } catch (error) {
        return { state: 'skipped', note: `目录正被占用，没能移走（${errorText(error)}），已保留` };
      }
      this.deps.onStage?.('quarantined', quarantine);
      // 隔离后再核对一次（改名前最后一刻的写入也算），对不上就改回原名、保留
      const late = (await changedSince(quarantine)) ?? (await verifyBackup(dir, quarantine).then(() => null, (error: unknown) => `删除前核对备份没通过（${errorText(error)}），已保留，请重新预览`));
      if (late) {
        try {
          renameSync(quarantine, item.path);
        } catch (error) {
          return { state: 'failed', note: `${late}；但没能改回原名，目录在 ${quarantine}（${errorText(error)}），里面的东西都没删` };
        }
        return { state: 'skipped', note: late };
      }
      // 核对通过：删隔离区，再只注销这一条登记（不用 worktree remove --force，不跑仓库级 prune）
      rmSync(quarantine, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      if (existsSync(item.path)) {
        return { state: 'done', note: `改动已备份到 ${dir}，工作目录已删；原路径上又出现了一个新目录（不是这次清理的），没有动它，git 里的登记也留着` };
      }
      await withWorktreeLock(repo, () => dropWorktree(repo, item.path));
      return { state: 'done', note: `未提交的 ${item.files.length} 处改动（新增、修改、删除）已备份到 ${dir}（清单 ${BACKUP_MANIFEST}，文件在 ${BACKUP_PAYLOAD}/）；删了工作目录${kept}` };
    }
    // 干净的工作树：不加 --force（有改动 git 会拒绝，等于再兜一层底）；被忽略的文件随目录一起删
    await withWorktreeLock(repo, () => dropWorktree(repo, item.path));
    if (action === 'remove_keep_branch' || !item.branch) return { state: 'done', note: `删了工作目录${kept}` };
    const branchGone = await git(repo, ['branch', '-d', item.branch]).then(() => true, () => false);
    return { state: 'done', note: branchGone ? `删了工作目录和分支 ${item.branch}` : `删了工作目录；分支 ${item.branch} 没删：git 认为它还没合进当前分支（不用 -D）` };
  }

  /**
   * 备份：用户文件按相对路径复制到 dir/payload/，清单写到同级的 paldock-backup.json（二者永不同名）。
   * 清单逐项记新增、修改、删除（删除只记路径和状态）；只有删除时也建目录、写清单。
   * 删除原工作树之前自检：重新读原工作树的状态，清单的「路径 + 状态」集合必须和它完全一致，
   * payload 里每个文件逐字节（哈希）等于原件、也等于盘点时的内容，删除项不在 payload 里。任何一步不对都抛出，调用方保留原目录。
   */
  private async backup(item: CleanupItem, dir: string): Promise<void> {
    const copy = this.deps.copyFile ?? ((from: string, to: string) => copyFileSync(from, to));
    const payload = join(dir, BACKUP_PAYLOAD);
    // 只有删除改动时也要建目录、写清单（删除也是要还原的改动）
    mkdirSync(payload, { recursive: true });
    const entries: BackupEntry[] = [];
    for (const f of item.files) {
      if (f.state === 'deleted') {
        if (existsSync(join(item.path, f.path))) throw new Error(`${f.path} 盘点时是删除，现在又出现了`);
        entries.push({ path: f.path, state: 'deleted' });
        continue;
      }
      mkdirSync(dirname(join(payload, f.path)), { recursive: true });
      copy(join(item.path, f.path), join(payload, f.path));
      entries.push({ path: f.path, state: f.state === 'untracked' ? 'added' : 'modified', sha256: '' });
    }
    const manifest: BackupManifest = { version: 1, worktree: item.path, branch: item.branch, head: item.head, entries };
    // 用户文件全在 payload/ 里，清单放在它的同级：用户自己的 manifest.json 不会被覆盖
    writeFileSync(join(dir, BACKUP_MANIFEST), JSON.stringify(manifest, null, 2));
    // 写完清单后，按最终落盘的备份逐个核对：payload 里的内容和原件、和盘点时一致，删除项不在 payload 里
    const written = readBackupManifest(dir);
    for (const [i, entry] of written.entries.entries()) {
      const f = item.files[i]!;
      if (entry.path !== f.path) throw new Error(`清单第 ${i + 1} 项对不上（${entry.path}）`);
      if (entry.state === 'deleted') {
        if (existsSync(join(payload, entry.path))) throw new Error(`${entry.path} 是删除项，不该在备份里`);
        continue;
      }
      const source = digestOf(join(item.path, f.path));
      const copied = digestOf(join(payload, f.path));
      if (!copied || copied !== source || (f.digest !== undefined && f.digest !== source)) throw new Error(`${f.path} 的备份和原件对不上`);
      entry.sha256 = copied;
    }
    writeFileSync(join(dir, BACKUP_MANIFEST), JSON.stringify(written, null, 2));
    if (JSON.stringify(readBackupManifest(dir)) !== JSON.stringify(written)) throw new Error('备份清单写入后读回来对不上');
    await verifyBackup(dir, item.path);
  }

  /**
   * 按现在的分支和远端分支重新数「别处到达不了的提交」。和预览时不一样就返回跳过的原因，一样返回 null。
   * 分离 HEAD 时只有这条登记引用着 HEAD：预览时靠一个临时分支保住、执行前那个分支被删了，这里会发现。
   */
  private async commitRefsChanged(repo: string, item: CleanupItem): Promise<string | null> {
    if (!item.head) return null;
    const refs = (await readGit(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'])).split(/\r?\n/).filter(Boolean);
    const now = await uniqueCommitCount(repo, { path: item.path, head: item.head, branch: item.branch, locked: false, prunable: false }, refs);
    if (now === item.uniqueCommits) return null;
    return `预览后能保住这些提交的引用变了（预览时有 ${item.uniqueCommits} 个提交别处到达不了，现在 ${now} 个），已保留，请重新预览`;
  }

  /** 给分离 HEAD 建恢复分支并核实它指向这个提交；已有同名分支且指向别处就不建，报错。 */
  private async rescue(repo: string, item: CleanupItem): Promise<string> {
    const sha = item.head;
    if (!sha) throw new Error('没有 HEAD');
    const name = rescueBranchName(item.path, sha);
    const at = () => readGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}^{commit}`]).then((r) => r.trim(), () => null);
    const existing = await at();
    if (existing && existing !== sha) throw new Error(`分支 ${name} 已经存在，指向别的提交`);
    if (!existing) await git(repo, ['branch', name, sha]);
    if ((await at()) !== sha) throw new Error(`分支 ${name} 没有指向 ${sha.slice(0, 7)}`);
    return name;
  }

  /** 执行完在对话里留一句（桌面对话页和外部渠道都看得到），跳过的写明原因。 */
  private report(record: CleanupRecord): void {
    if (!record.sessionId) return;
    const lines = record.results
      .filter((r) => r.state !== 'kept' || record.scan.items.find((i) => i.path === r.path)?.category !== 'keep')
      .map((r) => `- ${basename(r.path)}：${CLEANUP_STATE_LABEL[r.state]}${r.note ? `，${r.note}` : ''}`);
    const count = (s: CleanupResult['state']) => record.results.filter((r) => r.state === s).length;
    const head = `工作目录清理完成：处理了 ${count('done')} 项，保留 ${count('kept')} 项${count('skipped') > 0 ? `，跳过 ${count('skipped')} 项` : ''}${count('failed') > 0 ? `，${count('failed')} 项出错` : ''}。`;
    this.deps.publish(this.deps.store.messages.append(record.sessionId, 'system', [head, ...lines].join('\n'), null, null, 'paldock').events);
  }
}
