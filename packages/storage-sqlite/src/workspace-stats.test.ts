import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from './index.js';

let clock = Date.parse('2026-12-03T09:00:00.000Z');
let store: Store;
beforeEach(async () => {
  store = await openStore(':memory:', () => new Date((clock += 1000)));
});
afterEach(() => store.close());

const queryPlan = (sql: string) =>
  store.db.raw
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all()
    .map((r) => String(r.detail))
    .join(' | ');

describe('项目页的数字（AU-19）', () => {
  it('每个项目几个任务、几个没结束、几个对话；对话任务不算任务，归档和删掉的对话不算', () => {
    const a = store.tasks.ensureWorkspace('a', 'D:/a');
    const b = store.tasks.ensureWorkspace('b', 'D:/b');
    const task = (key: string) => store.tasks.createTask({ workspaceId: a.id, title: key, goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: key }).record;
    task('queued'); // 新建的任务是排队中，算没结束
    const running = task('running');
    store.db.run("UPDATE tasks SET status = 'running' WHERE id = ?", running.task.id);
    const done = task('done');
    store.db.run("UPDATE tasks SET status = 'succeeded' WHERE id = ?", done.task.id);
    store.coordinator.createMainSession(a.id, '对话一');
    const archived = store.coordinator.createMainSession(a.id, '归档的').record;
    store.db.run("UPDATE sessions SET archived_at = '2026-12-03T00:00:00Z' WHERE id = ?", archived.sessionId);
    const deleted = store.coordinator.createMainSession(a.id, '删掉的').record;
    store.db.run("UPDATE sessions SET deleted_at = '2026-12-03T00:00:00Z' WHERE id = ?", deleted.sessionId);
    store.coordinator.createMainSession(a.id, '代批', 'delegate');

    const stats = new Map(store.tasks.workspaceStats().map((s) => [s.workspaceId, s]));
    expect(stats.get(a.id)).toEqual({ workspaceId: a.id, tasks: 3, active: 2, conversations: 1 });
    expect(stats.get(b.id)).toEqual({ workspaceId: b.id, tasks: 0, active: 0, conversations: 0 });
  });

  it('按索引找：任务走 tasks_by_workspace，对话走 tasks_conversations', () => {
    const plan = queryPlan(`SELECT (SELECT count(*) FROM tasks t WHERE t.workspace_id = 'w' AND t.kind = 'work' AND t.status IN ('running')), (SELECT count(*) FROM tasks t WHERE t.workspace_id = 'w' AND t.kind = 'conversation')`);
    expect(plan).toContain('tasks_by_workspace');
    expect(plan).toContain('tasks_conversations');
  });
});
