import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS, manualBackupHasMemory, openStore, type BackupManifest, type Store } from './index.js';

const NOW = new Date('2026-12-23T08:00:00.000Z');
const NAME = 'manual-2026-12-23T08-00-00-000Z';

let dir: string;
let data: string;
let store: Store;
const settings = () => join(dir, 'userData', 'desktop-settings.json');
const manifest = (path: string) => JSON.parse(readFileSync(join(path, 'backup.json'), 'utf8')) as BackupManifest;
const backups = () => readdirSync(join(data, 'backups'));

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'paldock-备份-'));
  data = join(dir, '数据');
  for (const d of [join(data, 'artifacts', 'checks'), join(data, 'memory'), join(dir, 'userData')]) mkdirSync(d, { recursive: true });
  store = await openStore(data, () => NOW, { program: '0.6.0-test', desktopSettings: settings() });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** 一个开着的 WAL 记忆库，写进去的还在 -wal 里没并回主文件。 */
function memoryDb(project: string, text: string): DatabaseSync {
  const db = new DatabaseSync(join(data, 'memory', `proj-${project}.db`));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE atoms (text TEXT)');
  db.prepare('INSERT INTO atoms VALUES (?)').run(text);
  return db;
}
const atoms = (file: string) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT text FROM atoms').all().map((r) => r.text);
  } finally {
    db.close();
  }
};

