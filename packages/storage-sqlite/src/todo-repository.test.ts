import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from './index.js';

let clock = Date.parse('2026-12-16T02:00:00.000Z');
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

const workspace = () => store.tasks.ensureWorkspace('a', 'D:/a').id;
const once = (at: string) => ({ kind: 'once' as const, fireAt: at, rule: null, nextFireAt: at });
const events = (type: string) => store.db.all<{ payload: string }>(`SELECT payload FROM events WHERE type = ? ORDER BY seq`, type).map((r) => JSON.parse(r.payload));

describe('待办（迁移 067，P5-01）', () => {
  it('新增：缺省值、带一条提醒、发 todo.changed', () => {
    const ws = workspace();
    const { record } = store.todos.create({ workspaceId: ws, title: '复诊', source: 'feishu', originConversationId: 'conv_1' }, once('2026-12-17T01:00:00.000Z'));
    expect(record).toMatchObject({ title: '复诊', status: 'todo', importance: 2, needsConfirm: true, notify: 'me', source: 'feishu', originConversationId: 'conv_1', version: 1, doneAt: null });
    expect(store.todos.triggersOf(record.id)).toMatchObject([{ kind: 'once', fireAt: '2026-12-17T01:00:00.000Z', nextFireAt: '2026-12-17T01:00:00.000Z', rule: null }]);
    expect(store.todos.openOf(ws).map((t) => t.id)).toEqual([record.id]);
    expect(events('todo.changed')).toEqual([{ workspaceId: ws, status: 'todo', removed: false }]);
  });

  it('改：带版本，旧版本报冲突；完成时写 done_at、停掉提醒，重新打开清 done_at、提醒不恢复', () => {
    const ws = workspace();
    const { record } = store.todos.create({ workspaceId: ws, title: '复诊', source: 'desk' }, once('2026-12-17T01:00:00.000Z'));
    const doing = store.todos.update(record.id, 1, { status: 'doing', needsConfirm: false }).record;
    expect(doing).toMatchObject({ status: 'doing', needsConfirm: false, version: 2, doneAt: null });
    expect(() => store.todos.update(record.id, 1, { title: 'x' })).toThrow(/刚被改过/);
    const done = store.todos.update(record.id, 2, { status: 'done' }).record;
    expect(done.doneAt).not.toBeNull();
    expect(store.todos.triggersOf(record.id)[0]!.nextFireAt).toBeNull();
    expect(store.todos.openOf(ws)).toEqual([]);
    const reopened = store.todos.update(record.id, 3, { status: 'todo' }).record;
    expect(reopened.doneAt).toBeNull();
    expect(store.todos.triggersOf(record.id)[0]!.nextFireAt).toBeNull();
  });

  it('关联任务：按任务反查；任务那边看得到是哪条待办', () => {
    const ws = workspace();
    const { record: task } = store.tasks.createTask({ workspaceId: ws, title: 't', goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'k1' });
    const { record } = store.todos.create({ workspaceId: ws, title: '写文档', source: 'desk', linkedTaskId: task.task.id }, null);
    expect(store.todos.ofTask(task.task.id).map((t) => t.id)).toEqual([record.id]);
    expect(queryPlan(`SELECT id FROM todos WHERE linked_task_id = 'x' AND linked_task_id IS NOT NULL`)).toContain('todos_by_task');
  });

  it('真删：提醒、到点记录、今日次序一起没了', () => {
    const ws = workspace();
    const { record } = store.todos.create({ workspaceId: ws, title: '复诊', source: 'desk' }, once('2026-12-17T01:00:00.000Z'));
    const trigger = store.todos.triggersOf(record.id)[0]!;
    store.todos.advance({ triggerId: trigger.id, fireAt: '2026-12-17T01:00:00.000Z', status: 'pending', nextFireAt: null });
    store.todos.setDayPlan('2026-12-16', [record.id]);
    store.todos.remove(record.id);
    expect(store.todos.get(record.id)).toBeUndefined();
    expect(store.todos.triggersOf(record.id)).toEqual([]);
    expect(store.todos.pendingFires()).toEqual([]);
    expect(store.todos.dayPlan('2026-12-16').size).toBe(0);
    expect(events('todo.changed').at(-1)).toEqual({ workspaceId: ws, status: 'todo', removed: true });
  });
});

