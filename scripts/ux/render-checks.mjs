// 切页骨架和输入保留的检查（AU-01②）：用界面预览的示例数据（scripts/p4/ui-fixtures.mjs），在 Chromium 里打开管理窗口
// （需要 playwright），让某个命令晚一点回，看骨架出现时输入框里没提交的内容会不会丢。不起 Electron 和本地服务。
// 用法：pnpm build 之后 `node scripts/ux/render-checks.mjs`；有失败时退出码 1。
// 不放进 pnpm test：单元测试跑在没有页面的 Node 环境里，CI 上也没有装浏览器。
import { createRequire } from 'node:module';
import { previewServer } from '../p4/ui-fixtures.mjs';

const server = previewServer();
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('pageerror', (e) => console.error('页面错误', e.message));
const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const go = (hash) => page.evaluate((h) => (location.hash = h), hash);
const skeletonShown = () => page.waitForSelector('#content .skeleton', { timeout: 2000 }).then(() => true, () => false);

await page.goto(`${server.url}#/chat?session=s1`);
await page.evaluate(() => localStorage.setItem('preview.delay', 'chat.get:600'));
await page.reload();
await page.waitForSelector('input[data-keep="chat-filter"]', { timeout: 5000 });

// 同一页内跳转（对话 A 到对话 B）超过 100 毫秒：换上骨架，画好后搜索框里打的字还在
await page.fill('input[data-keep="chat-filter"]', '打包');
await go('#/chat?session=s2');
check('同一页内跳转超过 100 毫秒时先出骨架', await skeletonShown());
await page.waitForSelector('input[data-keep="chat-filter"]', { timeout: 5000 });
check('骨架换回页面后 data-keep 的输入还在', (await page.inputValue('input[data-keep="chat-filter"]')) === '打包');

// 骨架期间来了一个事件触发的重绘（更新的渲染顶掉切页那次）：输入同样保住
await page.fill('input[data-keep="chat-filter"]', '发布清单');
await go('#/chat?session=s1');
await skeletonShown();
await page.evaluate(() => window.__previewEvent({ type: 'main_session.renamed', aggregateId: 's1', payload: {} }));
await page.waitForSelector('input[data-keep="chat-filter"]', { timeout: 5000 });
check('骨架期间被事件重绘顶掉，输入还在', (await page.inputValue('input[data-keep="chat-filter"]')) === '发布清单');

// 现状记录：新建任务表单的草稿切走再回来（data-keep 只管同一页重绘，切到别的页再回来不保留）
await page.evaluate(() => localStorage.removeItem('preview.delay'));
await go('#/new');
await page.waitForSelector('#goal');
await page.fill('#goal', '给登录页加「记住我」');
await go('#/tasks');
await page.waitForSelector('[data-e2e="task-row"]');
await go('#/new');
await page.waitForSelector('#goal');
console.log(`现状  新建任务草稿切走再回来：${(await page.inputValue('#goal')) ? '还在' : '没了'}`);

await browser.close();
server.close();
process.exit(results.every((r) => r.pass) ? 0 : 1);
