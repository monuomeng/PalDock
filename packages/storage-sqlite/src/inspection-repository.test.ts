import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from './index.js';

let clock = Date.parse('2026-12-22T02:00:00.000Z');
let store: Store;
beforeEach(async () => {
  store = await openStore(':memory:', () => new Date((clock += 1000)));
});
afterEach(() => store.close());

const queryPlan = (sql: string, ...params: unknown[]) =>
  store.db.raw
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...(params as never[]))
    .map((r) => String(r.detail))
    .join(' | ');
const REPO = { owner: 'acme', repo: 'shop' };
const hit = (over: Record<string, unknown> = {}) => ({ kind: 'new_issue' as const, stableKey: 'issue:1', number: 1, title: 't', labels: ['bug'], branch: null, workflow: null, url: null, urgent: false, assignedToMe: false, headSha: null, ...over });

describe('项目管家的表（迁移 070，P5 第三片）', () => {
  it('阶段和里程碑：没有行时为空，改阶段记时刻，改里程碑不动阶段', () => {
    const ws = store.tasks.ensureWorkspace('a', 'D:/a').id;
    expect(store.inspection.status(ws)).toBeNull();
    const m = store.inspection.setMilestone(ws, '支付改版', '2026-12-28');
    expect(m).toMatchObject({ stage: 'iterating', stageChangedAt: null, milestoneTitle: '支付改版', milestoneOn: '2026-12-28' });
    const s = store.inspection.setStage(ws, 'released');
    expect(s).toMatchObject({ stage: 'released', milestoneTitle: '支付改版' });
    expect(s.stageChangedAt).not.toBeNull();
    expect(() => store.inspection.setStage(ws, 'shipped' as never)).toThrow();
  });

  it('来源：第一次建的是关着的、几类都看；patch 改布尔、数组、对象；打开的才列出来，走部分索引', () => {
    const ws = store.tasks.ensureWorkspace('a', 'D:/a').id;
    const src = store.inspection.saveSource(ws, REPO, {});
    expect(src).toMatchObject({ kind: 'github', owner: 'acme', repo: 'shop', enabled: false, branches: [], watch: { issues: true, prs: true, assigned: true, actions: true, urgentLabels: [] }, onHit: 'notify', credential: null, moved: false });
    expect(store.inspection.enabledSources()).toEqual([]);
    const on = store.inspection.saveSource(ws, REPO, { enabled: true, defaultBranch: 'main', branches: ['release'], watch: { ...src.watch, urgentLabels: ['p0'] }, moved: true });
    expect(on).toMatchObject({ enabled: true, defaultBranch: 'main', branches: ['release'], watch: { urgentLabels: ['p0'] }, moved: true });
    expect(store.inspection.enabledSources().map((s) => s.workspaceId)).toEqual([ws]);
    expect(queryPlan('SELECT * FROM inspection_sources WHERE enabled = 1')).toContain('inspection_sources_enabled');
  });

  it('见过的编号、检查线、命中；知道了只在线还红着时记到线上', () => {
    const ws = store.tasks.ensureWorkspace('a', 'D:/a').id;
    store.inspection.saveSeen(ws, [{ number: 1, assignedToMe: false, open: true }, { number: 2, assignedToMe: true, open: true }]);
    store.inspection.saveSeen(ws, [{ number: 1, assignedToMe: true, open: false }]);
    expect([...store.inspection.seen(ws).values()]).toEqual([{ number: 1, assignedToMe: true, open: false }, { number: 2, assignedToMe: true, open: true }]);

    const line = { workspaceId: ws, branch: 'main', workflowId: 3, workflowName: 'CI', state: 'red' as const, lastRunId: 11, acknowledged: false, runUrl: null, changedAt: '2026-12-22T13:55:00Z', prevState: 'green' as const, prevChangedAt: '2026-12-21T00:00:00Z', headSha: null };
    store.inspection.saveLine(line);
    const [failed] = store.inspection.addHits(ws, '2026-12-22T14:00:00Z', [hit({ kind: 'check_failed', stableKey: 'check:main:3', number: null, branch: 'main', workflow: 'CI' })]);
    expect(failed).toMatchObject({ kind: 'check_failed', labels: ['bug'], urgent: false, acknowledgedAt: null });
    expect(store.inspection.acknowledgeHit(failed!.id)!.acknowledgedAt).not.toBeNull();
    expect(store.inspection.lines(ws)).toEqual([{ ...line, acknowledged: true }]);

    store.inspection.saveLine({ ...line, state: 'green', lastRunId: 12, acknowledged: false });
    store.inspection.acknowledgeHit(failed!.id);
    expect(store.inspection.lines(ws)[0]!.acknowledged).toBe(false);
    expect(store.inspection.acknowledgeHit('ihit_nope')).toBeNull();
    expect(() => store.inspection.addHits(ws, 'x', [hit({ title: '字'.repeat(121) })])).toThrow();
    expect(queryPlan('SELECT * FROM inspection_hits WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 5', ws)).toContain('inspection_hits_by_workspace');
  });

  it('请求计数：只算不带令牌的、从某刻起；一天前的清掉；走时间索引', () => {
    const ws = store.tasks.ensureWorkspace('a', 'D:/a').id;
    const start = new Date(clock).toISOString();
    store.inspection.recordRequests(ws, false, 2);
    store.inspection.recordRequests(ws, true, 5);
    store.inspection.recordRequests(ws, false, 0);
    store.inspection.recordRequests(ws, false, 3);
    expect(store.inspection.unauthRequestsSince(start)).toBe(5);
    expect(store.inspection.unauthRequestsSince(new Date(clock + 60_000).toISOString())).toBe(0);
    store.inspection.pruneRequests(new Date(clock + 60_000).toISOString());
    expect(store.inspection.unauthRequestsSince('2000-01-01T00:00:00Z')).toBe(0);
    expect(queryPlan('SELECT coalesce(sum(count), 0) FROM inspection_requests WHERE authed = 0 AND at >= ?', start)).toContain('inspection_requests_by_time');
  });
});

