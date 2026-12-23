import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 记忆库的备份（P5-12，监督审 M1 设计 V20）：只在换 octop-memory 版本前留一份，放在 `<root>/backups/<时间>-<旧版本>/`；
 * 最多留 2 份，14 天自动删。这里只管这一种；手动备份（storage-sqlite 的 backup.ts）里也有记忆库，由他自己删。
 */
export const MEMORY_BACKUP_KEEP = 2;
export const MEMORY_BACKUP_DAYS = 14;
const DAY_MS = 86_400_000;
const VERSION_FILE = 'engine-version';
const BACKUPS = 'backups';
/** 一个项目的库文件：proj-<项目>.db 和它的 -wal、-shm。 */
const PROJECT_FILE = /^proj-(.+)\.db(-wal|-shm)?$/;

export interface MemoryBackup {
  /** 目录名。 */
  name: string;
  /** 留下的时刻（ISO）。 */
  at: string;
  /** 到这一天自动删（ISO）。 */
  deleteAt: string;
  /** 里面有哪些项目。 */
  projects: string[];
}

const stampOf = (ms: number) => new Date(ms).toISOString().replaceAll(':', '-');
const msOf = (name: string) => Date.parse(name.slice(0, 24).replace(/T(\d\d)-(\d\d)-(\d\d)/, 'T$1:$2:$3'));

/** 现有的备份，新的在前；目录名认不出时刻的不算（不动它）。 */
export function memoryBackups(root: string): MemoryBackup[] {
  const dir = join(root, BACKUPS);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => Number.isFinite(msOf(name)) && statSync(join(dir, name)).isDirectory())
    .map((name) => {
      const ms = msOf(name);
      const projects = [...new Set(readdirSync(join(dir, name)).flatMap((f) => PROJECT_FILE.exec(f)?.[1] ?? []))];
      return { name, at: new Date(ms).toISOString(), deleteAt: new Date(ms + MEMORY_BACKUP_DAYS * DAY_MS).toISOString(), projects };
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** 只留新的 2 份，超过 14 天的删掉。 */
export function pruneMemoryBackups(root: string, nowMs: number): void {
  memoryBackups(root).forEach((b, i) => {
    if (i >= MEMORY_BACKUP_KEEP || Date.parse(b.deleteAt) <= nowMs) rmSync(join(root, BACKUPS, b.name), { recursive: true, force: true });
  });
}

/**
 * 起垫片之前调：上次记下的 octop-memory 版本和这次的不同、又有项目库时，先把库文件复制一份，再记下新版本。
 * 第一次（没记过版本）只记版本，不备份。回留下的目录名，没留回 null。
 */
export function backupOnVersionChange(root: string, version: string, nowMs: number): string | null {
  mkdirSync(root, { recursive: true });
  const file = join(root, VERSION_FILE);
  const before = existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
  let made: string | null = null;
  const dbs = readdirSync(root).filter((f) => PROJECT_FILE.test(f));
  if (before !== null && before !== version && dbs.length) {
    made = `${stampOf(nowMs)}-${before.replace(/[^\w.-]/g, '_')}`;
    const dir = join(root, BACKUPS, made);
    mkdirSync(dir, { recursive: true });
    for (const f of dbs) copyFileSync(join(root, f), join(dir, f));
  }
  if (before !== version) writeFileSync(file, `${version}\n`);
  pruneMemoryBackups(root, nowMs);
  return made;
}

/** 清掉一个项目的记忆时连备份里这个项目的文件一起删。 */
export function dropProjectBackups(root: string, project: string): void {
  for (const b of memoryBackups(root)) {
    const dir = join(root, BACKUPS, b.name);
    for (const f of readdirSync(dir)) if (PROJECT_FILE.exec(f)?.[1] === project) rmSync(join(dir, f), { force: true });
  }
}
