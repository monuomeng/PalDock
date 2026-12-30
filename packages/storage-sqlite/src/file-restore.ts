import { randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { backupNameOf, beforeRestoreName, DataRestore, DB_FILES, RESTORE_JOURNAL as JOURNAL, RESTORE_UNOPENED, UnopenedRestore, type MemoryAfterRestore, type MemoryTombstone, type RestoreMark } from '@paldock/contracts';
import { matchesManifest, MEMORY_DB, PARTIAL, renameWhenFree } from './backup.js';
import { assertSpace, sizeOf } from './disk-space.js';
import { MIGRATIONS } from './migrations/index.js';
import { assertSound, brokenLinks, DataDamagedError, peek } from './open-check.js';
import { RepairFailedError } from './repair.js';
import { assertNotNewer, NewerDataError, versionOf } from './upgrade-guard.js';

/** 换到一半、已经换回来的记号：等桌面告诉他了才删。 */
const UNDONE = 'restore-undone';
const STAGING = /^restore-[\dTZ-]{10,40}\.partial$/;
const stagingName = (stamp: string) => `restore-${stamp}${PARTIAL}`;

/** 换到哪一步了，开始改名之前写下，换完删掉。old：要换下来的，fresh：要放进来的（数据目录里的相对路径）。 */
interface Journal extends UnopenedRestore {
  old: string[];
  fresh: string[];
}

/** 换到哪了的记录读不懂，或者写着不归这里管的文件：照着搬会动到别的东西，所以什么都不动，也不打开数据库。 */
export class RestoreJournalError extends Error {
  override readonly name = 'RestoreJournalError';

  constructor(path: string, cause: unknown) {
    super(`恢复记录读不懂，没有动任何文件：${path}`, { cause });
  }
}


export interface RestoreOptions {
  /** 盘上还有多少地方（测试用）。 */
  free?: (dir: string) => number;
  /** 测试用：改名的那一步。 */
  rename?: (from: string, to: string) => Promise<void>;
}

/**
 * 从 backups 里的一份备份恢复（P6-02 包 3）。先把备份拷到数据目录旁边、从头查过，再一口气改名换进来：
 * 盘满、备份坏、比程序新都发生在动他的数据之前。换下来的放进 backups/before-restore-<时间>/，名字不变，不删。
 * 改名之前写一份换到哪了的记录；中途失败当场换回来，被结束的下次启动由 undoHalfRestore 换回来。
 * 换完把记录改名成 RESTORE_UNOPENED 留着，打开了由调用方 restoreOpened 删。
 * 升级前的自动备份只有数据库，产物和记忆保持现在的样子；手动备份里没有的那几样也一样。
 * 调用方要先拿到数据根的锁，库还没打开。没做成抛 RepairFailedError。
 */
export async function restoreBackup(dataRoot: string, { backup, stamp, broken }: DataRestore, { free, rename = renameWhenFree }: RestoreOptions = {}): Promise<void> {
  const staging = join(dataRoot, stagingName(stamp));
  const aside = join(dataRoot, 'backups', beforeRestoreName(stamp));
  let journal: Journal;
  try {
    // 换下来的不能盖掉以前换下来的
    if (existsSync(aside)) throw new Error(`${beforeRestoreName(stamp)} 已经有了，请再点一次`);
    const source = locate(dataRoot, backup);
    const parts = partsOf(source);
    assertSpace(dataRoot, parts.reduce((sum, p) => sum + sizeOf(p.from), 0) + upgradeCopy(parts[0]!.from), free);
    mkdirSync(staging);
    for (const { from, to } of parts) {
      mkdirSync(dirname(join(staging, to)), { recursive: true });
      copyIn(from, join(staging, to));
    }
    const brokenLinks = checkStaged(join(staging, 'paldock.db'));
    // 都落了盘才开始换：不然刚换完就断电，记录写着换好了，产物和记忆却是空的
    flushAll(staging);
    const fresh = parts.map((p) => p.to);
    // 上一次换进来的还没打开过：他原来的数据是更早换下来的那份，不是这次要换下来的
    const last = unopenedRestore(dataRoot);
    const original = last ? { original: last.original, broken: last.broken } : { original: beforeRestoreName(stamp), broken };
    journal = { op: randomUUID(), backup, stamp, ...original, ...(matchesManifest(source) ? {} : { altered: true }), ...(brokenLinks ? { brokenLinks } : {}), old: replacedBy(dataRoot, fresh), fresh };
  } catch (error) {
    remove(staging);
    throw new RepairFailedError(true, naming(dataRoot, error));
  }
  try {
    await writeJournal(join(dataRoot, JOURNAL), journal);
    for (const name of journal.old) await move(join(dataRoot, name), join(aside, name), rename);
    for (const name of journal.fresh) await move(join(staging, name), join(dataRoot, name), rename);
    // 记录改了名才算换完
    await renameWhenFree(join(dataRoot, JOURNAL), join(dataRoot, RESTORE_UNOPENED));
  } catch (error) {
    // 换回去要时间，先看清现在是谁占着
    const cause = naming(dataRoot, error);
    let back = true;
    try {
      await undoHalfRestore(dataRoot, rename);
      restoreUndone(dataRoot);
    } catch {
      back = false;
    }
    throw new RepairFailedError(back, cause, '文件换到一半，下次启动会先换回原来的');
  }
  remove(staging);
}

/**
 * 上次恢复换到一半（断电、被结束）：换回原来的，返回有没有换。没换到一半的只清掉拷到一半的备份。每一步都能重复做。
 * 临时文件夹里没有了的，就是已经放进数据目录的那份。记录读不懂抛 RestoreJournalError；文件被占着、换不回来抛 RepairFailedError，记录留着，下次接着换。
 */
export async function undoHalfRestore(dataRoot: string, rename: NonNullable<RestoreOptions['rename']> = renameWhenFree): Promise<boolean> {
  const path = join(dataRoot, JOURNAL);
  const half = existsSync(path);
  if (half) {
    const { stamp, old, fresh } = readJournal(path);
    const staging = join(dataRoot, stagingName(stamp));
    const aside = join(dataRoot, 'backups', beforeRestoreName(stamp));
    try {
      for (const name of fresh) if (existsSync(join(dataRoot, name)) && !existsSync(join(staging, name))) await move(join(dataRoot, name), join(staging, name), rename);
      for (const name of old) if (existsSync(join(aside, name))) await move(join(aside, name), join(dataRoot, name), rename);
      await renameWhenFree(path, join(dataRoot, UNDONE));
    } catch (error) {
      throw new RepairFailedError(false, naming(dataRoot, error), '上次恢复换到一半，要先换回原来的才能打开；数据都还在，再打开一次会接着换');
    }
    for (const dir of [join(aside, 'memory'), aside]) removeEmpty(dir);
  }
  remove(`${path}.tmp`);
  for (const name of existsSync(dataRoot) ? readdirSync(dataRoot).filter((n) => STAGING.test(n)) : []) remove(join(dataRoot, name));
  return half;
}

/** 有一次恢复没做完、已经换回来了，还没告诉过他。问一次就算告诉了。 */
export function restoreUndone(dataRoot: string): boolean {
  const path = join(dataRoot, UNDONE);
  if (!existsSync(path)) return false;
  remove(path);
  return true;
}

/** 换进来的这份成功打开了：不用再记着。删不动回 false，下次打开再删。 */
export function restoreOpened(dataRoot: string): boolean {
  return remove(join(dataRoot, RESTORE_UNOPENED));
}

/**
 * 换进来以后记录还在的那一次（作废过没有记在库里，见 RestoreStorePort.voided）；没有记录为空。
 * 时间会碰巧一样（时钟往回调、按两秒记时间的盘），加上文件号：两份记录同时在过，文件号就不会一样。
 */
export function unopenedRestoreMark(dataRoot: string): RestoreMark | null {
  const file = statSync(join(dataRoot, RESTORE_UNOPENED), { throwIfNoEntry: false, bigint: true });
  if (!file) return null;
  const last = unopenedRestore(dataRoot);
  return { id: last ? (last.op ?? last.stamp) : null, file: `${file.mtimeNs / 1_000_000n}-${file.ino}-${file.size}` };
}

/** 换进来还没成功打开过的那份有什么要说的：和它自己的清单对不上、里面有几处互相对不上。 */
export function unopenedRestoreFaults(dataRoot: string): Pick<UnopenedRestore, 'altered' | 'brokenLinks'> {
  const { altered, brokenLinks } = unopenedRestore(dataRoot) ?? {};
  return { ...(altered ? { altered } : {}), ...(brokenLinks ? { brokenLinks } : {}) };
}

/** 一份备份里表和表之间有几处对不上，恢复之前给他看；读不了的不算（换之前会从头查，那时再说）。 */
export function brokenLinksIn(dataRoot: string, backup: string): number {
  try {
    return brokenLinks(partsOf(locate(dataRoot, backup))[0]!.from);
  } catch {
    return 0;
  }
}

/** 换进来还没成功打开过的，是从哪一份备份来的（ISO 时刻）。 */
export function unopenedRestoreAt(dataRoot: string): string | null {
  const last = unopenedRestore(dataRoot);
  return last ? backupNameOf(last.backup)!.at : null;
}

/**
 * 恢复以后对记忆要看的：现在有哪几个项目的记忆文件；换下来的那份库里忘掉了、文件里还没清干净的有哪些。
 * 记忆文件跟着备份一起换了的，忘掉的照备份那时的算（确认框里说过会回来）。他自己换的文件、那份库坏了：说不准，读得出来的照样算上。
 */
export function memoryAfterRestore(dataRoot: string): MemoryAfterRestore {
  const dir = join(dataRoot, 'memory');
  const projects = existsSync(dir) ? readdirSync(dir).filter((name) => MEMORY_DB.test(name)).map((name) => name.slice('proj-'.length, -'.db'.length)) : [];
  const last = unopenedRestore(dataRoot);
  if (!last) return { projects, forgotten: [], unsure: true };
  try {
    if (partsOf(locate(dataRoot, last.backup)).some((p) => p.to.startsWith('memory'))) return { projects, forgotten: [], unsure: false };
    return { projects, forgotten: forgottenIn(dataRoot, last), unsure: last.broken === true };
  } catch {
    return { projects, forgotten: [], unsure: true };
  }
}

const forgottenIn = (dataRoot: string, last: UnopenedRestore): MemoryTombstone[] =>
  peek(join(dataRoot, 'backups', last.original ?? beforeRestoreName(last.stamp), 'paldock.db'), (db) =>
    // 069 以前的库还没有这张表
    db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'memory_tombstones'`).get()
      ? (db.prepare('SELECT memory_id AS memoryId, workspace_id AS workspaceId, forgotten_at AS forgottenAt, op_id AS opId FROM memory_tombstones WHERE clean = 0').all() as unknown as Omit<MemoryTombstone, 'clean'>[]).map((t) => ({ ...t, clean: false }))
      : [],
  );

function unopenedRestore(dataRoot: string): UnopenedRestore | undefined {
  try {
    return UnopenedRestore.parse(JSON.parse(readFileSync(join(dataRoot, RESTORE_UNOPENED), 'utf8')));
  } catch {
    return undefined;
  }
}

/** 启动时没人看着，照着记录搬之前先验：只能是数据库的三个文件、产物文件夹、记忆库，都在数据目录里面。 */
function readJournal(path: string): Pick<Journal, 'stamp' | 'old' | 'fresh'> {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Journal;
    const stamp = DataRestore.shape.stamp.parse(raw.stamp);
    for (const list of [raw.old, raw.fresh]) if (!Array.isArray(list) || !list.every(isOurs)) throw new Error('unexpected file name');
    return { stamp, old: raw.old, fresh: raw.fresh };
  } catch (error) {
    throw new RestoreJournalError(path, error);
  }
}

function isOurs(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  if (DB_FILES.includes(name) || name === 'artifacts') return true;
  const parts = name.split(/[\\/]/);
  return parts.length === 2 && parts[0] === 'memory' && MEMORY_DB.test(withoutSidecar(parts[1]!));
}

/** 备份的数据库比程序旧，打开时会先抄一份升级前备份，也要地方。坏的读不出版本，后面从头查时再说。 */
const upgradeCopy = (file: string) => ((versionOf(file) ?? Infinity) < MIGRATIONS.at(-1)!.version ? sizeOf(file) : 0);

/** 只认 backups 下面真实的文件或文件夹：名字对得上，它自己和里面的都不是链接。 */
function locate(dataRoot: string, backup: string): string {
  const root = join(dataRoot, 'backups');
  const path = join(root, backup);
  if (!backupNameOf(backup)) throw new Error('不是 PalDock 的备份');
  if (!existsSync(path)) throw new Error('这份备份不在了');
  if (!realpathSync(path).startsWith(realpathSync(root) + sep)) throw new Error('这份备份不在 backups 文件夹里，是一个链接');
  return path;
}

interface Part {
  from: string;
  /** 放到数据目录里的哪（相对路径）。 */
  to: string;
}

/** 这份备份里有哪几样要换进来。记忆一个项目一个库，按库换：文件夹里别的东西不动。 */
function partsOf(source: string): Part[] {
  const folder = lstatSync(source).isDirectory();
  const within = (name: string) => ({ from: join(source, name), to: name });
  const parts = folder
    ? [
        within('paldock.db'),
        ...['paldock.db-wal', 'artifacts'].filter((name) => existsSync(join(source, name))).map(within),
        ...memoryFiles(join(source, 'memory')).map((name) => ({ from: join(source, 'memory', name), to: join('memory', name) })),
      ]
    : [{ from: source, to: 'paldock.db' }];
  if (!existsSync(parts[0]!.from)) throw new Error('这份备份里没有数据库');
  for (const { from } of parts) refuseLinks(from);
  return parts;
}

/** 记忆库和它旁边的 -wal、-shm。 */
const memoryFiles = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((name) => MEMORY_DB.test(withoutSidecar(name))) : []);
const withoutSidecar = (name: string) => name.replace(/-(wal|shm)$/, '');

/** 数据目录里要换下来的：数据库三个文件一起；备份里有产物、记忆的，现在的产物、所有记忆库也换下来。 */
function replacedBy(dataRoot: string, fresh: readonly string[]): string[] {
  const names = [...DB_FILES];
  if (fresh.includes('artifacts')) names.push('artifacts');
  if (fresh.some((name) => name.startsWith('memory'))) names.push(...memoryFiles(join(dataRoot, 'memory')).map((name) => join('memory', name)));
  return names.filter((name) => existsSync(join(dataRoot, name)));
}

const linkError = (path: string) => new Error(`备份里的 ${path} 是一个链接，不能用`);

function refuseLinks(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw linkError(path);
  if (stat.isDirectory()) for (const name of readdirSync(path)) refuseLinks(join(path, name));
}

/**
 * 拷好的那份从头查一遍，版本不能比程序新；再落盘。返回表和表之间有几处对不上：不拦，只告诉他。
 * 他现在用着的数据要是本来就有，每一份备份都会有，拦了就一份也恢复不了。
 */
function checkStaged(file: string): number {
  try {
    assertNotNewer(file, MIGRATIONS.at(-1)!.version);
    assertSound(file);
  } catch (error) {
    if (error instanceof NewerDataError) throw new Error(`这份备份是更新版本的 PalDock 做的：数据库是第 ${error.found} 版，现在这个版本只认到第 ${error.supported} 版`, { cause: error });
    throw error instanceof DataDamagedError ? new Error('这份备份的数据库也是坏的，换更早的一份', { cause: error }) : error;
  }
  flush(file);
  return brokenLinks(file);
}

/** 写完整、落了盘才算有这份记录：半份的会读不懂，换不回来。 */
async function writeJournal(path: string, journal: Journal): Promise<void> {
  writeFileSync(`${path}.tmp`, JSON.stringify(journal));
  flush(`${path}.tmp`);
  await renameWhenFree(`${path}.tmp`, path);
}

/** 一个一个拷：cpSync 拷文件夹时出错，Windows 上只报得出目标文件夹，错误码也不对。前面查过没有链接，查完到这里之间可能被换成了，拷每一个之前再认一遍。 */
function copyIn(from: string, to: string): void {
  const stat = lstatSync(from);
  if (stat.isSymbolicLink()) throw linkError(from);
  if (!stat.isDirectory()) return copyFileSync(from, to);
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) copyIn(join(from, name), join(to, name));
}

/** 收拾用过的临时文件。Windows 上可能正被杀毒软件扫着：删不动就留给下次启动，数据已经换好（或换回来）了，不能为这个算没做成。 */
function remove(path: string): boolean {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    return true;
  } catch {
    return false;
  }
}

/** 动不了是因为被别的程序占着的，说清是哪一个文件；别的错误原样。 */
function naming(dataRoot: string, error: unknown): unknown {
  const { code, path } = error as NodeJS.ErrnoException;
  if (!path || !(code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')) return error;
  // 文件夹里有文件开着时，系统只说改不了文件夹的名、没有权限
  const folder = lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  const busy = folder ? busyIn(path) : code === 'EBUSY' ? path : undefined;
  if (busy) return new Error(`${relative(dataRoot, busy)} 被别的程序占着，关掉那个程序再试。出错的原话：${(error as Error).message}`, { cause: error });
  return folder ? new Error(`${relative(dataRoot, path)} 里有文件被别的程序开着，或者没有权限。出错的原话：${(error as Error).message}`, { cause: error }) : error;
}

/** 文件夹里第一个被占着的文件：改成它自己现在的名字，什么都不变，占着的会被拒。 */
function busyIn(dir: string): string | undefined {
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile()) continue;
    try {
      renameSync(path, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EBUSY') return path;
    }
  }
  return undefined;
}

/** 文件夹里每个文件都落盘。Windows 上只读的文件打不开来落盘，跳过：不能为这个恢复不了。 */
function flushAll(path: string): void {
  if (lstatSync(path).isDirectory()) {
    for (const name of readdirSync(path)) flushAll(join(path, name));
    return;
  }
  try {
    flush(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
  }
}

function flush(file: string): void {
  // Windows 上能写才让落盘，别的系统只读也行
  const fd = openSync(file, process.platform === 'win32' ? 'r+' : 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

async function move(from: string, to: string, rename: (from: string, to: string) => Promise<void>): Promise<void> {
  mkdirSync(dirname(to), { recursive: true });
  await rename(from, to);
}

function removeEmpty(dir: string): void {
  try {
    rmdirSync(dir);
  } catch {
    // 不在，或者里面还有别的
  }
}

