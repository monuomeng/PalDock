import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asDamage, checkBeforeOpen, DataDamagedError, DataMissingError, DataReadOnlyError, Database, MIGRATIONS, NewerDataError, migrate, openStore, UpgradeFailedError } from './index.js';

const LATEST = MIGRATIONS.at(-1)!.version;
let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'paldock-open-'));
  file = join(dir, 'paldock.db');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const put = (path: string, text = 'x') => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};
/** 每个文件的内容和修改时间：多一个、少一个、改一个字节都看得出来。 */
const snapshot = () =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
      .map((f) => [f, `${createHash('sha256').update(readFileSync(f)).digest('hex')} ${statSync(f).mtimeMs}`]),
  );
const caught = (fn: () => void) => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
};

async function makeDb(version = LATEST): Promise<void> {
  const db = Database.open(file);
  await migrate(db, { migrations: MIGRATIONS.filter((m) => m.version <= version) });
  db.close();
}
/** 把一张表的根页写坏：别的都好，平时打开看不出来。 */
function spoilPage(table: string): void {
  const db = Database.open(file);
  const { rootpage } = db.get<{ rootpage: number }>('SELECT rootpage FROM sqlite_master WHERE name = ?', table)!;
  const { page_size: size } = db.get<{ page_size: number }>('PRAGMA page_size')!;
  db.close();
  const bytes = readFileSync(file);
  bytes.fill(0x5a, (rootpage - 1) * size, rootpage * size);
  writeFileSync(file, bytes);
}

describe('该有数据却没有', () => {
  const TRACES: [string, () => void][] = [
    ['备份', () => put('backups/paldock-v70-x.db')],
    ['证据文件', () => put('artifacts/checks/a.txt')],
    ['工作目录', () => put('worktrees/w/a.txt')],
    ['个人空间（空的也算）', () => void mkdirSync(join(dir, 'personal'))],
    ['记忆', () => put('memory/proj-w.db')],
    ['成功打开过的日志', () => put('logs/service-2026-12-20.log', '2026-12-20T01:00:00.000Z starting (pid 1)\n2026-12-20T01:00:01.000Z migration v70→v70, interrupted runs: 0\n')],
    ['还没并回的 -wal', () => put('paldock.db-wal', 'wal')],
  ];
  describe.each([['不存在', undefined], ['0 字节', '']])('库%s', (_name, content) => {
    it.each(TRACES)('有%s：停下，什么都不新建、不删', (_trace, leave) => {
      leave();
      if (content !== undefined) put('paldock.db', content);
      const before = snapshot();
      const error = caught(() => checkBeforeOpen(dir));
      expect(error).toBeInstanceOf(DataMissingError);
      expect((error as Error).message).toContain(content === undefined ? '不见了' : '0 字节');
      expect(snapshot()).toEqual(before);
    });

    it('桌面记着打开过：目录是空的也停下', () => {
      if (content !== undefined) put('paldock.db', content);
      expect(caught(() => checkBeforeOpen(dir, { openedBefore: true }))).toBeInstanceOf(DataMissingError);
    });
  });

  it('全新的目录、空的子目录、只有没成功打开过的日志：照常新建', async () => {
    checkBeforeOpen(dir);
    for (const name of ['backups', 'artifacts']) mkdirSync(join(dir, name));
    put('logs/service-2026-12-20.log', '2026-12-20T01:00:00.000Z starting (pid 1)\n2026-12-20T01:00:01.000Z start failed (error): 说到 migration v70→v70 的一句\n');
    put('logs/desktop-2026-12-20.log', '2026-12-20T01:00:00.000Z x\n');
    checkBeforeOpen(dir);
    (await openStore(dir)).close();
  });

  it.each(TRACES.filter(([name]) => !name.includes('-wal')))('库里一张表都没有、又有%s：也停下，不当新库', (_trace, leave) => {
    leave();
    const db = Database.open(file);
    db.raw.exec('CREATE TABLE x (a); DROP TABLE x');
    db.close();
    expect(statSync(file).size).toBeGreaterThan(0);
    const before = snapshot();
    const error = caught(() => checkBeforeOpen(dir));
    expect(error).toBeInstanceOf(DataMissingError);
    expect((error as Error).message).toContain('里面什么都没有');
    expect(snapshot()).toEqual(before);
  });

  it('第一次新建到一半被结束，留下没有表的库和没提交的 -wal：照常新建', async () => {
    const script = `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA cache_size = 5; BEGIN IMMEDIATE; CREATE TABLE half (x TEXT)');
      for (let i = 0; i < 500; i++) db.prepare('INSERT INTO half VALUES (?)').run('x'.repeat(2000));
      process.kill(process.pid, 'SIGKILL');`;
    spawnSync(process.execPath, ['-e', script, file]);
    expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);
    checkBeforeOpen(dir);
    (await openStore(dir)).close();
  });

  it('库好好的：有没有痕迹、记没记着都照常', async () => {
    await makeDb();
    put('backups/x.db');
    checkBeforeOpen(dir);
    checkBeforeOpen(dir, { openedBefore: true });
  });
});