describe('手动备份', () => {
  it('主库、证据文件、每个项目的记忆、桌面设置都在，清单对得上；原来的一个字不动', async () => {
    writeFileSync(join(data, 'artifacts', 'checks', 'a.txt'), 'ok');
    writeFileSync(settings(), '{"lifecycle":"exit"}');
    const a = memoryDb('ws_a', '发票写全称');
    const b = memoryDb('ws_b', '支付走微信');
    // 这些不是记忆库本身，不带
    writeFileSync(join(data, 'memory', 'memshim.pid'), '{}');
    mkdirSync(join(data, 'memory', 'backups', '旧的'), { recursive: true });
    const result = await store.backup();
    expect(result).toEqual({ path: join(data, 'backups', NAME), memory: 2, memoryFailed: 0, desktopSettings: true });
    expect(backups()).toEqual([NAME]);
    expect(readdirSync(result.path).sort()).toEqual(['artifacts', 'backup.json', 'desktop-settings.json', 'memory', 'paldock.db']);
    expect(readdirSync(join(result.path, 'memory')).sort()).toEqual(['proj-ws_a.db', 'proj-ws_b.db']);
    expect(atoms(join(result.path, 'memory', 'proj-ws_a.db'))).toEqual(['发票写全称']);
    expect(atoms(join(result.path, 'memory', 'proj-ws_b.db'))).toEqual(['支付走微信']);
    expect(readFileSync(join(result.path, 'desktop-settings.json'), 'utf8')).toBe('{"lifecycle":"exit"}');
    expect(manifest(result.path)).toEqual({
      format: 1,
      program: '0.6.0-test',
      database: MIGRATIONS.at(-1)!.version,
      at: NOW.toISOString(),
      contents: {
        database: { bytes: readFileSync(join(result.path, 'paldock.db')).length },
        artifacts: { files: 1, bytes: 2 },
        memory: ['proj-ws_a.db', 'proj-ws_b.db'].map((file) => ({ file, bytes: readFileSync(join(result.path, 'memory', file)).length })),
        desktopSettings: { bytes: 20 },
      },
      failedMemory: [],
    });
    // 记忆进程那边的连接照样能写
    a.exec("INSERT INTO atoms VALUES ('备份以后写的')");
    a.close();
    b.close();
    expect(atoms(join(data, 'memory', 'proj-ws_a.db'))).toEqual(['发票写全称', '备份以后写的']);
  });

  it('没有记忆、没存过桌面设置：照常备份，清单写明没有', async () => {
    const result = await store.backup();
    expect(result).toMatchObject({ memory: 0, memoryFailed: 0, desktopSettings: false });
    expect(existsSync(join(result.path, 'memory'))).toBe(false);
    expect(manifest(result.path).contents).toMatchObject({ memory: [], desktopSettings: null });
  });

  it('一个项目的记忆库坏了：别的照样备份，坏的不留在备份里，结果和清单都写明', async () => {
    writeFileSync(join(data, 'memory', 'proj-ws_bad.db'), '这不是数据库'.repeat(500));
    memoryDb('ws_ok', '好的').close();
    const result = await store.backup();
    expect(result).toMatchObject({ memory: 1, memoryFailed: 1 });
    expect(readdirSync(join(result.path, 'memory'))).toEqual(['proj-ws_ok.db']);
    expect(manifest(result.path).failedMemory).toEqual([{ file: 'proj-ws_bad.db', reason: 'file is not a database' }]);
  });

  it('中途失败：报错，不留看着像真的半份', async () => {
    // 桌面设置的位置是个目录，拷不了；这时主库和证据文件已经写进去了
    mkdirSync(settings());
    await expect(store.backup()).rejects.toThrow();
    expect(backups()).toEqual([]);
  });

  it('同一时刻已经有一份：报错，已有的不动，也不留半份', async () => {
    mkdirSync(join(data, 'backups', NAME), { recursive: true });
    writeFileSync(join(data, 'backups', NAME, '原来的'), 'x');
    await expect(store.backup()).rejects.toThrow();
    expect(backups()).toEqual([NAME]);
    expect(readdirSync(join(data, 'backups', NAME))).toEqual(['原来的']);
  });

  it('另一个进程正不停地写记忆库：能抄完，抄出来的是某一刻的完整样子', async () => {
    const file = join(data, 'memory', 'proj-ws_busy.db');
    // 每个事务往两张表各写一行：抄到半个事务，两边的数就对不上
    const writer = spawn(process.execPath, ['--no-warnings', '-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; CREATE TABLE a (x); CREATE TABLE b (x)');
      const step = () => { for (let i = 0; i < 20; i++) db.exec("BEGIN; INSERT INTO a VALUES (hex(randomblob(2000))); INSERT INTO b VALUES (hex(randomblob(2000))); COMMIT"); setImmediate(step); };
      step();
      setTimeout(() => console.log('go'), 200);
    `, file], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await once(writer.stdout, 'data');
      const result = await store.backup();
      expect(writer.exitCode).toBeNull();
      expect(result).toMatchObject({ memory: 1, memoryFailed: 0 });
      const copy = new DatabaseSync(join(result.path, 'memory', 'proj-ws_busy.db'), { readOnly: true });
      const n = copy.prepare('SELECT (SELECT count(*) FROM a) AS a, (SELECT count(*) FROM b) AS b').get() as { a: number; b: number };
      copy.close();
      expect(n.a).toBeGreaterThan(0);
      expect(n.a).toBe(n.b);
    } finally {
      const gone = once(writer, 'exit');
      writer.kill();
      await gone;
    }
  });
});

describe('手动备份里有没有这个项目的记忆', () => {
  it('做完的、晚于那一刻的才算', async () => {
    expect(manualBackupHasMemory(data, 'ws_a', '2026-12-23T07:00:00.000Z')).toBe(false);
    memoryDb('ws_a', '发票写全称').close();
    const { path } = await store.backup();
    expect(manualBackupHasMemory(data, 'ws_a', '2026-12-23T07:59:59.999Z')).toBe(true);
    expect(manualBackupHasMemory(data, 'ws_a', NOW.toISOString())).toBe(false);
    expect(manualBackupHasMemory(data, 'ws_b', '2026-12-23T07:00:00.000Z')).toBe(false);
    rmSync(path, { recursive: true });
    expect(manualBackupHasMemory(data, 'ws_a', '2026-12-23T07:00:00.000Z')).toBe(false);
  });
});
