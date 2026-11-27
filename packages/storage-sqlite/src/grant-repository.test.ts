import { describe, expect, it } from 'vitest';
import { Database } from './database.js';
import { EventLog } from './event-log.js';
import { Clock } from './clock.js';
import { GrantRepository } from './grant-repository.js';
import { MIGRATIONS, migrate } from './migrations/index.js';
import { openStore } from './index.js';

describe('项目授权（P4-14）', () => {
  it('新项目没有行：当前项目 + 协调助手代批 + 联网可代批；保存后按版本更新', async () => {
    const store = await openStore(':memory:');
    const w = store.tasks.ensureWorkspace('p', 'D:/p');
    expect(store.grants.project(w.id)).toMatchObject({ access: 'project', approver: 'coordinator', network: 'delegated', externalMcp: [], version: 0 });
    const saved = store.grants.setProject(w.id, 0, { approver: 'me' }).record;
    expect(saved).toMatchObject({ approver: 'me', version: 1 });
    expect(() => store.grants.setProject(w.id, 0, { approver: 'coordinator' })).toThrow(/已被修改/);
    store.close();
  });

  it('已有项目升级时保留原先较严格的授权：我来批、联网问我', async () => {
    const db = Database.open(':memory:');
    await migrate(db, { migrations: MIGRATIONS.filter((m) => m.version < 26) });
    db.run(`INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('w', 'n', 'D:/p', 't')`);
    await migrate(db);
    const clock = new Clock(() => new Date());
    const grants = new GrantRepository(db, new EventLog(db, clock), clock);
    expect(grants.project('w')).toMatchObject({ access: 'project', approver: 'me', network: 'off', version: 1 });
    db.close();
  });

  it('批准过的例外按子任务保存，任务结束时一并失效', async () => {
    const store = await openStore(':memory:');
    const w = store.tasks.ensureWorkspace('p', 'D:/p');
    const { record } = store.tasks.createTask({ workspaceId: w.id, title: 't', goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'k-12345678', originConversationId: null, continuedFromTaskId: null });
    store.grants.addException(record.subtask.id, { op: 'launch_outside_sandbox', fingerprint: 'f', label: '验收 snake.exe', decidedBy: 'you' });
    expect(store.grants.exceptions(record.subtask.id)).toHaveLength(1);
    expect(store.grants.revokeExceptions(record.subtask.id)).toBe(1);
    expect(store.grants.exceptions(record.subtask.id)).toEqual([]);
    store.close();
  });
});
