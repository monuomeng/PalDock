import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from './index.js';

let clock = Date.parse('2026-12-04T09:00:00.000Z');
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

function fixture() {
  const workspace = store.tasks.ensureWorkspace('a', 'D:/a');
  const { record } = store.tasks.createTask({ workspaceId: workspace.id, title: 't', goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'k1' });
  const run = store.runs.createRun({ subtaskId: record.subtask.id, sessionId: record.session.id, runtime: 'claude' }).record.id;
  const member = store.members.ensureRole(record.task.id, 'developer');
  const main = store.coordinator.createMainSession(workspace.id, '对话').record;
  const message = store.messages.append(main.sessionId, 'user', '@开发 只改 Telegram', null, null, null, null, record.task.id).record.id;
  const add = (id: string, extra: { resendOf?: string } = {}) =>
    store.mentions.add({ id, taskId: record.task.id, subtaskId: record.subtask.id, memberId: member.id, body: '只改 Telegram', messageId: message, quotedMessageId: null, ...extra });
  return { task: record.task.id, subtask: record.subtask.id, run, main, message, add };
}

describe('mentions（迁移 063，AU-09）', () => {
  it('新的一条排队；同一个编号再加不重复；发送前先落盘目标 Run，只在还排着时生效', () => {
    const f = fixture();
    const first = f.add('men_1')!;
    expect(first.record).toMatchObject({ status: 'queued', targetRunId: null, judgement: null });
    expect(first.events).toEqual([expect.objectContaining({ type: 'mention.changed', aggregateId: 'men_1', payload: { taskId: f.task, status: 'queued' } })]);
    expect(f.add('men_1')).toBeUndefined();
    expect(store.mentions.open().map((m) => m.id)).toEqual(['men_1']);

    expect(store.mentions.markSending('men_1', f.run, 'append')?.record).toMatchObject({ status: 'sending', targetRunId: f.run, via: 'append', sentAt: expect.any(String) });
    expect(store.mentions.markSending('men_1', f.run, 'append')).toBeUndefined();
    expect(store.mentions.update('men_1', { status: 'delivered', stage: 'handed' })?.record).toMatchObject({ status: 'delivered', stage: 'handed', targetRunId: f.run });
    expect(store.mentions.ofRun(f.run).map((m) => m.id)).toEqual(['men_1']);
    expect(store.mentions.open()).toEqual([]);
  });

  it('发送中必须有目标 Run；判定人和判定时间一起有；「再发一次」指向原来那条', () => {
    const f = fixture();
    f.add('men_1');
    expect(() => store.db.run(`UPDATE mentions SET status = 'sending' WHERE id = 'men_1'`)).toThrow(/CHECK/);
    expect(() => store.db.run(`UPDATE mentions SET judgement = 'question', judged_by = 'host' WHERE id = 'men_1'`)).toThrow(/CHECK/);
    expect(() => store.db.run(`UPDATE mentions SET judgement = 'pending', judged_by = 'host', judged_at = 'x' WHERE id = 'men_1'`)).toThrow(/CHECK/);
    store.mentions.update('men_1', { status: 'unknown', reason: '发出后没拿到回执' });
    expect(f.add('men_2', { resendOf: 'men_1' })?.record).toMatchObject({ status: 'queued', resendOf: 'men_1' });
    expect(store.mentions.ofTask(f.task).map((m) => m.id)).toEqual(['men_1', 'men_2']);
  });

  it('删对话时消息跟着删，投递记录留着、原话还在', () => {
    const f = fixture();
    f.add('men_1');
    store.mentions.update('men_1', { status: 'undelivered', reason: '任务已叫停' });
    store.coordinator.deleteMainSession(f.main.sessionId);
    expect(store.mentions.get('men_1')).toMatchObject({ messageId: null, body: '只改 Telegram', status: 'undelivered' });
  });

  it('同一毫秒的两条按加入顺序排，不按编号（d912c47 的 CI 47328638547：编号是随机的，按编号排时 macOS 上顺序反过来）', () => {
    const f = fixture();
    f.add('men_z');
    f.add('men_a');
    store.db.run(`UPDATE mentions SET created_at = '2026-12-04T00:00:00.000Z'`);
    for (const id of ['men_z', 'men_a']) {
      store.mentions.markSending(id, f.run, 'append');
      store.mentions.update(id, { status: 'delivered', stage: 'handed' });
    }
    expect(store.mentions.ofTask(f.task).map((m) => m.id)).toEqual(['men_z', 'men_a']);
    expect(store.mentions.ofRun(f.run).map((m) => m.id)).toEqual(['men_z', 'men_a']);
  });

  it('追问还是改要求（AU-10）：待判定不记判定人；判定记谁、什么时候；还在等判定的按加入顺序列出；清掉后不再列出', () => {
    const f = fixture();
    f.add('men_1');
    f.add('men_2');
    expect(store.mentions.judge('men_1', 'pending', null)?.record).toMatchObject({ judgement: 'pending', judgedBy: null, judgedAt: null });
    store.mentions.judge('men_2', 'pending', null);
    expect(store.mentions.judging(f.subtask).map((m) => m.id)).toEqual(['men_1', 'men_2']);
    expect(store.mentions.judgingOfTask(f.task).map((m) => m.id)).toEqual(['men_1', 'men_2']);
    expect(store.mentions.judge('men_1', 'change', 'assistant')?.record).toMatchObject({ judgement: 'change', judgedBy: 'assistant', judgedAt: expect.any(String) });
    store.mentions.judge('men_2', null, null);
    expect(store.mentions.judging(f.subtask)).toEqual([]);
    expect(store.mentions.judgingOfTask(f.task)).toEqual([]);
    expect(() => store.mentions.judge('men_2', 'pending', 'host')).toThrow(/CHECK/);
    expect(store.mentions.judge('men_x', 'question', 'user')).toBeUndefined();
  });

  it('查询走索引', () => {
    expect(queryPlan(`SELECT id FROM mentions WHERE task_id = 'x' ORDER BY created_at, rowid`)).toContain('mentions_by_task');
    expect(queryPlan(`SELECT id FROM mentions WHERE status IN ('queued', 'sending') ORDER BY created_at, rowid`)).toContain('mentions_open');
    expect(queryPlan(`SELECT id FROM mentions WHERE target_run_id = 'r' ORDER BY created_at, rowid`)).toContain('mentions_by_run');
    expect(queryPlan(`SELECT id FROM mentions WHERE subtask_id = 's' AND judgement = 'pending'`)).toContain('mentions_judging');
    expect(queryPlan(`SELECT id FROM mentions WHERE task_id = 't' AND judgement = 'pending' ORDER BY created_at, rowid`)).toContain('mentions_by_task');
  });
});
