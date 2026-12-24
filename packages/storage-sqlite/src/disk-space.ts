import { lstatSync, readdirSync, statfsSync } from 'node:fs';
import { join } from 'node:path';

/** 除了要写的，另外还要空着这么多：迁移、-wal、别的程序同时也在写。 */
const SPARE_BYTES = 64 * 1024 * 1024;

const megabytes = (bytes: number) => `${Math.ceil(bytes / 1024 / 1024)} MB`;

export class NoSpaceError extends Error {
  override readonly name = 'NoSpaceError';

  constructor(
    readonly need: number,
    readonly left: number,
  ) {
    super(`盘上的地方不够：要 ${megabytes(need)}，只剩 ${megabytes(left)}，还差 ${megabytes(need - left)}`);
  }
}

/** dir 所在的盘上还能写多少；问不出来（有的网络盘）当成够，写的时候真不够再报。 */
export function freeBytes(dir: string): number {
  try {
    const { bavail, bsize } = statfsSync(dir);
    return bavail * bsize;
  } catch {
    return Infinity;
  }
}

/** 动手之前先算：要往 dir 所在的盘上写 bytes，不够就抛 NoSpaceError。 */
export function assertSpace(dir: string, bytes: number, free: (dir: string) => number = freeBytes): void {
  const need = bytes + SPARE_BYTES;
  const left = free(dir);
  if (left < need) throw new NoSpaceError(need, left);
}

/** 文件或整个文件夹多大；没有的算 0。 */
export function sizeOf(path: string): number {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return 0;
  return stat.isDirectory() ? readdirSync(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0) : stat.size;
}

/** 盘满：SQLite 报 13，文件系统报 ENOSPC。 */
export const isDiskFull = (error: unknown): boolean => {
  const { errcode, code } = (error ?? {}) as { errcode?: number; code?: string };
  return code === 'ENOSPC' || (errcode !== undefined && (errcode & 0xff) === 13);
};
