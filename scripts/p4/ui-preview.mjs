/**
 * P4-10 界面预览：不启动 Electron 和本地服务，用一份固定的示例数据替代 preload 桥，
 * 在浏览器里打开管理窗口各页并截图，用来对照界面稿、检查深浅色和缩放。
 * 用法：pnpm build 之后 `node scripts/p4/ui-preview.mjs <输出目录> [dark] [宽度列表]`（需要 playwright），
 * 或者用 Electron 跑 scripts/p4/ui-preview-electron.mjs（没装 playwright 时离屏截图，见那个文件）。
 * 宽度列表形如 `1000,2000`：每个宽度各截一组，文件名带宽度后缀，用来核对窄窗口和最大化时的表格与布局；不给时按 1280 截。
 */
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { previewServer } from './ui-fixtures.mjs';

const out = resolve(process.argv[2] ?? 'ui-preview');
const dark = process.argv.includes('dark');
const widthArg = process.argv.slice(3).find((a) => /^\d+(,\d+)*$/.test(a));
const widths = widthArg ? widthArg.split(',').map(Number) : [1280];
const { url, close: closeServer } = previewServer();
const browser = await openBrowser();
const VIEWS = ['chat', 'tasks', 'task/task1', 'task/task-au00', 'attention', 'settings', 'auto', 'project'];
// 表格在第一屏以下的页面：再滚到表格截一张（文件名加 -table）
const TABLE_AT = { 'task/task1': '.plan-nodes', 'task/task-au00': '.plan-nodes', settings: 'table.agents', project: 'table.agents' };
for (const width of widths) {
  // 只有一个默认宽度时沿用旧文件名，给了宽度列表才加后缀
  const suffix = `${widthArg ? `-${width}` : ''}${dark ? '-dark' : ''}`;
  const page = await browser.newPage(width, widthArg ? 1 : 2);
  for (const view of VIEWS) {
    await page.goto(`${url}#/${view}`, 600);
    await page.screenshot(join(out, `${view.replace('/', '-')}${suffix}.png`));
    if (TABLE_AT[view]) {
      await page.run(`document.querySelector(${JSON.stringify(TABLE_AT[view])})?.closest('.table-scroll, table')?.scrollIntoView({ block: 'start' })`);
      await page.screenshot(join(out, `${view.replace('/', '-')}-table${suffix}.png`));
    }
  }
  // 对话里的代码段（统一代码块，2026-11-30）：滚到那条消息
  await page.goto(`${url}#/chat`, 900);
  // 对话页打开时会在下一帧滚到底：先截一次让它滚完，再滚到那条消息
  const toCode = `[...document.querySelectorAll('.message')].find((m) => m.textContent.includes('selftest: board'))?.scrollIntoView({ block: 'start' })`;
  await page.run(toCode);
  await page.screenshot(join(out, `chat-code${suffix}.png`));
  await page.run(toCode);
  await page.screenshot(join(out, `chat-code${suffix}.png`));
  // 工作树清理卡片（P4-17）：对话里执行完的一张（含跳过）、项目页待确认的一张
  const toCleanup = `document.querySelector('.cleanup-card')?.scrollIntoView({ block: 'start' })`;
  await page.run(toCleanup);
  await page.screenshot(join(out, `cleanup-chat${suffix}.png`));
  await page.goto(`${url}#/project`, 700);
  await page.run(toCleanup);
  await page.screenshot(join(out, `cleanup-project${suffix}.png`));
  // 审批卡片展开「命令和路径」
  await page.goto(`${url}#/attention`, 600);
  await page.run(`document.querySelectorAll('.approval details').forEach((d) => d.setAttribute('open', ''))`);
  await page.screenshot(join(out, `attention-code${suffix}.png`));
  // 对话页右栏：展开「已结束」看取消、完成的任务
  await page.goto(`${url}#/chat`, 500);
  await page.run(`document.querySelector('details.ended-tasks')?.setAttribute('open', '')`);
  await page.screenshot(join(out, `chat-ended${suffix}.png`));
  // 会话管理（2026-11-30）：「⋯」菜单、行内改名、已归档、删除确认框（文件名以 sessions- 开头）
  await page.goto(`${url}#/chat?session=s1`, 500);
  await page.run(`document.querySelector('.session-row[data-session="s2"] .session-more').click()`);
  await page.screenshot(join(out, `sessions-menu${suffix}.png`));
  await page.run(`document.querySelector('.session-menu')?.remove(); const name = document.querySelector('.session-row[data-session="s1"] .name'); name.click(); name.click()`);
  await page.screenshot(join(out, `sessions-rename${suffix}.png`));
  // 改名中页面重绘（这里用换个查询参数触发）：输入框、内容和光标都留着
  await page.run(`(() => { const i = document.querySelector('input.session-rename'); i.value = 'P4 开发（改名草稿）'; i.setSelectionRange(4, 4); i.dispatchEvent(new Event('input')); location.hash = '#/chat?session=s1&ws=w1'; })()`);
  await page.run(`new Promise((r) => setTimeout(r, 400))`);
  await page.screenshot(join(out, `sessions-rename-kept${suffix}.png`));
  await page.run(`document.querySelector('input.session-rename')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  // 双击别的会话名：第一下切过去、页面重绘，第二下落在新画出来的行上，也进入改名
  await page.run(`(async () => { const name = () => document.querySelector('.session-row[data-session="s2"] .name'); name().click(); await new Promise((r) => setTimeout(r, 250)); name().click(); await new Promise((r) => setTimeout(r, 400)); })()`);
  await page.screenshot(join(out, `sessions-rename-other${suffix}.png`));
  await page.goto(`${url}#/chat?session=s2`, 500);
  await page.run(`document.querySelector('details.archived-sessions')?.setAttribute('open', '')`);
  await page.screenshot(join(out, `sessions-archived${suffix}.png`));
  await page.run(`document.querySelector('.session-row[data-session="s7"] .session-more').click(); [...document.querySelectorAll('.session-menu [role=menuitem]')].at(-1).click()`);
  await page.screenshot(join(out, `sessions-delete${suffix}.png`));
  await page.run(`document.querySelector('dialog.confirm')?.close()`);
  // AU-00（文件名以 au00- 开头）：对话里带开工预检问题的计划卡片；协调助手原话折叠（收起、展开）；任务详情的验收依据展开
  await page.goto(`${url}#/chat`, 700);
  await page.run(`document.querySelector('[aria-label="开工预检"]')?.scrollIntoView({ block: 'start' })`);
  await page.screenshot(join(out, `au00-preflight${suffix}.png`));
  await page.run(`document.querySelector('.message-mismatch')?.scrollIntoView({ block: 'center' })`);
  await page.screenshot(join(out, `au00-mismatch${suffix}.png`));
  await page.run(`document.querySelector('.message-mismatch')?.setAttribute('open', '')`);
  await page.screenshot(join(out, `au00-mismatch-open${suffix}.png`));
  await page.goto(`${url}#/task/task-au00`, 700);
  await page.run(`(() => { const d = [...document.querySelectorAll('details')].find((x) => x.querySelector('summary')?.textContent.startsWith('验收依据')); d?.setAttribute('open', ''); d?.scrollIntoView({ block: 'start' }); })()`);
  await page.screenshot(join(out, `au00-requirement${suffix}.png`));
  await page.run(`(() => { const d = [...document.querySelectorAll('details')].find((x) => x.querySelector('summary')?.textContent.startsWith('验收依据')); d?.querySelector('pre')?.scrollTo(0, 1e6); d?.querySelector('pre')?.lastChild && d.scrollIntoView({ block: 'end' }); })()`);
  await page.screenshot(join(out, `au00-requirement-end${suffix}.png`));
  await page.run(`document.querySelector('.task-detail .hint.warning')?.scrollIntoView({ block: 'center' })`);
  await page.screenshot(join(out, `au00-shared${suffix}.png`));
  // 原因两层（文件名以 reason- 开头）：节点下面只有第一句，细节收起；展开后是执行器原文
  await page.run(`document.querySelector('#plan-node-n4 .reason-detail, .reason-detail')?.closest('tr, li, div')?.scrollIntoView({ block: 'center' })`);
  await page.screenshot(join(out, `reason-collapsed${suffix}.png`));
  await page.run(`document.querySelectorAll('.reason-detail').forEach((d) => d.setAttribute('open', ''))`);
  await page.screenshot(join(out, `reason-open${suffix}.png`));
  // AU-01②（文件名以 au01- 开头）：模型列表还在读（下拉框第一项写「正在读取模型列表…」）；没读到时的说明和「重新读取」；
  // 执行器检测和「重新检测」；切页等数据超过 100 毫秒出骨架
  // 只改地址里 # 后面的部分不会重新加载页面：设好之后重新加载一次
  const hold = (names) => page.run(`(${names ? `localStorage.setItem('preview.hold', '${names}')` : `localStorage.removeItem('preview.hold')`}, setTimeout(() => location.reload(), 0))`);
  await page.goto(`${url}#/settings`, 300);
  await hold('agent.models');
  await page.run(`new Promise((r) => setTimeout(r, 800))`);
  await page.run(`document.querySelector('table.agents')?.closest('.table-scroll, table')?.scrollIntoView({ block: 'center' })`);
  await page.screenshot(join(out, `au01-models-loading${suffix}.png`));
  await hold('project.assistants');
  await page.run(`new Promise((r) => setTimeout(r, 800))`);
  await page.goto(`${url}#/project`, 600);
  await page.screenshot(join(out, `au01-skeleton${suffix}.png`));
  await hold(null);
  await page.run(`new Promise((r) => setTimeout(r, 800))`);
  await page.run(`document.querySelector('table.agents')?.closest('div')?.previousElementSibling?.scrollIntoView({ block: 'start' }); document.querySelector('.model-lists [role="status"]')?.scrollIntoView({ block: 'center' })`);
  await page.screenshot(join(out, `au01-models-missing${suffix}.png`));
  // 任务详情整页：团队动态和等你决定的审批卡（P4-15 / P4-16）
  await page.goto(`${url}#/task/task1?run=r2&approval=appr_snake2`, 800);
  await page.screenshot(join(out, `task-task1-approval${suffix}.png`));
  await page.goto(`${url}#/chat`, 400);
  await page.ctrlK();
  await page.screenshot(join(out, `switcher${suffix}.png`));
  await page.close();
}
await browser.close();
closeServer();

/**
 * 有 playwright 时用它；没有时（本机常见）改用 `electron scripts/p4/ui-preview.mjs …` 运行，
 * 用离屏窗口截图：不弹窗、不抢焦点，宽度可以超过屏幕。
 */
async function openBrowser() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  if (!process.versions.electron) {
    const { chromium } = createRequire(import.meta.url)('playwright');
    const b = await chromium.launch();
    return {
      async newPage(width, scale) {
        const page = await b.newPage({ viewport: { width, height: 800 }, deviceScaleFactor: scale, colorScheme: dark ? 'dark' : 'light' });
        page.on('pageerror', (e) => console.error('页面错误', e.message));
        return {
          goto: async (target, ms) => (await page.goto(target), page.waitForTimeout(ms)),
          screenshot: (path) => page.screenshot({ path }),
          run: async (js) => (await page.evaluate(js), page.waitForTimeout(200)),
          ctrlK: async () => (await page.keyboard.press('Control+k'), page.waitForTimeout(300)),
          close: () => page.close(),
        };
      },
      close: () => b.close(),
    };
  }
  const { app, BrowserWindow, nativeTheme } = await import('electron');
  const { writeFile } = await import('node:fs/promises');
  await app.whenReady();
  nativeTheme.themeSource = dark ? 'dark' : 'light';
  return {
    async newPage(width) {
      const win = new BrowserWindow({ show: false, width, height: 800, useContentSize: true, webPreferences: { offscreen: true } });
      // 创建时宽度会被夹到屏幕宽度以内，创建后再设一次才能截出比屏幕宽的页面
      win.setContentSize(width, 800);
      const seen = new Set();
      win.webContents.on('console-message', (e) => e.level === 'error' && !seen.has(e.message) && (seen.add(e.message), console.error('页面错误', e.message)));
      return {
        goto: async (target, ms) => (await win.loadURL(target), wait(ms)),
        screenshot: async (path) => writeFile(path, (await win.webContents.capturePage()).toPNG()),
        run: async (js) => (await win.webContents.executeJavaScript(js), wait(200)),
        ctrlK: async () => {
          win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'K', modifiers: ['control'] });
          win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'K', modifiers: ['control'] });
          await wait(300);
        },
        close: async () => win.destroy(),
      };
    },
    close: async () => app.quit(),
  };
}
