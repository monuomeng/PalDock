// 对话页 v2 出图：长内容、计划等你确认、项目里还没有对话、没有项目、列表收起、切项目菜单打开、1100 宽、深色。2 倍分辨率 PNG。
// 需要 playwright（不是仓库依赖）。用法：node docs/phases/admin-ux/mock/shoot-chat.mjs [输出目录，默认 ./mock-shots-chat]
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const out = resolve(process.argv[2] ?? 'mock-shots-chat');
mkdirSync(out, { recursive: true });
const SHOTS = [
  ['对话v2-a-长内容', 1440, 'state=long'],
  ['对话v2-a2-长内容-发言流最上面', 1440, 'state=long&top=1'],
  ['对话v2-a3-计划等你确认', 1440, 'state=long&plan=1'],
  ['对话v2-b-项目里还没有对话', 1440, 'state=empty'],
  ['对话v2-c-没有项目', 1440, 'state=none'],
  ['对话v2-d-列表收起', 1440, 'state=long&collapsed=1'],
  ['对话v2-e-切项目', 1440, 'state=long&switch=1'],
  ['对话v2-f-1100宽', 1100, 'state=long'],
  ['对话v2-g-深色', 1440, 'state=long&theme=dark'],
];

const browser = await chromium.launch();
for (const [name, width, query] of SHOTS) {
  const ctx = await browser.newContext({ viewport: { width, height: 960 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await page.goto(`${pathToFileURL(join(import.meta.dirname, 'chat.html')).href}?${query}`);
  const file = join(out, `${name}.png`);
  await page.screenshot({ path: file });
  console.log(file);
  await ctx.close();
}
await browser.close();
