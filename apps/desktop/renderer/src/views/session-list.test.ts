import type { MainSessionRecord, SessionOverview } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { DOUBLE_CLICK_MS, defaultSessionIds, isDoubleClick, orderSessions } from './session-list.js';

const row = (sessionId: string, createdAt: string, extra: Partial<MainSessionRecord> = {}, lastAt: string | null = null): SessionOverview => ({
  session: { sessionId, taskId: `t-${sessionId}`, subtaskId: `s-${sessionId}`, workspaceId: 'w1', title: sessionId, createdAt, lane: 'chat', pinnedAt: null, archivedAt: null, titleSource: 'default', ...extra },
  workspaceName: 'demo',
  waiting: false,
  thinking: false,
  unread: 0,
  last: lastAt ? { body: '…', at: lastAt } : null,
});

describe('对话页左栏的会话顺序（2026-11-30 会话管理）', () => {
  it('置顶的在前（按置顶先后），其余按最近活跃，没有消息的按创建时间', () => {
    const rows = [
      row('默认', '2026-11-01T00:00:00Z', {}, '2026-11-20T00:00:00Z'),
      row('旧', '2026-11-02T00:00:00Z', {}, '2026-11-03T00:00:00Z'),
      row('新建的', '2026-11-25T00:00:00Z'),
      row('置顶二', '2026-11-04T00:00:00Z', { pinnedAt: '2026-11-28T00:00:00Z' }),
      row('置顶一', '2026-11-05T00:00:00Z', { pinnedAt: '2026-11-27T00:00:00Z' }),
    ];
    expect(orderSessions(rows).map((r) => r.session.sessionId)).toEqual(['置顶一', '置顶二', '新建的', '默认', '旧']);
  });

  it('每个项目最早建的会话是默认会话，不能删', () => {
    const rows = [row('b', '2026-11-02T00:00:00Z'), row('a', '2026-11-01T00:00:00Z', { archivedAt: '2026-11-03T00:00:00Z' }), { ...row('x', '2026-11-05T00:00:00Z'), session: { ...row('x', '2026-11-05T00:00:00Z').session, workspaceId: 'w2' } }];
    expect([...defaultSessionIds(rows)].sort()).toEqual(['a', 'x']);
  });
});

describe('双击会话名改名（点别的会话会先切过去、页面重绘，第二下落在新画出来的行上）', () => {
  it('同一个会话名两次单击间隔不超过阈值才算双击；换了会话、太慢、时间倒退都不算', () => {
    const last = { sessionId: 'a', at: 1_000 };
    expect(isDoubleClick(last, 'a', 1_000 + DOUBLE_CLICK_MS)).toBe(true);
    expect(isDoubleClick(last, 'a', 1_200)).toBe(true);
    expect(isDoubleClick(last, 'b', 1_200)).toBe(false);
    expect(isDoubleClick(last, 'a', 1_000 + DOUBLE_CLICK_MS + 1)).toBe(false);
    expect(isDoubleClick(last, 'a', 900)).toBe(false);
    expect(isDoubleClick(null, 'a', 1_200)).toBe(false);
  });
});
