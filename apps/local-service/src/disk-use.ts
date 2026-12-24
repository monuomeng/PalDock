import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import type { DiskUse, DiskUsePart } from '@paldock/contracts';
import { freeBytes } from '@paldock/storage-sqlite';

/** 数据目录第一层的名字归到哪一项；没列到的归「其余」。 */
const PARTS: readonly (readonly [part: DiskUsePart, belongs: (name: string) => boolean])[] = [
  ['database', (name) => /^paldock\.db(-wal|-shm)?$/.test(name)],
  ['backups', (name) => name === 'backups' || name === 'cleanup-backups'],
  ['worktrees', (name) => name === 'worktrees'],
  ['artifacts', (name) => name === 'artifacts'],
  ['logs', (name) => name === 'logs'],
  ['memory', (name) => name === 'memory'],
  ['personal', (name) => name === 'personal'],
];

const partOf = (name: string): DiskUsePart => PARTS.find(([, belongs]) => belongs(name))?.[0] ?? 'other';

/** 看着目录的时候文件被删了（工作目录在收、日志在换）：当成没有，不算「读不到」。 */
const isGone = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * 数据目录里各项占多少（P6-04）。一个一个地异步看，工作目录里几万个文件时本地服务照常应答。
 * 链接不跟进去（工作目录里的依赖可能连到别处）；没权限看的跳过，计进 unread。只读，不存。
 */
export async function diskUse(dataRoot: string): Promise<DiskUse> {
  const bytes: Record<DiskUsePart, number> = { database: 0, backups: 0, worktrees: 0, artifacts: 0, logs: 0, memory: 0, personal: 0, other: 0 };
  let unread = 0;
  const quietly = async (look: () => Promise<void>) => {
    try {
      await look();
    } catch (error) {
      if (!isGone(error)) unread++;
    }
  };
  /** 目录一层一层放进来，不递归：工作目录里的依赖可以很深。 */
  const pending: { dir: string; part: DiskUsePart | null }[] = [{ dir: dataRoot, part: null }];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { dir, part } = next;
    await quietly(async () => {
      for await (const entry of await opendir(dir)) {
        const path = join(dir, entry.name);
        const into = part ?? partOf(entry.name);
        if (entry.isDirectory()) pending.push({ dir: path, part: into });
        else if (entry.isFile()) await quietly(async () => void (bytes[into] += (await lstat(path)).size));
      }
    });
  }
  const free = freeBytes(dataRoot);
  return { bytes, unread, free: Number.isFinite(free) ? free : null, at: new Date().toISOString() };
}
