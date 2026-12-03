import type { PlanNodeInput } from '@paldock/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from './index.js';

let store: Store;
beforeEach(async () => {
  store = await openStore(':memory:', () => new Date('2026-12-03T12:00:00.000Z'));
});
afterEach(() => store.close());

const queryPlan = (sql: string, ...params: string[]) =>
  store.db.raw
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params)
    .map((r) => String(r.detail))
    .join(' | ');

const node = (key: string, role: string, dependsOn: string[] = []): PlanNodeInput => ({ key, role, title: `标题 ${key}`, goal: `做 ${key}`, paths: [], dependsOn });

/** 一个确认了的计划：开发两步、测试一步。 */
function confirmed() {
  const ws = store.tasks.ensureWorkspace('demo', 'D:/demo');
  const coordinator = store.tasks.createTask({ workspaceId: ws.id, title: '协调', goal: '拆任务', role: 'coordinator', checkCommand: null, checkConfirmed: false, idempotencyKey: 'coord' }).record;
  const run = store.runs.createRun({ subtaskId: coordinator.subtask.id, sessionId: coordinator.session.id, runtime: 'claude' }).record;
  const plan = store.plans.propose({ workspaceId: ws.id, title: '加记住我', goal: '实现记住我', nodes: [node('a', 'developer'), node('b', 'developer', ['a']), node('t', 'tester', ['b'])], proposedByRunId: run.id }).record;
  const { record } = store.plans.confirm(plan.id, plan.version, null, 'desktop');
  const byKey = (key: string) => record.created.find((s) => s.nodeKey === key)!;
  return { ws, plan, created: record.created, byKey };
}

