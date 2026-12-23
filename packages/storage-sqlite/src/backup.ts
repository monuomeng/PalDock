import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import type { BackupResult } from '@paldock/contracts';
import type { Database } from './database.js';

export interface BackupOptions {
  dataRoot: string;
  now: Date;
  /** 写进清单的程序版本。 */
  program?: string | undefined;
  /** 桌面设置文件（在 userData，不在数据目录）；没有就不带。 */
  desktopSettings?: string | undefined;
}

/** 备份里的 backup.json。没有它的是 0.5.0-p5.7 及以前做的旧备份。 */
export interface BackupManifest {
  format: 1;
  program: string | null;
  /** 数据库第几版。 */
  database: number;
  at: string;
  contents: { database: { bytes: number }; artifacts: { files: number; bytes: number }; memory: { file: string; bytes: number }[]; desktopSettings: { bytes: number } | null };
  /** 没备份成的记忆库和原因。 */
  failedMemory: { file: string; reason: string }[];
}

/** 一个项目的记忆库；它的 -wal、-shm 不拷，内容由在线备份读进来。 */
const MEMORY_DB = /^proj-.+\.db$/;
const PARTIAL = '.partial';
const MANUAL = /^manual-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/;

/**
 * 手动备份到 <数据根>/backups/manual-<时间>/：主库、artifacts/、项目记忆、桌面设置和清单。
 * 先写到同名的 .partial，全做完再改名：看到 manual-<时间> 就是完整的一份。中途失败删掉这次写的半份。
 *
 * 次序有讲究：
 * - 产物先于主库：产物只增不改，先复制保证库里引用的文件都在备份中；
 * - 主库先于记忆：备份期间记忆写成了，主库那份里还排着队，恢复后按同一个 op_id 重放，不会丢。反过来主库说写好了、记忆里却没有。
 * 不在范围内：worktree、执行器原生会话、撤回留底、凭据（见 docs/ops/backup-and-uninstall.md）。
 */
export async function backupDataRoot(db: Database, { dataRoot, now, program, desktopSettings }: BackupOptions): Promise<BackupResult> {
  const path = join(dataRoot, 'backups', `manual-${now.toISOString().replace(/[:.]/g, '-')}`);
  const partial = path + PARTIAL;
  mkdirSync(partial, { recursive: true });
  try {
    const artifacts = join(dataRoot, 'artifacts');
    if (existsSync(artifacts)) cpSync(artifacts, join(partial, 'artifacts'), { recursive: true });
    await backup(db.raw, join(partial, 'paldock.db'));
    const memory = await backupMemory(join(dataRoot, 'memory'), join(partial, 'memory'));
    const settings = desktopSettings !== undefined && existsSync(desktopSettings);
    if (settings) copyFileSync(desktopSettings, join(partial, 'desktop-settings.json'));
    const manifest: BackupManifest = {
      format: 1,
      program: program ?? null,
      database: db.get<{ v: number }>('SELECT max(version) AS v FROM schema_migrations')!.v,
      at: now.toISOString(),
      contents: {
        database: { bytes: statSync(join(partial, 'paldock.db')).size },
        artifacts: sizeOf(join(partial, 'artifacts')),
        memory: memory.copied,
        desktopSettings: settings ? { bytes: statSync(join(partial, 'desktop-settings.json')).size } : null,
      },
      failedMemory: memory.failed,
    };
    writeFileSync(join(partial, 'backup.json'), JSON.stringify(manifest, null, 2));
    await renameWhenFree(partial, path);
    return { path, memory: memory.copied.length, memoryFailed: memory.failed.length, desktopSettings: settings };
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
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
      failed.push({ file, reason: (error as Error).message });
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
  const copy = new DatabaseSync(to, { readOnly: true });
  try {
    const { quick_check: result } = copy.prepare('PRAGMA quick_check(1)').get() as { quick_check: string };
    if (result !== 'ok') throw new Error(result);
  } finally {
    copy.close();
    // 只读打开 WAL 库会留下空的 -wal、-shm
    for (const suffix of ['-wal', '-shm']) rmSync(to + suffix, { force: true });
  }
}

/** Windows 上刚写完的文件可能正被杀毒软件扫着，目录改名会短暂被拒：等一会儿再试。 */
async function renameWhenFree(from: string, to: string): Promise<void> {
  for (let left = 5; ; left -= 1) {
    try {
      return renameSync(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (left === 0 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
      await sleep(300);
    }
  }
}

function sizeOf(dir: string): { files: number; bytes: number } {
  if (!existsSync(dir)) return { files: 0, bytes: 0 };
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  return { files: files.length, bytes: files.reduce((sum, f) => sum + statSync(join(f.parentPath, f.name)).size, 0) };
}

/** 晚于 since 的手动备份里有没有这个项目的记忆。忘掉时据此提醒他：备份要他自己删。 */
export function manualBackupHasMemory(dataRoot: string, workspaceId: string, since: string): boolean {
  const dir = join(dataRoot, 'backups');
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((name) => {
    const at = MANUAL.exec(name);
    return at !== null && `${at[1]}T${at[2]}:${at[3]}:${at[4]}.${at[5]}Z` > since && existsSync(join(dir, name, 'memory', `proj-${workspaceId}.db`));
  });
}
