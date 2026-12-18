import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from './index.js';

let clock = Date.parse('2026-12-18T02:00:00.000Z');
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
const events = () => store.db.all<{ payload: string }>(`SELECT payload FROM events WHERE type = 'preference.changed' ORDER BY seq`).map((r) => JSON.parse(r.payload));
const long = (text: string) => ({ scope: 'long' as const, kind: 'style' as const, text, status: 'active' as const, source: 'own_words' as const });

describe('偏好（迁移 068，P5-04）', () => {
  it('新增：缺省值、规则 JSON 来回、事件不带正文', () => {
    const ws = store.tasks.ensureWorkspace('a', 'D:/a').id;
    const quiet = { v: 1 as const, from: '09:00', to: '12:00', days: 'workday' as const, tier: 'quiet' as const };
    const { record } = store.preferences.create({ scope: 'project', workspaceId: ws, kind: 'notify', topic: 'notify.quiet', rule: quiet, text: '工作日上午别打扰', status: 'active', source: 'own_words', channel: 'desk', sourceQuote: '以后上午别打扰' });
    expect(record).toMatchObject({ id: expect.stringMatching(/^pref_/), scope: 'project', workspaceId: ws, rule: quiet, version: 1, supersededBy: null, skipUntil: null });
    expect(store.preferences.get(record.id)).toEqual(record);
    expect(events()).toEqual([{ scope: 'project', kind: 'notify', status: 'active', fields: ['added'], removed: false }]);
    expect(JSON.stringify(events())).not.toContain('打扰');
  });

  it('表约束：personal 只能 long、推断的只能是候选、范围和编号对得上、topic 和 rule 成对、text 1 到 300 字', () => {
    const ws = store.tasks.ensureWorkspace('a', 'D:/a').id;
    expect(() => store.preferences.create({ ...long('周三下午看病'), scope: 'project', workspaceId: ws, kind: 'personal' })).toThrow();
    expect(() => store.preferences.create({ ...long('喜欢表格'), source: 'inferred' })).toThrow();
    expect(() => store.preferences.create({ ...long('x'), scope: 'project' })).toThrow();
    expect(() => store.preferences.create({ ...long('x'), scope: 'session' })).toThrow();
    expect(() => store.preferences.create({ ...long('x'), sessionId: 's1' })).toThrow();
    expect(() => store.preferences.create({ ...long('x'), topic: 'notify.hold' })).toThrow();
    expect(() => store.preferences.create(long(''))).toThrow();
    expect(() => store.preferences.create(long('长'.repeat(301)))).toThrow();
    expect(store.preferences.create({ ...long('这次用英文回'), scope: 'session', sessionId: 's1', workspaceId: ws }).record.scope).toBe('session');
    expect(store.preferences.create({ ...long('喜欢表格'), source: 'inferred', status: 'candidate', sourceRunId: 'run_1' }).record.status).toBe('candidate');
  });

  it('改：带版本，旧版本报冲突；暂停后不在生效列表里', () => {
    const { record } = store.preferences.create(long('汇报简短'));
    expect(store.preferences.active().map((p) => p.id)).toEqual([record.id]);
    const paused = store.preferences.update(record.id, 1, { status: 'paused' }).record;
    expect(paused).toMatchObject({ status: 'paused', version: 2 });
    expect(() => store.preferences.update(record.id, 1, { status: 'active' })).toThrow(/刚被改过/);
    expect(() => store.preferences.update('pref_x', 1, { status: 'active' })).toThrow(/不在了/);
    expect(store.preferences.active()).toEqual([]);
    expect(events().at(-1)).toEqual({ scope: 'long', kind: 'style', status: 'paused', fields: ['status'], removed: false });
  });

  it('顶掉：同一个事务，旧的 superseded 指新的；旧版本不对时新的也不留', () => {
    const { record: old } = store.preferences.create(long('汇报简短'));
    const { record: next } = store.preferences.supersede([{ id: old.id, version: 1 }], long('汇报先给结论'));
    expect(store.preferences.get(old.id)).toMatchObject({ status: 'superseded', supersededBy: next.id, version: 2 });
    expect(store.preferences.active().map((p) => p.text)).toEqual(['汇报先给结论']);
    expect(() => store.preferences.supersede([{ id: old.id, version: 1 }], long('又改了'))).toThrow(/刚被改过/);
    expect(store.preferences.all().map((p) => p.text)).toEqual(['汇报先给结论', '汇报简短']);
    // 一次顶掉几条；其中一条版本不对，整个不做
    const a = store.preferences.create(long('甲')).record;
    const b = store.preferences.create(long('乙')).record;
    expect(() => store.preferences.supersede([{ id: a.id, version: 1 }, { id: b.id, version: 9 }], long('丙'))).toThrow(/刚被改过/);
    expect(store.preferences.get(a.id)!.status).toBe('active');
    const c = store.preferences.supersede([a, b], long('丙')).record;
    expect([a.id, b.id].map((id) => store.preferences.get(id)!.supersededBy)).toEqual([c.id, c.id]);
  });

  it('这次先关掉：几条各写自己的 skip_until；候选按轮取、按时间清；真删和全清', () => {
    const quiet = { v: 1 as const, from: '09:00', to: '12:00', days: 'every' as const, tier: 'quiet' as const };
    const a = store.preferences.create({ ...long('上午别打扰'), kind: 'notify', topic: 'notify.quiet', rule: quiet }).record;
    const b = store.preferences.create({ ...long('上午别打扰 2'), kind: 'notify', topic: 'notify.quiet', rule: quiet }).record;
    expect(store.preferences.skip([{ id: a.id, until: '2026-12-18T04:00:00.000Z' }, { id: b.id, until: '2026-12-18T02:00:00.000Z' }, { id: 'pref_gone', until: 'x' }])).toHaveLength(2);
    expect(store.preferences.get(a.id)!.skipUntil).toBe('2026-12-18T04:00:00.000Z');
    expect(store.preferences.get(b.id)!.skipUntil).toBe('2026-12-18T02:00:00.000Z');

    const c1 = store.preferences.create({ ...long('喜欢表格'), source: 'inferred', status: 'candidate', sourceRunId: 'run_1' }).record;
    store.preferences.create({ ...long('先给结论'), source: 'inferred', status: 'candidate', sourceRunId: 'run_2' });
    expect(store.preferences.candidatesOf(['run_1']).map((p) => p.id)).toEqual([c1.id]);
    expect(store.preferences.candidatesOf([])).toEqual([]);
    expect(store.preferences.pruneCandidates(c1.createdAt)).toEqual({ count: 0, events: [] });
    const pruned = store.preferences.pruneCandidates('2027-01-01T00:00:00.000Z');
    expect(pruned.count).toBe(2);
    expect(pruned.events.map((e) => e.payload)).toEqual([0, 1].map(() => ({ scope: 'long', kind: 'style', status: 'candidate', fields: [], removed: true })));

    expect(store.preferences.remove(a.id).record.id).toBe(a.id);
    expect(events().at(-1)).toMatchObject({ removed: true, fields: [] });
    expect(() => store.preferences.remove(a.id)).toThrow(/不在了/);
    const cleared = store.preferences.removeAll();
    expect([cleared.count, cleared.events.length]).toEqual([1, 1]);
    expect(store.preferences.all()).toEqual([]);
  });

  it('查询走索引', () => {
    expect(queryPlan(`SELECT id FROM preferences WHERE status = 'active' ORDER BY created_at, rowid`)).toMatch(/preferences_active/);
    expect(queryPlan(`SELECT id FROM preferences WHERE status = 'candidate' AND source_run_id IN (SELECT value FROM json_each('["r"]'))`)).toMatch(/preferences_candidates/);
  });
});
