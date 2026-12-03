import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database, MIGRATIONS, migrate, openStore } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { UsageRepository } from '../../packages/storage-sqlite/src/usage-repository.js';
// @ts-expect-error 脚本是 .mjs，没有类型
import { inspect } from '../../scripts/ux/au12-check.mjs';

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'paldock-au12-check-'));
  dirs.push(dir);
  return dir;
};
const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
/** 目录里每个文件的名字、大小、修改时间和内容哈希（跑前跑后要完全一样）。 */
const snapshot = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .sort()
    .map((f) => [f, statSync(f).size, statSync(f).mtimeMs, digest(f)]);
const latestMigration = MIGRATIONS.at(-1)!.version;

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('AU-12 只读核对脚本', () => {
  it('只读、只出数字：版本、行数、项目编号代替名字；用量页按项目的合计和直接 SQL 一致', async () => {
    const data = temp();
    const store = await openStore(data);
    const ws = store.tasks.ensureWorkspace('秘密项目名', join(data, 'repo-secret'));
    const task = store.tasks.createTask({ workspaceId: ws.id, title: '不该出现的任务标题', goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'k' }).record;
    const run = store.runs.createRun({ subtaskId: task.subtask.id, sessionId: task.session.id, runtime: 'claude' }).record;
    store.runs.recordUsage(run.id, { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 50, cacheWriteTokens: 0, costUsd: 0.12 });
    store.runs.createRun({ subtaskId: task.subtask.id, sessionId: task.session.id, runtime: 'codex' });
    store.close();
    // 库干净关闭、没有 -wal：只读连接会在这里建出 -shm / -wal，脚本不能
    expect(readdirSync(data).filter((f) => f.startsWith('paldock.db'))).toEqual(['paldock.db']);
    const before = snapshot(data);

    const result = inspect(data, { UsageRepository, latestMigration });
    expect(snapshot(data)).toEqual(before);
    expect(result).toMatchObject({ maybeRunning: false, dbVersion: latestMigration, upToDate: true, counts: { projects: 1, tasks: 1, runs: 2 } });
    expect(result.usage).toMatchObject({ projects: 1, mismatched: 0 });
    expect(result.usage.rows[0]).toMatchObject({ project: '项目1', same: true, page: { runs: 2, inputTokens: 1200, costRuns: 1 } });
    const text = JSON.stringify(result);
    expect(text).not.toMatch(/秘密项目名|repo-secret|不该出现的任务标题/);
  });

  it('留着 -wal（上次没关干净，或拷的是开着的库）：-wal 里的数据读得到，目录跑前跑后完全一样', async () => {
    const live = temp();
    const store = await openStore(live);
    store.db.raw.exec('PRAGMA wal_autocheckpoint = 0');
    store.tasks.ensureWorkspace('a', join(live, 'repo-a'));
    store.tasks.ensureWorkspace('b', join(live, 'repo-b'));
    // 写者还开着时把库、-wal、-shm 原样拷走：拷出来的目录就是「留着 -wal」
    const data = temp();
    for (const f of readdirSync(live).filter((f) => f.startsWith('paldock.db'))) copyFileSync(join(live, f), join(data, f));
    store.close();
    expect(statSync(join(data, 'paldock.db-wal')).size).toBeGreaterThan(0);
    // 只看主库文件本身连表都没有（建表和两个项目都还在 -wal 里）：读不到 -wal 的话这条就数不出项目
    const bare = temp();
    copyFileSync(join(data, 'paldock.db'), join(bare, 'paldock.db'));
    const peek = new DatabaseSync(join(bare, 'paldock.db'));
    const inMain = (peek.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'workspaces'").get() as { n: number }).n;
    peek.close();
    expect(inMain).toBe(0);
    const before = snapshot(data);

    const result = inspect(data, { UsageRepository, latestMigration });
    expect(snapshot(data)).toEqual(before);
    expect(result.counts).toMatchObject({ projects: 2 });
    // 原目录里有 -wal / -shm：结果里写明 PalDock 可能开着
    expect(result.maybeRunning).toBe(true);
  });

  it('原目录里只剩前几次留下的 -shm 和 0 字节的 -wal：照样只拷不开、目录不变，结果写明 PalDock 可能开着', async () => {
    const data = temp();
    const store = await openStore(data);
    store.tasks.ensureWorkspace('a', join(data, 'repo-a'));
    store.close();
    // 只读连接打开过一次留下的样子：0 字节的 -wal 和 -shm
    const peek = new DatabaseSync(join(data, 'paldock.db'), { readOnly: true });
    peek.prepare('SELECT count(*) FROM workspaces').get();
    peek.close();
    expect(readdirSync(data).filter((f) => f.startsWith('paldock.db')).sort()).toEqual(['paldock.db', 'paldock.db-shm', 'paldock.db-wal']);
    const before = snapshot(data);
    const result = inspect(data, { UsageRepository, latestMigration });
    expect(snapshot(data)).toEqual(before);
    expect(result).toMatchObject({ maybeRunning: true, counts: { projects: 1 } });
  });

  it('旧版本的库（恢复演练回到 35）：照样读出版本和行数，不做用量比对；备份按文件名给出升级前的版本', async () => {
    const data = temp();
    const db = Database.open(join(data, 'paldock.db'));
    await migrate(db, { migrations: MIGRATIONS.filter((m) => m.version <= 35) });
    db.raw.exec(`INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('w1', 'x', '/x', '2026-01-01T00:00:00Z')`);
    db.raw.close();
    const result = inspect(data, { UsageRepository, latestMigration });
    expect(result).toMatchObject({ dbVersion: 35, upToDate: false, counts: { projects: 1, personalSpaces: 0 }, usage: null });

    // 升级一次：备份落在 backups 下，脚本认出是从 35 升上来的
    const upgraded = await openStore(data);
    upgraded.close();
    const after = inspect(data, { UsageRepository, latestMigration });
    expect(after.dbVersion).toBe(latestMigration);
    expect(after.backups).toEqual([expect.objectContaining({ fromVersion: 35 })]);
    expect(after.backups[0].bytes).toBeGreaterThan(0);
  });
});
