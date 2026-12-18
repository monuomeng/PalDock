import { describe, expect, it } from 'vitest';
import { snoozeChoices } from './todos.js';

describe('稍后提醒的常用时刻（本机时间写法）', () => {
  it('晚上八点以前有「今晚 20:00」，以后没有；明早 09:00 总在', () => {
    expect(snoozeChoices(new Date(2026, 11, 17, 15, 30))).toEqual([
      { label: '1 小时后', at: '2026-12-17 16:30' },
      { label: '今晚 20:00', at: '2026-12-17 20:00' },
      { label: '明早 09:00', at: '2026-12-18 09:00' },
    ]);
    expect(snoozeChoices(new Date(2026, 11, 31, 23, 10)).map((c) => c.at)).toEqual(['2027-01-01 00:10', '2027-01-01 09:00']);
  });
});
