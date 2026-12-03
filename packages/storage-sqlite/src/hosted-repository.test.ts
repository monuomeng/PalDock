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

/** 一个开发子任务和它的一次 Run。 */
function workRun() {
  const ws = store.tasks.ensureWorkspace('demo', 'D:/demo');
  const created = store.tasks.createTask({ workspaceId: ws.id, title: '网页', goal: '启动网页', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'k' }).record;
  const run = store.runs.createRun({ subtaskId: created.subtask.id, sessionId: created.session.id, runtime: 'claude' }).record;
  return { ws, task: { id: created.task.id, subtask: created.subtask }, run };
}

const SERVICE = { executable: 'node', args: ['server.js'] };

describe('托管进程（AU-14）', () => {
  it('记一条要启动的常驻进程，按版本改状态和身份；每次变化发 process.changed（带任务、Run、状态和结论）', () => {
    const { ws, task, run } = workRun();
    const { record, events } = store.processes.create({
      kind: 'service',
      workspaceId: ws.id,
      taskId: task.id,
      subtaskId: task.subtask.id,
      runId: run.id,
      role: 'developer',
      name: '演示网页',
      purpose: '让用户能打开',
      command: SERVICE,
      cwd: 'D:/demo',
      readyCheck: { port: 8080 },
      fingerprint: 'fp',
      replaces: null,
    });
    expect(record).toMatchObject({ status: 'asking', command: SERVICE, readyCheck: { port: 8080 }, resultCheck: null, wrapperGone: false, version: 1 });
    expect(events[0]).toMatchObject({ type: 'process.changed', aggregateId: record.id, payload: { taskId: task.id, runId: run.id, kind: 'service', status: 'asking', outcome: null } });
    const started = store.processes.update(record.id, 1, 'starting', { pid: 42, logPath: 'D:/logs/p.log', launchedAt: '2026-12-03T12:00:01.000Z' }).record;
    expect(() => store.processes.update(record.id, 1, 'running')).toThrow(/已经变了/);
    store.processes.mark(record.id, { processStartedAt: '2026-12-03T12:00:01.000Z', childPid: 43, childStartedAt: '2026-12-03T12:00:01.100Z', wrapperGone: true });
    const running = store.processes.update(record.id, started.version, 'running', { outcome: 'met', outcomeText: '存活满 10 秒' });
    expect(running.record).toMatchObject({ status: 'running', pid: 42, childPid: 43, wrapperGone: true, outcome: 'met', version: 3 });
    expect(running.events[0]).toMatchObject({ payload: { status: 'running', outcome: 'met' } });
    expect(store.processes.activeOfWorkspace(ws.id).map((p) => p.id)).toEqual([record.id]);
    expect(store.processes.ofRun(run.id)).toHaveLength(1);
    store.processes.update(record.id, 3, 'stopped', { stopReason: 'quit' });
    expect(store.processes.active()).toEqual([]);
    // 退出时停的：下次启动列一次，列过就不再出现
    expect(store.processes.quitUnreported().map((p) => p.id)).toEqual([record.id]);
    store.processes.mark(record.id, { reportedAt: '2026-12-03T12:01:00.000Z' });
    expect(store.processes.quitUnreported()).toEqual([]);
    // 每个项目的上限默认 5
    expect(store.processes.limitOf(ws.id)).toBe(5);
  });

  it('启动审批不跟 Run 走：Run 结束时撤销待批、记「执行器没有回报」和重启时撤销都跳过它，照常过期', () => {
    const { run } = workRun();
    const ask = (grantOp: 'start_process' | 'write', native: string) =>
      store.runs.requestApproval({ runId: run.id, kind: 'command', riskLevel: 'medium', summary: native, detail: null, cwd: null, nativeRequestId: native, ttlMs: 60_000, grantOp, fingerprint: 'fp' }).record;
    const host = ask('start_process', 'host:p1');
    const tool = ask('write', 'n1');
    expect(store.runs.cancelPendingApprovals(run.id).record.map((a) => a.id)).toEqual([tool.id]);
    expect(store.runs.getApproval(host.id)!.status).toBe('pending');
    // 重启：执行器的请求作废，启动审批留着
    const tool2 = ask('write', 'n2');
    store.interruptActiveWork('服务重启');
    expect([store.runs.getApproval(host.id)!.status, store.runs.getApproval(tool2.id)!.status]).toEqual(['pending', 'cancelled']);
    // 批了以后等结果：Run 结束记「没有回报」时不碰它
    const approved = store.runs.decideApproval(host.id, store.runs.getApproval(host.id)!.version, 'approved', 'desktop').record;
    expect(approved.outcome).toBe('pending');
    expect(store.runs.awaitingOutcome(run.id)).toEqual([]);
  });

  it('查询走索引', () => {
    const cols = 'id, status';
    expect(queryPlan(`SELECT ${cols} FROM hosted_processes WHERE task_id = ? ORDER BY created_at, rowid`, 't')).toMatch(/hosted_by_task/);
    expect(queryPlan(`SELECT ${cols} FROM hosted_processes WHERE run_id = ? ORDER BY created_at, rowid`, 'r')).toMatch(/hosted_by_run/);
    expect(queryPlan(`SELECT ${cols} FROM hosted_processes WHERE approval_id = ?`, 'a')).toMatch(/hosted_by_approval/);
    expect(queryPlan(`SELECT ${cols} FROM hosted_processes WHERE subtask_id = ?`, 's')).toMatch(/hosted_by_subtask/);
    expect(queryPlan(`SELECT ${cols} FROM hosted_processes WHERE subtask_id = ? AND kind = 'job' AND woke_at IS NULL ORDER BY created_at, rowid`, 's')).toMatch(/hosted_by_subtask/);
    expect(queryPlan(`SELECT ${cols} FROM hosted_processes WHERE workspace_id = ? AND status IN ('asking', 'starting', 'running', 'stopping') ORDER BY created_at, rowid`, 'w')).toMatch(/hosted_active/);
    expect(queryPlan(`SELECT ${cols} FROM hosted_processes WHERE status IN ('asking', 'starting', 'running', 'stopping') ORDER BY created_at, rowid`)).toMatch(/hosted_active/);
    expect(queryPlan(`SELECT ${cols} FROM hosted_processes WHERE stop_reason = 'quit' AND reported_at IS NULL ORDER BY created_at`)).toMatch(/hosted_quit_unreported/);
    expect(queryPlan(`SELECT id FROM approvals WHERE run_id = ? AND status = 'pending' AND grant_op IS NOT 'start_process'`, 'r')).toMatch(/approvals_by_run/);
  });
});
