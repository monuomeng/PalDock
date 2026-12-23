import { constants, copyFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { asideDbName, beforeRebuildName, type DataRepair } from '@paldock/contracts';
import { assertSound, DataDamagedError, DataMissingError, isDamage } from './open-check.js';

const PARTS = ['', '-wal', '-shm'];

/**
 * 恢复页上他点的那一步。problem 是这次启动检查抛的错：和他点的对得上才动手，对不上（比如他刚把好的库放回来、
 * 或者坏得更多了）就按 problem 原样抛。调用方要先拿到数据根的锁。
 */
export function repairData(dataRoot: string, repair: DataRepair, problem: unknown): void {
  const file = join(dataRoot, 'paldock.db');
  if (repair.kind === 'rebuild_index') {
    if (!(problem instanceof DataDamagedError) || problem.kind !== 'index') throw problem;
    copyAside(file, join(dataRoot, 'backups', beforeRebuildName(repair.stamp)));
    return rebuildIndex(file);
  }
  if (!(problem instanceof DataDamagedError) && !(problem instanceof DataMissingError)) throw problem;
  setAside(file, join(dataRoot, asideDbName(repair.stamp)));
}

/** 原来的数据库改名留着。旁边的 -wal 要一起改：留下的话会被当成新库的。有一个改不动就全改回来，不把一份库拆成两处。 */
function setAside(file: string, to: string): void {
  const moved: string[] = [];
  try {
    for (const part of PARTS.filter((p) => existsSync(file + p))) {
      renameSync(file + part, to + part);
      moved.push(part);
    }
  } catch (error) {
    for (const part of moved) renameSync(to + part, file + part);
    throw error;
  }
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
