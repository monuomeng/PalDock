import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import type { BackupResult } from '@paldock/contracts';
import type { Database } from './database.js';
import { assertSpace, sizeOf } from './disk-space.js';
import { assertSound, DataDamagedError } from './open-check.js';

export interface BackupOptions {
  dataRoot: string;
  now: Date;
  /** 写进清单的程序版本。 */
  program?: string | undefined;
  /** 写进清单的电脑名：换一台电脑恢复时，桌面设置默认不带过去。 */
  computer?: string | undefined;
  /** 桌面设置文件（在 userData，不在数据目录）；没有就不带。 */
  desktopSettings?: string | undefined;
  /** 盘上还有多少地方（测试用）。 */
  free?: ((dir: string) => number) | undefined;
  /** 测试用：改成正式名字的那一步。 */
  rename?: ((from: string, to: string) => Promise<void>) | undefined;
}

/** 备份里的 backup.json。没有它的是 0.5.0-p5.7 及以前做的旧备份。 */
export interface BackupManifest {
  format: 1;
  program: string | null;
  /** 在哪台电脑上做的；0.6.0 以前的清单没有这一项。 */
  computer?: string | undefined;
  /** 数据库第几版。 */
  database: number;
  at: string;
  contents: { database: { bytes: number }; artifacts: { files: number; bytes: number }; memory: { file: string; bytes: number }[]; desktopSettings: { bytes: number } | null };
  /** 没备份成的记忆库和原因。 */
  failedMemory: { file: string; reason: string }[];
}

/** 一个项目的记忆库；它的 -wal、-shm 不拷，内容由在线备份读进来。 */
export const MEMORY_DB = /^proj-.+\.db$/;
export const PARTIAL = '.partial';
const STAMP = String.raw`\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z`;
/** 没做完的也算：里面可能已经抄进了记忆，下次备份才清。恢复备份时换下来的也有记忆，删到一半的也算。 */
const WITH_MEMORY = /^(?:\.removing-)?(?:manual|before-restore)-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z(?:\.partial)?$/;
/** 升级前备份的半份；写到一半被结束时，SQLite 的 -journal 也留在旁边。 */
export const UPGRADE_PARTIAL = new RegExp(`^paldock-v\\d+-${STAMP}\\.db\\.partial(-journal|-wal|-shm)?$`);
/** 我们自己写的各种半份，名字对不上的是别人放的，不动。 */
const ANY_PARTIAL = new RegExp(`${UPGRADE_PARTIAL.source}|^(manual|before-rebuild)-${STAMP}\\.partial$`);

/**
 * 手动备份到 <数据根>/backups/manual-<时间>/：主库、artifacts/、项目记忆、桌面设置和清单。
 * 先写到同名的 .partial，全做完再改名：看到 manual-<时间> 就是完整的一份。盘上放不下的不动手；中途失败删掉这次写的半份。
 * 主库抄完从头查一遍：抄是整页照抄，坏页也照抄，不查就会以为有好备份。没通过就按「库坏了」停下。
 *
 * 次序有讲究：
 * - 主库先于产物：产物只增不改，库里引用的文件那时都已经写好，后复制一定都在，最多多出几个没人引用的。反过来，复制完产物才写的那个，库里有引用、备份里没有文件；
 * - 主库先于记忆：备份期间记忆写成了，主库那份里还排着队，恢复后按同一个 op_id 重放，不会丢。反过来主库说写好了、记忆里却没有。
 * 不在范围内：worktree、执行器原生会话、撤回留底、凭据（见 docs/ops/backup-and-uninstall.md）。
 */
export async function backupDataRoot(db: Database, { dataRoot, now, program, computer, desktopSettings, free, rename = renameWhenFree }: BackupOptions): Promise<BackupResult> {
  const path = join(dataRoot, 'backups', `manual-${now.toISOString().replace(/[:.]/g, '-')}`);
  const partial = path + PARTIAL;
  if (existsSync(path)) throw new Error('这一刻已经有一份备份了，请再点一次');
  clearPartials(join(dataRoot, 'backups'), ANY_PARTIAL);
  assertSpace(dataRoot, ['paldock.db', 'paldock.db-wal', 'artifacts', 'memory'].reduce((sum, name) => sum + sizeOf(join(dataRoot, name)), 0), free);
  mkdirSync(partial, { recursive: true });
  let result: Omit<BackupResult, 'path' | 'named'>;
  try {
    await backup(db.raw, join(partial, 'paldock.db'));
    assertSound(join(partial, 'paldock.db'));
    const artifacts = join(dataRoot, 'artifacts');
    if (existsSync(artifacts)) cpSync(artifacts, join(partial, 'artifacts'), { recursive: true });
    const memory = await backupMemory(join(dataRoot, 'memory'), join(partial, 'memory'));
    const settings = desktopSettings !== undefined && existsSync(desktopSettings);
    if (settings) copyFileSync(desktopSettings, join(partial, 'desktop-settings.json'));
    const manifest: BackupManifest = {
      format: 1,
      program: program ?? null,
      ...(computer ? { computer } : {}),
      database: db.get<{ v: number }>('SELECT max(version) AS v FROM schema_migrations')!.v,
      at: now.toISOString(),
      contents: {
        database: { bytes: statSync(join(partial, 'paldock.db')).size },
        artifacts: folderSize(join(partial, 'artifacts')),
        memory: memory.copied,
        desktopSettings: settings ? { bytes: statSync(join(partial, 'desktop-settings.json')).size } : null,
      },
      failedMemory: memory.failed,
    };
    writeFileSync(join(partial, 'backup.json'), JSON.stringify(manifest, null, 2));
    result = { memory: memory.copied.length, memoryFailed: memory.failed.length, desktopSettings: settings };
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    if (!(error instanceof DataDamagedError)) throw error;
    const damaged = new DataDamagedError('backup', error.cause);
    // 收拾完再报：服务接到就马上退出
    db.onDamaged?.(damaged);
    throw damaged;
  }
  try {
    await rename(partial, path);
    return { path, named: true, ...result };
  } catch {
    // 内容是全的，只差名字：留着，下次备份时再改
    return { path: partial, named: false, ...result };
  }
}

