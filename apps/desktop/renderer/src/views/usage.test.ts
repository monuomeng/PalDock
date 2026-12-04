import { describe, expect, it } from 'vitest';
import { costSummary, costText, perTask, rangeOf, tokens } from './usage.js';

const totals = (runs: number, costUsd: number | null, costRuns: number) => ({ runs, usageRuns: runs, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd, costRuns });

describe('用量页（AU-11）', () => {
  it('时间范围按本地日期：今天从零点到现在，近 7 天含今天共 7 天；自定义含结束那天，倒着选也按先后排', () => {
    const now = new Date(2026, 11, 3, 15, 30);
    expect(rangeOf({ range: 'today', by: 'project' }, now)).toEqual({ from: new Date(2026, 11, 3), to: new Date(now.getTime() + 1) });
    expect(rangeOf({ range: '7d', by: 'project' }, now).from).toEqual(new Date(2026, 10, 27));
    expect(rangeOf({ range: '30d', by: 'project' }, now).from).toEqual(new Date(2026, 10, 4));
    expect(rangeOf({ range: 'custom', from: '2026-11-01', to: '2026-11-25', by: 'task' }, now)).toEqual({ from: new Date(2026, 10, 1), to: new Date(2026, 10, 26) });
    expect(rangeOf({ range: 'custom', from: '2026-11-25', to: '2026-11-01', by: 'task' }, now)).toEqual({ from: new Date(2026, 10, 1), to: new Date(2026, 10, 26) });
  });

  it('费用：没有金额写未上报、不算成 0；只有部分运行有金额时写覆盖几次；合计那句写覆盖 a/b 次运行', () => {
    expect(costText(totals(3, null, 0))).toBe('未上报');
    expect(costText(totals(3, 0.62, 1))).toBe('$0.62（1/3 次）');
    expect(costText(totals(2, 12.4, 2))).toBe('$12.40');
    // 0.01 以上一律两位小数，不到 0.01 才用到四位
    expect([costText(totals(1, 0.9852, 1)), costText(totals(1, 0.0035, 1)), costText(totals(1, 0.01, 1))]).toEqual(['$0.99', '$0.0035', '$0.01']);
    expect(costSummary(totals(4, 0.9852, 2))).toBe('已知费用合计 $0.99，覆盖 2/4 次运行。');
    expect(costSummary(totals(12, 4.5, 8))).toBe('已知费用合计 $4.50，覆盖 8/12 次运行。');
    expect(costSummary(totals(5, null, 0))).toBe('已知费用：都未上报（5 次运行里没有一次回报金额）。');
    expect(costSummary(totals(0, null, 0))).toBe('这段时间没有运行。');
  });

  it('token 上万写「万」', () => {
    expect([tokens(8000), tokens(12_345), tokens(3_812_400)]).toEqual(['8,000', '1.2 万', '381 万']);
  });
  it('开工后的来回：合计和平均一起写，没有任务写「—」', () => {
    expect([perTask(3, 8), perTask(0, 3), perTask(5, 0)]).toEqual(['3 次 · 平均 0.4', '0 次 · 平均 0.0', '—']);
  });
});
