import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from './index.js';

let clock = Date.parse('2026-12-03T08:00:00.000Z');
let store: Store;
beforeEach(async () => {
  store = await openStore(':memory:', () => new Date((clock += 1000)));
});
afterEach(() => store.close());

const queryPlan = (sql: string, ...params: unknown[]) =>
  store.db.raw
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...(params as string[]))
    .map((r) => String(r.detail))
    .join(' | ');

function seed() {
  const ws = store.tasks.ensureWorkspace('demo', 'D:/demo');
  const { record: session } = store.coordinator.createMainSession(ws.id, '默认会话');
  const sid = session.sessionId;
  const task = (key: string) =>
    store.tasks.createTask({ workspaceId: ws.id, title: key, goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: key }).record.task.id;
  /** 一句话（可记到任务上）和它的唤醒；runId 给了就是这一轮处理了它。 */
  const said = (text: string, taskId: string | null, runId?: string) => {
    const wake = store.coordinator.addWake({ sessionId: sid, trigger: 'user_message', dedupeKey: `msg:${text}`, summary: text })!.record;
    const message = store.messages.append(sid, 'user', text, null, null, null, null, taskId).record;
    store.coordinator.setWakeMessage(wake.id, message.id);
    if (runId) store.coordinator.setWake(wake.id, 'running', { runId });
    return message;
  };
  const run = () => store.runs.createRun({ subtaskId: session.subtaskId, sessionId: sid, runtime: 'claude' }).record.id;
  return { sid, task, said, run };
}

describe('任务群发言（迁移 046）', () => {
  it('②回复记到哪个任务：这一轮的话都说同一个任务才记；混了别的任务、不带任务的话或任务事件时不记', () => {
    const { sid, task, said, run } = seed();
    const a = task('A');
    const b = task('B');
    const single = run();
    said('只说 A', a, single);
    expect(store.messages.replyTaskOf(single)).toBe(a);

    const mixed = run();
    said('说 A', a, mixed);
    said('说 B', b, mixed);
    expect(store.messages.replyTaskOf(mixed)).toBeNull();

    const plain = run();
    said('说 A 的', a, plain);
    said('普通的一句', null, plain);
    expect(store.messages.replyTaskOf(plain)).toBeNull();

    const event = run();
    said('又说 A', a, event);
    const wake = store.coordinator.addWake({ sessionId: sid, trigger: 'task_event', dedupeKey: 'evt:1', summary: '节点阻塞' })!.record;
    store.coordinator.setWake(wake.id, 'running', { runId: event });
    expect(store.messages.replyTaskOf(event)).toBeNull();
  });

  it('②回复没记到任务上的那句话标「回复在对话里」；还没回复的不标', () => {
    const { sid, task, said, run } = seed();
    const a = task('A');
    const b = task('B');
    const mixed = run();
    said('说 A', a, mixed);
    said('说 B', b, mixed);
    store.messages.append(sid, 'assistant', '两件事一起回答', mixed, null, null, 'coordinator', store.messages.replyTaskOf(mixed));
    const own = run();
    said('A 再补一句', a, own);
    store.messages.append(sid, 'assistant', '好', own, null, null, 'coordinator', store.messages.replyTaskOf(own));
    said('A 还没回的', a, run());
    expect(store.messages.ofTask(a).map((m) => [m.role, m.body, m.replyElsewhere])).toEqual([
      ['user', '说 A', true],
      ['user', 'A 再补一句', false],
      ['assistant', '好', false],
      ['user', 'A 还没回的', false],
    ]);
  });

  it('⑥按任务、按消息找唤醒都走部分索引；对话里记了哪些任务；从迁移 046 起才开始记', () => {
    const { sid, task, said } = seed();
    const a = task('A');
    said('说 A', a);
    said('普通', null);
    expect(store.messages.tasksOfSession(sid)).toEqual([a]);
    expect(queryPlan(`SELECT id FROM messages WHERE task_id = ? ORDER BY id`, a)).toContain('messages_by_task');
    expect(queryPlan(`SELECT 1 FROM wakes WHERE message_id = ?`, 1)).toContain('wakes_by_message');
    expect(store.messages.taskTrackingSince()).toMatch(/^\d{4}-\d\d-\d\dT/);
  });
});
