import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backupDataRoot, matchesManifest, renameWhenFree } from './backup.js';
import { DataDamagedError, MIGRATIONS, manualBackupHasMemory, openStore, type BackupManifest, type Store } from './index.js';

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
  store = await openStore(data, () => NOW, { program: '0.6.0-test', computer: '书房', desktopSettings: settings() });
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
  it('备份途中新写的产物：备份的库里引用了的，文件一定也在（先抄库、后抄产物）', async () => {
    const checks = join(data, 'artifacts', 'checks');
    store.db.raw.exec('CREATE TABLE pad (x BLOB); CREATE TABLE refs (name TEXT)');
    for (let i = 0; i < 200; i++) store.db.run('INSERT INTO pad VALUES (randomblob(100000))');
    const going = store.backup();
    // 先写文件再写引用，和产品里一样
    writeFileSync(join(checks, 'late.txt'), 'late');
    store.db.run(`INSERT INTO refs VALUES ('late.txt')`);
    const { path } = await going;
    const copy = new DatabaseSync(join(path, 'paldock.db'), { readOnly: true });
    const refs = copy.prepare('SELECT name FROM refs').all() as { name: string }[];
    copy.close();
    expect(refs).toHaveLength(1);
    expect(refs.every((r) => existsSync(join(path, 'artifacts', 'checks', r.name)))).toBe(true);
  });

  it('主库、证据文件、每个项目的记忆、桌面设置都在，清单对得上；原来的一个字不动', async () => {
    writeFileSync(join(data, 'artifacts', 'checks', 'a.txt'), 'ok');
    writeFileSync(settings(), '{"lifecycle":"exit"}');
    const a = memoryDb('ws_a', '发票写全称');
    const b = memoryDb('ws_b', '支付走微信');
    // 这些不是记忆库本身，不带
    writeFileSync(join(data, 'memory', 'memshim.pid'), '{}');
    mkdirSync(join(data, 'memory', 'backups', '旧的'), { recursive: true });
    const result = await store.backup();
    expect(result).toEqual({ path: join(data, 'backups', NAME), named: true, memory: 2, memoryFailed: 0, desktopSettings: true });
    expect(backups()).toEqual([NAME]);
    expect(readdirSync(result.path).sort()).toEqual(['artifacts', 'backup.json', 'desktop-settings.json', 'memory', 'paldock.db']);
    expect(readdirSync(join(result.path, 'memory')).sort()).toEqual(['proj-ws_a.db', 'proj-ws_b.db']);
    expect(atoms(join(result.path, 'memory', 'proj-ws_a.db'))).toEqual(['发票写全称']);
    expect(atoms(join(result.path, 'memory', 'proj-ws_b.db'))).toEqual(['支付走微信']);
    expect(readFileSync(join(result.path, 'desktop-settings.json'), 'utf8')).toBe('{"lifecycle":"exit"}');
    expect(manifest(result.path)).toEqual({
      format: 1,
      program: '0.6.0-test',
      computer: '书房',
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

  it('刚做好的备份和自己的清单对得上（恢复时靠它看出被动过没有）', async () => {
    writeFileSync(join(data, 'artifacts', 'checks', 'a.txt'), 'ok');
    memoryDb('ws_a', '发票写全称').close();
    const { path } = await store.backup();
    expect(matchesManifest(path)).toBe(true);
    rmSync(join(path, 'artifacts', 'checks', 'a.txt'));
    expect(matchesManifest(path)).toBe(false);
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

  it('盘上放不下：动手之前就说还差多少，不留东西', async () => {
    await expect(backupDataRoot(store.db, { dataRoot: data, now: NOW, free: () => 64 * 1024 * 1024 })).rejects.toThrow(/^盘上的地方不够：要 \d+ MB，只剩 64 MB，还差 \d+ MB$/);
    expect(existsSync(join(data, 'backups'))).toBe(false);
  });

  /** 把对话表的根页写坏：这条连接已经读过的不受影响，平时用着看不出来。 */
  async function spoilMessages(): Promise<void> {
    const { rootpage } = store.db.get<{ rootpage: number }>(`SELECT rootpage FROM sqlite_master WHERE name = 'messages'`)!;
    const { page_size: size } = store.db.get<{ page_size: number }>('PRAGMA page_size')!;
    store.close();
    const file = join(data, 'paldock.db');
    const bytes = readFileSync(file);
    bytes.fill(0x5a, (rootpage - 1) * size, rootpage * size);
    writeFileSync(file, bytes);
    store = await openStore(data, () => new Date(NOW.getTime() + 60_000), { program: '0.6.0-test', desktopSettings: settings() });
  }

  it('主库坏了一页：不说备份好了，不留这份，以前的好备份不动，按「库坏了」停下', async () => {
    const good = await store.backup();
    await spoilMessages();
    const seen: unknown[] = [];
    // 停下时进程马上就没了：收拾要在那之前做完
    store.db.onDamaged = (error) => seen.push([error, backups()]);
    const error = await store.backup().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DataDamagedError);
    expect(error).toMatchObject({ kind: 'backup' });
    expect((error as Error).message).toContain('以前的备份没有动');
    expect(seen).toEqual([[error, [NAME]]]);
    const copy = new DatabaseSync(join(good.path, 'paldock.db'), { readOnly: true });
    expect(copy.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' });
    copy.close();
  });

  it('以前中断的半份：下次备份时清掉；做完了只差改名的改成正式名字；别人放的不动', async () => {
    const half = join(data, 'backups', 'manual-2026-12-20T08-00-00-000Z.partial', 'memory');
    mkdirSync(half, { recursive: true });
    writeFileSync(join(half, 'proj-ws_a.db'), 'x');
    const done = join(data, 'backups', 'manual-2026-12-21T08-00-00-000Z.partial');
    mkdirSync(done);
    writeFileSync(join(done, 'backup.json'), '{"format":1}');
    // 清单写到一半断电
    const torn = join(data, 'backups', 'manual-2026-12-22T08-00-00-000Z.partial');
    mkdirSync(torn);
    writeFileSync(join(torn, 'backup.json'), '{"form');
    writeFileSync(join(data, 'backups', 'paldock-v66-2026-12-20T08-00-00-000Z.db.partial'), 'x');
    writeFileSync(join(data, 'backups', 'paldock-v66-2026-12-20T08-00-00-000Z.db.partial-journal'), 'x');
    writeFileSync(join(data, 'backups', '照片.partial'), 'x');
    await store.backup();
    expect(backups().sort()).toEqual(['manual-2026-12-21T08-00-00-000Z', NAME, '照片.partial'].sort());
  });

  it('连点两次：等的是同一次，后一次不会把正在写的当成半份清掉', async () => {
    const [a, b] = await Promise.all([store.backup(), store.backup()]);
    expect(b).toEqual(a);
    expect(backups()).toEqual([NAME]);
  });

  it('全做完、名字一直改不掉（杀毒软件扫着）：留着这份，说清在哪；下次备份时再改', async () => {
    const busy = async () => {
      throw Object.assign(new Error('busy'), { code: 'EPERM' });
    };
    const result = await backupDataRoot(store.db, { dataRoot: data, now: NOW, rename: busy });
    expect(result).toMatchObject({ path: join(data, 'backups', `${NAME}.partial`), named: false });
    expect(manifest(result.path).at).toBe(NOW.toISOString());
    await backupDataRoot(store.db, { dataRoot: data, now: new Date(NOW.getTime() + 60_000) });
    expect(backups().sort()).toEqual([NAME, NAME.replace('08-00', '08-01')]);
  });

  it('改名被短暂拒绝：接着试，前后等 10 秒；别的错马上抛', async () => {
    vi.useFakeTimers();
    try {
      const refuse = (times: number, code: string) => {
        const rename = vi.fn(() => {
          if (rename.mock.calls.length <= times) throw Object.assign(new Error(code), { code });
        });
        return rename;
      };
      const later = refuse(19, 'EBUSY');
      const done = renameWhenFree('a', 'b', later);
      await vi.advanceTimersByTimeAsync(9_500);
      await done;
      expect(later).toHaveBeenCalledTimes(20);
      const never = refuse(100, 'EACCES');
      const failed = expect(renameWhenFree('a', 'b', never)).rejects.toThrow('EACCES');
      await vi.advanceTimersByTimeAsync(10_000);
      await failed;
      const other = refuse(100, 'ENOSPC');
      await expect(renameWhenFree('a', 'b', other)).rejects.toThrow('ENOSPC');
      expect(other).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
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