describe('项目管家其余部分的表（070 续：关注规则、待办来源、提交号、条目开关）', () => {
  it('关注规则：同一类（标签按小写）只有一条；标签类必须带标签；暂停、上膛、删；本地那一类没暂停的才列', () => {
    const ws = store.tasks.ensureWorkspace('a', 'D:/a').id;
    const base = { workspaceId: ws, label: null, source: 'desk' as const, sourceMessageId: 3 };
    const local = store.inspection.addRule({ ...base, kind: 'local_check' });
    expect(local).toMatchObject({ created: true, rule: { kind: 'local_check', paused: false, armed: true, sourceMessageId: 3 } });
    expect(store.inspection.addRule({ ...base, kind: 'local_check', source: 'page' })).toEqual({ rule: local.rule, created: false });
    const p0 = store.inspection.addRule({ ...base, kind: 'label', label: 'P0' });
    expect(store.inspection.addRule({ ...base, kind: 'label', label: 'p0' }).created).toBe(false);
    expect(store.inspection.addRule({ ...base, kind: 'label', label: 'bug' }).created).toBe(true);
    expect(() => store.inspection.addRule({ ...base, kind: 'label' })).toThrow();
    expect(() => store.inspection.addRule({ ...base, kind: 'actions', label: 'x' })).toThrow();
    expect(store.inspection.rules(ws).map((r) => [r.kind, r.label])).toEqual([['local_check', null], ['label', 'P0'], ['label', 'bug']]);
    expect(store.inspection.updateRule(local.rule.id, { armed: false })).toMatchObject({ paused: false, armed: false });
    expect(store.inspection.localRules(ws).map((r) => r.id)).toEqual([local.rule.id]);
    store.inspection.updateRule(local.rule.id, { paused: true });
    expect(store.inspection.localRules(ws)).toEqual([]);
    expect(store.inspection.removeRule(p0.rule.id)!.id).toBe(p0.rule.id);
    expect(store.inspection.removeRule(p0.rule.id)).toBeNull();
    expect(queryPlan(`SELECT * FROM watch_rules WHERE workspace_id = ? AND kind = ? AND lower(coalesce(label, '')) = lower(coalesce(?, ''))`, ws, 'label', 'x')).toContain('watch_rules_one');
  });

  it('待办来源：一条命中只能对一条待办；待办删了来源跟着删', () => {
    const ws = store.tasks.ensureWorkspace('a', 'D:/a').id;
    const [h] = store.inspection.addHits(ws, '2026-12-22T02:00:00Z', [hit({ title: '外部标题' })]);
    const todo = store.todos.create({ workspaceId: ws, title: '看 GitHub 上的 issue #1（acme/shop）', source: 'desk' }, null).record;
    const origin = store.inspection.addTodoOrigin({ todoId: todo.id, hitId: h!.id, kind: 'issue', number: 1, url: null, title: '外部标题' });
    expect(store.inspection.todoOrigin(todo.id)).toEqual(origin);
    expect(store.inspection.originOfHit(h!.id)).toEqual(origin);
    const other = store.todos.create({ workspaceId: ws, title: 'x', source: 'desk' }, null).record;
    expect(() => store.inspection.addTodoOrigin({ ...origin, todoId: other.id })).toThrow();
    expect(() => store.inspection.addTodoOrigin({ ...origin, todoId: other.id, hitId: h!.id, title: '字'.repeat(121) })).toThrow();
    store.todos.remove(todo.id);
    expect(store.inspection.originOfHit(h!.id)).toBeNull();
  });

  it('提交号只存 40 位小写十六进制', () => {
    const ws = store.tasks.ensureWorkspace('a', 'D:/a').id;
    expect(store.inspection.addHits(ws, 'x', [hit({ headSha: 'f'.repeat(40) })])[0]!.headSha).toBe('f'.repeat(40));
    for (const bad of ['F'.repeat(40), 'abc1234', 'g'.repeat(40), `${'a'.repeat(39)} `]) expect(() => store.inspection.addHits(ws, 'x', [hit({ headSha: bad })])).toThrow();
    const line = { workspaceId: ws, branch: 'main', workflowId: 3, workflowName: 'CI', state: 'red' as const, lastRunId: 1, acknowledged: false, runUrl: null, changedAt: 'x', prevState: null, prevChangedAt: null };
    store.inspection.saveLine({ ...line, headSha: '0'.repeat(40) });
    expect(store.inspection.lines(ws)[0]!.headSha).toBe('0'.repeat(40));
    expect(() => store.inspection.saveLine({ ...line, headSha: 'abc' })).toThrow();
  });

  it('等跟进的命中：指派给他、没点知道了、条目开着、还指派给他；同一个编号只给最新那条；点知道了这个编号的都点上', () => {
    const ws = store.tasks.ensureWorkspace('a', 'D:/a').id;
    const add = (over: Record<string, unknown>) => store.inspection.addHits(ws, 'r', [hit(over)])[0]!;
    const a1 = add({ kind: 'assigned', stableKey: 'issue:1', number: 1, assignedToMe: true });
    add({ kind: 'new_issue', stableKey: 'issue:2', number: 2, assignedToMe: false });
    add({ kind: 'new_pr', stableKey: 'pr:3', number: 3, assignedToMe: true });
    add({ kind: 'assigned', stableKey: 'issue:4', number: 4, assignedToMe: true });
    const a1again = add({ kind: 'assigned', stableKey: 'issue:1', number: 1, assignedToMe: true });
    store.inspection.saveSeen(ws, [
      { number: 1, assignedToMe: true, open: true },
      { number: 2, assignedToMe: true, open: true },
      { number: 3, assignedToMe: true, open: false },
      { number: 4, assignedToMe: false, open: true },
    ]);
    expect(store.inspection.waitingHits(ws).map((h) => h.id)).toEqual([a1again.id]);
    expect(store.inspection.acknowledgeAssigned(ws, 1)).toBe(2);
    expect(store.inspection.waitingHits(ws)).toEqual([]);
    expect(store.inspection.hit(a1.id)!.acknowledgedAt).not.toBeNull();
    store.inspection.saveSeen(ws, [{ number: 4, assignedToMe: true, open: true }]);
    expect(store.inspection.waitingHits(ws).map((h) => h.number)).toEqual([4]);
  });

  it('近况的来源：从某刻起的命中、结束的任务、检查结果', () => {
    const ws = store.tasks.ensureWorkspace('a', 'D:/a').id;
    const since = new Date(clock).toISOString();
    store.inspection.addHits(ws, 'r', [hit(), hit({ number: 2 })]);
    expect(store.inspection.hitsSince(ws, since, 10).map((h) => h.number)).toEqual([2, 1]);
    expect(store.inspection.hitsSince(ws, new Date(clock + 60_000).toISOString(), 10)).toEqual([]);
    const task = store.tasks.createTask({ workspaceId: ws, title: '导出改 BOM', goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'k' }).record;
    const run = store.runs.createRun({ subtaskId: task.subtask.id, sessionId: task.session.id, runtime: 'claude' }).record;
    store.db.run(`INSERT INTO run_results (run_id, check_status, check_exit_code, collected_at) VALUES (?, 'failed', 3, ?)`, run.id, new Date(clock).toISOString());
    store.db.run(`UPDATE tasks SET status = 'failed', updated_at = ? WHERE id = ?`, new Date(clock).toISOString(), task.subtask.taskId);
    expect(store.inspection.endedTasksSince(ws, since, 10)).toEqual([{ taskId: task.subtask.taskId, title: '导出改 BOM', status: 'failed', at: new Date(clock).toISOString() }]);
    expect(store.inspection.checksSince(ws, since, 10)).toEqual([{ runId: run.id, taskId: task.subtask.taskId, exitCode: 3, at: new Date(clock).toISOString() }]);
    expect(store.inspection.checksSince(ws, new Date(clock + 1).toISOString(), 10)).toEqual([]);
  });

  it('审计：某个对象的几类记录，从某刻起，新的在前，走执行者索引', () => {
    const since = new Date(clock).toISOString();
    store.audit.append('user', 'project.stage', 'ws_a', 'released');
    store.audit.append('user', 'project.milestone', 'ws_a', '2026-12-28 支付改版');
    store.audit.append('user', 'project.stage', 'ws_b', 'iterating');
    store.audit.append('host', 'project.stage', 'ws_a', 'iterating');
    expect(store.audit.ofTarget('user', ['project.stage', 'project.milestone'], 'ws_a', since).map((e) => [e.action, e.result])).toEqual([
      ['project.milestone', '2026-12-28 支付改版'],
      ['project.stage', 'released'],
    ]);
    expect(store.audit.ofTarget('user', [], 'ws_a', since)).toEqual([]);
    expect(queryPlan(`SELECT at FROM audit_log WHERE actor = ? AND action IN (?, ?) AND target = ? AND at >= ? ORDER BY id DESC`, 'user', 'a', 'b', 'ws', since)).toContain('audit_by_actor');
  });
});
