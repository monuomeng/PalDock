import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Database, MIGRATIONS, NewerDataError, UpgradeFailedError, migrate, openStore, type Migration } from './index.js';

const LATEST = MIGRATIONS.at(-1)!.version;
const upTo = (version: number) => MIGRATIONS.filter((m) => m.version <= version);

let dir: string;
let file: string;
let backups: string;
let clock: Date;
/** 每取一次走一秒：两次备份的文件名不会撞上。 */
const now = () => (clock = new Date(clock.getTime() + 1000));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'paldock-upgrade-'));
  file = join(dir, 'paldock.db');
  backups = join(dir, 'backups');
  clock = new Date('2026-12-23T08:00:00.000Z');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** 目录里每个文件的内容摘要：名字、内容有一点变化都看得出来。 */
const snapshot = (root = dir) =>
  Object.fromEntries(readdirSync(root).sort().map((name) => [name, createHash('sha256').update(readFileSync(join(root, name))).digest('hex')]));
const backupFiles = () => readdirSync(backups).filter((name) => name.endsWith('.db'));

/** 之后的迁移会重建或补写的表，各放几行（列都是第 21 版就有的）。 */
function seed(db: Database): void {
  db.raw.exec(`
    INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('w', '项目', 'D:/p', '2026-11-01T00:00:00.000Z');
    INSERT INTO tasks (id, workspace_id, title, status, created_at, updated_at) VALUES ('t', 'w', '旧任务', 'running', 't', 't');
    INSERT INTO subtasks (id, task_id, role, goal, status, created_at, updated_at) VALUES ('s', 't', 'developer', '目标', 'running', 't', 't');
    INSERT INTO sessions (id, kind, role, created_at) VALUES ('c', 'main', 'coordinator', 't');
    INSERT INTO runs (id, subtask_id, attempt, runtime, status, started_at) VALUES ('r', 's', 1, 'codex', 'succeeded', 't');
    INSERT INTO messages (session_id, role, body, created_at) VALUES ('c', 'user', '第一句', 't'), ('c', 'assistant', '第二句', 't');
    INSERT INTO approvals (id, run_id, risk_level, summary, status, requested_at, expires_at) VALUES ('a', 'r', 'high', '写文件', 'approved', 't', 't');
    INSERT INTO git_ops (id, workspace_id, kind, status, request, created_at) VALUES ('g1', 'w', 'commit', 'done', '{}', 't'), ('g2', 'w', 'push', 'failed', '{}', 't');
    INSERT INTO outbox (channel, target, payload, status, next_attempt_at, created_at) VALUES ('feishu', 'x', '{}', 'sent', 't', 't');
    INSERT INTO events (aggregate_id, type, payload, schema_version, occurred_at) VALUES ('t', 'task.created', '{}', 1, 't');
  `);
}
const SEEDED = { workspaces: 1, tasks: 1, subtasks: 1, sessions: 1, runs: 1, messages: 2, approvals: 1, git_ops: 2, outbox: 1, events: 1 };
const counts = (db: Database) =>
  Object.fromEntries(Object.keys(SEEDED).map((table) => [table, db.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)!.n]));

async function seeded(version: number): Promise<void> {
  const db = Database.open(file);
  await migrate(db, { now, migrations: upTo(version) });
  seed(db);
  db.close();
}

/** 在当前最新版之后加一步：先建表、写行，再失败。 */
const broken = [...MIGRATIONS, { version: LATEST + 1, name: 'broken', sql: 'CREATE TABLE half (x); INSERT INTO half VALUES (1); SELECT * FROM no_such_table;' }];
async function tryBroken(): Promise<unknown> {
  const db = Database.open(file);
  try {
    return await migrate(db, { backupDir: backups, now, migrations: broken }).catch((error: unknown) => error);
  } finally {
    db.close();
  }
}

