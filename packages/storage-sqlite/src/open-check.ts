import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// SQLite 主错误码：https://www.sqlite.org/rescode.html
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/**
 * 库坏了：不是数据库文件，或里面的页对不上。
 * checked：正式打开之前的检查查出来的，主库和 -wal 一个字节没变，可以直接说恢复。
 * 否则是打开以后读写时撞上的，还没从头查过：先让他重开一次，由启动时的检查来定，免得白丢备份之后的数据。
 */
export class DataDamagedError extends Error {
  override readonly name = 'DataDamagedError';

  constructor(checked: boolean, cause: unknown) {
    super(
      checked
        ? '数据库文件坏了，PalDock 已经停下，没有再往里写。数据库文件没有动过。请从最近的备份恢复，步骤见说明文档「从备份恢复」'
        : '读数据库时出错，像是文件坏了。PalDock 已经停下，没有再往里写。请先退出再打开 PalDock，它会从头查一遍：查出确实坏了会再告诉你，没查出就能照常用',
      { cause },
    );
  }
}

/** 这个目录以前用过，库却不在或是空的：不能悄悄新建，不然看着像数据全没了。 */
export class DataMissingError extends Error {
  override readonly name = 'DataMissingError';

  constructor(
    readonly dataRoot: string,
    readonly empty: boolean,
    /** 凭什么说用过，只进日志。 */
    readonly evidence: string,
  ) {
    super(
      `${dataRoot} 里以前有 PalDock 的数据，现在数据库${empty ? '是空的（0 字节）' : '不见了'}。没有新建空的，免得盖住原来的。` +
        '请把原来的 paldock.db 放回去，或者从最近的备份恢复，步骤见说明文档「从备份恢复」',
      { cause: new Error(`evidence: ${evidence}`) },
    );
  }
}

/** 是不是「库坏了」这类错。扩展错误码的低 8 位是主错误码。 */
export function isDamage(error: unknown): boolean {
  const code = (error as { errcode?: number } | null)?.errcode;
  return code !== undefined && [SQLITE_CORRUPT, SQLITE_NOTADB].includes(code & 0xff);
}

/** 启动途中的错：库坏了的（包括升级到一半才读到坏页的）换成 DataDamagedError，其余原样。 */
export function asDamage(error: unknown): unknown {
  if (error instanceof DataDamagedError) return error;
  return isDamage(error) || isDamage((error as Error | null)?.cause) ? new DataDamagedError(false, error) : error;
}

/** 里面有东西就说明用过的目录。logs 不算：桌面在服务启动之前就建它，第一次安装也有。 */
const USED_DIRS = ['backups', 'artifacts', 'worktrees', 'memory'];
/** 个人空间的目录：打开库以后服务才建，在就说明打开过，空的也算。 */
const PERSONAL_DIR = 'personal';
/** 服务成功打开库以后写的那一行（service.ts）。日志只留 14 天，所以只当兜底。 */
const OPENED_LINE = /^\S+ migration v\d+→v\d+/m;

/**
 * 库不在或是 0 字节时，看这个目录以前用没用过，用过就抛 DataMissingError。必须在打开库之前：
 * 一打开就新建了，旁边还有 -wal 的话 SQLite 会当成没用的删掉。
 * openedBefore 是桌面记下的「这个目录成功打开过」，最可靠；其余是老用户第一次升到这一版时的兜底。
 */
export function assertDataPresent(dataRoot: string, openedBefore = false): void {
  const file = join(dataRoot, 'paldock.db');
  const size = sizeOf(file);
  if (size) return;
  const evidence = openedBefore
    ? 'opened before'
    : sizeOf(`${file}-wal`)
      ? 'paldock.db-wal'
      : existsSync(join(dataRoot, PERSONAL_DIR))
        ? PERSONAL_DIR
        : (USED_DIRS.find((name) => entries(join(dataRoot, name)).length > 0) ?? openedLog(join(dataRoot, 'logs')));
  if (evidence) throw new DataMissingError(dataRoot, size === 0, evidence);
}

const sizeOf = (path: string) => statSync(path, { throwIfNoEntry: false })?.size;

function entries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

const openedLog = (dir: string) => entries(dir).find((name) => /^service-.+\.log$/.test(name) && OPENED_LINE.test(readFileSync(join(dir, name), 'utf8')));

/**
 * 只读打开看一眼。读写打开的连接关闭时会把留着的 -wal 并进主库，那就改了文件，所以判断都在正式打开之前用它做。
 * 只读连接会留下空的 -wal 和 -shm：看完把原来没有的删掉（数据根已加锁，没有别的连接）；
 * 原来就在的 -shm 留着，SQLite 可能改它：那是索引，不是数据，下次打开会按 -wal 重建。
 */
export function peek<T>(file: string, look: (db: DatabaseSync) => T): T {
  const left = [`${file}-wal`, `${file}-shm`].filter((path) => !existsSync(path));
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    return look(db);
  } catch (error) {
    throw isDamage(error) ? new DataDamagedError(true, error) : error;
  } finally {
    db?.close();
    for (const path of left) rmSync(path, { force: true });
  }
}

/** 从头到尾查一遍页对不对得上；坏了抛 DataDamagedError。同步执行，库大时要几秒。 */
export function assertSound(file: string): void {
  peek(file, (db) => {
    const problems = db.prepare('PRAGMA quick_check(5)').all().map((row) => String(row.quick_check));
    if (problems[0] !== 'ok') throw new DataDamagedError(true, new Error(problems.join('; ')));
  });
}
