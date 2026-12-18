import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APPROVAL_STATUSES, RUN_STATUSES, SUBTASK_STATUSES, TASK_STATUSES, type SubtaskStatus } from '@paldock/contracts';
import { DomainError, runMachine, taskIdPrefix, taskKey } from '@paldock/domain';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Clock } from './clock.js';
import { Database } from './database.js';
import { EventLog } from './event-log.js';
import { MIGRATIONS, migrate } from './migrations/index.js';
import { ACTIVE_RUN_STATUSES, openStore, type Store } from './index.js';

let clock = new Date('2026-11-23T08:00:00.000Z');
const now = () => clock;
const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));

let store: Store;
const LATEST = MIGRATIONS.at(-1)!.version;

beforeEach(async () => {
  clock = new Date('2026-11-23T08:00:00.000Z');
  store = await openStore(':memory:', now);
});
afterEach(() => store.close());

let seeded = 0;
function seedTask() {
  const ws = store.tasks.ensureWorkspace('demo', `D:/demo-${++seeded}`);
  const { task, subtask: sub, session } = store.tasks.createTask({
    workspaceId: ws.id,
    title: '加记住我',
    goal: '实现记住我',
    role: 'developer',
    checkCommand: { executable: 'pnpm', args: ['test'] },
    checkConfirmed: true,
    idempotencyKey: `key-${seeded}`,
  }).record;
  return { ws, task, sub, session };
}
function seedRun() {
  const base = seedTask();
  const run = store.runs.createRun({ subtaskId: base.sub.id, sessionId: base.session.id, runtime: 'mock' }).record;
  return { ...base, run };
}
/** 依次迁移子任务，返回最后的版本号。 */
function walkSubtask(id: string, version: number, ...states: SubtaskStatus[]) {
  for (const to of states) version = store.tasks.transitionSubtask(id, version, to).record.version;
  return version;
}
const approvalOf = (runId: string) =>
  store.runs.requestApproval({
    runId,
    kind: 'command',
    riskLevel: 'medium',
    summary: 'pnpm install',
    detail: 'pnpm install --frozen-lockfile',
    cwd: 'D:/wt',
    nativeRequestId: 'req-1',
    ttlMs: 60_000,
  }).record;

const plan = (sql: string) =>
  store.db.raw
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all()
    .map((r) => String(r.detail))
    .join(' | ');

describe('任务创建', () => {
  it('任务、子任务、会话同一事务创建并直接排队；检查命令按 JSON 往返', () => {
    const { task, sub, session } = seedTask();
    expect(task).toMatchObject({ status: 'queued', checkCommand: { executable: 'pnpm', args: ['test'] } });
    expect(task.checkConfirmedAt).not.toBeNull();
    expect(sub).toMatchObject({ taskId: task.id, status: 'queued', worktreePath: null });
    expect(session).toMatchObject({ kind: 'agent', subtaskId: sub.id });
    expect(store.tasks.getTask(task.id)).toEqual(task);
  });

  it('同一项目路径复用工作区；幂等键查回已建任务并走唯一部分索引', () => {
    const a = store.tasks.ensureWorkspace('x', 'D:/same');
    expect(store.tasks.ensureWorkspace('y', 'D:/same').id).toBe(a.id);
    const { task } = seedTask();
    expect(store.tasks.findTaskByIdempotencyKey(`key-${seeded}`)?.id).toBe(task.id);
    expect(plan(`SELECT id FROM tasks WHERE idempotency_key = 'k'`)).toContain('tasks_by_idempotency_key');
  });

  it('任务列表带子任务与最新 Run 状态', () => {
    const { task, sub, session } = seedTask();
    store.runs.createRun({ subtaskId: sub.id, sessionId: session.id, runtime: 'mock' });
    expect(store.tasks.listTasks(10)[0]).toMatchObject({
      task: { id: task.id },
      subtaskStatus: 'queued',
      latestRunStatus: 'starting',
    });
  });

  it('最近的任务按子任务最后一次变化排序，带最近活动时间；查询走索引', () => {
    const first = seedTask();
    advance(1_000);
    const second = seedTask();
    advance(1_000);
    const moved = store.tasks.transitionSubtask(first.sub.id, first.sub.version, 'running').record;
    expect(store.tasks.listTasks(10).map((t) => t.task.id)).toEqual([second.task.id, first.task.id]);
    expect(store.tasks.recentTasks(10)).toMatchObject([
      { task: { id: first.task.id }, lastActivityAt: moved.updatedAt },
      { task: { id: second.task.id } },
    ]);
    expect(plan(`SELECT id FROM subtasks ORDER BY updated_at DESC LIMIT 10`)).toContain('subtasks_by_activity');
  });

  it('按 ID 前缀找任务走主键范围（短编号、分支名里的编号）', () => {
    const { task } = seedTask();
    const key = taskKey(task.id);
    expect(store.tasks.findTasksByIdPrefix(taskIdPrefix(key.slice(0, 6))!, 2).map((t) => t.id)).toEqual([task.id]);
    expect(store.tasks.findTasksByIdPrefix(taskIdPrefix(key.slice(0, 12))!, 2).map((t) => t.id)).toEqual([task.id]);
    expect(store.tasks.findTasksByIdPrefix(taskIdPrefix('0000000000')!, 2)).toEqual([]);
    expect(plan(`SELECT id FROM tasks WHERE id >= 'task_a' AND id < 'task_a' || '~' LIMIT 2`)).toMatch(/USING (INTEGER )?PRIMARY KEY|sqlite_autoindex_tasks/);
  });

  it('接续的任务记下来源', () => {
    const source = seedTask();
    const { task } = store.tasks.createTask({
      workspaceId: source.ws.id,
      title: '接着做',
      goal: '接着做',
      role: 'developer',
      checkCommand: null,
      checkConfirmed: false,
      idempotencyKey: 'key-continue',
      continuedFromTaskId: source.task.id,
    }).record;
    expect(task.continuedFromTaskId).toBe(source.task.id);
    expect(store.tasks.getTask(task.id)?.continuedFromTaskId).toBe(source.task.id);
  });

  it('worktree 只设置一次', () => {
    const { sub } = seedTask();
    expect(store.tasks.setWorktree(sub.id, 'D:/wt', 'paldock/x', 'abc')).toMatchObject({ worktreePath: 'D:/wt', version: 1 });
    expect(store.tasks.setWorktree(sub.id, 'D:/other', 'paldock/y', 'def')).toBeUndefined();
  });
});