describe('库比程序新', () => {
  const makeNewer = (close: boolean) => {
    const db = Database.open(file);
    db.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)', LATEST + 1, 'future', 't');
    if (close) db.close();
    return db;
  };

  it('拒绝打开，说清两边各是第几版；目录里一个字节都没变', async () => {
    await seeded(LATEST);
    makeNewer(true);
    const before = snapshot();
    const touched = () => readdirSync(dir).map((name) => [name, statSync(join(dir, name)).mtimeMs]);
    const times = touched();
    const error = await openStore(dir, now).catch((e: unknown) => e);
    expect(touched()).toEqual(times);
    expect(error).toBeInstanceOf(NewerDataError);
    expect(error).toMatchObject({ found: LATEST + 1, supported: LATEST });
    expect((error as Error).message).toContain(`第 ${LATEST + 1} 版`);
    expect(snapshot()).toEqual(before);
  });

  it('上次没正常退出、新版本号还只在 -wal 里：也认得出，主库和 -wal 不动', async () => {
    await seeded(LATEST);
    const live = makeNewer(false);
    // 连接开着时拷走，就是被强行结束后留在盘上的样子
    const crashed = join(dir, 'crashed');
    mkdirSync(crashed);
    for (const suffix of ['', '-wal']) writeFileSync(join(crashed, `paldock.db${suffix}`), readFileSync(file + suffix));
    live.close();
    const before = snapshot(crashed);
    await expect(openStore(crashed, now)).rejects.toBeInstanceOf(NewerDataError);
    expect(snapshot(crashed)).toEqual(before);
  });

  it('一样新的照常打开；没有版本表的旧文件不算新', async () => {
    await seeded(LATEST);
    const store = await openStore(dir, now);
    expect(store.migration).toEqual({ from: LATEST, to: LATEST });
    store.close();

    const other = join(dir, 'other');
    mkdirSync(other);
    writeFileSync(join(other, 'paldock.db'), '');
    const empty = await openStore(other, now);
    expect(empty.migration).toEqual({ from: 0, to: LATEST });
    empty.close();
  });
});

