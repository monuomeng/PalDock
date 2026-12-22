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
const events = () => store.db.all<{ payload: string }>(`SELECT payload FROM events WHERE type = 'memory.changed' ORDER BY seq`).map((r) => JSON.parse(r.payload));
const opsRaw = () => store.db.all<{ op: string; payload: string | null; state: string }>('SELECT op, payload, state FROM memory_ops ORDER BY seq');
const mem = (n: number) => `mem_00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const op = (n: number) => `op_00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('项目记忆在 PalDock 这边的表（迁移 069，P5-12）', () => {
  it('存一条：条目 pending、队列里一步带正文；事件不带正文；做完以后正文清掉', () => {
    const ws = store.tasks.ensureWorkspace('a', 'D:/a').id;
    const { record } = store.memory.enqueueWrite({ id: mem(1), workspaceId: ws, kind: 'Decision', source: 'own_words', channel: 'desk', sourceMessageId: 7 }, { opId: op(1), payload: { op: 'remember', text: '商城后台决定用 SQLite', kind: 'Decision' } });
    expect(record).toMatchObject({ id: mem(1), status: 'pending', supersedes: null, source: 'own_words', channel: 'desk', sourceMessageId: 7, version: 1 });
    expect(store.memory.pendingWorkspaces()).toEqual([ws]);
    const [pending] = store.memory.pendingOps(ws);
    expect(pending).toMatchObject({ opId: op(1), memoryId: mem(1), op: 'remember', payload: { text: '商城后台决定用 SQLite' }, state: 'pending' });
    expect(JSON.stringify(events())).not.toContain('SQLite');
    store.memory.finishOp(pending!.seq, 'done');
    expect(opsRaw()).toEqual([{ op: 'remember', payload: null, state: 'done' }]);
    expect(store.memory.pendingOps(ws)).toEqual([]);
    expect(store.memory.hasActive(ws)).toBe(false);
    store.memory.setStatus(mem(1), 'active');
    expect(store.memory.hasActive(ws)).toBe(true);
    // 做完的一步不许留正文（表约束）
    expect(() => store.db.run(`UPDATE memory_ops SET payload = '{"op":"remember"}'`)).toThrow();
  });

  it('改口：新的一条带 supersedes，老的同一个事务改成 superseded', () => {
    const ws = store.tasks.ensureWorkspace('a', 'D:/a').id;
    store.memory.enqueueWrite({ id: mem(1), workspaceId: ws, kind: 'Fact', source: 'own_words' }, { opId: op(1), payload: { op: 'remember', text: '周报周五发', kind: 'Fact' } });
    store.memory.setStatus(mem(1), 'active');
    const { record } = store.memory.enqueueWrite({ id: mem(2), workspaceId: ws, kind: 'Fact', source: 'page' }, { opId: op(2), payload: { op: 'correct', text: '周报周四发', kind: 'Fact', oldMemoryId: mem(1) } });
    expect(record.supersedes).toBe(mem(1));
    expect(store.memory.getItem(mem(1))?.status).toBe('superseded');
    expect(store.memory.itemsOf(ws).map((i) => i.id)).toEqual([mem(2), mem(1)]);
  });

  it('忘掉：排队同时记墓碑；做完删行、墓碑改成干净；同一个操作编号不能排两次', () => {
    const ws = store.tasks.ensureWorkspace('a', 'D:/a').id;
    store.memory.enqueueWrite({ id: mem(1), workspaceId: ws, kind: 'Fact', source: 'own_words' }, { opId: op(1), payload: { op: 'remember', text: '一句', kind: 'Fact' } });
    store.memory.enqueueForget(ws, op(2), [mem(1)]);
    expect(store.memory.isTombstoned(mem(1))).toBe(true);
    expect(store.memory.uncleanTombstones()).toMatchObject([{ memoryId: mem(1), opId: op(2), clean: false }]);
    expect(store.memory.pendingOps(ws).map((o) => o.op)).toEqual(['remember', 'forget']);
    expect(() => store.memory.enqueueForget(ws, op(2), [mem(1)])).toThrow();
    store.memory.removeItems([mem(1)], true);
    expect(store.memory.getItem(mem(1))).toBeUndefined();
    expect(store.memory.uncleanTombstones()).toEqual([]);
    expect(events().at(-1)).toEqual({ workspaceId: ws, status: null, candidate: false, removed: true });
  });

  it('候选：加、按项目和按这一轮列、删、过期清掉', () => {
    const ws = store.tasks.ensureWorkspace('a', 'D:/a').id;
    const { record } = store.memory.addCandidate({ workspaceId: ws, kind: 'Fact', text: '导出用 UTF-8 带 BOM', quote: '导出要带 BOM', sourceRunId: 'run_1' });
    expect(record.id).toMatch(/^memc_/);
    expect(store.memory.candidatesOf(ws)).toEqual([record]);
    expect(store.memory.candidatesOfRun('run_1')).toEqual([record]);
    expect(store.memory.pruneCandidates('2026-12-22T02:00:00.000Z').count).toBe(0);
    expect(store.memory.pruneCandidates('2026-12-23T00:00:00.000Z').count).toBe(1);
    expect(store.memory.getCandidate(record.id)).toBeUndefined();
  });

  it('清掉这个项目：条目、队列、候选全删，墓碑只留一条整个项目的；别的项目不动', () => {
    const a = store.tasks.ensureWorkspace('a', 'D:/a').id;
    const b = store.tasks.ensureWorkspace('b', 'D:/b').id;
    store.memory.enqueueWrite({ id: mem(1), workspaceId: a, kind: 'Fact', source: 'own_words' }, { opId: op(1), payload: { op: 'remember', text: '甲', kind: 'Fact' } });
    store.memory.enqueueWrite({ id: mem(2), workspaceId: b, kind: 'Fact', source: 'own_words' }, { opId: op(2), payload: { op: 'remember', text: '乙', kind: 'Fact' } });
    store.memory.addCandidate({ workspaceId: a, kind: 'Fact', text: '丙', quote: '丙', sourceRunId: null });
    expect(store.memory.removeWorkspace(a).count).toBe(1);
    expect(store.memory.itemsOf(a)).toEqual([]);
    expect(store.memory.candidatesOf(a)).toEqual([]);
    expect(store.memory.pendingWorkspaces()).toEqual([b]);
    expect(store.db.all('SELECT memory_id AS id, clean FROM memory_tombstones')).toEqual([{ id: `workspace:${a}`, clean: 1 }]);
  });

  it('常用查询走索引', () => {
    expect(queryPlan(`SELECT * FROM memory_items WHERE workspace_id = ? ORDER BY created_at DESC`, 'w')).toContain('memory_items_by_workspace');
    expect(queryPlan(`SELECT * FROM memory_ops WHERE workspace_id = ? AND state = 'pending' ORDER BY seq`, 'w')).toContain('memory_ops_pending');
    expect(queryPlan(`SELECT * FROM memory_tombstones WHERE clean = 0`)).toContain('memory_tombstones_unclean');
  });
});