describe('任务状态与事件', () => {
  it('状态更新与事件同事务提交，返回值来自 RETURNING', () => {
    const { task } = seedTask();
    const change = store.tasks.transitionTask(task.id, 0, 'running');
    expect(change.record).toMatchObject({ id: task.id, status: 'running', version: 1 });
    expect(change.events[0]).toMatchObject({ type: 'task.status_changed', payload: { from: 'queued', to: 'running' } });
    expect(store.events.since(change.events[0]!.seq - 1, 10)).toEqual(change.events);
  });

  it('状态变化的原因很长时（执行器的报错原文）事件里截到 500 字，照样过得了契约', () => {
    const { task } = seedTask();
    const change = store.tasks.transitionTask(task.id, 0, 'running', '错'.repeat(2000));
    expect((change.events[0]!.payload as { reason: string }).reason).toHaveLength(500);
    expect(store.events.unsendable.size).toBe(0);
  });

  it('开工会那一轮的 Run 尝试次数是负数，run.created 照样过得了契约（2026-12-04：过不了时桌面会断开连接）', () => {
    const { sub, session } = seedTask();
    const kickoff = store.runs.createRun({ subtaskId: sub.id, sessionId: session.id, runtime: 'mock', purpose: 'kickoff' });
    expect(kickoff.record.attempt).toBe(-1);
    expect(kickoff.events[0]).toMatchObject({ type: 'run.created', payload: { attempt: -1 } });
    expect(store.events.since(kickoff.events[0]!.seq - 1, 10)).toEqual(kickoff.events);
    expect(store.events.unsendable.size).toBe(0);
  });

  it('入库时过不了契约：测试里直接抛错；产品里照样入库、记下序号不广播，只报类型、序号、字段路径和错误码', () => {
    const bad = { type: 'run.created', payload: { subtaskId: 'sub_x', runtime: 'mock', attempt: 0 } } as never;
    expect(() => store.transaction(() => store.events.append('run_x', bad))).toThrow(/run\.created #\d+ payload\.attempt:custom/);
    const loose = new EventLog(store.db, new Clock(now), false);
    const problems: string[] = [];
    loose.reportInvalid = (problem) => problems.push(problem);
    const event = store.transaction(() => loose.append('run_x', bad));
    expect(loose.unsendable.has(event.seq)).toBe(true);
    expect(problems).toEqual([`run.created #${event.seq} payload.attempt:custom`]);
  });

  // 载荷不是 JSON 的行进不了库（events.payload 有 CHECK json_valid），page() 里的 JSON.parse 仍按坏行处理，只是写不出这样的用例
  it('读库时过不了契约的行跳过并报出来，前后的事件照常读；补发按读到的最后一行往下翻', () => {
    const problems: string[] = [];
    store.events.reportInvalid = (problem) => problems.push(problem);
    const raw = (type: string, payload: string) =>
      store.db.get<{ seq: number }>(`INSERT INTO events (aggregate_id, type, payload, schema_version, occurred_at) VALUES ('x', ?, ?, 1, '2026-12-04T00:00:00.000Z') RETURNING seq`, type, payload)!.seq;
    const start = store.events.headSeq();
    const good1 = raw('task.member_renamed', '{"memberId":"m1"}');
    const narrow = raw('run.created', '{"subtaskId":"s","runtime":"codex","attempt":0}');
    const good2 = raw('task.member_renamed', '{"memberId":"m2"}');
    expect(store.events.since(start, 10).map((e) => e.seq)).toEqual([good1, good2]);
    expect(store.events.page(start, 2)).toMatchObject({ events: [{ seq: good1 }], lastSeq: narrow, rows: 2 });
    expect(problems).toEqual([`run.created #${narrow} payload.attempt:custom`, `run.created #${narrow} payload.attempt:custom`]);
  });

  it('版本不符返回 conflict，且不写入事件', () => {
    const { task } = seedTask();
    store.tasks.transitionTask(task.id, 0, 'running');
    const before = store.events.since(0, 100).length;
    expect(() => store.tasks.transitionTask(task.id, 0, 'cancelled')).toThrowError(
      expect.objectContaining({ code: 'conflict' }) as unknown as Error,
    );
    expect(store.events.since(0, 100)).toHaveLength(before);
  });

  it('非法迁移整体回滚', () => {
    const { task } = seedTask();
    expect(() => store.tasks.transitionTask(task.id, 0, 'succeeded')).toThrow(DomainError);
    expect(store.tasks.getTask(task.id)).toMatchObject({ status: 'queued', version: 0 });
  });

  it('同一子任务的 Run 次数递增，退回重做累计次数并记原因', () => {
    const { sub, session } = seedRun();
    expect(store.runs.createRun({ subtaskId: sub.id, sessionId: session.id, runtime: 'mock' }).record.attempt).toBe(2);
    const v = walkSubtask(sub.id, 0, 'running', 'review');
    const reworked = store.tasks.transitionSubtask(sub.id, v, 'queued', '缺少边界测试').record;
    expect(reworked).toMatchObject({ reworkCount: 1, statusReason: '缺少边界测试' });
    expect(store.tasks.transitionSubtask(sub.id, reworked.version, 'running').record.statusReason).toBeNull();
  });
});

describe('Run 的原生身份', () => {
  it('thread 与 turn 各只写一次；续做的新 Run 指向原 Run 且共用 thread', () => {
    const { run, sub, session } = seedRun();
    expect(store.runs.recordThread(run, 'thr_1')?.nativeThreadId).toBe('thr_1');
    expect(store.runs.recordThread(run, 'thr_2')).toBeUndefined();
    expect(store.runs.recordTurn(run.id, 'turn_1')?.nativeTurnId).toBe('turn_1');
    expect(store.runs.recordTurn(run.id, 'turn_2')).toBeUndefined();

    const resumed = store.runs.createRun({
      subtaskId: sub.id,
      sessionId: session.id,
      runtime: 'mock',
      nativeThreadId: 'thr_1',
      resumesRunId: run.id,
    }).record;
    expect(resumed).toMatchObject({ attempt: 2, nativeThreadId: 'thr_1', nativeTurnId: null, resumesRunId: run.id });
    expect(store.runs.recordThread(resumed, 'thr_1')?.nativeThreadId).toBe('thr_1');
    expect(store.runs.getRun(run.id)?.nativeTurnId).toBe('turn_1');
    expect(store.db.all('SELECT native_id FROM runtime_sessions')).toEqual([{ native_id: 'thr_1' }]);
  });

  it('失败原因在终态时写入，结束时间随之填写', () => {
    const { run } = seedRun();
    const failed = store.runs.transitionRun(run.id, 0, 'failed', '启动失败').record;
    expect(failed).toMatchObject({ status: 'failed', failureReason: '启动失败' });
    expect(failed.endedAt).not.toBeNull();
  });
});

describe('审批', () => {
  it('回答时间从第一次问到你起算，不超过提出后的绝对上限；重发、外部送达不再延长', () => {
    const { run, task } = seedRun();
    const main = store.coordinator.createMainSession(task.workspaceId, '主会话').record;
    const minutesFromNow = (iso: string) => Math.round((Date.parse(iso) - clock.getTime()) / 60_000);
    const late = approvalOf(run.id);
    // 提出 50 分钟后才问到你：原来 5 分钟后就过期
    store.db.run(`UPDATE approvals SET requested_at = ?, expires_at = ? WHERE id = ?`, new Date(clock.getTime() - 50 * 60_000).toISOString(), new Date(clock.getTime() + 5 * 60_000).toISOString(), late.id);
    const item = { ref: late.id, kind: 'approval' as const, version: 0, decision: 'allow' as const, label: 'l', target: null, highImpact: false, sensitive: false };
    const q = store.questions.create({ sessionId: main.sessionId, runId: null, messageId: null, author: 'host', text: '要批吗', items: [item], delivery: 'desktop' }).record;
    const shown = store.runs.getApproval(late.id)!;
    expect(shown.shownAt).not.toBeNull();
    expect(minutesFromNow(shown.expiresAt)).toBe(30);
    // 重发到外部、送达：已经展示过，不再改
    store.questions.setDelivery(q.id, 'sent');
    expect(store.runs.getApproval(late.id)!.expiresAt).toBe(shown.expiresAt);
    store.questions.close(q.id, q.version, 'void', null, []);

    // 提出 1 小时 50 分才问到：回答时间被绝对上限截到 10 分钟
    const old = approvalOf(run.id);
    store.db.run(`UPDATE approvals SET requested_at = ?, expires_at = ? WHERE id = ?`, new Date(clock.getTime() - 110 * 60_000).toISOString(), new Date(clock.getTime() + 60_000).toISOString(), old.id);
    store.questions.create({ sessionId: main.sessionId, runId: null, messageId: null, author: 'host', text: '要批吗', items: [{ ...item, ref: old.id }], delivery: 'pending' });
    expect(store.runs.getApproval(old.id)!.shownAt).toBeNull();
    const pendingQ = store.questions.openOf(main.sessionId)!;
    store.questions.setDelivery(pendingQ.id, 'sent');
    expect(minutesFromNow(store.runs.getApproval(old.id)!.expiresAt)).toBe(10);
  });

  it('过期后不能再批准（重新投递不延长有效期）；拒绝照常', () => {
    const { run } = seedRun();
    const approval = approvalOf(run.id);
    store.db.run(`UPDATE approvals SET expires_at = ? WHERE id = ?`, '2000-01-01T00:00:00.000Z', approval.id);
    expect(() => store.runs.decideApproval(approval.id, 0, 'approved', 'feishu')).toThrowError(/已经过期/);
    expect(store.runs.decideApproval(approval.id, 0, 'denied', 'desktop').record.status).toBe('denied');
  });

  it('先到者为准：第二个决定拿到 conflict', () => {
    const { run } = seedRun();
    const approval = approvalOf(run.id);
    const first = store.runs.decideApproval(approval.id, 0, 'approved', 'feishu');
    expect(first.events[0]).toMatchObject({ type: 'approval.decided', payload: { status: 'approved', via: 'feishu' } });
    expect(() => store.runs.decideApproval(approval.id, 0, 'denied', 'desktop')).toThrowError(/已被修改/);
  });

  it('到期查询与按 Run 查询都走索引', () => {
    const { run } = seedRun();
    const approval = approvalOf(run.id);
    expect(store.runs.expiredApprovals()).toEqual([]);
    advance(60_000);
    expect(store.runs.expiredApprovals().map((a) => a.id)).toEqual([approval.id]);
    expect(plan(`UPDATE approvals SET status = 'cancelled' WHERE run_id = 'r' AND status = 'pending'`)).toContain('approvals_by_run');
    expect(store.runs.cancelPendingApprovals(run.id).record.map((a) => a.status)).toEqual(['cancelled']);
    expect(plan(`SELECT id FROM approvals WHERE status = 'pending' AND expires_at <= ''`)).toContain('approvals_pending');
    expect(plan(`SELECT id FROM approvals WHERE run_id = 'r' AND status = 'pending'`)).toContain('approvals_by_run');
  });
});

describe('证据与验收', () => {
  it('任务详情按 Run 分组返回证据、验收、审批与输出，退回后旧证据仍在', () => {
    const { sub, session, run } = seedRun();
    store.runs.saveResult({
      runId: run.id,
      finalMessage: '完成',
      diffStat: ' 1 file changed',
      checkStatus: 'failed',
      checkExitCode: 1,
      checkDurationMs: 120,
      checkOutputRef: 'checks/x.log',
    });
    store.runs.addReview(run.id, 'rework', '测试没过');
    store.messages.append(session.id, 'assistant', '输出', run.id);
    approvalOf(run.id);
    const retry = store.runs.createRun({ subtaskId: sub.id, sessionId: session.id, runtime: 'mock' }).record;

    const details = store.runs.runDetails(sub.id);
    expect(details.map((d) => d.run.id)).toEqual([run.id, retry.id]);
    expect(details[0]).toMatchObject({
      result: { checkStatus: 'failed', checkExitCode: 1 },
      reviews: [{ decision: 'rework', note: '测试没过' }],
      approvals: [{ kind: 'command', detail: 'pnpm install --frozen-lockfile' }],
      messages: [{ body: '输出', runId: run.id }],
    });
    expect(details[1]).toMatchObject({ result: null, reviews: [], approvals: [], messages: [] });
  });

  it('按 Run 读取输出走部分索引', () => {
    expect(plan(`SELECT id FROM messages WHERE run_id = 'r' ORDER BY id`)).toContain('messages_by_run');
  });
});

describe('待我处理', () => {
  it('A/B：已读不改变待办；拒绝只移除 A；退回重做后新一轮验收是新条目', () => {
    const a = seedRun();
    const approval = approvalOf(a.run.id);
    const b = seedRun();
    const v = walkSubtask(b.sub.id, 0, 'running', 'review');

    expect(store.attention.list()).toEqual([
      expect.objectContaining({ kind: 'approval', itemId: approval.id, taskId: a.task.id, runId: a.run.id, title: '加记住我' }),
      expect.objectContaining({ kind: 'review', itemId: b.run.id, taskId: b.task.id, runId: b.run.id }),
    ]);
    store.attention.markRead('approval', approval.id);
    expect(store.attention.list()).toContainEqual(expect.objectContaining({ itemId: approval.id, read: true }));

    store.runs.decideApproval(approval.id, 0, 'denied', 'desktop');
    expect(store.attention.list().map((i) => i.itemId)).toEqual([b.run.id]);

    store.attention.markRead('review', b.run.id);
    const reworked = store.tasks.transitionSubtask(b.sub.id, v, 'queued', '缺少边界测试').record;
    const retry = store.runs.createRun({ subtaskId: b.sub.id, sessionId: b.session.id, runtime: 'mock' }).record;
    walkSubtask(b.sub.id, reworked.version, 'running', 'review');
    expect(store.attention.list()).toEqual([expect.objectContaining({ kind: 'review', itemId: retry.id, read: false })]);
  });

  it('执行器断线的 Run 显示为待确认，带原因', () => {
    const { run } = seedRun();
    store.runs.transitionRun(run.id, 0, 'running');
    store.runs.transitionRun(run.id, 1, 'unconfirmed', '执行器断线');
    expect(store.attention.list()).toContainEqual(
      expect.objectContaining({ kind: 'unconfirmed_run', itemId: run.id, reason: '执行器断线' }),
    );
  });

  it('派生视图的每个分支都命中索引', () => {
    const detail = plan('SELECT * FROM attention_items');
    expect(detail).toContain('approvals_pending');
    expect(detail).toContain('subtasks_needing_attention');
    expect(detail).toContain('runs_unconfirmed');
  });
});

describe('启动恢复', () => {
  it('未结束的 Run 中断，挂起审批取消，子任务与任务进入阻塞；处理中的入站事件放回队列', () => {
    const { run, sub, task } = seedRun();
    store.tasks.transitionTask(task.id, 0, 'running');
    store.tasks.transitionSubtask(sub.id, 0, 'running');
    store.runs.transitionRun(run.id, 0, 'running');
    store.runs.recordThread(run, 'thr_1');
    const approval = approvalOf(run.id);
    store.inbox.accept('feishu', 'evt_1', 'chat_a', '{}');
    store.inbox.claim(30_000);

    const report = store.interruptActiveWork('服务重启');
    expect(report.interruptedRuns).toEqual([{ id: run.id, subtaskId: sub.id, nativeThreadId: 'thr_1' }]);
    expect(report.reopenedInbox).toBe(1);
    expect(report.events.map((e) => e.type)).toEqual([
      'run.status_changed',
      'approval.decided',
      'subtask.status_changed',
      'task.status_changed',
    ]);
    expect(store.runs.getRun(run.id)).toMatchObject({ status: 'interrupted', failureReason: '服务重启' });
    expect(store.runs.getApproval(approval.id)).toMatchObject({ status: 'cancelled', decidedVia: 'policy' });
    expect(store.tasks.getSubtask(sub.id)).toMatchObject({ status: 'blocked', statusReason: '服务重启' });
    expect(store.tasks.getTask(task.id)?.status).toBe('blocked');
    expect(store.attention.list()).toEqual([expect.objectContaining({ kind: 'blocked', itemId: run.id, reason: '服务重启' })]);
    expect(plan(`SELECT id FROM runs WHERE status IN ('starting', 'running', 'waiting_approval', 'unconfirmed')`)).toContain(
      'runs_active',
    );
    expect(plan(`SELECT id FROM subtasks WHERE status IN ('queued', 'running')`)).toContain('subtasks_in_progress');
    expect(plan(`SELECT id FROM tasks WHERE status IN ('queued', 'running')`)).toContain('tasks_in_progress');
  });

  it('只在内存里排队、还没开始的任务重启后也转为阻塞，可重新开始', () => {
    const { sub, task } = seedTask();
    store.interruptActiveWork('服务重启');
    expect(store.tasks.getSubtask(sub.id)).toMatchObject({ status: 'blocked', statusReason: '服务重启' });
    expect(store.tasks.getTask(task.id)?.status).toBe('blocked');
    expect(store.attention.list()).toEqual([expect.objectContaining({ kind: 'blocked', itemId: sub.id, runId: null })]);
  });
});

describe('inbox', () => {
  it('重复事件被拒绝，墓碑在完成后依然去重', () => {
    expect(store.inbox.accept('feishu', 'evt_1', 'chat_a', '{"text":"hi"}')).toBe(true);
    expect(store.inbox.accept('feishu', 'evt_1', 'chat_a', '{"text":"hi"}')).toBe(false);
    const item = store.inbox.claim(30_000)!;
    expect(store.inbox.finish(item.queue, item.eventId, 'done')).toBe(true);
    expect(store.inbox.accept('feishu', 'evt_1', 'chat_a', '{}')).toBe(false);
    expect(store.db.get('SELECT payload FROM inbox WHERE event_id = ?', 'evt_1')).toEqual({ payload: null });
  });

  it('同一会话串行，不同会话可并行；租约过期后可被回收', () => {
    store.inbox.accept('feishu', 'a1', 'chat_a', '{}');
    advance(1);
    store.inbox.accept('feishu', 'a2', 'chat_a', '{}');
    advance(1);
    store.inbox.accept('feishu', 'b1', 'chat_b', '{}');

    expect(store.inbox.claim(30_000)?.eventId).toBe('a1');
    expect(store.inbox.claim(30_000)?.eventId).toBe('b1');
    expect(store.inbox.claim(30_000)).toBeUndefined();

    advance(31_000);
    expect(store.inbox.claim(30_000)).toMatchObject({ eventId: 'a1', attempts: 2 });
  });

  it('领取查询使用部分索引', () => {
    const detail = plan(`SELECT 1 FROM inbox WHERE status = 'processing' AND conversation_key = 'x' AND lease_until >= ''`);
    expect(detail).toContain('inbox_processing');
  });
});

describe('消息检索（FTS5 trigram）', () => {
  beforeEach(() => {
    store.messages.append('s1', 'user', '给登录页加记住我功能，并补测试');
    store.messages.append('s1', 'assistant', 'Remember-me checkbox added to login page');
    store.messages.append('s2', 'user', '明天提醒我交周报');
  });

  it('中文子串检索', () => {
    expect(store.messages.search('记住我', 10).map((m) => m.sessionId)).toEqual(['s1']);
    expect(plan(`SELECT rowid FROM messages_fts WHERE messages_fts MATCH '"记住我"'`)).toContain('VIRTUAL TABLE');
  });

  it('两字查询走 LIKE 回退，运算符字符不被解释', () => {
    expect(store.messages.search('周报', 10).map((m) => m.body)).toEqual(['明天提醒我交周报']);
    expect(store.messages.search('login AND', 10)).toEqual([]);
    expect(store.messages.search('100%', 10)).toEqual([]);
  });
});

describe('迁移与备份', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'paldock-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('文件库启用 WAL；重复打开不重复迁移', async () => {
    const first = await openStore(dir, now);
    expect(first.migration).toEqual({ from: 0, to: LATEST });
    expect(first.db.get('PRAGMA journal_mode')).toEqual({ journal_mode: 'wal' });
    first.close();

    const second = await openStore(dir, now);
    expect(second.migration).toEqual({ from: LATEST, to: LATEST });
    second.close();
  });

  it('v1 的库带数据升级到最新：先备份，原有行保留，原生会话列改名', async () => {
    const db = Database.open(join(dir, 'paldock.db'));
    await migrate(db, { now, migrations: MIGRATIONS.slice(0, 1) });
    db.run(`INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('w', 'n', 'D:/p', 't')`);
    db.run(`INSERT INTO tasks (id, workspace_id, title, status, created_at, updated_at) VALUES ('t', 'w', '旧任务', 'draft', 't', 't')`);
    const result = await migrate(db, { backupDir: join(dir, 'backups'), now });
    expect(result).toMatchObject({ from: 1, to: LATEST });
    expect(result.backupPath).toBeDefined();
    expect(db.get(`SELECT title, goal, check_command FROM tasks`)).toEqual({ title: '旧任务', goal: '', check_command: null });
    expect(db.all(`SELECT name FROM pragma_table_info('runs') WHERE name LIKE 'native_%' ORDER BY cid`)).toEqual([
      { name: 'native_thread_id' },
      { name: 'native_turn_id' },
    ]);
    db.close();
  });

  // 决定 86：066 只加两列（ADD COLUMN），老数据不动、都是空；评估开关关着时不读不写（application 层测）
  it('065 的库升级到 066：先备份，子任务多两列，原有行是空的；结论只认三种', async () => {
    const db = Database.open(join(dir, 'paldock.db'));
    await migrate(db, { now, migrations: MIGRATIONS.filter((m) => m.version <= 65) });
    db.run(`INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('w', 'n', 'D:/p', 't')`);
    db.run(`INSERT INTO tasks (id, workspace_id, title, status, created_at, updated_at) VALUES ('t', 'w', '旧任务', 'running', 't', 't')`);
    db.run(`INSERT INTO subtasks (id, task_id, role, goal, status, created_at, updated_at) VALUES ('s', 't', 'researcher', 'g', 'succeeded', 't', 't')`);
    // 只升到 066（之后的迁移各有自己的用例），断言不变
    const result = await migrate(db, { backupDir: join(dir, 'backups'), now, migrations: MIGRATIONS.filter((m) => m.version <= 66) });
    expect(result).toMatchObject({ from: 65, to: 66 });
    expect(result.backupPath).toBeDefined();
    expect(db.get(`SELECT status, requirement_checked_version AS v, requirement_check_verdict AS verdict FROM subtasks`)).toEqual({ status: 'succeeded', v: null, verdict: null });
    db.run(`UPDATE subtasks SET requirement_checked_version = 3, requirement_check_verdict = 'still_valid'`);
    expect(() => db.run(`UPDATE subtasks SET requirement_check_verdict = 'maybe'`)).toThrow(/CHECK/);
    db.close();
  });

  // P5-00：067 只新建四张表，旧表和旧数据不动
  it('066 的库升级到 067：先备份，原有行不动，多出待办四张表，都是空的', async () => {
    const db = Database.open(join(dir, 'paldock.db'));
    await migrate(db, { now, migrations: MIGRATIONS.filter((m) => m.version <= 66) });
    db.run(`INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('w', 'n', 'D:/p', 't')`);
    db.run(`INSERT INTO tasks (id, workspace_id, title, status, created_at, updated_at) VALUES ('t', 'w', '旧任务', 'running', 't', 't')`);
    const tables = () => db.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).map((r) => r.name);
    const before = tables();
    const result = await migrate(db, { backupDir: join(dir, 'backups'), now, migrations: MIGRATIONS.filter((m) => m.version <= 67) });
    expect(result).toMatchObject({ from: 66, to: 67 });
    expect(result.backupPath).toBeDefined();
    expect(tables().filter((t) => !before.includes(t))).toEqual(['day_plans', 'todo_fires', 'todo_triggers', 'todos']);
    expect(db.get(`SELECT title, status FROM tasks`)).toEqual({ title: '旧任务', status: 'running' });
    for (const t of ['todos', 'todo_triggers', 'todo_fires', 'day_plans']) expect(db.get(`SELECT count(*) AS n FROM ${t}`)).toEqual({ n: 0 });
    db.close();
  });

  it('067 待办四张表：缺省值、只认契约里的值、真删时提醒和到点记录跟着删、任务删了只断开关联', async () => {
    const db = Database.open(join(dir, 'paldock.db'));
    await migrate(db, { now });
    db.run(`INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('w', 'n', 'D:/p', 't')`);
    db.run(`INSERT INTO tasks (id, workspace_id, title, status, created_at, updated_at) VALUES ('t', 'w', '任务', 'running', 't', 't')`);
    const addTodo = (id: string, extra = '') => db.run(`INSERT INTO todos (id, workspace_id, title, source, created_at, updated_at${extra ? ', linked_task_id' : ''}) VALUES (?, 'w', '复诊', 'desk', 't', 't'${extra ? ", 't'" : ''})`, id);
    addTodo('a', 'linked');
    expect(db.get(`SELECT status, importance, needs_confirm AS nc, notify, version FROM todos`)).toEqual({ status: 'todo', importance: 2, nc: 1, notify: 'me', version: 1 });
    expect(() => db.run(`UPDATE todos SET status = 'open'`)).toThrow(/CHECK/);
    expect(() => db.run(`UPDATE todos SET importance = 4`)).toThrow(/CHECK/);
    expect(() => db.run(`UPDATE todos SET notify = 'all'`)).toThrow(/CHECK/);
    expect(() => db.run(`UPDATE todos SET title = ''`)).toThrow(/CHECK/);
    expect(() => db.run(`INSERT INTO todos (id, workspace_id, title, source, created_at, updated_at) VALUES ('x', 'no-such', 't', 'desk', 't', 't')`)).toThrow(/引用的对象不存在|FOREIGN KEY/);
    // 一次性要 fire_at、不要 rule；周期要 rule（JSON）
    expect(() => db.run(`INSERT INTO todo_triggers (id, todo_id, kind, created_at, updated_at) VALUES ('g0', 'a', 'once', 't', 't')`)).toThrow(/CHECK/);
    expect(() => db.run(`INSERT INTO todo_triggers (id, todo_id, kind, rule, created_at, updated_at) VALUES ('g0', 'a', 'recurring', 'not json', 't', 't')`)).toThrow(/CHECK/);
    db.run(`INSERT INTO todo_triggers (id, todo_id, kind, fire_at, next_fire_at, created_at, updated_at) VALUES ('g1', 'a', 'once', 'f', 'f', 't', 't')`);
    db.run(`INSERT INTO todo_triggers (id, todo_id, kind, rule, created_at, updated_at) VALUES ('g2', 'a', 'recurring', '{"every":"day","at":"09:00"}', 't', 't')`);
    db.run(`INSERT INTO todo_fires (trigger_id, fire_at, todo_id, created_at) VALUES ('g1', 'f', 'a', 't')`);
    // 同一次到点只有一行
    expect(() => db.run(`INSERT INTO todo_fires (trigger_id, fire_at, todo_id, created_at) VALUES ('g1', 'f', 'a', 't')`)).toThrow(/对象已存在|UNIQUE/);
    expect(db.run(`INSERT OR IGNORE INTO todo_fires (trigger_id, fire_at, todo_id, created_at) VALUES ('g1', 'f', 'a', 't')`)).toBe(0);
    expect(db.get(`SELECT status FROM todo_fires`)).toEqual({ status: 'pending' });
    db.run(`INSERT INTO day_plans (date, todo_id, rank) VALUES ('2026-12-16', 'a', 1)`);
    // 任务删了：待办留着，只断开关联
    db.run(`DELETE FROM tasks WHERE id = 't'`);
    expect(db.get(`SELECT linked_task_id AS t FROM todos`)).toEqual({ t: null });
    // 真删：三张跟着删
    db.run(`DELETE FROM todos WHERE id = 'a'`);
    for (const t of ['todo_triggers', 'todo_fires', 'day_plans']) expect(db.get(`SELECT count(*) AS n FROM ${t}`)).toEqual({ n: 0 });
    db.close();
  });

  it('已有数据时，迁移前先备份；迁移失败整体回滚', async () => {
    const db = Database.open(join(dir, 'paldock.db'));
    await migrate(db, { now });
    const broken = [...MIGRATIONS, { version: 99, name: 'broken', sql: 'CREATE TABLE ok_part (x); SELECT * FROM no_such_table;' }];
    await expect(migrate(db, { backupDir: join(dir, 'backups'), now, migrations: broken })).rejects.toThrow();

    expect(readdirSync(join(dir, 'backups'))).toHaveLength(1);
    expect(db.get(`SELECT max(version) AS v FROM schema_migrations`)).toEqual({ v: LATEST });
    expect(db.get(`SELECT name FROM sqlite_master WHERE name = 'ok_part'`)).toBeUndefined();
    db.close();
  });

  it('手动备份包含数据库与 artifacts，可单独打开', async () => {
    const live = await openStore(dir, now);
    live.tasks.ensureWorkspace('demo', 'D:/demo');
    mkdirSync(join(dir, 'artifacts', 'checks'), { recursive: true });
    writeFileSync(join(dir, 'artifacts', 'checks', 'run.log'), 'ok');
    const { path } = await live.backup();
    live.close();

    expect(readFileSync(join(path, 'artifacts', 'checks', 'run.log'), 'utf8')).toBe('ok');
    const copy = Database.open(join(path, 'paldock.db'));
    expect(copy.get(`SELECT root_path FROM workspaces`)).toEqual({ root_path: 'D:/demo' });
    copy.close();
  });
});

describe('表结构与契约一致', () => {
  const checkList = (table: string) => {
    const sql = String(store.db.get<{ sql: string }>(`SELECT sql FROM sqlite_master WHERE name = ?`, table)!.sql);
    const list = /status\s+TEXT NOT NULL CHECK \(status IN \(([^)]*)\)\)/.exec(sql)![1]!;
    return list.split(',').map((s) => s.trim().slice(1, -1));
  };

  it('status 的 CHECK 列表等于 contracts 的状态数组', () => {
    expect(checkList('tasks')).toEqual([...TASK_STATUSES]);
    expect(checkList('subtasks')).toEqual([...SUBTASK_STATUSES]);
    expect(checkList('runs')).toEqual([...RUN_STATUSES]);
    expect(checkList('approvals')).toEqual([...APPROVAL_STATUSES]);
  });

  it('恢复程序的活动状态集合由状态机推导一致', () => {
    const derived = RUN_STATUSES.filter((s) => !runMachine.isTerminal(s) && s !== 'interrupted');
    expect([...ACTIVE_RUN_STATUSES]).toEqual(derived);
  });
});
