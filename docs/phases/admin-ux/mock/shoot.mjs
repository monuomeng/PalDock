// AU-02 界面稿出图：三个方向 × 7 页 × 内容很长 / 内容为空，每个方向再加一张深色；2 倍分辨率 PNG。
// 需要 playwright（不是仓库依赖）。用法：node docs/phases/admin-ux/mock/shoot.mjs [输出目录，默认 ./mock-shots] [--only a]
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

// 用法同 scripts/p4/ui-preview.mjs：需要 playwright（不是仓库依赖，本机装了才能跑）
const { chromium } = createRequire(import.meta.url)('playwright');

const argv = process.argv.slice(2);
const out = resolve(argv.find((a) => !a.startsWith('--')) ?? 'mock-shots');
const only = argv.includes('--only') ? argv[argv.indexOf('--only') + 1] : null;
mkdirSync(out, { recursive: true });
const page0 = pathToFileURL(join(import.meta.dirname, 'index.html')).href;
const PAGES = ['tasks', 'plan', 'attention', 'chat', 'project', 'settings', 'new'];
const NAMES = { tasks: '1-任务群', plan: '2-计划节点表', attention: '3-待我处理', chat: '4-对话', project: '5-项目', settings: '6-设置', new: '7-新建任务' };

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
const shot = async (dir, p, state, theme) => {
  await page.goto(`${page0}?dir=${dir}&page=${p}&state=${state}&theme=${theme}`);
  const file = join(out, `${dir}-${NAMES[p]}-${state === 'long' ? '长内容' : '空'}${theme === 'dark' ? '-深色' : ''}.png`);
  await page.screenshot({ path: file, fullPage: true });
  console.log(file);
};
for (const dir of only ? [only] : ['a', 'b', 'c']) {
  for (const p of PAGES) for (const state of ['long', 'empty']) await shot(dir, p, state, 'light');
  await shot(dir, 'tasks', 'long', 'dark');
}
await browser.close();
