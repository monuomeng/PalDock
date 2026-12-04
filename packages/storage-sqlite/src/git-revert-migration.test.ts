/**
 * 迁移 065（撤回助手的改动，AU-10）：git_ops 重建、kind 加上 revert。已有的各种卡片一行不少地搬过去，索引照旧，
 * 外键仍然生效；同一批里后面的迁移失败时整体回滚，表和数据回到 064 的样子。
 */
import { describe, expect, it } from 'vitest';
import { Database } from './database.js';
import { MIGRATIONS, migrate } from './migrations/index.js';

const KINDS = ['commit', 'push', 'merge', 'index'] as const;
const STATUSES = ['proposed', 'done', 'failed', 'cancelled', 'stale'] as const;

async function at64(): Promise<Database> {
  const db = Database.open(':memory:');
  await migrate(db, { migrations: MIGRATIONS.filter((m) => m.version < 65) });
  db.run(`INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('w1', 'repo', '/r', 't0')`);
  let n = 0;
  for (const kind of KINDS) {
    for (const status of STATUSES) {
      n++;
      db.run(
        `INSERT INTO git_ops (id, workspace_id, session_id, run_id, kind, status, request, result, version, created_at, decided_at, confirmed_at)
         VALUES (?, 'w1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        `op${n}`,
        n % 2 ? `s${n}` : null,
        n % 3 ? `r${n}` : null,
        kind,
        status,
        JSON.stringify({ kind, n, text: '中文 带空格' }),
        status === 'proposed' ? null : `结果 ${n}`,
        n,
        `t${String(n).padStart(2, '0')}`,
        status === 'proposed' ? null : `d${n}`,
        status === 'proposed' && n % 2 ? `c${n}` : null,
      );
    }
  }
  return db;
}

const rows = (db: Database) => db.all(`SELECT * FROM git_ops ORDER BY id`);
const indexes = (db: Database) => db.all(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'git_ops' AND sql IS NOT NULL ORDER BY name`);
const insertRevert = (db: Database, workspace = 'w1') =>
  db.run(`INSERT INTO git_ops (id, workspace_id, kind, status, request, created_at) VALUES ('rv', ?, 'revert', 'proposed', '{}', 't')`, workspace);

describe('迁移 065 git_revert', () => {
  it('已有的 20 张卡片（4 种 × 5 种状态）原样搬过去；索引照旧；revert 能写了，非法 kind 和不存在的项目仍被拒；没有残留表', async () => {
    const db = await at64();
    const before = rows(db);
    const beforeIndexes = indexes(db);
    expect(before).toHaveLength(20);
    expect(() => insertRevert(db)).toThrow(/CHECK/);
    await migrate(db);
    expect(rows(db)).toEqual(before);
    expect(indexes(db)).toEqual(beforeIndexes);
    insertRevert(db);
    expect(() => db.run(`INSERT INTO git_ops (id, workspace_id, kind, status, request, created_at) VALUES ('x', 'w1', 'rebase', 'proposed', '{}', 't')`)).toThrow(/CHECK/);
    expect(() => db.run(`INSERT INTO git_ops (id, workspace_id, kind, status, request, created_at) VALUES ('y', 'nope', 'revert', 'proposed', '{}', 't')`)).toThrow('引用的对象不存在');
    expect(db.all(`PRAGMA foreign_key_check`)).toEqual([]);
    expect(db.all(`SELECT name FROM sqlite_master WHERE name LIKE 'git_ops%' AND type = 'table'`)).toEqual([{ name: 'git_ops' }]);
    db.close();
  });

  it('同一批里后面的迁移失败：整体回滚，版本停在 64，表和数据和原来一样（revert 仍写不进）', async () => {
    const db = await at64();
    const before = rows(db);
    const schema = db.all(`SELECT sql FROM sqlite_master WHERE name = 'git_ops'`);
    const broken = [...MIGRATIONS.filter((m) => m.version <= 65), { version: 66, name: 'broken', sql: 'SELECT * FROM no_such_table' }];
    await expect(migrate(db, { migrations: broken })).rejects.toThrow(/no_such_table/);
    expect(db.get<{ v: number }>(`SELECT max(version) AS v FROM schema_migrations`)!.v).toBe(64);
    expect(rows(db)).toEqual(before);
    expect(db.all(`SELECT sql FROM sqlite_master WHERE name = 'git_ops'`)).toEqual(schema);
    expect(() => insertRevert(db)).toThrow(/CHECK/);
    db.close();
  });
});
