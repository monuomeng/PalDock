import { describe, expect, it } from 'vitest';
import { countNewer } from './new-messages.js';

describe('有 N 条新消息（AU-01）', () => {
  it('只数晚于你最后停在底部时那条的发言；没有时间的（固定卡片、提示本身）不算', () => {
    const since = '2026-12-04T10:00:00.000Z';
    expect(countNewer(['2026-12-04T09:59:00.000Z', since, '2026-12-04T10:00:01.000Z', undefined, '2026-12-04T11:00:00.000Z'], since)).toBe(2);
    expect(countNewer([], since)).toBe(0);
  });
});
