import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, parse } from 'node:path';
import { CodedError, type ProjectSetupView } from '@paldock/contracts';
import { FIRST_COMMIT_MESSAGE, isSkippedDir, MANY_FILES, projectNameProblem, secretsToCommit, setupSteps, suggestedIgnore, type FolderState } from '@paldock/domain';
import { isInside, isSystemDirectory, realOrNearest, samePath } from '@paldock/platform';
import { git, GitError, gitDirOf, gitReason, headCommit, IDENTITY } from './git.js';
import { errorText } from './util.js';

/**
 * 添加项目（AU-16）：看文件夹、按你确认的做初始化或第一次提交、新建空项目。
 * 只看（inspect）不改任何东西，所以「取消」不会留下改动；做的时候重新看一遍，和你确认时不一样就不做。
 * 报错都写「怎么办」。
 */

/** 你确认时看到的：状态、要写的忽略规则、点名的密钥文件、要提交的文件数。现在算出来不一样就不做。 */
export type ConfirmedSetup = Pick<ProjectSetupView, 'ignore' | 'secrets' | 'fileCount'> & { state: Exclude<FolderState, 'repo'> };

const bad = (message: string) => new CodedError('bad_request', message);

/** 文件夹得存在，返回真实路径。 */
function existing(path: string): string {
  if (!isAbsolute(path) || !existsSync(path) || !statSync(path).isDirectory()) {
    throw bad('找不到这个文件夹：它可能被移动或删掉了。重新选一次，或者用「新建项目」建一个');
  }
  // 比较前统一成真实路径：Windows 临时目录常是 8.3 短名（RUNNER~1），macOS 的 /var 是 /private/var 的链接，
  // 而 git 返回的是长名、真实路径（CI 实测）
  return realOrNearest(path);
}

/** 哪些位置不能当项目：不存在、和 PalDock 数据目录重叠、系统目录。返回真实路径。 */
function checkPlace(path: string, dataRoot: string): string {
  return checkTarget(existing(path), dataRoot);
}

function checkTarget(full: string, dataRoot: string): string {
  const data = realOrNearest(dataRoot);
  if (isInside(data, full) || isInside(full, data)) throw bad('这个文件夹和 PalDock 自己的数据目录重叠，助手在这里干活会改到 PalDock 的数据。请换一个文件夹');
  if (isSystemDirectory(full)) throw bad('这是系统文件夹，助手在这里改东西可能弄坏系统。请选你自己的项目文件夹，或者新建一个项目');
  return full;
}

/**
 * 文件夹现在是什么样（已经做过位置检查）。只有 git 明说「不是仓库」才算普通文件夹：
 * 别的失败（例如 git 认为文件夹归属可疑）照实报，不能当普通文件夹去初始化。在别的仓库里面的子文件夹直接报「选仓库根目录」。
 */
async function stateOf(full: string): Promise<FolderState> {
  let root: string;
  try {
    // 固定成英文输出：按「不是仓库」这句判断，不受用户系统语言影响
    root = (await git(full, ['rev-parse', '--show-toplevel'], 60_000, { LC_ALL: 'C', LANGUAGE: 'C' })).trim();
  } catch (error) {
    if (error instanceof GitError && /not a git repository/i.test(error.stderr)) {
      // git 认不出、但文件夹里已经有 .git（损坏或不完整的仓库）：不能当普通文件夹去初始化，失败撤销时会连它一起删掉
      if (existsSync(join(full, '.git'))) throw bad('这里有一个 git 认不出的 .git，可能是损坏的仓库。PalDock 不会动它：请先自己修好或者移走，再选一次');
      return 'folder';
    }
    const reason = error instanceof GitError ? gitReason(error.stderr) : String(error);
    throw bad(`git 读不了这个文件夹（${reason}）。按 git 的提示处理好（例如文件夹归属不对时把它加进 safe.directory）再选一次`);
  }
  if (!samePath(realOrNearest(root), full)) throw bad(`你选的是仓库里的子文件夹。项目要选仓库根目录：${root}`);
  return (await headCommit(full).then(() => true, () => false)) ? 'repo' : 'no_commit';
}

