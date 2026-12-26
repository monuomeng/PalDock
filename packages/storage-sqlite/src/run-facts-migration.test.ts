/**
 * 迁移 073（每次运行记下版本和结束原因码，P6-14）：带数据从 72 升上来，已有的行一个字不变、新列是空的；
 * 升完能写新的；同一批里后面的迁移失败时整体回滚。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Database } from './database.js';
import { openStore } from './index.js';
import { MIGRATIONS, migrate } from './migrations/index.js';

let root: string;
const file = () => join(root, 'paldock.db');
beforeEach(() => void (root = mkdtempSync(join(tmpdir(), 'paldock-m73-'))));
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

/** 停在 72：一个任务，三次运行（做完、失败、断在半路），前两次有快照。 */
async function at72(): Promise<Database> {
  const db = Database.open(file());
  await migrate(db, { migrations: MIGRATIONS.filter((m) => m.version <= 72) });
  db.run(`INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('w1', '项目', '/r', 't0')`);
  db.run(`INSERT INTO tasks (id, workspace_id, title, status, created_at, updated_at) VALUES ('t1', 'w1', '任务', 'blocked', 't0', 't0')`);
  db.run(`INSERT INTO subtasks (id, task_id, role, goal, status, created_at, updated_at) VALUES ('s1', 't1', 'developer', '做', 'blocked', 't0', 't0')`);
  const run = (id: string, attempt: number, status: string, reason: string | null) =>
    db.run(`INSERT INTO runs (id, subtask_id, attempt, runtime, status, failure_reason, started_at, ended_at) VALUES (?, 's1', ?, 'codex', ?, ?, ?, ?)`, id, attempt, status, reason, `t${attempt}`, status === 'interrupted' ? null : `u${attempt}`);
  run('r1', 1, 'succeeded', null);
  run('r2', 2, 'failed', 'Codex 这一轮没做完：额度或调用频率到上限了');
  run('r3', 3, 'interrupted', '服务重启');
  for (const id of ['r1', 'r2'])
    db.run(`INSERT INTO run_launches (run_id, segments, runtime, model_configured, model_reported, cwd, branch, head, created_at) VALUES (?, '[]', 'codex', 'm', 'm-1', '/r', 'main', 'abc', 't')`, id);
  return db;
}
const rows = (db: Database, table: string) => db.all<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY rowid`);

describe('迁移 073 run_facts', () => {
  it('72 升 73：旧的行原样，三列都是空的，读出来是「没记」；新的写得进去；没有加索引', async () => {
    const old = await at72();
    const before = { runs: rows(old, 'runs'), launches: rows(old, 'run_launches'), indexes: old.all(`SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name`) };
    old.close();

    const store = await openStore(root);
    expect(store.migration).toMatchObject({ from: 72, to: MIGRATIONS.at(-1)!.version });
    expect(store.migration.backupPath).toBeTruthy();
    expect(rows(store.db, 'runs')).toEqual(before.runs.map((r) => ({ ...r, end_code: null })));
    expect(rows(store.db, 'run_launches')).toEqual(before.launches.map((l) => ({ ...l, runtime_version: null, app_version: null })));
    expect(store.db.all(`SELECT name FROM sqlite_master WHERE type = 'index' AND name <> 'wakes_kept' ORDER BY name`)).toEqual(before.indexes);
    expect(store.runs.runDetails('s1').map((d) => [d.run.id, d.run.endCode, d.launch])).toEqual([
      ['r1', null, { dispatch: null, modelReported: 'm-1', runtimeVersion: null, appVersion: null }],
      ['r2', null, { dispatch: null, modelReported: 'm-1', runtimeVersion: null, appVersion: null }],
      ['r3', null, { dispatch: null, modelReported: null, runtimeVersion: null, appVersion: null }],
    ]);

    const r3 = store.runs.getRun('r3')!;
    expect(store.runs.transitionRun('r3', r3.version, 'failed', '不做了', 'given_up').record).toMatchObject({ endCode: 'given_up' });
    store.launches.record({ runId: 'r3', segments: [], requirementVersion: null, runtime: 'codex', modelConfigured: null, cwd: null, branch: null, head: null, runtimeVersion: '0.90.0', appVersion: '0.5.0' });
    expect(store.launches.get('r3')).toMatchObject({ runtimeVersion: '0.90.0', appVersion: '0.5.0' });
    expect(store.runs.runDetail('r3')!.launch).toEqual({ dispatch: null, modelReported: null, runtimeVersion: '0.90.0', appVersion: '0.5.0' });
    store.close();
  });

  it('同一批里后面的迁移失败：整体回滚，停在 72，数据和表都没变', async () => {
    const db = await at72();
    const before = [rows(db, 'runs'), rows(db, 'run_launches')];
    const broken = [...MIGRATIONS.filter((m) => m.version <= 73), { version: 74, name: 'broken', sql: 'SELECT * FROM no_such_table' }];
    await expect(migrate(db, { migrations: broken })).rejects.toThrow(/no_such_table/);
    expect(db.get<{ v: number }>(`SELECT max(version) AS v FROM schema_migrations`)!.v).toBe(72);
    expect([rows(db, 'runs'), rows(db, 'run_launches')]).toEqual(before);
    db.close();
  });
});