describe('库坏了', () => {
  it.each<[string, () => void]>([
    ['不是数据库', () => writeFileSync(file, '这不是数据库'.repeat(3000))],
    ['被截断', () => writeFileSync(file, readFileSync(file).subarray(0, 40_000))],
    ['第 2 页以后全坏', () => writeFileSync(file, readFileSync(file).fill(0x5a, 4096))],
  ])('%s：平时启动就认得出，文件一个字节没动，也不留 -wal、-shm', async (_name, spoil) => {
    await makeDb();
    spoil();
    const before = snapshot();
    const error = caught(() => checkBeforeOpen(dir));
    expect(error).toBeInstanceOf(DataDamagedError);
    expect((error as Error).message).toContain('数据库文件没有动过');
    expect(error).toMatchObject({ kind: 'checked' });
    expect(snapshot()).toEqual(before);
    // 直接打开也是同一种错
    await expect(openStore(dir)).rejects.toBeInstanceOf(DataDamagedError);
    expect(snapshot()).toEqual(before);
  });

  it('只坏一页：上次没正常退出时查得出；正常退出过的不查', async () => {
    await makeDb();
    spoilPage('messages');
    const before = snapshot();
    const checking = vi.fn();
    checkBeforeOpen(dir, { checking });
    expect(checking).not.toHaveBeenCalled();
    expect(caught(() => checkBeforeOpen(dir, { unclean: true, checking }))).toBeInstanceOf(DataDamagedError);
    expect(checking).toHaveBeenCalledOnce();
    expect(snapshot()).toEqual(before);
  });

  it('只坏一页、又要升级：升级之前就查出来，不留备份', async () => {
    await makeDb(70);
    spoilPage('messages');
    const before = snapshot();
    expect(caught(() => checkBeforeOpen(dir))).toBeInstanceOf(DataDamagedError);
    expect(snapshot()).toEqual(before);
  });

  it('备份放回来了、旧的 -wal 没移走：没有锁文件也从头查，停下，文件都不动；移走 -wal 就能用', async () => {
    await makeDb();
    const backup = join(dir, 'backup.db');
    const talk = (from: number, to: number) => `WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM n WHERE i < ${to})
      INSERT INTO messages (session_id, role, body, created_at) SELECT 'c', 'user', '第 ' || i || ' 条' || hex(randomblob(500)), 't' FROM n`;
    const db = Database.open(file);
    db.raw.exec(`INSERT INTO sessions (id, kind, role, created_at) VALUES ('c', 'main', 'coordinator', 't'); ${talk(1, 1000)}; PRAGMA wal_checkpoint(TRUNCATE)`);
    copyFileSync(file, backup);
    // 备份以后又用了一阵，大部分已经并进主库；最后几条还在 -wal 里就断电了
    db.raw.exec(`${talk(1001, 4000)}; PRAGMA wal_checkpoint(TRUNCATE); ${talk(4001, 4020)}`);
    copyFileSync(`${file}-wal`, join(dir, 'old-wal'));
    db.close();
    copyFileSync(backup, file);
    copyFileSync(join(dir, 'old-wal'), `${file}-wal`);

    const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
    expect(caught(() => checkBeforeOpen(dir))).toBeInstanceOf(DataDamagedError);
    expect(hash(file)).toBe(hash(backup));
    expect(hash(`${file}-wal`)).toBe(hash(join(dir, 'old-wal')));

    for (const part of ['-wal', '-shm']) rmSync(file + part, { force: true });
    checkBeforeOpen(dir, { unclean: true });
    const store = await openStore(dir);
    expect(store.db.get('SELECT count(*) AS n FROM messages')).toEqual({ n: 1000 });
    store.close();
  });

  it('强行结束留下的 -wal：查的时候主库和 -wal 都不动', async () => {
    await makeDb();
    const crashed = join(dir, 'crashed');
    mkdirSync(crashed);
    const db = Database.open(file);
    db.run(`INSERT INTO sessions (id, kind, role, created_at) VALUES ('c', 'main', 'coordinator', 't')`);
    for (const suffix of ['', '-wal']) copyFileSync(file + suffix, join(crashed, `paldock.db${suffix}`));
    db.close();
    const hash = () => ['', '-wal'].map((s) => createHash('sha256').update(readFileSync(join(crashed, `paldock.db${s}`))).digest('hex'));
    const before = hash();
    checkBeforeOpen(crashed, { unclean: true });
    expect(hash()).toEqual(before);
    const store = await openStore(crashed);
    expect(store.db.get(`SELECT id FROM sessions WHERE id = 'c'`)).toEqual({ id: 'c' });
    store.close();
  });

  it('好的库查完照常打开；比程序新的先说版本，不去查', async () => {
    await makeDb();
    checkBeforeOpen(dir, { unclean: true });
    (await openStore(dir)).close();
    const db = Database.open(file);
    db.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)', LATEST + 1, 'future', 't');
    db.close();
    const checking = vi.fn();
    expect(caught(() => checkBeforeOpen(dir, { unclean: true, checking }))).toBeInstanceOf(NewerDataError);
    expect(checking).not.toHaveBeenCalled();
  });

  it('跑着的时候读到坏页：通知一次出错的调用，调用本身照样抛错；别的错不通知', async () => {
    await makeDb();
    spoilPage('messages');
    const db = Database.open(file);
    const damaged = vi.fn();
    db.onDamaged = damaged;
    expect(() => db.run('INSERT INTO runs (id) VALUES (NULL)')).toThrow();
    expect(damaged).not.toHaveBeenCalled();
    expect(() => db.all('SELECT * FROM messages')).toThrow(/malformed/);
    expect(damaged).toHaveBeenCalledOnce();
    db.close();
  });

  it('启动途中的错：坏页（带扩展码的也算）、升级时读到坏页归这一类，别的原样', () => {
    const corrupt = Object.assign(new Error('x'), { errcode: 779 });
    expect(asDamage(corrupt)).toBeInstanceOf(DataDamagedError);
    expect((asDamage(corrupt) as Error).message).not.toContain('没有动过');
    // 还没从头查过：不能一上来就叫他恢复备份
    expect(asDamage(corrupt)).toMatchObject({ kind: 'unchecked' });
    expect((asDamage(corrupt) as Error).message).toContain('还没有从头查过');
    expect(asDamage(new UpgradeFailedError(70, 71, undefined, corrupt))).toBeInstanceOf(DataDamagedError);
    // 已经归过类的不再包一层，不然「没有动过」那句就丢了
    const known = new DataDamagedError('checked', corrupt);
    expect(asDamage(known)).toBe(known);
    const full = Object.assign(new Error('x'), { errcode: 13 });
    expect(asDamage(full)).toBe(full);
    const failed = new UpgradeFailedError(70, 71, undefined, full);
    expect(asDamage(failed)).toBe(failed);
  });
});

// root 不受权限限制；Windows 上看的是只读属性
it.runIf(process.platform === 'win32' || process.getuid!() !== 0)('库文件是只读的：不打开，说是只读，旁边不留东西；去掉只读就能打开', async () => {
  await makeDb();
  const before = snapshot();
  chmodSync(file, 0o444);
  const error = await openStore(dir).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(DataReadOnlyError);
  expect((error as Error).message).toContain('paldock.db 是只读的');
  expect(snapshot()).toEqual(before);
  chmodSync(file, 0o644);
  (await openStore(dir)).close();
});