describe('提醒和到点记录（P5-03）', () => {
  const setup = () => {
    const { record } = store.todos.create({ workspaceId: workspace(), title: '复诊', source: 'desk' }, once('2026-12-17T01:00:00.000Z'));
    return { todo: record, trigger: store.todos.triggersOf(record.id)[0]! };
  };

  it('到点的提醒：按 next_fire_at 取，走部分索引', () => {
    const { trigger } = setup();
    expect(store.todos.dueTriggers('2026-12-17T00:59:59.000Z')).toEqual([]);
    expect(store.todos.dueTriggers('2026-12-17T01:00:00.000Z').map((t) => t.id)).toEqual([trigger.id]);
    expect(queryPlan(`SELECT id FROM todo_triggers WHERE next_fire_at IS NOT NULL AND next_fire_at <= 'x'`)).toContain('todo_triggers_due');
  });

  it('推进和记这一次同一个事务；同一次推进两遍只记一行（不重投）', () => {
    const { trigger } = setup();
    const step = { triggerId: trigger.id, fireAt: '2026-12-17T01:00:00.000Z', status: 'pending' as const, nextFireAt: null };
    store.todos.advance(step);
    store.todos.advance(step);
    expect(store.todos.pendingFires()).toMatchObject([{ triggerId: trigger.id, fireAt: '2026-12-17T01:00:00.000Z', status: 'pending' }]);
    expect(store.todos.triggersOf(trigger.todoId)[0]).toMatchObject({ nextFireAt: null, lastFiredAt: '2026-12-17T01:00:00.000Z' });
    expect(store.todos.dueTriggers('2027-01-01T00:00:00.000Z')).toEqual([]);
  });

  it('投出去改 delivered，发 todo.reminded；再标一次不重发', () => {
    const { trigger, todo } = setup();
    store.todos.advance({ triggerId: trigger.id, fireAt: 'f1', status: 'pending', nextFireAt: null });
    // 发出的事件交给调用方去发布：第一次一条，再标一次没有
    expect(store.todos.markFires([{ triggerId: trigger.id, fireAt: 'f1' }], 'delivered').map((e) => e.type)).toEqual(['todo.reminded']);
    expect(store.todos.markFires([{ triggerId: trigger.id, fireAt: 'f1' }], 'delivered')).toEqual([]);
    expect(store.todos.pendingFires()).toEqual([]);
    expect(store.db.all(`SELECT aggregate_id AS id, payload FROM events WHERE type = 'todo.reminded'`)).toEqual([{ id: todo.id, payload: JSON.stringify({ triggerId: trigger.id, fireAt: 'f1' }) }]);
  });

  it('错过的记 missed，不写 last_fired_at；进汇总以后改 summarized；保留期只清投完和进过汇总的', () => {
    const { trigger } = setup();
    store.todos.advance({ triggerId: trigger.id, fireAt: 'm1', status: 'missed', nextFireAt: null });
    expect(store.todos.missedFires().map((f) => f.fireAt)).toEqual(['m1']);
    expect(store.todos.triggersOf(trigger.todoId)[0]!.lastFiredAt).toBeNull();
    store.todos.markFires([{ triggerId: trigger.id, fireAt: 'm1' }], 'summarized');
    expect(store.todos.missedFires()).toEqual([]);
    store.todos.advance({ triggerId: trigger.id, fireAt: 'p1', status: 'pending', nextFireAt: null });
    expect(store.todos.pruneFires('2099-01-01T00:00:00.000Z')).toBe(1);
    expect(store.todos.pendingFires().map((f) => f.fireAt)).toEqual(['p1']);
    expect(queryPlan(`SELECT trigger_id FROM todo_fires WHERE status IN ('pending', 'missed') AND status = 'pending'`)).toContain('todo_fires_open');
  });

  it('稍后提醒：只改下一次的时刻', () => {
    const { trigger, todo } = setup();
    const snoozed = store.todos.snooze(trigger.id, '2026-12-17T03:00:00.000Z');
    expect(snoozed).toMatchObject({ nextFireAt: '2026-12-17T03:00:00.000Z', snoozedUntil: '2026-12-17T03:00:00.000Z', fireAt: '2026-12-17T01:00:00.000Z' });
    expect(store.todos.get(todo.id)!.dueAt).toBeNull();
  });

  it('再提醒一次：改还会响的那条，没有就加一条；发 todo.changed（待办页跟着刷新）', () => {
    const { trigger, todo } = setup();
    const again = store.todos.remindAgain(todo.id, '2026-12-17T05:00:00.000Z');
    expect(again.record).toMatchObject({ id: trigger.id, nextFireAt: '2026-12-17T05:00:00.000Z' });
    expect(again.events.map((e) => [e.type, e.aggregateId])).toEqual([['todo.changed', todo.id]]);
    const bare = store.todos.create({ workspaceId: todo.workspaceId, title: '没提醒的', source: 'desk' }, null).record;
    expect(store.todos.remindAgain(bare.id, '2026-12-18T01:00:00.000Z').record).toMatchObject({ kind: 'once', fireAt: '2026-12-18T01:00:00.000Z', nextFireAt: '2026-12-18T01:00:00.000Z' });
    expect(store.todos.triggersOf(bare.id)).toHaveLength(1);
  });

  it('再提醒一次不动周期提醒：只有周期的就另加一条一次性的，周期那条的下一次不变', () => {
    const rule = { every: 'day' as const, at: '21:00' };
    const { record } = store.todos.create({ workspaceId: workspace(), title: '吃药', source: 'desk' }, { kind: 'recurring', fireAt: null, rule, nextFireAt: '2026-12-17T13:00:00.000Z' });
    const again = store.todos.remindAgain(record.id, '2026-12-17T08:00:00.000Z').record;
    expect(again).toMatchObject({ kind: 'once', nextFireAt: '2026-12-17T08:00:00.000Z' });
    const next = () => Object.fromEntries(store.todos.triggersOf(record.id).map((t) => [t.kind, t.nextFireAt]));
    expect(next()).toEqual({ recurring: '2026-12-17T13:00:00.000Z', once: '2026-12-17T08:00:00.000Z' });
    // 再点一次改的是那条一次性的，不再加
    store.todos.remindAgain(record.id, '2026-12-17T09:00:00.000Z');
    expect(store.todos.triggersOf(record.id)).toHaveLength(2);
    expect(next()).toEqual({ recurring: '2026-12-17T13:00:00.000Z', once: '2026-12-17T09:00:00.000Z' });
  });

  it('跳过周期提醒的下一次：只改下一次，不记到点；发 todo.changed', () => {
    const { trigger, todo } = setup();
    const skipped = store.todos.reschedule(trigger.id, '2026-12-18T13:00:00.000Z');
    expect(skipped.record).toMatchObject({ id: trigger.id, nextFireAt: '2026-12-18T13:00:00.000Z' });
    expect(skipped.events.map((e) => [e.type, e.aggregateId])).toEqual([['todo.changed', todo.id]]);
    expect(store.todos.pendingFires()).toEqual([]);
  });

  it('周期规则存成 JSON、读回来是对象', () => {
    const { todo } = setup();
    const t = store.todos.addTrigger(todo.id, { kind: 'recurring', fireAt: null, rule: { every: 'week', at: '09:00', weekday: 4 }, nextFireAt: 'n' });
    expect(t.rule).toEqual({ every: 'week', at: '09:00', weekday: 4 });
  });
});

describe('今日次序', () => {
  it('整天换成新的一份，次序从 1 开始', () => {
    const ws = workspace();
    const a = store.todos.create({ workspaceId: ws, title: 'A', source: 'desk' }, null).record.id;
    const b = store.todos.create({ workspaceId: ws, title: 'B', source: 'desk' }, null).record.id;
    store.todos.setDayPlan('2026-12-16', [a, b]);
    store.todos.setDayPlan('2026-12-16', [b]);
    expect([...store.todos.dayPlan('2026-12-16')]).toEqual([[b, 1]]);
    expect(store.todos.dayPlan('2026-12-17').size).toBe(0);
  });
});
