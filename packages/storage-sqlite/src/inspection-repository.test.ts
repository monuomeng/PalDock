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
const hit = (over: Record<string, unknown> = {}) => ({ kind: 'new_issue' as const, stableKey: 'issue:1', number: 1, title: 't', labels: ['bug'], branch: null, workflow: null, url: null, urgent: false, assignedToMe: false, ...over });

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
    store.inspection.saveSeen(ws, [{ number: 1, assignedToMe: false }, { number: 2, assignedToMe: true }]);
    store.inspection.saveSeen(ws, [{ number: 1, assignedToMe: true }]);
    expect([...store.inspection.seen(ws).values()]).toEqual([{ number: 1, assignedToMe: true }, { number: 2, assignedToMe: true }]);

    const line = { workspaceId: ws, branch: 'main', workflowId: 3, workflowName: 'CI', state: 'red' as const, lastRunId: 11, acknowledged: false, runUrl: null, changedAt: '2026-12-22T13:55:00Z', prevState: 'green' as const, prevChangedAt: '2026-12-21T00:00:00Z' };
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
