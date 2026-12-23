import { constants, copyFileSync, existsSync, mkdirSync, renameSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { asideDirName, beforeRebuildName, DB_FILES, type DataRepair } from '@paldock/contracts';
import { assertSound, DataDamagedError, DataMissingError, isDamage } from './open-check.js';

/** 恢复页上他点的那一步没做成（盘满、文件被占着）。untouched：数据和点之前一样；不是的话，halfway 写停在哪、接下来会怎样。 */
export class RepairFailedError extends Error {
  override readonly name = 'RepairFailedError';

  constructor(
    readonly untouched: boolean,
    cause: unknown,
    readonly halfway = '原来的文件没移完，都还在数据文件夹里，没有丢；再点一次会接着弄',
  ) {
    super((cause as Error).message, { cause });
  }
}

/** 这次检查的结果是恢复页上的哪一种；别的（比程序新等）没有可做的。 */
function seenAs(problem: unknown): DataRepair['seen'] | undefined {
  if (problem instanceof DataMissingError) return 'data_missing';
  if (problem instanceof DataDamagedError) return problem.kind === 'index' ? 'index_damaged' : 'damaged';
  return undefined;
}

/**
 * 恢复页上他点的那一步。problem 是这次启动检查抛的错：和他点的时候是同一种才动手，不是（比如他刚把好的库放回来、
 * 或者坏得更多了）就按 problem 原样抛。没做成抛 RepairFailedError。调用方要先拿到数据根的锁。
 * beforeStartOver：从头开始、确定要挪文件了，挪之前做的（忘掉外面的启动编号，P6-02）；没做成就不挪。
 */
export function repairData(dataRoot: string, repair: DataRepair, problem: unknown, beforeStartOver: () => void = () => {}): void {
  if (seenAs(problem) !== repair.seen) throw problem;
  if (repair.kind === 'start_over') {
    try {
      beforeStartOver();
    } catch (error) {
      throw new RepairFailedError(true, error);
    }
    return setAside(dataRoot, join(dataRoot, asideDirName(repair.stamp)));
  }
  if (repair.seen !== 'index_damaged') throw problem;
  const file = join(dataRoot, 'paldock.db');
  try {
    copyAside(file, join(dataRoot, 'backups', beforeRebuildName(repair.stamp)));
    rebuildIndex(file);
  } catch (error) {
    // 抄不成就没往下做；重建到一半不成由 SQLite 退回
    throw error instanceof DataDamagedError ? error : new RepairFailedError(true, error);
  }
}

/**
 * 原来的数据库移进一个文件夹留着，名字不变。先移进带 .partial 的，移完再改名：移到一半被结束，下次用同一个名字接着移，
 * 主库和它的 -wal 总在一起。主库先移：反过来停在一半，剩下的主库能打开，-wal 里的最后几条就悄悄没了。
 */
function setAside(dataRoot: string, dir: string): void {
  const names = DB_FILES.filter((name) => existsSync(join(dataRoot, name)));
  const partial = `${dir}.partial`;
  if (!names.length && !existsSync(partial)) return;
  const moved: string[] = [];
  try {
    mkdirSync(partial, { recursive: true });
    const taken = names.find((name) => existsSync(join(partial, name)));
    if (taken) throw new Error(`${join(partial, taken)} 已经有了`);
    for (const name of names) {
      renameSync(join(dataRoot, name), join(partial, name));
      moved.push(name);
    }
    renameSync(partial, dir);
  } catch (error) {
    throw new RepairFailedError(putBack(dataRoot, partial, moved), error);
  }
}

/** 移过去的移回来，主库最后；空了的文件夹删掉。返回是不是都回来了。 */
function putBack(dataRoot: string, partial: string, moved: string[]): boolean {
  try {
    for (const name of moved.reverse()) renameSync(join(partial, name), join(dataRoot, name));
  } catch {
    return false;
  }
  try {
    rmdirSync(partial);
  } catch {
    // 里面还有上次移进去的，或者没建成
  }
  return true;
}

/** 数据库原样抄一份（连同没并回的 -wal），抄完才改成正式名字；抄不成（盘满）就不重建。 */
function copyAside(file: string, dir: string): void {
  const partial = `${dir}.partial`;
  mkdirSync(partial, { recursive: true });
  try {
    for (const part of ['', '-wal']) {
      if (statSync(file + part, { throwIfNoEntry: false })?.size) copyFileSync(file + part, join(partial, `paldock.db${part}`), constants.COPYFILE_FICLONE);
    }
    renameSync(partial, dir);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
}

/** 从消息重建搜索索引，再从头查一遍；还是坏的就不再提重建，走恢复备份那条路。 */
function rebuildIndex(file: string): void {
  const db = new DatabaseSync(file);
  try {
    db.exec(`INSERT INTO messages_fts (messages_fts) VALUES ('rebuild')`);
  } catch (error) {
    throw isDamage(error) ? new DataDamagedError('rebuilt', error) : error;
  } finally {
    db.close();
  }
  try {
    assertSound(file);
  } catch (error) {
    throw error instanceof DataDamagedError ? new DataDamagedError('rebuilt', error.cause) : error;
  }
}
