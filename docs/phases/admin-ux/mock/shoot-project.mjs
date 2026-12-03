// 项目页 v2 和待我处理 v2 出图。项目页：长内容（模型下拉展开）、新项目、协调助手刚加了助手、编辑提示词、没有项目、项目很多，再加一张 1100 宽；待我处理：长内容、空、1100 宽。2 倍分辨率 PNG。
// 需要 playwright（不是仓库依赖）。用法：node docs/phases/admin-ux/mock/shoot-project.mjs [输出目录，默认 ./mock-shots-project]
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const out = resolve(process.argv[2] ?? 'mock-shots-project');
mkdirSync(out, { recursive: true });
const url = (f) => pathToFileURL(join(import.meta.dirname, f)).href;
const SHOTS = [
  ['项目页v2-a-长内容', 1440, 'long'],
  ['项目页v2-b-新项目', 1440, 'new'],
  ['项目页v2-c-协调助手按任务加了助手', 1440, 'auto'],
  ['项目页v2-d-编辑提示词', 1440, 'prompt'],
  ['项目页v2-e-没有项目', 1440, 'none'],
  ['项目页v2-f-项目很多', 1440, 'many'],
  ['项目页v2-g-1100宽', 1100, 'long'],
  ['项目页v2-h-点了快捷跳转滚到中段', 1440, 'long&jump=grant'],
].map(([name, width, state]) => [name, width, state, 'project.html']).concat([
  ['待我处理v2-a-长内容', 1440, 'long', 'attention.html'],
  ['待我处理v2-b-空', 1440, 'empty', 'attention.html'],
  ['待我处理v2-c-1100宽', 1100, 'long', 'attention.html'],
]);

const browser = await chromium.launch();
for (const [name, width, state, html] of SHOTS) {
  const ctx = await browser.newContext({ viewport: { width, height: 960 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await page.goto(`${url(html)}?state=${state}`);
  const file = join(out, `${name}.png`);
  await page.screenshot({ path: file });
  console.log(file);
  await ctx.close();
}
await browser.close();
