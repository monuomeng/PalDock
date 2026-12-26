import { existsSync } from 'node:fs';
import { lstat, readdir, readlink, realpath, rm, rmdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { credentialTarget, dropWorktree, ignoredNow, parseStatus, readGit, reviewIgnored } from '@paldock/application';
import { backupNameOf, CHANNEL_PROVIDERS, DB_FILES, PERSONAL_DATA_DIR, RESTORE_JOURNAL, RESTORE_UNOPENED } from '@paldock/contracts';
import { acquireDataLock, isInside, LOCK_FILE, samePath } from '@paldock/platform';
import { peek } from '@paldock/storage-sqlite';

/**
 * 卸载时一起删数据（P6-08）。只认 PalDock 自己会放进数据目录的名字，候选从目录里现看，不认得的一律留着：
 * logs、memory 这些名字谁都会用，所以看的是里面的每一样；一样只有 PalDock 才有的都没有，就不是数据目录，什么都不删。
 * 从不删：个人空间、清理工作目录时留的备份、有没提交的改动或者查不了的工作目录、里面有连到别处的链接的。
 */

/** 手动备份单独算：那是他特意留的。 */
export type DataKind = 'worktree' | 'manual_backup' | 'backup' | 'old_database' | 'memory' | 'artifacts' | 'logs' | 'note' | 'database';

export interface DataItem {
  kind: DataKind;
  path: string;
  bytes: number;
}

export interface DataSurvey {
  /** 选了一起删会删的，照删的先后。 */
  items: DataItem[];
  /** 留下的：完整路径。 */
  personal: string | null;
  cleanupBackups: string | null;
  worktrees: string[];
  /** 不认得的、是链接的、看不了的。 */
  others: string[];
}

const STAMP = String.raw`[\dTZ-]{10,40}`;
type Known = readonly [name: RegExp, shape: 'file' | 'folder', kind: DataKind];
/** 数据目录第一层认得的。shape 对不上的（同名的链接、文件夹）不算。 */
const TOP: readonly Known[] = [
  [new RegExp(`^(${DB_FILES.map((name) => name.replaceAll('.', '\\.')).join('|')})$`), 'file', 'database'],
  [new RegExp(`^paldock-old-${STAMP}(\\.partial)?$`), 'folder', 'old_database'],
  [new RegExp(`^restore-${STAMP}\\.partial$`), 'folder', 'note'],
  [new RegExp(`^(${RESTORE_JOURNAL}|${RESTORE_UNOPENED}|restore-undone|upgrade-attempt\\.json)$`), 'file', 'note'],
];
/** 这几个文件夹里认得的。 */
const INSIDE: Readonly<Record<string, readonly Known[]>> = {
  memory: [
    [/^proj-.+\.db(-wal|-shm)?$/, 'file', 'memory'],
    [/^(engine-version|memshim\.pid)$/, 'file', 'memory'],
    [/^backups$/, 'folder', 'memory'],
  ],
  artifacts: [[/^(checks|outputs)$/, 'folder', 'artifacts']],
  logs: [
    [/^(service|desktop)-\d{4}-\d\d-\d\d\.log$/, 'file', 'logs'],
    [/^hosted$/, 'folder', 'logs'],
  ],
};
/** 只有 PalDock 才会放的：有一样，这里才是它的数据目录。 */
const OWN: readonly DataKind[] = ['database', 'old_database', 'manual_backup', 'backup'];
const ORDER: readonly DataKind[] = ['worktree', 'manual_backup', 'backup', 'old_database', 'memory', 'artifacts', 'logs', 'note', 'database'];

/** backups 里认得的：做好的、做到一半的（.partial）、删到一半的（.removing-）、重建索引前抄的。 */
function backupKind(name: string): DataKind | undefined {
  const whole = name.replace(/^\.removing-/, '').replace(/\.partial(-journal|-wal|-shm)?$/, '');
  const known = backupNameOf(whole);
  if (known?.kind === 'manual' && whole === name) return 'manual_backup';
  return known || new RegExp(`^before-rebuild-${STAMP}$`).test(whole) ? 'backup' : undefined;
}

/** 看一遍数据目录：删哪些、留哪些。只读。不是文件夹、看不了的抛错，由调用方按「留着」算。 */
export async function surveyData(dataRoot: string): Promise<DataSurvey> {
  const survey: DataSurvey = { items: [], personal: null, cleanupBackups: null, worktrees: [], others: [] };
  const take = async (kind: DataKind, path: string, shape: 'file' | 'folder') => {
    const bytes = await measure(path, shape);
    if (bytes === undefined) survey.others.push(path);
    else survey.items.push({ kind, path, bytes });
  };
  for (const name of (await readdir(dataRoot)).sort()) {
    const path = join(dataRoot, name);
    const known = TOP.find(([pattern]) => pattern.test(name));
    if (known) await take(known[2], path, known[1]);
    else if (name === PERSONAL_DATA_DIR) survey.personal = path;
    else if (name === 'cleanup-backups') survey.cleanupBackups = path;
    else if (name === 'backups' || name === 'worktrees' || Object.hasOwn(INSIDE, name)) {
      if (!(await lstat(path)).isDirectory()) {
        survey.others.push(path);
        continue;
      }
      for (const child of (await readdir(path)).sort()) {
        const at = join(path, child);
        const backup = name === 'backups' ? backupKind(child) : undefined;
        const inside = INSIDE[name]?.find(([pattern]) => pattern.test(child));
        if (backup) await take(backup, at, (await lstat(at)).isDirectory() ? 'folder' : 'file');
        else if (inside) await take(inside[2], at, inside[1]);
        else if (name !== 'worktrees') survey.others.push(at);
        else if (await nothingToLose(at)) await take('worktree', at, 'folder');
        else survey.worktrees.push(at);
      }
    } else if (!name.startsWith(LOCK_FILE) && name !== 'paldock.sock') survey.others.push(path);
  }
  if (!survey.items.some((item) => OWN.includes(item.kind))) survey.others.push(...survey.items.splice(0).map((item) => item.path));
  survey.items.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  return survey;
}

/** `git ls-files -v` 里他让 git 别看的文件：小写字母是 assume-unchanged，S 是 skip-worktree。改过也不会出现在 status 里。 */
const UNWATCHED = /(?:^|\0)(?:[a-z]|S) /;

/** 工作目录里的东西是不是全在分支上：没有改动、没有新文件，被忽略的都能重建，提交都在某个分支上。查不了算不是。 */
async function nothingToLose(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isDirectory()) return false;
    const ask = (...args: string[]) => readGit(path, args);
    // 自己的 .git 没了的话，git 会往上找到别的仓库
    if (!samePath(await realpath((await ask('rev-parse', '--show-toplevel')).trim()), await realpath(path))) return false;
    await ask('symbolic-ref', '-q', 'HEAD');
    if (UNWATCHED.test(await ask('ls-files', '-v', '-z'))) return false;
    const status = await ask('status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored');
    return parseStatus(status).changed.length === 0 && reviewIgnored(await ignoredNow(path, status)).total === 0;
  } catch {
    return false;
  }
}

