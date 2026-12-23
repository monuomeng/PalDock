import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensurePersonalSpace } from '@paldock/application';
import { Database, MIGRATIONS, migrate, openStore } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error 脚本是 .mjs，没有类型
import { approvalLine, outcome, tableDelta, upgradeCopy } from '../../scripts/ux/upgrade-check.mjs';

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'paldock-upgrade-check-'));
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
const deps = { openStore, ensurePersonalSpace, latestMigration };

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** 第 58 版的夹具库：只迁移到 58，放几行编的数据（一个项目、两条审计）。 */
async function v58(): Promise<string> {
  const data = temp();
  const db = Database.open(join(data, 'paldock.db'));
  await migrate(db, { migrations: MIGRATIONS.filter((m) => m.version <= 58) });
  db.run(`INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('ws_1', '编的项目', ?, '2026-11-01T00:00:00.000Z')`, join(data, 'repo'));
  for (const i of [1, 2]) db.run(`INSERT INTO audit_log (at, actor, action, target, result) VALUES ('2026-11-01T00:00:00.000Z', 'user', 'test', ?, 'ok')`, `t${i}`);
  db.close();
  return data;
}

describe('只测升级的脚本（打包前在设备上跑）', () => {
  it('第 58 版的库按文件拷成副本升到当前版：版本号、自动备份、只列变了的表和新增的表；原目录跑前跑后完全一样，结果里没有正文', async () => {
    const source = await v58();
    const before = snapshot(source);
    const work = temp();
    const r = await upgradeCopy(source, work, deps);
    expect(snapshot(source)).toEqual(before);
    expect(r).toMatchObject({ before: { version: 58 }, after: { version: latestMigration }, upToDate: true, error: null, sourceUnchanged: true, migration: { from: 58, to: latestMigration } });
    expect(r.backup.created).toBe(true);
    expect(r.backup.bytes).toBeGreaterThan(0);
    // 原有表里行数变了的：确认个人空间多了一个项目；审计没变就不列
    expect(r.rows.changed.workspaces).toEqual({ before: 1, after: 2 });
    expect(r.rows.changed).not.toHaveProperty('audit_log');
    expect(r.rows.addedCount).toBe(Object.keys(r.rows.added).length);
    expect(r.rows.addedCount).toBeGreaterThan(0);
    expect(r.rows.dropped).toEqual([]);
    expect(JSON.stringify(r)).not.toMatch(/编的项目|repo|paldock-upgrade-check/);
    expect(outcome(r)).toMatchObject({ code: 0 });
  });

  it('库里留着的审批严格度（0.4.0 挡发布 #6）：角色设置和单人设置里各值的个数，只报数', async () => {
    const source = await v58();
    const db = Database.open(join(source, 'paldock.db'));
    for (const [role, approval] of [['developer', 'high_only'], ['tester', 'high_only'], ['reviewer', 'all']]) {
      db.run(`INSERT INTO project_role_settings (workspace_id, role, enabled, isolation, approval, version, updated_at) VALUES ('ws_1', ?, 1, 'worktree', ?, 1, '2026-11-01T00:00:00.000Z')`, role, approval);
    }
    db.run(`INSERT INTO project_agent_settings (workspace_id, mode, solo_executor, solo_isolation, solo_approval, solo_review, version, updated_at) VALUES ('ws_1', 'team', NULL, 'direct', 'high_only', 0, 1, '2026-11-01T00:00:00.000Z')`);
    db.close();
    const r = await upgradeCopy(source, temp(), deps);
    expect(r.approvals).toEqual({ role: { all: 1, high_only: 2 }, solo: { high_only: 1 } });
    expect(approvalLine(r.approvals)).toBe('审批严格度（库里留着的）：角色设置 all 1、high_only 2；单人设置 high_only 1');
    expect(approvalLine({ role: {}, solo: {} })).toBe('审批严格度（库里留着的）：角色设置 没有；单人设置 没有');
  });

  // P5-00：0.4.0（第 66 版）的数据升到 067，多出待办四张空表；P5-04：068 再多一张偏好空表。原有表的行数一张都不变
  it('第 66 版的库升到当前版：新增待办四张表、偏好一张表和项目记忆四张表（都是空的），原有表行数不变、没有表没了', async () => {
    const data = temp();
    const db = Database.open(join(data, 'paldock.db'));
    await migrate(db, { migrations: MIGRATIONS.filter((m) => m.version <= 66) });
    db.run(`INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('ws_1', '编的项目', ?, '2026-11-01T00:00:00.000Z')`, join(data, 'repo'));
    db.run(`INSERT INTO workspaces (id, name, root_path, created_at, kind) VALUES ('ws_p', '个人空间', ?, '2026-11-01T00:00:00.000Z', 'personal')`, join(data, 'personal'));
    db.run(`INSERT INTO audit_log (at, actor, action, target, result) VALUES ('2026-11-01T00:00:00.000Z', 'user', 'test', 't1', 'ok')`);
    db.close();
    const r = await upgradeCopy(data, temp(), deps);
    expect(r).toMatchObject({ before: { version: 66 }, after: { version: latestMigration }, upToDate: true, error: null, sourceUnchanged: true, migration: { from: 66, to: latestMigration } });
    expect(r.backup.created).toBe(true);
    // 只有迁移记录多了几行
    expect(r.rows.changed).toEqual({ schema_migrations: { before: 66, after: latestMigration } });
    expect(r.rows.dropped).toEqual([]);
    expect(r.rows.added).toEqual({ assistant_settings: 0, away_periods: 0, brief_keys: 0, briefs: 0, day_ends: 0, day_plans: 0, focus_snapshots: 0, handover_runs: 0, handover_wakes: 0, inspection_hits: 0, inspection_lines: 0, inspection_requests: 0, inspection_seen: 0, inspection_sources: 0, memory_candidates: 0, memory_items: 0, memory_ops: 0, memory_tombstones: 0, preferences: 0, project_status: 0, todo_fires: 0, todo_origins: 0, todo_triggers: 0, todos: 0, watch_rules: 0 });
    expect(outcome(r)).toMatchObject({ code: 0 });
  });

  it('已经是当前版：不迁移、不备份，照样过', async () => {
    const data = temp();
    (await openStore(data)).close();
    const r = await upgradeCopy(data, temp(), deps);
    expect(r).toMatchObject({ before: { version: latestMigration }, after: { version: latestMigration }, backup: { created: false }, upToDate: true });
    expect(outcome(r).code).toBe(0);
  });

  it('迁移报错：只记错误类型，退出码 1', async () => {
    const source = await v58();
    const broken = { ...deps, openStore: async () => Promise.reject(Object.assign(new Error('迁移 59 失败：带着数据的正文'), { code: 'ERR_SQLITE_ERROR' })) };
    const r = await upgradeCopy(source, temp(), broken);
    expect(r.error).toEqual({ name: 'Error', code: 'ERR_SQLITE_ERROR', migration: 59 });
    expect(JSON.stringify(r)).not.toContain('正文');
    expect(outcome(r)).toMatchObject({ code: 1 });
  });

  it('行数对比只列变了的、新增的和没了的表', () => {
    expect(tableDelta({ a: 1, b: 2, c: 3 }, { a: 1, b: 5, d: 0 })).toEqual({ tables: 3, changed: { b: { before: 2, after: 5 } }, added: { d: 0 }, addedCount: 1, dropped: ['c'] });
  });
});
