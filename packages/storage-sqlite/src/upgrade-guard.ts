import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { clearPartials, PARTIAL, renameWhenFree, UPGRADE_PARTIAL } from './backup.js';
import type { Database } from './database.js';
import { assertSpace, isDiskFull, NoSpaceError } from './disk-space.js';
import { assertSound, peek } from './open-check.js';

/** 库被更新的版本用过：结构不认识，不能打开，也不能迁移。 */
export class NewerDataError extends Error {
  override readonly name = 'NewerDataError';

  constructor(
    readonly found: number,
    readonly supported: number,
  ) {
    super(
      `这份数据被更新版本的 PalDock 用过：数据库是第 ${found} 版，现在这个版本只认到第 ${supported} 版。` +
        '为了不弄坏数据，这次没有打开，里面的内容没动。请装回原来用的那个版本，或者更新的版本',
    );
  }
}

/** 升级数据没成功：整体退回了升级前。step 是停在哪一版，没有就是停在升级前的备份。 */
export class UpgradeFailedError extends Error {
  override readonly name = 'UpgradeFailedError';

  constructor(
    readonly from: number,
    readonly step: number | undefined,
    readonly backupPath: string | undefined,
    cause: unknown,
  ) {
    super(upgradeFailedText(from, step, backupPath, cause), { cause });
  }
}

/** restored：库是刚从备份换进来的。装回旧版本接着用不对症，他要的是换回去（恢复页上有）。 */
export function upgradeFailedText(from: number, step: number | undefined, backupPath: string | undefined, cause: unknown, restored = false): string {
  const reason = `出错的原话：${cause instanceof Error ? cause.message : String(cause)}`;
  if (cause instanceof NoSpaceError) {
    return `升级数据前要先备份，${cause.message}。所以没有升级，数据还是第 ${from} 版。请腾出一些地方，再重新打开 PalDock`;
  }
  if (step === undefined) {
    return `升级数据前要先备份，备份没做成，所以没有升级，数据还是第 ${from} 版。请看看磁盘空间够不够，再重新打开 PalDock。${reason}`;
  }
  const full = isDiskFull(cause) ? '磁盘满了，请先腾出一些地方。' : '';
  if (from === 0) return `新建数据库没成功，停在升到第 ${step} 版那一步。${full}重新打开 PalDock 会再试一次。${reason}`;
  return (
    `升级数据没成功，停在升到第 ${step} 版那一步。数据已经退回升级前的第 ${from} 版` +
    `${backupPath ? `，升级前的备份在 ${backupPath}` : ''}。${full}${restored ? '' : '可以先装回原来的版本接着用；'}重新打开 PalDock 会再试一次。${reason}`
  );
}

/** 正式打开之前只读看一眼版本，比程序认得的新就抛 NewerDataError；没有库时是 0。 */
export function assertNotNewer(file: string, supported: number): number {
  if (!existsSync(file)) return 0;
  return peek(file, (db) => {
    const found = readVersion(db);
    if (found > supported) throw new NewerDataError(found, supported);
    return found;
  });
}

/** 备份里的库是第几版；读不出来的没有。immutable：不在备份旁边留下 -wal、-shm，没并进去的 -wal 不算。 */
export function versionOf(file: string): number | undefined {
  const url = pathToFileURL(file);
  url.searchParams.set('immutable', '1');
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(url, { readOnly: true });
    return readVersion(db);
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

function readVersion(db: DatabaseSync): number {
  if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`).get()) return 0;
  return (db.prepare('SELECT max(version) AS v FROM schema_migrations').get() as { v: number | null }).v ?? 0;
}

/** 上一次升级备份的是什么样的库；升级成功就删，留着说明那次没升完。 */
interface UpgradeAttempt {
  from: number;
  backup: string;
  size: number;
  mtimeMs: number;
  sha256: string;
}

const databaseFile = (db: Database) => db.get<{ file: string }>(`SELECT file FROM pragma_database_list WHERE name = 'main'`)!.file;
/** 和库放在一起，不放 backups：那里只有备份，设置里按个数显示。 */
export const UPGRADE_ATTEMPT = 'upgrade-attempt.json';
const attemptFile = (file: string) => join(dirname(file), UPGRADE_ATTEMPT);

/**
 * 升级前备份，盘上放不下就先停下说还差多少。上次没升成、库从那以后没变过，就用上次那份：
 * 服务出错会自动重启，每试一次多一份整库备份，几次就把磁盘占满。
 */
export async function backupBeforeUpgrade(db: Database, backupDir: string, from: number, now: Date, free?: (dir: string) => number): Promise<string> {
  // -wal 并进主库之后，主库的大小和修改时间才说得清内容变没变
  db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const file = databaseFile(db);
  const { size, mtimeMs } = statSync(file);
  // 别的程序正读着库时并不回去：后写的还在 -wal 里，主库看着没变，不能拿旧备份顶
  const walSize = statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0;
  const unmerged = walSize > 0;
  const last = unmerged ? undefined : readAttempt(file);
  let sha256: string | undefined;
  if (last && last.from === from && last.size === size && last.mtimeMs === mtimeMs && isGoodBackup(join(backupDir, last.backup), from)) {
    // 钟往回拨过、文件系统的时间粒度粗时，变过的库也可能对得上前几项：内容一样才算
    sha256 = await sha256Of(file);
    if (last.sha256 === sha256) return join(backupDir, last.backup);
  }

  // 备份目录可能指到别的盘；还没有时看数据目录
  assertSpace(existsSync(backupDir) ? backupDir : dirname(file), size + walSize, free);
  const name = `paldock-v${from}-${now.toISOString().replace(/[:.]/g, '-')}.db`;
  const path = join(backupDir, name);
  try {
    mkdirSync(backupDir, { recursive: true });
    clearPartials(backupDir, UPGRADE_PARTIAL);
    // 写到一半被结束时留下的带着 .partial，不会被当成好的
    await backup(db.raw, path + PARTIAL);
    await renameWhenFree(path + PARTIAL, path);
    sha256 ??= await sha256Of(file);
    writeFileSync(attemptFile(file), JSON.stringify({ from, backup: name, size, mtimeMs, sha256 } satisfies UpgradeAttempt));
  } catch (error) {
    // 没做完的备份不能用，留着只会被当成好的
    for (const left of [path, path + PARTIAL]) rmSync(left, { force: true });
    throw error;
  }
  return path;
}

/** 沿用上次那份之前从头查一遍：坏了、被清空了的不算，另外备份。 */
function isGoodBackup(path: string, from: number): boolean {
  if (!existsSync(path)) return false;
  try {
    assertSound(path);
    return peek(path, readVersion) === from;
  } catch {
    return false;
  }
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

function readAttempt(file: string): UpgradeAttempt | undefined {
  try {
    return JSON.parse(readFileSync(attemptFile(file), 'utf8')) as UpgradeAttempt;
  } catch {
    return undefined;
  }
}

/** 升级成功：那份备份照常留着，只是不再当成「没升完」。 */
export function forgetUpgradeAttempt(db: Database): void {
  rmSync(attemptFile(databaseFile(db)), { force: true });
}
