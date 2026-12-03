// 设置 → 系统提示词 v1 出图：长内容、全部收起、正在改使用者档案、换新会话确认、1100 宽；再加项目页「编辑提示词」弹框的两张（拼好的全文收起 / 展开）。2 倍分辨率 PNG。
// 需要 playwright（不是仓库依赖）。用法：node docs/phases/admin-ux/mock/shoot-prompts.mjs [输出目录，默认 ./mock-shots-prompts]
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const out = resolve(process.argv[2] ?? 'mock-shots-prompts');
mkdirSync(out, { recursive: true });
const SHOTS = [
  ['系统提示词v1-a-长内容', 1440, 'prompts.html', 'state=long'],
  ['系统提示词v1-b-全部收起', 1440, 'prompts.html', 'state=collapsed'],
  ['系统提示词v1-c-编辑使用者档案', 1440, 'prompts.html', 'state=edit'],
  ['系统提示词v1-d-现在就让助手换新会话', 1440, 'prompts.html', 'state=apply'],
  ['系统提示词v1-e-1100宽', 1100, 'prompts.html', 'state=long'],
  ['系统提示词v1-f-项目页编辑提示词', 1440, 'project.html', 'state=prompt'],
  ['系统提示词v1-g-项目页编辑提示词-拼好的全文', 1440, 'project.html', 'state=prompt&full=1'],
];

const browser = await chromium.launch();
for (const [name, width, html, query] of SHOTS) {
  const ctx = await browser.newContext({ viewport: { width, height: 960 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await page.goto(`${pathToFileURL(join(import.meta.dirname, html)).href}?${query}`);
  const file = join(out, `${name}.png`);
  await page.screenshot({ path: file });
  console.log(file);
  await ctx.close();
}
await browser.close();