/** 已有项目的登记：必须是有提交的仓库根目录。 */
export async function checkExistingRepo(path: string, dataRoot: string): Promise<string> {
  const full = checkPlace(path, dataRoot);
  const state = await stateOf(full);
  if (state === 'folder') throw bad('这个文件夹还不是 git 仓库。PalDock 可以帮你初始化：先告诉你要做什么，你确认后再做');
  // 没有任何提交就无法建 worktree，登记时就说清楚，而不是等执行时才失败（用户实测）
  if (state === 'no_commit') throw bad('这个仓库还没有任何提交，助手没法从它开工作区。PalDock 可以帮你做第一次提交：先列出要做的事，你确认后再做');
  return full;
}

/** 看一下文件夹：现在的状态、要做的事（只读，不改任何东西）。 */
export async function inspectFolder(path: string, dataRoot: string): Promise<ProjectSetupView> {
  const full = checkPlace(path, dataRoot);
  const state = await stateOf(full);
  if (state === 'repo') return { path: full, state, steps: [], ignore: [], secrets: [], fileCount: 0 };
  refuseWholeDisk(full);
  let top: string[];
  try {
    top = readdirSync(full);
  } catch {
    throw bad('读不了这个文件夹里有什么（可能没有权限）。换一个你自己的文件夹，或者给它读写权限后再选');
  }
  const existingIgnore = readIgnore(full);
  const ignore = suggestedIgnore(top, existingIgnore);
  const fileCount = countFiles(full, [...ignore, ...ignoredDirs(existingIgnore)]);
  const secrets = secretsToCommit(top, [...ignore, ...(existingIgnore ?? '').split(/\r?\n/)]);
  const steps = setupSteps({ state, ignore, hasGitignore: existingIgnore !== null, secrets, fileCount, hasIdentity: await hasIdentity(full) });
  return { path: full, state, steps, ignore, secrets, fileCount };
}

/** 主目录、磁盘根整个初始化成仓库会把所有文件纳入：只拦这种整片的。 */
function refuseWholeDisk(full: string): void {
  if (samePath(full, realOrNearest(homedir())) || samePath(full, parse(full).root)) {
    throw bad('这是你的用户主目录或磁盘根目录，整个变成 git 仓库会把里面所有文件都纳入。请选具体的项目文件夹，或者新建一个项目');
  }
}

/** 已有的 .gitignore 内容；没有为 null。 */
function readIgnore(dir: string): string | null {
  try {
    return readFileSync(join(dir, '.gitignore'), 'utf8');
  } catch {
    return null;
  }
}

