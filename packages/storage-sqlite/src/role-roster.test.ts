import { describe, expect, it } from 'vitest';
import { Clock } from './clock.js';
import { Database } from './database.js';
import { EventLog } from './event-log.js';
import { MIGRATIONS, migrate } from './migrations/index.js';
import { openStore } from './index.js';
import { ProjectSettingsRepository } from './project-settings-repository.js';

const SPECIALISTS = ['developer', 'tester', 'reviewer', 'docs', 'researcher'];

describe('按项目的助手名单（AU-22）', () => {
  it('老项目升级：每个项目的启用集合和升级前一样（含原来没有行的），来源记升级前就有，原来的隔离方式不变', async () => {
    const db = Database.open(':memory:');
    await migrate(db, { migrations: MIGRATIONS.filter((m) => m.version < 52) });
    db.run(`INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('bare', 'a', 'D:/a', 't'), ('set', 'b', 'D:/b', 't')`);
    const row = `INSERT INTO project_role_settings (workspace_id, role, enabled, isolation, approval, version, updated_at) VALUES ('set', ?, ?, ?, 'worktree_auto', 3, 't')`;
    db.run(row, 'tester', 0, 'worktree');
    db.run(row, 'developer', 1, 'direct');
    // 升级前的规则：没有行就是启用
    const before = (ws: string) =>
      SPECIALISTS.filter((role) => (db.get<{ enabled: number }>(`SELECT enabled FROM project_role_settings WHERE workspace_id = ? AND role = ?`, ws, role)?.enabled ?? 1) === 1);
    const was = { bare: before('bare'), set: before('set') };
    expect(was).toEqual({ bare: SPECIALISTS, set: ['developer', 'reviewer', 'docs', 'researcher'] });

    await migrate(db);
    const clock = new Clock(() => new Date('2026-12-03T10:00:00Z'));
    const settings = new ProjectSettingsRepository(db, new EventLog(db, clock), clock);
    const after = (ws: string) => settings.roles(ws).filter((r) => r.enabled).map((r) => r.role);
    expect({ bare: after('bare'), set: after('set') }).toEqual(was);
    expect(settings.role('bare', 'researcher')).toMatchObject({ isolation: 'readonly', source: 'original', sourceTaskId: null, sourceAt: null, version: 1 });
    expect(settings.role('bare', 'developer')).toMatchObject({ isolation: 'worktree', source: 'original' });
    expect(settings.role('set', 'developer')).toMatchObject({ isolation: 'direct', version: 3, source: 'original' });
    expect(settings.role('set', 'tester')).toMatchObject({ enabled: false, source: 'original' });
    // 协调助手不补行，一直在
    expect(settings.role('bare', 'coordinator')).toMatchObject({ enabled: true, version: 0 });
    db.close();
  });

  it('升级前取消勾选过的审阅助手：库里还是 0（迁移不改），读出来一律算启用，审阅关卡本来就照样用它', async () => {
    const db = Database.open(':memory:');
    await migrate(db, { migrations: MIGRATIONS.filter((m) => m.version < 52) });
    db.run(`INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('w', 'a', 'D:/a', 't')`);
    db.run(`INSERT INTO project_role_settings (workspace_id, role, enabled, isolation, approval, version, updated_at) VALUES ('w', 'reviewer', 0, 'readonly', 'worktree_auto', 2, 't')`);
    await migrate(db);
    const clock = new Clock(() => new Date('2026-12-03T10:00:00Z'));
    const settings = new ProjectSettingsRepository(db, new EventLog(db, clock), clock);
    expect(db.get<{ enabled: number }>(`SELECT enabled FROM project_role_settings WHERE workspace_id = 'w' AND role = 'reviewer'`)!.enabled).toBe(0);
    expect(settings.role('w', 'reviewer')).toMatchObject({ enabled: true, source: 'original' });
    expect(settings.roles('w').filter((r) => r.enabled).map((r) => r.role)).toEqual(SPECIALISTS);
    db.close();
  });

  it('新项目只有协调和审阅；按任务加记来源、已启用的不动；手动启用或撤掉记手动，只改隔离不改来源；排队和在跑的步骤按角色数', async () => {
    const store = await openStore(':memory:', () => new Date('2026-12-03T10:00:00Z'));
    const ws = store.tasks.ensureWorkspace('p', 'D:/p').id;
    expect(store.projectSettings.roles(ws).filter((r) => r.enabled).map((r) => r.role)).toEqual(['reviewer']);
    expect(store.projectSettings.role(ws, 'tester')).toMatchObject({ enabled: false, source: 'default', version: 0 });
    const task = store.tasks.createTask({ workspaceId: ws, title: 't', goal: 'g', role: 'tester', checkCommand: null, checkConfirmed: false, idempotencyKey: 'k-12345678' }).record;

    expect(store.projectSettings.enableForTask(ws, 'tester', task.task.id)!.record).toMatchObject({ enabled: true, source: 'task', sourceTaskId: task.task.id, sourceAt: '2026-12-03T10:00:00.000Z', version: 1 });
    expect(store.projectSettings.enableForTask(ws, 'tester', 'other')).toBeNull();
    expect(store.projectSettings.enableForTask(ws, 'reviewer', task.task.id)).toBeNull();

    const isolated = store.projectSettings.setRole(ws, 'tester', 1, { isolation: 'readonly' }).record;
    expect(isolated).toMatchObject({ source: 'task', sourceTaskId: task.task.id, version: 2 });
    expect(store.projectSettings.setRole(ws, 'tester', 2, { enabled: false }).record).toMatchObject({ enabled: false, source: 'manual', sourceTaskId: null, sourceAt: '2026-12-03T10:00:00.000Z' });
    expect(store.projectSettings.setRole(ws, 'docs', 0, { enabled: true }).record).toMatchObject({ enabled: true, source: 'manual' });

    // 新建的步骤在排队
    expect(store.projectSettings.activeSteps(ws)).toEqual({ tester: 1 });
    store.db.run(`UPDATE subtasks SET status = 'succeeded' WHERE id = ?`, task.subtask.id);
    expect(store.projectSettings.activeSteps(ws)).toEqual({});
    store.db.run(`UPDATE subtasks SET status = 'running' WHERE id = ?`, task.subtask.id);
    expect(store.projectSettings.activeSteps(ws)).toEqual({ tester: 1 });
    store.close();
  });
});