describe('开工会（AU-13）', () => {
  it('开一次开工会：每个角色一行，挂起这次的节点；成员交问题、协调助手作答、问你、开工都按版本改，事件带任务 ID', () => {
    const { plan, created, byKey } = confirmed();
    const { record, events } = store.kickoffs.create({
      taskId: plan.taskId,
      planId: plan.id,
      held: created.map((s) => s.id),
      members: [
        { role: 'developer', subtaskId: byKey('a').id },
        { role: 'tester', subtaskId: byKey('t').id },
      ],
    });
    expect(record).toMatchObject({ status: 'asking', version: 1, brief: null, noticeId: null, held: created.map((s) => s.id) });
    expect(events.map((e) => [e.type, e.payload])).toEqual([['kickoff.changed', { taskId: plan.taskId, status: 'asking' }]]);
    expect(store.kickoffs.members(record.id).map((m) => [m.role, m.status])).toEqual([
      ['developer', 'pending'],
      ['tester', 'pending'],
    ]);
    // 每版计划只开一次
    expect(() => store.kickoffs.create({ taskId: plan.taskId, planId: plan.id, held: [], members: [] })).toThrow();

    // 挂起：这次的节点在开着的开工会里；别的任务查不到
    expect(store.kickoffs.holding(plan.taskId, byKey('b').id)?.id).toBe(record.id);
    expect(store.kickoffs.holding('task_other', byKey('b').id)).toBeUndefined();

    const reviewRun = store.runs.createRun({ subtaskId: byKey('a').id, sessionId: store.tasks.getSessionOfSubtask(byKey('a').id)!.id, runtime: 'codex', purpose: 'review' }).record;
    expect(store.kickoffs.setMember(record.id, 'developer', 'running', { runId: reviewRun.id }).record).toMatchObject({ status: 'running', runId: reviewRun.id });
    expect(store.kickoffs.memberOfRun(reviewRun.id)).toMatchObject({ kickoffId: record.id, role: 'developer' });
    // 改状态时 runId 不传不清空
    expect(store.kickoffs.setMember(record.id, 'developer', 'asked').record).toMatchObject({ status: 'asked', runId: reviewRun.id, reason: null });
    expect(store.kickoffs.setMember(record.id, 'tester', 'timeout', { reason: '10 分钟没交' }).record).toMatchObject({ status: 'timeout', reason: '10 分钟没交' });
    expect(() => store.kickoffs.setMember(record.id, 'docs', 'clear')).toThrow(/没有这个成员/);

    const [q1, q2] = store.kickoffs.addQuestions(record.id, 'developer', ['登录要不要记住 30 天？', '旧的 cookie 要兼容吗？']);
    store.kickoffs.answer(q1!.id, { answer: null, answeredBy: null, askUser: true, later: true });
    store.kickoffs.answer(q2!.id, { answer: '不用兼容，旧的直接失效', answeredBy: 'coordinator', askUser: false, later: false });
    expect(store.kickoffs.questions(record.id).map((q) => [q.body, q.answer, q.answeredBy, q.askUser, q.later])).toEqual([
      ['登录要不要记住 30 天？', null, null, true, true],
      ['旧的 cookie 要兼容吗？', '不用兼容，旧的直接失效', 'coordinator', false, false],
    ]);

    const answering = store.kickoffs.setStatus(record.id, 1, 'answering').record;
    const waiting = store.kickoffs.setStatus(record.id, answering.version, 'waiting_user', { brief: '做什么：…', noticeId: 7, note: '测试助手没问上：10 分钟没交' }).record;
    expect(waiting).toMatchObject({ status: 'waiting_user', brief: '做什么：…', noticeId: 7, note: '测试助手没问上：10 分钟没交', version: 3 });
    expect(() => store.kickoffs.setStatus(record.id, 1, 'started')).toThrow(/已经变了/);
    expect(store.kickoffs.open().map((k) => k.id)).toEqual([record.id]);
    // 开工后不再挂起，开工说明和问你的那张保留
    const started = store.kickoffs.setStatus(record.id, waiting.version, 'started').record;
    expect(started).toMatchObject({ status: 'started', brief: '做什么：…', noticeId: 7 });
    expect(store.kickoffs.holding(plan.taskId, byKey('b').id)).toBeUndefined();
    expect(store.kickoffs.open()).toEqual([]);
    expect(store.kickoffs.latestOfTask(plan.taskId)?.id).toBe(record.id);
  });

  it('任务列表和「待我处理」：开工会还开着时任务行带上在哪一步；等你答时「待我处理」多一条，写几个问题要你答，成员在问、协调助手作答时不算', () => {
    const { plan, created, byKey } = confirmed();
    const { record } = store.kickoffs.create({ taskId: plan.taskId, planId: plan.id, held: created.map((s) => s.id), members: [{ role: 'developer', subtaskId: byKey('a').id }] });
    const row = () => store.tasks.listTasks(10).find((t) => t.task.id === plan.taskId)!;
    const kickoffItems = () => store.attention.list().filter((i) => i.kind === 'kickoff');
    expect(row().kickoff).toBe('asking');
    expect(kickoffItems()).toEqual([]);
    const [q1, q2] = store.kickoffs.addQuestions(record.id, 'developer', ['记住几天？', '旧 cookie 要兼容吗？']);
    store.kickoffs.answer(q1!.id, { answer: null, answeredBy: null, askUser: true, later: false });
    store.kickoffs.answer(q2!.id, { answer: '不用', answeredBy: 'coordinator', askUser: false, later: false });
    const answering = store.kickoffs.setStatus(record.id, 1, 'answering').record;
    expect(row().kickoff).toBe('answering');
    expect(kickoffItems()).toEqual([]);
    const waiting = store.kickoffs.setStatus(record.id, answering.version, 'waiting_user', { noticeId: 3 }).record;
    expect(row().kickoff).toBe('waiting_user');
    expect(kickoffItems()).toEqual([expect.objectContaining({ itemId: record.id, taskId: plan.taskId, reason: '开工前成员有 1 个问题要你答，答完才开工' })]);
    store.kickoffs.setStatus(record.id, waiting.version, 'started');
    expect(row().kickoff).toBeNull();
    expect(kickoffItems()).toEqual([]);
  });

  it('查询走索引', () => {
    expect(queryPlan(`SELECT k.status FROM kickoffs k WHERE k.task_id = ? AND k.status IN ('asking', 'answering', 'waiting_user') ORDER BY k.created_at DESC LIMIT 1`, 't')).toMatch(/kickoffs_by_task/);
    expect(queryPlan(`SELECT k.id FROM kickoffs k JOIN tasks t ON t.id = k.task_id WHERE k.status IN ('asking', 'answering', 'waiting_user') AND k.status = 'waiting_user'`)).toMatch(/kickoffs_open/);
    expect(queryPlan(`SELECT id FROM wakes WHERE dedupe_key = ?`, 'kickoff:k')).toMatch(/INDEX/);
    expect(queryPlan(`SELECT id FROM kickoffs WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`, 't')).toMatch(/kickoffs_by_task/);
    expect(queryPlan(`SELECT id FROM kickoffs WHERE status IN ('asking', 'answering', 'waiting_user') ORDER BY created_at`)).toMatch(/kickoffs_open/);
    expect(queryPlan(`SELECT role FROM kickoff_members WHERE run_id = ?`, 'r')).toMatch(/kickoff_members_by_run/);
    expect(queryPlan(`SELECT id FROM kickoff_questions WHERE kickoff_id = ? ORDER BY id`, 'k')).toMatch(/kickoff_questions_by_kickoff/);
  });

  it('项目设置「开工前先开会」默认开，改了能读回', () => {
    const ws = store.tasks.ensureWorkspace('demo', 'D:/demo');
    expect(store.projectSettings.get(ws.id).kickoff).toBe(true);
    const { record } = store.projectSettings.set(ws.id, 0, { kickoff: false });
    expect(record).toMatchObject({ kickoff: false, mode: 'team', version: 1 });
    expect(store.projectSettings.set(ws.id, 1, { mode: 'solo' }).record).toMatchObject({ kickoff: false, mode: 'solo' });
  });

  it('开工会那一轮的 Run（迁移 054）：读出来是 kickoff、尝试次数往负数走，不算最近一次工作 Run；之后第一次工作 Run 仍是第 1 次', () => {
    const { byKey } = confirmed();
    const a = byKey('a');
    const session = store.tasks.getSessionOfSubtask(a.id)!;
    const first = store.runs.createRun({ subtaskId: a.id, sessionId: session.id, runtime: 'claude', purpose: 'kickoff' }).record;
    const again = store.runs.createRun({ subtaskId: a.id, sessionId: session.id, runtime: 'claude', purpose: 'kickoff' }).record;
    expect([first.purpose, first.attempt, again.attempt]).toEqual(['kickoff', -1, -2]);
    expect(store.runs.latestRun(a.id)).toBeUndefined();
    const work = store.runs.createRun({ subtaskId: a.id, sessionId: session.id, runtime: 'claude' }).record;
    const review = store.runs.createRun({ subtaskId: a.id, sessionId: session.id, runtime: 'claude', purpose: 'review' }).record;
    expect([work.purpose, work.attempt, review.purpose, review.attempt]).toEqual(['work', 1, 'review', 2]);
    expect(store.runs.latestRun(a.id)!.id).toBe(work.id);
    // 库里 purpose 仍是 review（008 的 CHECK 不改），标记只能配负的尝试次数
    expect(store.db.raw.prepare('SELECT purpose, kickoff FROM runs WHERE id = ?').get(first.id)).toEqual({ purpose: 'review', kickoff: 1 });
    expect(() => store.db.raw.prepare('UPDATE runs SET kickoff = 1 WHERE id = ?').run(work.id)).toThrow(/CHECK/);
    // 两种取尝试次数的子查询都走 (subtask_id, attempt) 唯一索引
    for (const op of ['>', '<']) expect(queryPlan(`SELECT max(attempt) FROM runs WHERE subtask_id = ? AND attempt ${op} 0`, a.id)).toMatch(/sqlite_autoindex_runs_2/);
  });
});