/** 已有 .gitignore 里写成「目录名/」的简单规则（node_modules/ 之类），数文件时一并跳过；复杂的通配不解析，只影响数目。 */
function ignoredDirs(text: string | null): string[] {
  return (text ?? '').split(/\r?\n/).flatMap((l) => {
    const m = /^\/?([^/*?![#\s][^/*?[]*)\/$/.exec(l.trim());
    return m ? [`${m[1]}/`] : [];
  });
}

/** 数要提交的文件（跳过 .git 和忽略的目录），数到 MANY_FILES 就停。 */
function countFiles(root: string, ignore: readonly string[]): number {
  let count = 0;
  const walk = (dir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (count >= MANY_FILES) return;
      if (e.isDirectory()) {
        if (!isSkippedDir(e.name, ignore)) walk(join(dir, e.name));
      } else count++;
    }
  };
  walk(root);
  return count;
}

/** 这个位置的 git 配了提交人没有（读到的是全局和仓库配置合起来的结果）。 */
async function hasIdentity(cwd: string): Promise<boolean> {
  const get = (key: string) => git(cwd, ['config', '--get', key]).then((v) => v.trim() !== '', () => false);
  const [name, email] = await Promise.all([get('user.name'), get('user.email')]);
  return name && email;
}

/** 改文件前记下原样，失败时按相反顺序恢复。 */
type Undo = (() => void)[];

/** 记下一个文件现在的内容（不存在就记「删掉」），返回恢复它的办法。 */
function keep(file: string): () => void {
  const before = existsSync(file) ? readFileSync(file) : null;
  return () => (before === null ? rmSync(file, { force: true }) : writeFileSync(file, before));
}

/**
 * 按你确认过的做：普通文件夹先 git init，按建议新建或补 .gitignore，然后做第一次提交。
 * 现在要做的事和你确认时看到的不一样（期间别人初始化过、提交过、文件变了）就不做，请你重新看。
 * 中途失败时撤掉这次的改动：新建的 .git、.gitignore 的原样、暂存区的原样。
 */
export async function initializeFolder(path: string, dataRoot: string, confirmed: ConfirmedSetup): Promise<string> {
  const view = await inspectFolder(path, dataRoot);
  if (view.state !== confirmed.state || view.fileCount !== confirmed.fileCount || view.ignore.join('\n') !== confirmed.ignore.join('\n') || view.secrets.join('\n') !== confirmed.secrets.join('\n')) {
    throw new CodedError('conflict', '文件夹和你确认时不一样了（可能刚初始化、提交过，或者文件有变化），请重新看一下要做的事');
  }
  const undo: Undo = [];
  try {
    if (view.state === 'folder') {
      const dotGit = join(view.path, '.git');
      // 撤销只删这一次确实新建的 .git（看一下时已经拒绝了原有的，这里再守一道）
      if (existsSync(dotGit)) throw new CodedError('conflict', '文件夹里刚出现了一个 .git，请重新看一下要做的事');
      undo.push(() => rmSync(dotGit, { recursive: true, force: true }));
      await git(view.path, ['init', '-q']);
    }
    await firstCommit(view.path, view.ignore, undo);
  } catch (error) {
    for (const restore of undo.reverse()) restore();
    throw bad(`第一次提交没做成，已撤掉这次的改动。看一下原因，处理好后再试：${errorText(error)}`);
  }
  return view.path;
}

/** 写或补 .gitignore、全部加进来、做第一次提交；没配提交人时用 PalDock 署名。改动前的原样记进 undo。 */
async function firstCommit(repo: string, ignore: readonly string[], undo: Undo): Promise<void> {
  if (ignore.length > 0) {
    const file = join(repo, '.gitignore');
    const before = readIgnore(repo);
    undo.push(keep(file));
    const lead = before && !before.endsWith('\n') ? `${before}\n` : (before ?? '');
    writeFileSync(file, `${lead}${ignore.join('\n')}\n`);
  }
  undo.push(keep(join(gitDirOf(repo), 'index')));
  await git(repo, ['add', '-A'], 300_000);
  const identity = (await hasIdentity(repo)) ? [] : IDENTITY;
  await git(repo, [...identity, 'commit', '-q', '--allow-empty', '-m', FIRST_COMMIT_MESSAGE], 300_000);
}

/** 新建空项目：在 parent 下建 name 文件夹，写 README 和建议的 .gitignore，初始化并做第一次提交。失败时整个文件夹删掉。 */
export async function createProject(parent: string, rawName: string, dataRoot: string): Promise<string> {
  const problem = projectNameProblem(rawName);
  if (problem) throw bad(problem);
  const name = rawName.trim();
  // 父文件夹可以包着数据目录（例如数据目录在 D:\\software 下），只看新文件夹本身
  const target = checkTarget(join(existing(parent), name), dataRoot);
  if (existsSync(target)) throw bad(`「${name}」已经存在了。换个名字，或者用「选已有的文件夹」把它加进来`);
  mkdirSync(target);
  try {
    writeFileSync(join(target, 'README.md'), `# ${name}\n`);
    await git(target, ['init', '-q']);
    await firstCommit(target, suggestedIgnore([], null), []);
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw bad(`新建项目没做成，已删掉建了一半的文件夹。看一下原因，处理好后再试：${errorText(error)}`);
  }
  return realOrNearest(target);
}
