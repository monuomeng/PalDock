/**
 * 迁移 075（唤醒没有自己开一轮时怎么处理的）：带数据从 74 升上来，已有的行一个字不变、新列是空的，只多一个索引；
 * 同一批里后面的迁移失败时整体回滚。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Database } from './database.js';
import { openStore } from './index.js';
import { MIGRATIONS, migrate } from './migrations/index.js';

let root: string;
beforeEach(() => void (root = mkdtempSync(join(tmpdir(), 'paldock-m75-'))));
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

/** 停在 74：一个对话，每种状态的唤醒各一条。 */
async function at74(): Promise<Database> {
  const db = Database.open(join(root, 'paldock.db'));
  await migrate(db, { migrations: MIGRATIONS.filter((m) => m.version <= 74) });
  db.run(`INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('w1', '项目', '/r', 't0')`);
  db.run(`INSERT INTO tasks (id, workspace_id, title, status, created_at, updated_at) VALUES ('t1', 'w1', '对话', 'running', 't0', 't0')`);
  db.run(`INSERT INTO subtasks (id, task_id, role, goal, status, created_at, updated_at) VALUES ('s1', 't1', 'coordinator', '', 'running', 't0', 't0')`);
  db.run(`INSERT INTO sessions (id, kind, role, subtask_id, created_at) VALUES ('c1', 'main', 'coordinator', 's1', 't0')`);
  ['pending', 'running', 'done', 'failed', 'dropped'].forEach((status, i) =>
    db.run(`INSERT INTO wakes (session_id, trigger, dedupe_key, summary, status, note, created_at) VALUES ('c1', 'user_message', ?, ?, ?, ?, 't1')`, `k${i}`, `第 ${i} 句`, status, i % 2 ? '说明' : null),
  );
  return db;
}
const wakes = (db: Database) => db.all<Record<string, unknown>>('SELECT * FROM wakes ORDER BY id');
const indexes = (db: Database) => db.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name`).map((r) => r.name);

describe('迁移 075 wake_handling', () => {
  it('74 升 75：旧的行原样，新列是空的；只多一个索引；取值之外的写不进', async () => {
    const old = await at74();
    const before = { wakes: wakes(old), indexes: indexes(old) };
    old.close();
    const store = await openStore(root);
    expect(store.migration).toMatchObject({ from: 74, to: MIGRATIONS.at(-1)!.version });
    expect(wakes(store.db)).toEqual(before.wakes.map((w) => ({ ...w, handling: null, into_wake: null })));
    expect(indexes(store.db)).toEqual([...before.indexes, 'wakes_kept'].sort());
    expect(store.coordinator.keptWakes('c1', 10)).toEqual([]);
    expect(() => store.db.run(`UPDATE wakes SET handling = 'x'`)).toThrow(/CHECK/);
    store.close();
  });

  it('同一批里后面的迁移失败：整体回滚，停在 74，数据和表都没变', async () => {
    const db = await at74();
    const before = wakes(db);
    const broken = [...MIGRATIONS.filter((m) => m.version <= 75), { version: 76, name: 'broken', sql: 'SELECT * FROM no_such_table' }];
    await expect(migrate(db, { migrations: broken })).rejects.toThrow(/no_such_table/);
    expect(db.get<{ v: number }>('SELECT max(version) AS v FROM schema_migrations')!.v).toBe(74);
    expect(wakes(db)).toEqual(before);
    db.close();
  });
});
