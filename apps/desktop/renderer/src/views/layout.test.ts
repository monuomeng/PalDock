import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../../../static/style.css', import.meta.url), 'utf8');
const planView = readFileSync(new URL('./plan-view.ts', import.meta.url), 'utf8');

describe('桌面计划卡的状态列（2026-11-27 实测问题 7：「已取消 用户取消」被挤成竖排）', () => {
  it('状态单元格有自己的类，留出最小宽度，状态词不换行', () => {
    expect(planView).toContain("{ class: 'node-status' }");
    expect(css).toMatch(/\.plan-nodes td\.node-status \{ min-width: 8em; \}/);
    expect(css).toMatch(/\.plan-nodes td\.node-status \.status \{ white-space: nowrap; \}/);
  });
});
