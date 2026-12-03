// 任务群 v2 出图：1440 宽的长内容、空、深色、任务列表收起、成员资料面板、发言流停在最上面、验收依据弹框（v1 → v2 的变更）、计划详情、运行记录展开一条，再加一张 1100 宽看四栏怎么缩；2 倍分辨率 PNG。
// 需要 playwright（不是仓库依赖）。用法：node docs/phases/admin-ux/mock/shoot-v2.mjs [输出目录，默认 ./mock-shots-v2]
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const out = resolve(process.argv[2] ?? 'mock-shots-v2');
mkdirSync(out, { recursive: true });
const page0 = pathToFileURL(join(import.meta.dirname, 'v2.html')).href;
const SHOTS = [
  ['1-长内容', 1440, ''],
  ['2-空', 1440, 'state=empty'],
  ['3-深色', 1440, 'theme=dark'],
  ['4-任务列表收起', 1440, 'collapsed=1'],
  ['5-成员资料面板', 1440, 'profile=devA'],
  ['6-发言流开头', 1440, 'top=1'],
  ['7-1100宽', 1100, ''],
  ['8-验收依据弹框', 1440, 'modal=req'],
  ['9-计划详情', 1440, 'modal=plan'],
  ['10-运行记录展开', 1440, 'run=2'],
];

const browser = await chromium.launch();
for (const [name, width, query] of SHOTS) {
  const ctx = await browser.newContext({ viewport: { width, height: 960 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await page.goto(`${page0}?${query}`);
  const file = join(out, `任务群v2-${name}.png`);
  await page.screenshot({ path: file });
  console.log(file);
  await ctx.close();
}
await browser.close();
