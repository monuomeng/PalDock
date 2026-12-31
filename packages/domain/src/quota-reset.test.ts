import { describe, expect, it } from 'vitest';
import { quotaResetAt, quotaSaid } from './quota-reset.js';

/** 本机时间：2026-12-16 周三 14:00。 */
const said = new Date(2026, 11, 16, 14, 0);
const at = (...parts: [number, number, number, number, number?]) => new Date(parts[0], parts[1] - 1, parts[2], parts[3], parts[4] ?? 0);

describe('额度什么时候恢复（A2）', () => {
  it.each<[string, Date]>([
    ["You've hit your session limit · resets 5pm", at(2026, 12, 16, 17)],
    ['resets at 3:45 PM', at(2026, 12, 16, 15, 45)],
    ['limit resets 17:00', at(2026, 12, 16, 17)],
    ['resets 1pm', at(2026, 12, 17, 13)], // 今天的已经过了
    ['resets 12am', at(2026, 12, 17, 0)],
    ["You've hit your weekly limit · resets Mon 12:00am", at(2026, 12, 21, 0)],
    ['resets Wed 9am', at(2026, 12, 23, 9)], // 今天就是周三、早上过了：下周三
    ['resets Dec 20, 5pm', at(2026, 12, 20, 17)],
    ['resets Jan 2, 5pm', at(2027, 1, 2, 17)], // 没写年份的年初：下一年
    ['Try again at Dec 20th, 2026 3:45 PM.', at(2026, 12, 20, 15, 45)],
    ['Try again in 2h 30m', at(2026, 12, 16, 16, 30)],
    ['try again in 3 hours 5 minutes', at(2026, 12, 16, 17, 5)],
    ['Try again in 1 day 2 hours', at(2026, 12, 17, 16)],
    [`Claude AI usage limit reached|${at(2026, 12, 16, 18).getTime() / 1000}`, at(2026, 12, 16, 18)],
    [`resets 5pm (${Intl.DateTimeFormat().resolvedOptions().timeZone})`, at(2026, 12, 16, 17)],
  ])('%s', (text, expected) => expect(quotaResetAt(text, said)?.toISOString()).toBe(expected.toISOString()));

  it.each(['resets 5pm (Antarctica/Troll)', 'resets soon', 'resets 25:00', 'resets 13pm', 'Credit balance is too low', 'the test resets 3 counters'])('看不准就不写：%s', (text) =>
    expect(quotaResetAt(text, said)).toBeUndefined(),
  );

  it('说给他听的那半句：是额度、什么时候恢复；事件里给了时间的以它为准', () => {
    expect(quotaSaid('quota', "You've hit your session limit · resets 5pm", { at: said })).toMatch(/^额度用完了，.*17:00 恢复$/);
    expect(quotaSaid('quota', "You've hit your session limit · resets 5pm", { at: said, resetsAt: at(2026, 12, 16, 18).toISOString() })).toMatch(/18:00 恢复$/);
    expect(quotaSaid('quota', 'Credit balance is too low', { at: said })).toBe('额度用完了，执行器没说什么时候恢复');
  });

  it('分不清是额度还是一时太频繁的、不是额度的，不这么说', () => {
    expect(quotaSaid('quota', '429 Too Many Requests')).toBeUndefined();
    expect(quotaSaid('network', 'fetch failed')).toBeUndefined();
  });
});
