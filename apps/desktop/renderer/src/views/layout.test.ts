import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../../../static/style.css', import.meta.url), 'utf8');
const planView = readFileSync(new URL('./plan-view.ts', import.meta.url), 'utf8');
const views = readdirSync(new URL('.', import.meta.url))
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
  .map((name) => ({ name, source: readFileSync(new URL(`./${name}`, import.meta.url), 'utf8') }));

describe('桌面计划卡的状态列（2026-11-27 实测问题 7：「已取消 用户取消」被挤成竖排）', () => {
  it('状态单元格留出最小宽度，状态词不换行', () => {
    expect(planView).toContain("{ class: 'mid node-status' }");
    expect(css).toMatch(/:is\(table\.tasks, table\.agents\) \.mid \{ min-width: 6em; \}/);
    expect(css).toMatch(/:is\(table\.tasks, table\.agents\) td :is\(button, \.status, \.pill\) \{ white-space: nowrap; \}/);
  });
});

describe('表格和页面容器的统一规则（2026-11-30：类别、表头、「查看」被挤成一字一行，最大化后右侧留白）', () => {
  it('表头不换行，长文本列有最小宽度', () => {
    expect(css).toMatch(/:is\(table\.tasks, table\.agents\) th \{ white-space: nowrap;/);
    expect(css).toMatch(/:is\(table\.tasks, table\.agents\) \.grow \{ width: 100%; min-width: 12em; \}/);
  });

  it('每张表都包在横向滚动层里：窗口太窄时滚动，不压字', () => {
    for (const { name, source } of views) {
      const tables = source.match(/h\(\s*'table'/g)?.length ?? 0;
      const wrapped = source.match(/scrollTable\(\s*h\(\s*'table'/g)?.length ?? 0;
      expect(`${name}: ${wrapped}/${tables}`).toBe(`${name}: ${tables}/${tables}`);
    }
  });

  it('内容区不再固定最大宽度，随窗口铺满', () => {
    expect(css).toMatch(/^main \{[^}]*\}/m);
    expect(css.match(/^main \{[^}]*\}/m)![0]).not.toContain('max-width');
  });

  it('视图里不写 style 属性（CSP 只允许样式表，写了也不生效）', () => {
    for (const { name, source } of views) expect(`${name}: ${/\bstyle:/.test(source)}`).toBe(`${name}: false`);
  });
});
