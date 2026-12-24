import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Database } from './database.js';
import { MIGRATIONS, migrate } from './migrations/index.js';
import { openStore } from './index.js';

const LATEST = MIGRATIONS.at(-1)!.version;
const now = () => new Date('2026-12-24T08:00:00Z');
const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'paldock-newer-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/**
 * 更新版本的 PalDock 用过的数据目录：库里记录多一版、多一张表，而且这些还在 -wal 里没并回库文件
 * （新版本被强杀时就是这样）。拷一份当时的 paldock.db 和 paldock.db-wal 出来，不带 -shm。
 */
async function newerData(): Promise<string> {
  const live = join(dir, 'live');
  mkdirSync(live);
  (await openStore(live, now)).close();
  const writer = new DatabaseSync(join(live, 'paldock.db'));
  writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
  writer.exec(`CREATE TABLE newer_thing (id TEXT PRIMARY KEY) STRICT; INSERT INTO newer_thing VALUES ('n1');`);
  writer.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(LATEST + 1, 'newer_thing', now().toISOString());
  const data = join(dir, 'data');
  mkdirSync(data);
  copyFileSync(join(live, 'paldock.db'), join(data, 'paldock.db'));
  copyFileSync(join(live, 'paldock.db-wal'), join(data, 'paldock.db-wal'));
  writer.close();
  return data;
}

describe('数据比程序新时拒绝打开（P5.10）', () => {
  it('库是最新一版 + 1：不打开、不迁移、不备份，paldock.db 和 -wal 逐字节不变，报的话里有两个版本号', async () => {
    const data = await newerData();
    expect(readFileSync(join(data, 'paldock.db-wal')).length).toBeGreaterThan(0);
    const before = { db: digest(join(data, 'paldock.db')), wal: digest(join(data, 'paldock.db-wal')) };

    const refused = openStore(data, now);
    await expect(refused).rejects.toMatchObject({ name: 'NewerDataError', dataVersion: LATEST + 1, appVersion: LATEST });
    await expect(refused).rejects.toThrow(`数据库是第 ${LATEST + 1} 版，这个版本的 PalDock 只认到第 ${LATEST} 版`);

    expect({ db: digest(join(data, 'paldock.db')), wal: digest(join(data, 'paldock.db-wal')) }).toEqual(before);
    expect(existsSync(join(data, 'backups'))).toBe(false);
    // 只读看版本时 SQLite 建的 -shm 看完就删了：一个文件不多
    expect(readdirSync(data).sort()).toEqual(['paldock.db', 'paldock.db-wal']);

    // 不留连接、不留锁：认得这一版的程序接着能打开，-wal 里那些都在
    const db = Database.open(join(data, 'paldock.db'));
    const newer = [...MIGRATIONS, { version: LATEST + 1, name: 'newer_thing', sql: 'CREATE TABLE newer_thing (id TEXT PRIMARY KEY) STRICT;' }];
    expect(await migrate(db, { migrations: newer, now })).toEqual({ from: LATEST + 1, to: LATEST + 1 });
    expect(db.get('SELECT id FROM newer_thing')).toEqual({ id: 'n1' });
    db.close();
  });

  it('直接调 migrate()（升级核对脚本那样）遇到更新的库也拒绝，不备份', async () => {
    const data = await newerData();
    const db = Database.open(join(data, 'paldock.db'));
    await expect(migrate(db, { backupDir: join(data, 'backups'), now })).rejects.toMatchObject({ name: 'NewerDataError', dataVersion: LATEST + 1 });
    db.close();
    expect(existsSync(join(data, 'backups'))).toBe(false);
  });

  it('库是最新一版：照常打开，不备份；库是旧版：照常先备份再升', async () => {
    const same = join(dir, 'same');
    mkdirSync(same);
    (await openStore(same, now)).close();
    const again = await openStore(same, now);
    expect(again.migration).toEqual({ from: LATEST, to: LATEST });
    again.close();
    expect(existsSync(join(same, 'backups'))).toBe(false);

    const older = join(dir, 'older');
    mkdirSync(older);
    const db = Database.open(join(older, 'paldock.db'));
    await migrate(db, { now, migrations: MIGRATIONS.filter((m) => m.version < LATEST) });
    db.close();
    const upgraded = await openStore(older, now);
    expect(upgraded.migration).toMatchObject({ from: LATEST - 1, to: LATEST });
    upgraded.close();
    expect(readdirSync(join(older, 'backups'))).toEqual([`paldock-v${LATEST - 1}-2026-12-24T08-00-00-000Z.db`]);
  });

  it('还没有库文件：照常新建（只读看版本不会因为文件不在而出错）', async () => {
    const fresh = join(dir, 'fresh');
    mkdirSync(fresh);
    const store = await openStore(fresh, now);
    expect(store.migration).toEqual({ from: 0, to: LATEST });
    store.close();
  });
});
