import { existsSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/** 数据比程序新：这份数据被更新版本的 PalDock 用过，旧代码在新结构上读写可能弄坏它，所以不打开。 */
export class NewerDataError extends Error {
  override readonly name = 'NewerDataError';

  constructor(
    readonly dataVersion: number,
    readonly appVersion: number,
  ) {
    super(
      `这份数据被更新版本的 PalDock 用过：数据库是第 ${dataVersion} 版，这个版本的 PalDock 只认到第 ${appVersion} 版。` +
        '为了不弄坏数据，这次没有打开，里面的内容没动。请装回原来用的版本或更新的版本。',
    );
  }
}

/**
 * 只读看一眼库记到第几版：不建表、不改日志模式；只读连接关的时候也不会把 -wal 并回库文件。
 * 文件还不在、还没有记录版本的表都算 0。
 * 原来没有 -wal、-shm 时，SQLite 的只读连接会建一个空的 -wal 和一个 -shm（共享内存索引）：看完删掉自己建的这两个，
 * 数据目录和看之前一样（-wal 只在还是空的时候删）。
 */
function storedVersion(path: string): number {
  if (!existsSync(path)) return 0;
  const created = [`${path}-wal`, `${path}-shm`].filter((side) => !existsSync(side));
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const table = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`).get();
    if (!table) return 0;
    return (db.prepare('SELECT max(version) AS v FROM schema_migrations').get() as { v: number | null }).v ?? 0;
  } finally {
    db.close();
    for (const side of created) if (existsSync(side) && (side.endsWith('-shm') || statSync(side).size === 0)) rmSync(side, { force: true });
  }
}

/** 打开前调：库比程序认得的最新一版新就抛 NewerDataError，什么都没打开、没写。 */
export function assertNotNewer(path: string, appVersion: number): void {
  const dataVersion = storedVersion(path);
  if (dataVersion > appVersion) throw new NewerDataError(dataVersion, appVersion);
}