/** 清掉以前中断的半份。手动备份里清单完整的是全做完、只差改名的那种：改成正式名字；还改不掉就先留着。 */
export function clearPartials(dir: string, ours: RegExp): void {
  for (const name of existsSync(dir) ? readdirSync(dir).filter((n) => ours.test(n)) : []) {
    const path = join(dir, name);
    if (!hasManifest(path)) {
      rmSync(path, { recursive: true, force: true });
      continue;
    }
    try {
      renameSync(path, path.slice(0, -PARTIAL.length));
    } catch {
      // 还被占着
    }
  }
}

/** 清单是最后写的：读得出来就说明前面的都做完了。 */
const hasManifest = (dir: string) => manifestOf(dir) !== undefined;

function manifestOf(dir: string): BackupManifest | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'backup.json'), 'utf8')) as BackupManifest;
    return manifest.format === 1 ? manifest : undefined;
  } catch {
    return undefined;
  }
}

/** 备份做完以后有没有被动过：个数和大小跟清单一样就算没有。没有清单的（旧备份、升级前的自动备份、换下来的）没法比，不算动过。 */
export function matchesManifest(dir: string): boolean {
  const contents = manifestOf(dir)?.contents;
  if (!contents) return true;
  const { files, bytes } = folderSize(join(dir, 'artifacts'));
  return files === contents.artifacts.files && bytes === contents.artifacts.bytes && sizeOf(join(dir, 'paldock.db')) === contents.database.bytes && contents.memory.every((m) => sizeOf(join(dir, 'memory', m.file)) === m.bytes);
}

/** 记忆进程可能正开着库：用另一条只读连接做在线备份，不用停它。一个项目的库坏了不挡别的，如实记下。 */
async function backupMemory(from: string, to: string): Promise<{ copied: { file: string; bytes: number }[]; failed: BackupManifest['failedMemory'] }> {
  const copied: { file: string; bytes: number }[] = [];
  const failed: BackupManifest['failedMemory'] = [];
  const files = existsSync(from) ? readdirSync(from).filter((f) => MEMORY_DB.test(f)).sort() : [];
  if (files.length) mkdirSync(to);
  for (const file of files) {
    const target = join(to, file);
    try {
      await copyDatabase(join(from, file), target);
      copied.push({ file, bytes: statSync(target).size });
    } catch (error) {
      rmSync(target, { force: true });
      failed.push({ file, reason: ((error instanceof DataDamagedError ? error.cause : error) as Error).message });
    }
  }
  return { copied, failed };
}

async function copyDatabase(from: string, to: string): Promise<void> {
  const source = new DatabaseSync(from, { readOnly: true, timeout: 5000 });
  try {
    // 一口气抄完：分批抄时，别的进程每写一次就要从头来
    await backup(source, to, { rate: 0x7fffffff });
  } finally {
    source.close();
  }
  assertSound(to);
}

const RENAME_TRIES = 20;
const RENAME_PAUSE_MS = 500;

/** Windows 上刚写完的文件可能正被杀毒软件扫着，改名会短暂被拒：隔一会儿再试，前后等 10 秒。 */
export async function renameWhenFree(from: string, to: string, rename = renameSync): Promise<void> {
  for (let left = RENAME_TRIES; ; left -= 1) {
    try {
      return rename(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (left === 0 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
      await sleep(RENAME_PAUSE_MS);
    }
  }
}

function folderSize(dir: string): { files: number; bytes: number } {
  if (!existsSync(dir)) return { files: 0, bytes: 0 };
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  return { files: files.length, bytes: files.reduce((sum, f) => sum + statSync(join(f.parentPath, f.name)).size, 0) };
}

/** 晚于 since 的手动备份（做到一半的也算）、恢复备份时换下来的那些里有没有这个项目的记忆。忘掉时据此提醒他：备份要他自己删。 */
export function manualBackupHasMemory(dataRoot: string, workspaceId: string, since: string): boolean {
  const dir = join(dataRoot, 'backups');
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((name) => {
    const at = WITH_MEMORY.exec(name);
    return at !== null && `${at[1]}T${at[2]}:${at[3]}:${at[4]}.${at[5]}Z` > since && existsSync(join(dir, name, 'memory', `proj-${workspaceId}.db`));
  });
}
