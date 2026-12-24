/**
 * 迁移 074（恢复数据以后补回来的记忆）：memory_items 重建、source 加上 recovered。已有的行连同先后一样不变，索引照旧，
 * 外键仍然生效；同一批里后面的迁移失败时整体回滚，表和数据回到 073 的样子。
 */
import { describe, expect, it } from 'vitest';
import { Database } from './database.js';
import { MIGRATIONS, migrate } from './migrations/index.js';

const SOURCES = ['own_words', 'page', 'confirmed'] as const;
const STATUSES = ['pending', 'active', 'superseded', 'unclean'] as const;

async function at73(): Promise<Database> {
  const db = Database.open(':memory:');
  await migrate(db, { migrations: MIGRATIONS.filter((m) => m.version < 74) });
  db.run(`INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('w1', 'repo', '/r', 't0')`);
  let n = 0;
  for (const source of SOURCES) {
    for (const status of STATUSES) {
      n++;
      db.run(
        `INSERT INTO memory_items (id, workspace_id, kind, status, supersedes, source, channel, session_id, source_message_id, source_run_id, created_at, updated_at, version, text_hash)
         VALUES (?, 'w1', ?, ?, ?, ?, ?, ?, ?, ?, 't1', ?, ?, ?)`,
        // 编号的大小和记的先后相反、时刻都一样：先后只有行号知道
        `mem_${99 - n}`,
        n % 2 ? 'Fact' : 'Decision',
        status,
        n > 1 ? `mem_${100 - n}` : null,
        source,
        [null, 'desk', 'feishu', 'telegram'][n % 4]!,
        n % 2 ? `s${n}` : null,
        n % 3 ? n : null,
        n % 5 ? `r${n}` : null,
        `u${n}`,
        n,
        status === 'unclean' ? null : `hash${n}`,
      );
    }
  }
  // 中间删过几条：行号不连着
  db.run(`DELETE FROM memory_items WHERE id IN ('mem_97', 'mem_93')`);
  return db;
}

const rows = (db: Database) => db.all(`SELECT rowid, * FROM memory_items ORDER BY rowid`);
const indexes = (db: Database) => db.all(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'memory_items' AND sql IS NOT NULL ORDER BY name`);
const insert = (db: Database, source: string, workspace = 'w1') =>
  db.run(`INSERT INTO memory_items (id, workspace_id, kind, status, source, created_at, updated_at) VALUES ('new', ?, 'Fact', 'active', ?, 't', 't')`, workspace, source);

describe('迁移 074 memory_recovered', () => {
  it('已有的（3 种来源 × 4 种状态）连先后原样搬过去；索引照旧；recovered 能写了，别的来源和不存在的项目仍被拒；没有残留表', async () => {
    const db = await at73();
    const before = rows(db);
    const beforeIndexes = indexes(db);
    expect(before).toHaveLength(10);
    expect(() => insert(db, 'recovered')).toThrow(/CHECK/);
    await migrate(db);
    expect(rows(db)).toEqual(before);
    expect(indexes(db)).toEqual(beforeIndexes);
    insert(db, 'recovered');
    db.run(`DELETE FROM memory_items WHERE id = 'new'`);
    expect(() => insert(db, 'guessed')).toThrow(/CHECK/);
    expect(() => insert(db, 'recovered', 'nope')).toThrow('引用的对象不存在');
    expect(db.all(`PRAGMA foreign_key_check`)).toEqual([]);
    expect(db.all(`SELECT name FROM sqlite_master WHERE name LIKE 'memory_items%' AND type = 'table'`)).toEqual([{ name: 'memory_items' }]);
    db.close();
  });

  it('同一批里后面的迁移失败：整体回滚，版本停在 73，表和数据和原来一样（recovered 仍写不进）', async () => {
    const db = await at73();
    const before = rows(db);
    const schema = db.all(`SELECT sql FROM sqlite_master WHERE name = 'memory_items'`);
    const broken = [...MIGRATIONS.filter((m) => m.version <= 74), { version: 75, name: 'broken', sql: 'SELECT * FROM no_such_table' }];
    await expect(migrate(db, { migrations: broken })).rejects.toThrow(/no_such_table/);
    expect(db.get<{ v: number }>(`SELECT max(version) AS v FROM schema_migrations`)!.v).toBe(73);
    expect(rows(db)).toEqual(before);
    expect(db.all(`SELECT sql FROM sqlite_master WHERE name = 'memory_items'`)).toEqual(schema);
    expect(() => insert(db, 'recovered')).toThrow(/CHECK/);
    db.close();
  });
});
