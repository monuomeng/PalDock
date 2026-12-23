import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkBeforeOpen, DataDamagedError, DataMissingError, Database, migrate, repairData, RepairFailedError } from './index.js';

const STAMP = '2026-12-23T10-00-00-000Z';
let dir: string;
let file: string;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'paldock-repair-'));
  file = join(dir, 'paldock.db');
  const db = Database.open(file);
  await migrate(db);
  for (let i = 0; i < 300; i++) db.run(`INSERT INTO messages (session_id, role, body, created_at) VALUES ('s', 'user', ?, 't')`, `第 ${i} 条：商城后台的报告 ${i * 7919}`);
  db.raw.exec(`INSERT INTO messages_fts (messages_fts) VALUES ('optimize')`);
  db.close();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** 把搜索索引的一个数据块清零：页结构是好的，消息也是好的。 */
function spoilIndex(): void {
  const db = Database.open(file);
  const { block } = db.get<{ block: Uint8Array }>('SELECT block FROM messages_fts_data WHERE id > 10 AND length(block) BETWEEN 1000 AND 4000 LIMIT 1')!;
  db.close();
  const bytes = readFileSync(file);
  const at = bytes.indexOf(block);
  expect(at).toBeGreaterThan(0);
  writeFileSync(file, bytes.fill(0, at, at + block.length));
}
/** 一张表的根页写坏。 */
function spoilTable(table: string): void {
  const db = Database.open(file);
  const { n } = db.get<{ n: number }>('SELECT rootpage AS n FROM sqlite_master WHERE name = ?', table)!;
  db.close();
  writeFileSync(file, readFileSync(file).fill(0x5a, (n - 1) * 4096, n * 4096));
}
const problem = () => {
  try {
    checkBeforeOpen(dir, { unclean: true, openedBefore: true });
  } catch (error) {
    return error;
  }
  return undefined;
};
const thrown = (fn: () => void) => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe('只重建搜索索引', () => {
  const rebuild = (found: unknown) => repairData(dir, { kind: 'rebuild_index', stamp: STAMP, seen: 'index_damaged' }, found);

  it('只有索引坏了：认得出来；先原样抄一份，重建后搜得到，消息一条不少', () => {
    spoilIndex();
    const before = readFileSync(file);
    const found = problem();
    expect(found).toMatchObject({ kind: 'index' });
    expect((found as Error).message).toContain('没查出数据本身的问题');
    expect(readFileSync(file).equals(before)).toBe(true);
    rebuild(found);
    expect(readFileSync(join(dir, 'backups', `before-rebuild-${STAMP}`, 'paldock.db')).equals(before)).toBe(true);
    expect(problem()).toBeUndefined();
    const db = Database.open(file);
    expect(db.get(`SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH '"商城后台"'`)).toEqual({ n: 300 });
    expect(db.get('SELECT count(*) AS n FROM messages')).toEqual({ n: 300 });
    db.close();
  });

  it.each([['消息表', 'messages'], ['别的表', 'tasks'], ['索引底下的页', 'messages_fts_data']])('%s也坏了：不当成只有索引坏，点了重建也不动手', (_name, table) => {
    spoilIndex();
    spoilTable(table);
    const before = readFileSync(file);
    const found = problem();
    expect(found).toMatchObject({ kind: 'checked' });
    expect(thrown(() => rebuild(found))).toBe(found);
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(readdirSync(dir)).toEqual(['paldock.db']);
  });

  it('重建以后还是坏的：改说恢复备份，抄的那份还在', () => {
    spoilIndex();
    const found = problem();
    // 查完到重建之间又坏了一张表
    spoilTable('messages');
    expect(thrown(() => rebuild(found))).toMatchObject({ kind: 'rebuilt' });
    expect(readdirSync(join(dir, 'backups'))).toEqual([`before-rebuild-${STAMP}`]);
  });

  it('抄不成（backups 建不了）：不重建，数据库不动', () => {
    spoilIndex();
    const before = readFileSync(file);
    const found = problem();
    writeFileSync(join(dir, 'backups'), '占着位置');
    expect(thrown(() => rebuild(found))).toBeInstanceOf(RepairFailedError);
    expect(readFileSync(file).equals(before)).toBe(true);
  });
});

describe('在这里从头开始', () => {
  const startOver = (found: unknown, seen: 'damaged' | 'data_missing' = found instanceof DataMissingError ? 'data_missing' : 'damaged') =>
    repairData(dir, { kind: 'start_over', stamp: STAMP, seen }, found);
  const old = `paldock-old-${STAMP}`;
  const inside = (name = old) => readdirSync(join(dir, name)).sort();

  it('坏了的库和旁边的 -wal 一起移进一个文件夹，名字和内容不变', () => {
    spoilTable('messages');
    writeFileSync(`${file}-wal`, 'wal');
    const before = readFileSync(file);
    startOver(new DataDamagedError('checked', undefined));
    expect(readdirSync(dir)).toEqual([old]);
    expect(inside()).toEqual(['paldock.db', 'paldock.db-wal']);
    expect(readFileSync(join(dir, old, 'paldock.db')).equals(before)).toBe(true);
  });

  it('库不见了：没有可移的，也不报错；0 字节的移开', () => {
    rmSync(file);
    const found = problem();
    expect(found).toBeInstanceOf(DataMissingError);
    startOver(found);
    expect(readdirSync(dir)).toEqual([]);
    writeFileSync(file, '');
    startOver(problem());
    expect(readdirSync(dir)).toEqual([old]);
    expect(inside()).toEqual(['paldock.db']);
  });

  it('上次移到一半被结束：接着移进同一个文件夹，主库和 -wal 还在一起', () => {
    mkdirSync(join(dir, `${old}.partial`));
    renameSync(file, join(dir, `${old}.partial`, 'paldock.db'));
    writeFileSync(`${file}-wal`, 'wal');
    startOver(problem());
    expect(readdirSync(dir)).toEqual([old]);
    expect(inside()).toEqual(['paldock.db', 'paldock.db-wal']);
  });

  it('移不动：移回原样再报，说得出原因', () => {
    spoilTable('messages');
    writeFileSync(`${file}-wal`, 'wal');
    // 里面已经有一个同名的：主库移进去以后，-wal 移不进
    mkdirSync(join(dir, `${old}.partial`, 'paldock.db-wal'), { recursive: true });
    const before = readFileSync(file);
    const error = thrown(() => startOver(new DataDamagedError('checked', undefined)));
    expect(error).toBeInstanceOf(RepairFailedError);
    expect((error as RepairFailedError).untouched).toBe(true);
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(existsSync(`${file}-wal`)).toBe(true);
  });

  it('他点的时候是一种，再查是另一种（比如换成了只坏索引的库）：不动手，按新的来', () => {
    spoilIndex();
    const found = problem();
    expect(found).toMatchObject({ kind: 'index' });
    for (const seen of ['damaged', 'data_missing'] as const) expect(thrown(() => startOver(found, seen))).toBe(found);
    rmSync(file);
    const gone = problem();
    expect(thrown(() => startOver(gone, 'damaged'))).toBe(gone);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('别的原因停下的（比如库比程序新）：不动', () => {
    const other = new Error('newer');
    expect(thrown(() => startOver(other))).toBe(other);
    expect(readdirSync(dir)).toEqual(['paldock.db']);
  });
});