describe('升级数据没成功', () => {
  it('退回升级前，说清停在第几版、备份在哪；连试六次只有一份备份', async () => {
    await seeded(LATEST);
    for (let i = 0; i < 6; i++) {
      const error = await tryBroken();
      expect(error).toBeInstanceOf(UpgradeFailedError);
      expect(error).toMatchObject({ from: LATEST, step: LATEST + 1, backupPath: join(backups, backupFiles()[0]!) });
      expect(((error as Error).cause as Error).message).toMatch(/no_such_table/);
    }
    expect(backupFiles()).toHaveLength(1);

    const store = await openStore(dir, now);
    expect(store.db.get(`SELECT name FROM sqlite_master WHERE name = 'half'`)).toBeUndefined();
    expect(counts(store.db)).toEqual(SEEDED);
    store.close();
  });

  it('失败之后又用旧版本写过东西：再升级时重新备份，备份里有后写的那条', async () => {
    await seeded(LATEST);
    await tryBroken();
    const db = Database.open(file);
    db.run(`INSERT INTO messages (session_id, role, body, created_at) VALUES ('c', 'user', '装回旧版后说的', 't')`);
    db.close();
    const { backupPath } = (await tryBroken()) as UpgradeFailedError;
    expect(backupFiles()).toHaveLength(2);
    const copy = Database.open(backupPath!);
    expect(copy.get(`SELECT count(*) AS n FROM messages`)).toEqual({ n: 3 });
    copy.close();
  });

  it('库变了，大小和修改时间却和上次一样（钟往回拨过）：也重新备份，不拿旧的顶', async () => {
    await seeded(LATEST);
    await tryBroken();
    const { size, mtime, atime } = statSync(file);
    const db = Database.open(file);
    db.run(`UPDATE messages SET body = '改过的' WHERE body = '第一句'`);
    db.close();
    utimesSync(file, atime, mtime);
    // 记下的修改时间精确到毫秒以下，改回去会差一点：记录跟着改成现在的样子，只留内容不同
    const attempt = join(dir, 'upgrade-attempt.json');
    const now = statSync(file);
    expect(now.size).toBe(size);
    writeFileSync(attempt, JSON.stringify({ ...JSON.parse(readFileSync(attempt, 'utf8')), mtimeMs: now.mtimeMs }));
    const { backupPath } = (await tryBroken()) as UpgradeFailedError;
    expect(backupFiles()).toHaveLength(2);
    const copy = Database.open(backupPath!);
    expect(copy.get(`SELECT count(*) AS n FROM messages WHERE body = '改过的'`)).toEqual({ n: 1 });
    copy.close();
  });

  /** 备份里「后写的」那条有几行。 */
  const later = (path: string) => {
    const copy = Database.open(path);
    try {
      return copy.get<{ n: number }>(`SELECT count(*) AS n FROM messages WHERE body = '后写的'`)!.n;
    } finally {
      copy.close();
    }
  };
  const WRITE_LATER = `INSERT INTO messages (session_id, role, body, created_at) VALUES ('c', 'user', '后写的', 't')`;

  it('旧版本写过又被强行结束，后写的还只在 -wal 里：重新备份，备份里有后写的', async () => {
    await seeded(LATEST);
    await tryBroken();
    const script = `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA journal_mode = WAL');
      db.exec(process.argv[2]);
      process.kill(process.pid, 'SIGKILL');`;
    spawnSync(process.execPath, ['-e', script, file, WRITE_LATER]);
    expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);
    const { backupPath } = (await tryBroken()) as UpgradeFailedError;
    expect(backupFiles()).toHaveLength(2);
    expect(later(backupPath!)).toBe(1);
  });

  it('别的程序正读着库，-wal 并不回主库：重新备份，备份里有后写的', { timeout: 20_000 }, async () => {
    await seeded(LATEST);
    await tryBroken();
    const reader = Database.open(file);
    reader.raw.exec('BEGIN; SELECT count(*) FROM messages');
    reader.get('SELECT count(*) AS n FROM messages');
    const db = Database.open(file);
    db.run(WRITE_LATER);
    db.close();
    const { backupPath } = (await tryBroken()) as UpgradeFailedError;
    reader.close();
    expect(backupFiles()).toHaveLength(2);
    expect(later(backupPath!)).toBe(1);
  });

  it('那份备份被删了：重新备份', async () => {
    await seeded(LATEST);
    await tryBroken();
    rmSync(join(backups, backupFiles()[0]!));
    await tryBroken();
    expect(backupFiles()).toHaveLength(1);
  });

  it.each<[string, (path: string) => void]>([
    ['0 字节', (path) => writeFileSync(path, '')],
    ['少了一半', (path) => writeFileSync(path, readFileSync(path).subarray(0, 200_000))],
  ])('那份备份坏了（%s）：不沿用，重新备份', async (_name, spoil) => {
    await seeded(LATEST);
    await tryBroken();
    spoil(join(backups, backupFiles()[0]!));
    const { backupPath } = (await tryBroken()) as UpgradeFailedError;
    expect(backupFiles()).toHaveLength(2);
    const copy = Database.open(backupPath!);
    expect(counts(copy)).toEqual(SEEDED);
    copy.close();
  });

  it('备份写到一半进程被强行结束：留下的带 .partial，不像好的；下次照常备份、升级', async () => {
    await seeded(66);
    // 每次只抄一页，抄过一页就结束自己：不靠塞大库抢时间。以前塞 60 MB，一条要写 190 MB，构建机的盘一慢就超时
    const oneByOne = `import { backup as real, DatabaseSync } from 'node:sqlite';
      export { DatabaseSync };
      export const backup = (db, path) => real(db, path, { rate: 1, progress: () => process.kill(process.pid, 'SIGKILL') });`;
    const script = `
      import { registerHooks } from 'node:module';
      const url = ${JSON.stringify(`data:text/javascript,${encodeURIComponent(oneByOne)}`)};
      registerHooks({ resolve: (name, context, next) => (name === 'node:sqlite' && context.parentURL?.startsWith('file:') ? { url, shortCircuit: true } : next(name, context)) });
      const { openStore } = await import(${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)});
      await openStore(process.argv[1]);`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, dir], { encoding: 'utf8' });
    expect(child.stderr).toBe('');
    expect(child.status).not.toBe(0);
    expect(readdirSync(backups).filter((name) => name.endsWith('.db.partial'))).toHaveLength(1);
    expect(backupFiles()).toEqual([]);
    (await openStore(dir, now)).close();
    expect(readdirSync(backups)).toEqual(backupFiles());
    expect(backupFiles()).toHaveLength(1);
  });

  it('后来升成了：备份留着，下次升级另外备份', async () => {
    await seeded(66);
    const db = Database.open(file);
    const bad = [...upTo(67), { version: 68, name: 'broken', sql: 'SELECT * FROM no_such_table;' }];
    await expect(migrate(db, { backupDir: backups, now, migrations: bad })).rejects.toBeInstanceOf(UpgradeFailedError);
    const done = await migrate(db, { backupDir: backups, now, migrations: upTo(67) });
    expect(done).toEqual({ from: 66, to: 67, backupPath: join(backups, backupFiles()[0]!) });
    expect(readdirSync(dir)).not.toContain('upgrade-attempt.json');
    expect(backupFiles()).toHaveLength(1);
    await migrate(db, { backupDir: backups, now });
    expect(backupFiles()).toHaveLength(2);
    db.close();
  });

  it('备份没做成：不升级，数据不动，不留半份备份', async () => {
    await seeded(66);
    // 备份目录的位置被一个文件占着：和磁盘写不进去走同一条路
    writeFileSync(backups, '');
    const before = snapshot();
    const error = await openStore(dir, now).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'UpgradeFailedError', from: 66, step: undefined, backupPath: undefined });
    expect(snapshot()).toEqual(before);
  });

  it('盘上放不下备份：没动手就停下，说还差多少；腾出来以后照常升', async () => {
    await seeded(66);
    const before = snapshot();
    const spare = 64 * 1024 * 1024;
    const upgrade = async (left: number, migrations = MIGRATIONS as readonly Migration[]) => {
      const db = Database.open(file);
      try {
        return await migrate(db, { backupDir: backups, now, migrations, free: () => left }).catch((e: unknown) => e);
      } finally {
        db.close();
      }
    };
    const { size } = statSync(file);
    const error = await upgrade(size + spare - 1024 * 1024);
    expect(error).toMatchObject({ name: 'UpgradeFailedError', from: 66, step: undefined });
    expect((error as Error).message).toMatch(/^升级数据前要先备份，盘上的地方不够：要 \d+ MB，只剩 \d+ MB，还差 1 MB。所以没有升级，数据还是第 66 版。请腾出一些地方/);
    expect(snapshot()).toEqual(before);
    // 已经有一份能用的备份就不用再占地方
    await upgrade(size + spare, broken);
    expect(await upgrade(0)).toMatchObject({ from: 66, to: LATEST });
    expect(backupFiles()).toHaveLength(1);
  });

  it('升到一半盘满：说是磁盘满了，数据退回升级前', () => {
    const full = Object.assign(new Error('database or disk is full'), { errcode: 13 });
    expect(new UpgradeFailedError(66, 70, 'D:/b.db', full).message).toMatch(/停在升到第 70 版那一步。数据已经退回升级前的第 66 版，升级前的备份在 D:\/b\.db。磁盘满了，请先腾出一些地方。/);
  });

  it('升到一半进程被强行结束：下次打开接着升，数据都在，用的还是那份备份', async () => {
    await seeded(66);
    const db = Database.open(file);
    // 走一遍真的备份和记录，在第一步失败，等于「备份好了、正要升」
    await migrate(db, { backupDir: backups, now, migrations: [...upTo(66), { version: 67, name: 'broken', sql: 'SELECT * FROM no_such_table;' }] }).catch(() => {});
    db.close();
    const script = `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA cache_size = 10; BEGIN IMMEDIATE; CREATE TABLE half (x TEXT)');
      const insert = db.prepare('INSERT INTO half VALUES (?)');
      for (let i = 0; i < 2000; i++) insert.run('x'.repeat(500));
      db.exec('DELETE FROM messages');
      process.kill(process.pid, 'SIGKILL');`;
    expect(spawnSync(process.execPath, ['-e', script, file]).status).not.toBe(0);
    expect(readdirSync(dir)).toContain('paldock.db-wal');

    const store = await openStore(dir, now);
    expect(store.migration).toMatchObject({ from: 66, to: LATEST });
    expect(counts(store.db)).toEqual(SEEDED);
    store.close();
    expect(backupFiles()).toHaveLength(1);
  });
});

// 真的到过用户手里的版本：21（0.3.11）、65（0.4.0-ux.7、ux.8）、66（0.4.0-ux.9）、70（0.5.0-p5.6）、72（0.5.0-p5.8）；71 只到过开发分支
describe.each([21, 65, 66, 70, 71, 72])('从第 %i 版升到最新', (from) => {
  it('行数不少、外键和库都完好，备份能单独打开', async () => {
    await seeded(from);
    const store = await openStore(dir, now);
    expect(store.migration).toMatchObject(from === LATEST ? { from, to: LATEST } : { from, to: LATEST, backupPath: expect.any(String) });
    expect(counts(store.db)).toEqual(SEEDED);
    expect(store.db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(store.db.get('PRAGMA quick_check')).toEqual({ quick_check: 'ok' });
    store.close();
    if (from === LATEST) return;
    const copy = Database.open(join(backups, backupFiles()[0]!));
    expect(copy.get('SELECT max(version) AS v FROM schema_migrations')).toEqual({ v: from });
    expect(counts(copy)).toEqual(SEEDED);
    copy.close();
  });
});