/** 里面一共多大；不是该有的那种、或者里面有连到外面的链接，回 undefined。 */
async function measure(path: string, shape: 'file' | 'folder'): Promise<number | undefined> {
  let bytes = 0;
  const pending = [path];
  for (let at = pending.pop(); at; at = pending.pop()) {
    const stat = await lstat(at);
    if (at === path && !(shape === 'file' ? stat.isFile() : stat.isDirectory())) return undefined;
    if (stat.isSymbolicLink()) {
      if (!isInside(path, resolve(dirname(at), await readlink(at)))) return undefined;
    } else if (stat.isDirectory()) for (const name of await readdir(at)) pending.push(join(at, name));
    else bytes += stat.size;
  }
  return bytes;
}

/** 存在系统凭据库里的几项的名字。要在删数据库之前问；库读不了就只有飞书、Telegram 那两项。 */
export function credentialNames(dataRoot: string): string[] {
  const names = CHANNEL_PROVIDERS.map(credentialTarget);
  try {
    const rows = peek(join(dataRoot, DB_FILES[0]!), (db) => db.prepare('SELECT credential FROM inspection_sources WHERE credential IS NOT NULL').all());
    // 库里写的只当名字用，认得出是 PalDock 的才算
    return [...names, ...rows.map((row) => String(row.credential)).filter((name) => /^paldock\/github\/[\w-]+$/.test(name))];
  } catch {
    return names;
  }
}

/** done：left 是该删没删掉的；databaseGone：数据库不在了，本来就没有的也算。没做：另一个 PalDock 正用着这份数据。 */
export type DataRemoval = { done: true; left: string[]; databaseGone: boolean } | { done: false };

/**
 * 照他看过的那份清单删。先占住数据目录，再重新看一遍：这期间变了样的（新改了文件的工作目录）不删，也算进 left。
 * 数据目录本身是链接（他把数据搬到别的盘再连回来）时，只删里面认得的，链接和它指着的文件夹都留着。
 */
export async function removeData(dataRoot: string, agreed: DataSurvey, remove: (item: DataItem) => Promise<void> = removeItem): Promise<DataRemoval> {
  const lock = await acquireDataLock(dataRoot);
  if (!lock.acquired) return { done: false };
  const left: string[] = [];
  try {
    const now = new Set((await surveyData(dataRoot)).items.map(({ path }) => path));
    for (const item of agreed.items) {
      try {
        if (!existsSync(item.path)) continue;
        if (!now.has(item.path)) throw new Error('changed');
        await remove(item);
      } catch {
        left.push(item.path);
      }
    }
  } finally {
    lock.release();
  }
  for (const name of ['backups', 'worktrees', ...Object.keys(INSIDE), PERSONAL_DATA_DIR]) await rmdirEmpty(join(dataRoot, name));
  await rmdirEmpty(dataRoot);
  return { done: true, left, databaseGone: !DB_FILES.some((name) => existsSync(join(dataRoot, name))) };
}

async function removeItem({ kind, path }: DataItem): Promise<void> {
  if (kind !== 'worktree') return rm(path, { recursive: true, maxRetries: 3, retryDelay: 300 });
  // 让 git 删：仓库里的登记一起去掉；有没提交的改动它自己也会拒绝（不带 --force）
  const repo = (await readGit(path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
  await dropWorktree(repo, path);
}

/** 空的才删；是链接的不动。 */
async function rmdirEmpty(dir: string): Promise<void> {
  try {
    if ((await lstat(dir)).isDirectory()) await rmdir(dir);
  } catch {
    // 里面还有东西，或者本来就没有
  }
}
