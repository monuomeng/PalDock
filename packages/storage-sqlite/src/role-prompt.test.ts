import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from './index.js';

describe('按项目、按助手的提示词（AU-21）', () => {
  let store: Store;
  let ws: string;
  beforeEach(async () => {
    store = await openStore(':memory:', () => new Date('2026-12-03T10:00:00Z'));
    ws = store.tasks.ensureWorkspace('PalDock', 'D:\\PalDock').id;
  });
  afterEach(() => store.close());

  it('新建版本 1，之后每存一次加 1；带的版本对不上就拒绝，不覆盖别处的改动', () => {
    expect(store.rolePrompts.get(ws, 'developer')).toBeNull();
    const first = store.rolePrompts.set({ workspaceId: ws, role: 'developer', duty: '写代码', habits: '', reporting: '', expectedVersion: 0 });
    expect(first).toMatchObject({ version: 1, duty: '写代码', updatedAt: '2026-12-03T10:00:00.000Z' });
    expect(() => store.rolePrompts.set({ workspaceId: ws, role: 'developer', duty: 'x', habits: '', reporting: '', expectedVersion: 0 })).toThrow(/刚被改过/);
    expect(store.rolePrompts.set({ workspaceId: ws, role: 'developer', duty: '', habits: '先读测试', reporting: '', expectedVersion: 1 }).version).toBe(2);
    expect(() => store.rolePrompts.set({ workspaceId: ws, role: 'developer', duty: '', habits: '', reporting: '', expectedVersion: 1 })).toThrow(/刚被改过/);
    expect(() => store.rolePrompts.set({ workspaceId: ws, role: 'tester', duty: '', habits: '', reporting: '', expectedVersion: 3 })).toThrow(/刚被改过/);
    expect(store.rolePrompts.get(ws, 'developer')).toMatchObject({ version: 2, duty: '', habits: '先读测试' });
    expect(store.rolePrompts.get(ws, 'tester')).toBeNull();
  });
});
