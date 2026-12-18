import { afterEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from './index.js';

let store: Store;
afterEach(() => store?.close());

describe('免打扰与投递记录（迁移 022）', () => {
  it('免打扰只有一份：设置、改、结束都发 focus.changed；结束时间持久化', async () => {
    store = await openStore(':memory:', () => new Date('2026-11-26T10:00:00Z'));
    expect(store.focus.current()).toBeUndefined();
    const set = store.focus.set({ mode: 'exceptions', until: '2026-11-26T12:00:00Z', exceptions: [{ kind: 'workspace', id: 'w1', label: 'A' }] });
    expect(set.record).toEqual({ mode: 'exceptions', until: '2026-11-26T12:00:00Z', exceptions: [{ kind: 'workspace', id: 'w1', label: 'A' }], setAt: '2026-11-26T10:00:00.000Z' });
    expect(set.events.map((e) => e.payload)).toEqual([{ active: true, until: '2026-11-26T12:00:00Z' }]);
    store.focus.set({ mode: 'silent', until: '2026-11-26T11:00:00Z', exceptions: [] });
    expect(store.focus.current()?.mode).toBe('silent');
    expect(store.focus.clear().events.map((e) => e.payload)).toEqual([{ active: false, until: null }]);
    expect(store.focus.current()).toBeUndefined();
    expect(store.focus.clear().events).toEqual([]);
  });

  it('事项：登记一次、打断计数、压住的只进一次摘要、知悉与解决分开', async () => {
    store = await openStore(':memory:');
    const base = { class: 'blocker' as const, workspaceId: 'w1', taskId: 't1', sessionId: null, title: '检查失败' };
    store.focus.track({ matterKey: 'blocker:sub1', ...base });
    store.focus.track({ matterKey: 'blocker:sub1', ...base, title: '检查又失败了' });
    expect(store.focus.delivery('blocker:sub1')).toMatchObject({ interrupts: 0, title: '检查又失败了', held: false });
    expect(store.focus.recordInterrupt('blocker:sub1', 'desktop', '你设了免打扰，A除外')).toMatchObject({ interrupts: 1, lastVia: 'desktop' });
    // 打断过的不再算被压住
    store.focus.markHeld('blocker:sub1');
    store.focus.track({ matterKey: 'decision:a1', ...base, class: 'decision', title: '读两张图' });
    store.focus.markHeld('decision:a1');
    store.focus.track({ matterKey: 'decision:a2', ...base, class: 'decision', title: '再读一张图' });
    store.focus.markHeld('decision:a2');
    expect(store.focus.held().map((d) => d.matterKey)).toEqual(['decision:a1', 'decision:a2']);
    // 只清告诉过的那几条
    store.focus.release(['decision:a1']);
    expect(store.focus.held().map((d) => d.matterKey)).toEqual(['decision:a2']);
    store.focus.release(['decision:a2']);
    expect(store.focus.held()).toEqual([]);
    store.focus.acknowledge('blocker:sub1');
    expect(store.focus.delivery('blocker:sub1')?.acknowledgedAt).not.toBeNull();
    expect(store.focus.delivery('blocker:sub1')?.resolvedAt).toBeNull();
    store.focus.resolve('blocker:sub1');
    expect(store.focus.delivery('blocker:sub1')?.resolvedAt).not.toBeNull();
    // 解决后又出现：真正复发，重新计数
    expect(store.focus.track({ matterKey: 'blocker:sub1', ...base })).toMatchObject({ interrupts: 0, acknowledgedAt: null, resolvedAt: null });
    expect(store.focus.touchedSince('2000-01-01T00:00:00Z').map((d) => d.matterKey)).toEqual(['blocker:sub1', 'decision:a1', 'decision:a2']);
  });
});
