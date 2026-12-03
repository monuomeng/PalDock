import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from './index.js';

let store: Store;
beforeEach(async () => {
  store = await openStore(':memory:', () => new Date('2026-12-03T12:00:00.000Z'));
});
afterEach(() => store.close());

describe('角色会话：换新会话的范围', () => {
  it('第一轮正在跑、执行器还没报回会话 ID 的也算开过：改提示词时一并标记，下一轮先写摘要（p3-role-sessions 偶发失败的原因）', () => {
    const ws = store.tasks.ensureWorkspace('demo', 'D:/demo');
    const key = { workspaceId: ws.id, role: 'developer', executor: 'claude' };
    const fresh = store.roleSessions.create(key);
    expect(store.roleSessions.started().map((s) => s.id)).toEqual([fresh.id]);
    store.roleSessions.requestRetire(fresh.id);
    store.roleSessions.setThread(fresh.id, 'thr_1');
    store.roleSessions.release(fresh.id, 0);
    expect(store.roleSessions.lease(fresh.id)!.retireRequested).toBe(true);
    // 放回了、从没开过原生会话的不算
    const never = store.roleSessions.create({ ...key, role: 'tester' });
    store.roleSessions.release(never.id, 0);
    expect(store.roleSessions.started().map((s) => s.id)).toEqual([fresh.id]);
  });
});
