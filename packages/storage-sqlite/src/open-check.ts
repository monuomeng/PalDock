import { accessSync, constants, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_FILES, PERSONAL_DATA_DIR, USED_DATA_DIRS } from '@paldock/contracts';

// SQLite 主错误码：https://www.sqlite.org/rescode.html
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/**
 * 库坏了的几种，窗口上的下一步不一样：
 * - checked：正式打开之前的检查查出来的，主库和 -wal 一个字节没变，可以直接说恢复；
 * - index：同样是查出来的，但坏的只有搜索索引，它能从消息重建，不用恢复备份；
 * - unchecked：打开以后读写时撞上的，还没从头查过。先从头查一遍再定，免得白丢备份之后的数据；
 * - backup：备份抄出来的那份没通过检查。抄是整页照抄，多半是原来的库坏了，也还没从头查过；
 * - rebuilt：重建过搜索索引，再查还是坏的。
 */
export type DamageKind = 'checked' | 'index' | 'unchecked' | 'backup' | 'rebuilt';

const DAMAGE_TEXT: Record<DamageKind, string> = {
  checked: '数据库文件坏了，PalDock 已经停下，没有再往里写。数据库文件没有动过。',
  index: '只有搜索索引坏了，没查出数据本身的问题。PalDock 已经停下，数据库文件没有动过。',
  unchecked: '读数据库时出错，像是文件坏了。PalDock 已经停下，没有再往里写。还没有从头查过。',
  backup: '备份做完检查了一遍，没通过，像是数据库文件坏了。这份没有留下，以前的备份没有动。PalDock 已经停下，没有再往里写。数据库本身还没有从头查过。',
  rebuilt: '搜索索引重建以后再查，数据库还是坏的。PalDock 已经停下。重建之前的数据库原样抄了一份，在 backups 文件夹里。',
};

/** 库坏了：不是数据库文件，或里面对不上。 */
export class DataDamagedError extends Error {
  override readonly name = 'DataDamagedError';

  constructor(
    readonly kind: DamageKind,
    cause: unknown,
  ) {
    super(DAMAGE_TEXT[kind], { cause });
  }
}

/** 库是什么样：没有这个文件、0 字节、是数据库但一张表都没有。 */
type Missing = 'gone' | 'zero' | 'blank';
const MISSING_TEXT: Record<Missing, string> = { gone: '不见了', zero: '是空的（0 字节）', blank: '里面什么都没有' };

/** 这个目录以前用过，库却不在或是空的：不能悄悄新建，不然看着像数据全没了。 */
export class DataMissingError extends Error {
  override readonly name = 'DataMissingError';

  constructor(
    readonly dataRoot: string,
    readonly found: Missing,
    /** 凭什么说用过，只进日志。 */
    readonly evidence: string,
  ) {
    super(
      `${dataRoot} 里以前有 PalDock 的数据，现在数据库${MISSING_TEXT[found]}。没有新建空的，免得盖住原来的。`,
      { cause: new Error(`evidence: ${evidence}`) },
    );
  }
}

/** 数据库文件不许写（从光盘、网盘拷回来的常带只读属性）。 */
export class DataReadOnlyError extends Error {
  override readonly name = 'DataReadOnlyError';

  constructor(path: string, cause: unknown) {
    super(`数据库写不进去：${basename(path)} 是只读的，或者没有权限。去掉只读以后再试一次。数据库文件没有动过。文件在：${path}`, { cause });
  }
}

/**
 * 正式打开之前看库文件能不能写。只读的库 SQLite 打得开、第一次写才报错，这时旁边已经留下同样只读的 -wal 和 -shm
 * （macOS、Linux 上量到的）：他把库改回能写也还是打不开。
 */
export function assertWritable(dataRoot: string): void {
  for (const path of DB_FILES.map((name) => join(dataRoot, name)).filter(existsSync)) {
    try {
      accessSync(path, constants.W_OK);
    } catch (error) {
      throw new DataReadOnlyError(path, error);
    }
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
  return isDamage(error) || isDamage((error as Error | null)?.cause) ? new DataDamagedError('unchecked', error) : error;
}

/** 服务成功打开库以后写的那一行（service.ts）。日志只留 14 天，所以只当兜底。 */
const OPENED_LINE = /^\S+ migration v\d+→v\d+/m;

/**
 * 库不在或是 0 字节时，看这个目录以前用没用过，用过就抛 DataMissingError。必须在打开库之前：
 * 一打开就新建了，旁边还有 -wal 的话 SQLite 会当成没用的删掉。
 * openedBefore 是桌面记下的「这个目录成功打开过」，最可靠；其余是老用户第一次升到这一版时的兜底。
 * blank：有这个文件，但看过了一张表都没有。这时旁边的 -wal 不算痕迹：里面没有提交过的东西，是第一次新建到一半被结束留下的。
 */
export function assertDataPresent(dataRoot: string, openedBefore = false, blank = false): void {
  const file = join(dataRoot, 'paldock.db');
  const size = fileSize(file);
  if (size && !blank) return;
  const evidence = openedBefore
    ? 'opened before'
    : !blank && fileSize(`${file}-wal`)
      ? 'paldock.db-wal'
      : existsSync(join(dataRoot, PERSONAL_DATA_DIR))
        ? PERSONAL_DATA_DIR
        : (USED_DATA_DIRS.find((name) => entries(join(dataRoot, name)).length > 0) ?? openedLog(join(dataRoot, 'logs')));
  if (evidence) throw new DataMissingError(dataRoot, blank ? 'blank' : size === 0 ? 'zero' : 'gone', evidence);
}

export const fileSize = (path: string) => statSync(path, { throwIfNoEntry: false })?.size;

/** 是数据库，但一张表都没有。 */
export const isBlank = (file: string) => peek(file, (db) => !db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get());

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
    throw isDamage(error) ? new DataDamagedError('checked', error) : error;
  } finally {
    db?.close();
    // -wal 里有东西的不是这里留下的（没加锁就调的脚本旁边，可能有别的连接刚写进去）
    for (const path of left) if (path.endsWith('-shm') || fileSize(path) === 0) rmSync(path, { force: true });
  }
}

/** 表和表之间有几处对不上（外键指着没有的行）；页都好的库也可能这样。 */
export const brokenLinks = (file: string): number => peek(file, (db) => db.prepare('PRAGMA foreign_key_check').all().length);

const MAX_PROBLEMS = 100;
/** 搜索索引自己的检查报的；它底下的页坏了报的是别的字，那种不算。 */
const INDEX_PROBLEM = /^fts5: .*"messages_fts"/s;

/** 从头到尾查一遍页对不对得上；坏了抛 DataDamagedError。同步执行，库大时要几秒。 */
export function assertSound(file: string): void {
  peek(file, (db) => {
    const problems = db.prepare(`PRAGMA quick_check(${MAX_PROBLEMS})`).all().map((row) => String(row.quick_check));
    if (problems[0] === 'ok') return;
    // 列满了就可能还有没列出来的，不能说「只有索引坏了」
    const kind = problems.length < MAX_PROBLEMS && problems.every((line) => INDEX_PROBLEM.test(line)) ? 'index' : 'checked';
    throw new DataDamagedError(kind, new Error(problems.slice(0, 5).join('; ')));
  });
}
