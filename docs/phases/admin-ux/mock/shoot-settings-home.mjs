// 设置首页 v1（AU-07）出图：改前、预览中、已保存、要确认的一项、测试连接三种结果、高级档、没有项目；1280 和 1024 两个宽度，浅色和深色。
// 需要 playwright（不是仓库依赖）。用法：node docs/phases/admin-ux/mock/shoot-settings-home.mjs [输出目录] [单文件 html，默认 settings-home.html]
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const out = resolve(process.argv[2] ?? 'mock-shots-settings-home');
const html = resolve(process.argv[3] ?? join(import.meta.dirname, 'settings-home.html'));
mkdirSync(out, { recursive: true });
const STATES = [['a-改前', 'before'], ['b-预览中', 'preview'], ['c-已保存', 'saved'], ['d-要确认的一项', 'confirm'], ['e-测试连接三种结果', 'testing'], ['f-高级档', 'advanced'], ['g-没有项目和执行器', 'empty']];
const browser = await chromium.launch();
const report = [];
for (const width of [1280, 1024]) {
  for (const theme of ['light', 'dark']) {
    for (const [name, state] of STATES) {
      if (theme === 'dark' && !['before', 'preview', 'testing'].includes(state)) continue;
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
      const page = await ctx.newPage();
      await page.goto(`${pathToFileURL(html).href}?state=${state}&theme=${theme}`);
      // 挤不挤：横向滚动、文字溢出自己的框
      const fit = await page.evaluate(() => {
        const main = document.querySelector('.sp-main');
        const over = [...document.querySelectorAll('.sp-main *')].filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === 'visible' && el.clientWidth > 0 && !['SELECT', 'OPTION'].includes(el.tagName)).length;
        return { pageScroll: document.documentElement.scrollWidth - document.documentElement.clientWidth, mainScroll: main.scrollWidth - main.clientWidth, over };
      });
      report.push(`${width} ${theme} ${name} ${JSON.stringify(fit)}`);
      const file = join(out, `设置首页v1-${name}-${width}${theme === 'dark' ? '-深色' : ''}.png`);
      await page.screenshot({ path: file, fullPage: false });
      // 整页（右边内容区可滚，按内容高度截一张长图）
      const h = await page.evaluate(() => document.querySelector('.sp-main').scrollHeight);
      await page.setViewportSize({ width, height: Math.max(900, h) });
      await page.screenshot({ path: file.replace('.png', '-整页.png') });
      await ctx.close();
    }
  }
}
await browser.close();
console.log(report.join('\n'));
