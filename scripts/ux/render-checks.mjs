// 渲染检查（AU-01）：用界面预览的示例数据（scripts/p4/ui-fixtures.mjs），在 Chromium 里打开管理窗口（需要 playwright），
// 不起 Electron 和本地服务。
//   1. 切页骨架和输入保留（AU-01②）：让某个命令晚一点回，看骨架出现时输入框里没提交的内容会不会丢；
//   2. 长内容只排版看得见的部分（content-visibility）的三个坑，用放大的示例数据（2000 条消息、500 条团队动态）：
//      a. 从「待我处理」点开很远的那条审批，要滚到并闪一下；b. 往上翻到中间时来了事件重绘，正看着的那条不动；
//      c. 从底部一路往上翻（中间夹着 8000 字的长消息），正看着的内容每次移动的距离等于滚动的距离，不乱跳；
//      d. 停在对话底部时来了新消息，仍跟到底部。
//      e. 往上翻着时来了新消息：不跳，底部出「有 N 条新消息」，点了或翻到底才收起（对话、任务群）。
//   3. 切页取数据期间来的事件，画好后按新页面的范围补画一次。
//   4. 外壳（AU-02 方向 C）：免打扰在图标栏最下面、点一下结束；任务列表收起、展开、重新打开还记得。
//   5. 任务群中栏（AU-02 b 段）：标签、发言流左右、审批和决定卡片、验收依据全文、输入框、老任务说明、窄窗口。
// 用法：pnpm build 之后 `node scripts/ux/render-checks.mjs`；有失败时退出码 1。
// 不放进 pnpm test：单元测试跑在没有页面的 Node 环境里，CI 上也没有装浏览器。
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { addProjectFixtures, at, bigFixtures, briefFixtures, emptyPrefPage, emptyTodoBoard, fixtures, groupedChatFixtures, kickoffExtras, manyProjectsFixtures, noProjectFixtures, previewServer, rolePromptFilled, stewardFixtures, versionLowFixtures } from '../p4/ui-fixtures.mjs';

const server = previewServer();
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('pageerror', (e) => console.error('页面错误', e.message));
const results = [];
// 每条检查的超时（2026-12-04 一次跑到「对话从底部往上翻到顶」停住 8 分钟没有输出）：两条检查之间超过这么久，
// 按正在跑的那条（stage 标过的用它的名字，否则写「某条之后的那条」）记失败并退出 1，不挂住
const CHECK_TIMEOUT_MS = 120_000;
let lastPassed = '（第一条）';
let stageName = null;
/** 正在跑的那条自己报的进度（超时那句话带上它停在哪；没报过为空）。 */
let stageProgress = null;
let watchdog;
const arm = () => {
  clearTimeout(watchdog);
  watchdog = setTimeout(() => {
    const where = stageProgress ? `；${stageProgress()}` : '';
    console.log(`FAIL  ${stageName ?? `「${lastPassed}」之后的那条`}  (超过 ${CHECK_TIMEOUT_MS / 1000} 秒没有结果，按超时记失败${where})`);
    process.exit(1);
  }, CHECK_TIMEOUT_MS);
  watchdog.unref?.();
};
/** 标出接下来要跑的那条（跑得久的循环先标，超时时报它的名字）；progress：超时时说它停在哪。 */
const stage = (name, progress = null) => {
  stageName = name;
  stageProgress = progress;
  arm();
};
const check = (name, pass, detail = '') => {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  lastPassed = name;
  stageName = null;
  stageProgress = null;
  arm();
};
arm();
const go = (hash) => page.evaluate((h) => (location.hash = h), hash);
/** 切页并等到页面真的换成这个地址（#content 的 data-shown）：前后两页有同样的元素时，直接等元素会等到还留着的旧页面。 */
const goShown = async (hash) => {
  await go(hash);
  await page.waitForFunction(() => document.getElementById('content')?.dataset.shown === location.hash, null, { timeout: 5000 });
};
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

await page.evaluate(() => localStorage.removeItem('preview.delay'));

// 切页取数据期间来的事件：按正在显示的页面看无关、按新页面看相关（以前取数据时范围先清空，这条被丢掉，页面停在旧状态；
// 冒烟里抓到过计划卡片停在「预检中」）。task.get 慢回：它回的是请求那一刻的任务，这段时间里任务变了、事件到了
await go('#/attention');
await page.waitForSelector('[data-e2e="attention-item"]', { state: 'attached' });
await page.evaluate(() => localStorage.setItem('preview.delay', 'task.get:600'));
const taskId = await page.evaluate(() => window.paldock.__f['task.get'].task.id);
await go(`#/task/${taskId}`);
await page.waitForTimeout(250);
await page.evaluate((id) => {
  const f = window.paldock.__f;
  f['task.get'] = { ...f['task.get'], task: { ...f['task.get'].task, title: '取数据期间改的标题' } };
  window.__previewEvent({ type: 'task.stop_requested', aggregateId: id, payload: {} });
}, taskId);
const caughtUp = await page.waitForFunction(() => document.getElementById('content')?.textContent?.includes('取数据期间改的标题'), null, { timeout: 3000 }).then(() => true, () => false);
check('切页取数据期间来的相关事件：画好后再画一次，不停在旧状态', caughtUp);

// 反过来：从任务 A 切到任务 B 时 A 还在不停来事件，不能一次次顶掉 B 的取数据（停在 A 上不动、也不出骨架）
await page.evaluate(() => localStorage.setItem('preview.delay', 'task.get:600'));
const beat = setInterval(() => void page.evaluate((id) => window.__previewEvent({ type: 'run.status_changed', aggregateId: id, payload: {} }), taskId).catch(() => {}), 80);
await go('#/task/task-au00');
const otherShown = await page.waitForFunction(() => location.hash === '#/task/task-au00' && !document.querySelector('#content .skeleton') && document.querySelector('#content [data-e2e="task-status"]'), null, { timeout: 4000 }).then(() => true, () => false);
clearInterval(beat);
check('切页时旧页面还在来事件：新页面照样画出来', otherShown);

// 切到列表页（待我处理）取数据期间，列表相关的事件到了：画好后同样补画
await page.evaluate(() => localStorage.setItem('preview.delay', 'attention.list:600'));
await go('#/attention');
await page.waitForTimeout(250);
await page.evaluate(() => {
  const f = window.paldock.__f;
  f['attention.list'] = f['attention.list'].map((item, i) => (i === 0 ? { ...item, title: '取数据期间改的待办' } : item));
  window.__previewEvent({ type: 'task.status_changed', aggregateId: 'task1', payload: {} });
});
const listCaught = await page.waitForFunction(() => document.getElementById('content')?.textContent?.includes('取数据期间改的待办'), null, { timeout: 3000 }).then(() => true, () => false);
check('切到列表页取数据期间来的列表事件：画好后补画', listCaught);

// 先点一个数据慢的页（任务详情），马上点一个快的页（待我处理）：快的画好后、慢的还没回来时，快页关心的事件要照常重画
await page.evaluate(() => localStorage.setItem('preview.delay', 'task.get:2500'));
await go(`#/task/${taskId}`);
await page.waitForTimeout(50);
await go('#/attention');
await page.waitForFunction(() => location.hash === '#/attention' && document.querySelector('#content [data-e2e="attention-item"]'), null, { timeout: 3000 });
await page.evaluate(() => {
  const f = window.paldock.__f;
  f['attention.list'] = f['attention.list'].map((item, i) => (i === 0 ? { ...item, title: '慢页还在取数据时改的待办' } : item));
  window.__previewEvent({ type: 'task.status_changed', aggregateId: 'task1', payload: {} });
});
const fastCaught = await page.waitForFunction(() => document.getElementById('content')?.textContent?.includes('慢页还在取数据时改的待办'), null, { timeout: 4000 }).then(() => true, () => false);
check('慢页还在取数据时，已画好的快页关心的事件照常重画', fastCaught);
await page.waitForTimeout(2600);
await page.evaluate(() => localStorage.removeItem('preview.delay'));

// 审批结果回来（AU-06 approval.outcome，聚合是审批本身）：主对话的计划卡片和任务详情都跟着重画，写出结果
const outcomeRedrawn = async (hash, fixture) => {
  await goShown(hash);
  // 任务页上审批卡在发言流里（id approval-…），主对话的计划卡片里是 plan-approval-…
  await page.waitForSelector('#content :is([id^="plan-approval-appr_snake2"], #approval-appr_snake2)', { state: 'attached', timeout: 5000 });
  await page.evaluate((key) => {
    const f = window.paldock.__f;
    const settle = (a) => (a.id === 'appr_snake2' ? { ...a, status: 'approved', decidedVia: 'desktop', outcome: 'failed', outcomeText: `命令退出码 7（${key}）` } : a);
    const plans = key === 'chat.get' ? f[key].plans : [f[key].plan];
    for (const p of plans) for (const n of p.nodes) n.runs = n.runs.map((r) => ({ ...r, approvals: r.approvals.map(settle) }));
    window.__previewEvent({ type: 'approval.outcome', aggregateId: 'appr_snake2', payload: { outcome: 'failed' } });
  }, fixture);
  return page.waitForFunction((key) => document.getElementById('content')?.textContent?.includes(`执行失败：命令退出码 7（${key}）`), fixture, { timeout: 3000 }).then(() => true, () => false);
};
check('审批结果回来：主对话的计划卡片重画出结果', await outcomeRedrawn('#/chat?session=s1', 'chat.get'));
check('审批结果回来：任务详情重画出结果', await outcomeRedrawn(`#/task/${taskId}`, 'task.get'));

// 模型选择（Willem 2026-12-02 06:29Z）：选过一个模型后再打开，下拉里仍是全部模型，不只剩选过的那个；还有「执行器默认」和手填入口
// AU-12：设置页（高级档，AU-07 起）最后写着装的是哪一版、数据库第几版
await goShown('#/settings?tier=advanced');
await page.waitForSelector('[data-e2e="about-version"]', { timeout: 5000 });
const about = await page.$eval('[data-e2e="about-version"]', (e) => e.textContent).catch(() => null);
// 2026-12-04 Willem 截图：生成新令牌表单太挤。「生成」和上面的下拉框、表单框和下面的折叠行之间都要留开（≥ 8px）
const tokenForm = await page.evaluate(() => {
  const box = (el) => el?.getBoundingClientRect();
  const form = document.querySelector('fieldset.ext-new');
  const select = box(form?.querySelector('select'));
  const button = box(form?.querySelector('.form-actions button'));
  const details = box(document.querySelector('details.config-template'));
  const f = box(form);
  return form && select && button && details ? { aboveButton: Math.round(button.top - select.bottom), belowForm: Math.round(details.top - f.bottom) } : null;
});
check('设置页生成新令牌：按钮和下拉框、表单框和下面的折叠行都留开', !!tokenForm && tokenForm.aboveButton >= 8 && tokenForm.belowForm >= 8, JSON.stringify(tokenForm));
check('设置页「关于」写着版本和数据库版本', about === 'PalDock 0.4.0-ux.3 · 数据库第 58 版', about);
await goShown('#/settings');
await page.waitForSelector('.model-lists[data-loaded]', { timeout: 5000 });
const modelPick = 'select[aria-label="开发助手的模型"]';
const modelOptions = () => page.$$eval(`${modelPick} option`, (os) => os.map((o) => o.value));
const chosen = await page.$eval(modelPick, (s) => s.value);
const before = await modelOptions();
await page.selectOption(modelPick, 'sonnet');
const after = await modelOptions();
const fullList = (values) => JSON.stringify(values) === JSON.stringify(['', 'opus', 'sonnet', '\u0000custom']);
check('选过模型之后再打开，下拉里仍能看到全部模型', chosen === 'opus' && fullList(before) && fullList(after), JSON.stringify({ chosen, before, after }));
await page.selectOption(modelPick, '\u0000custom');
check('选「手填其他…」换出输入框', await page.isVisible('input[aria-label="开发助手的模型（手填）"]'));

// 外壳（AU-02 方向 C，v2.1 稿）：免打扰在图标栏最下面，点开先看说明、里面才结束；没有页头，连接状态是栏底小圆点；任务列表能收起
await go('#/tasks');
await page.waitForSelector('[data-e2e="task-row"]');
const focusBox = await page.evaluate(() => {
  const el = document.getElementById('focus-state');
  const r = el.getBoundingClientRect();
  return { inRail: !!el.closest('.rail'), shown: !el.hidden && r.height > 0, belowNav: r.top >= document.querySelector('.rail nav').getBoundingClientRect().bottom - 1, title: el.title };
});
check('免打扰在图标栏最下面，悬停能看到完整说明', focusBox.inRail && focusBox.shown && focusBox.belowNav && focusBox.title.includes('免打扰到'), JSON.stringify(focusBox));
const focusFlow = await page.evaluate(async () => {
  const bridge = window.paldock;
  const original = bridge.request;
  const calls = [];
  bridge.request = (name, args) => (calls.push(name), original(name, args));
  const pop = document.getElementById('focus-pop');
  document.getElementById('focus-state').click();
  await new Promise((r) => setTimeout(r, 50));
  const opened = { shown: pop.matches(':popover-open'), focused: document.activeElement?.id, detail: pop.textContent, endedOnOpen: calls.includes('focus.end') };
  document.getElementById('focus-end').click();
  await new Promise((r) => setTimeout(r, 100));
  bridge.request = original;
  // 服务那边结束了：图标栏的免打扰收起，读屏播报一句
  bridge.__f['focus.get'] = { ...bridge.__f['focus.get'], active: false, until: null };
  window.__previewEvent({ type: 'focus.changed', aggregateId: 'focus', payload: { active: false, until: null } });
  await new Promise((r) => setTimeout(r, 100));
  return { ...opened, ended: calls.includes('focus.end'), live: document.getElementById('focus-live').textContent, liveRole: document.getElementById('focus-live').getAttribute('aria-live'), gone: document.getElementById('focus-state').hidden && !pop.matches(':popover-open') };
});
check(
  '点免打扰先弹出说明（不直接结束），点里面的「结束免打扰」才结束，结束时读屏播报',
  focusFlow.shown && focusFlow.focused === 'focus-end' && focusFlow.detail.includes('除外') && !focusFlow.endedOnOpen && focusFlow.ended && focusFlow.live === '免打扰已结束' && focusFlow.liveRole === 'polite' && focusFlow.gone,
  JSON.stringify(focusFlow),
);
const chrome = await page.evaluate(() => {
  const bar = document.querySelector('.statusbar');
  const warn = document.getElementById('executor-warning');
  return { warn: !warn.hidden, barHeight: Math.round(bar.getBoundingClientRect().height), connText: getComputedStyle(document.getElementById('connection')).display, dot: document.getElementById('connection-dot').className };
});
// 预览数据里有一条「执行器断线」：顶上只出这一条细横幅，「已连接」不占地方，连接状态看栏底小圆点
check('没有页头：连上了只在栏底亮绿点；执行器断线时顶上才出一条细横幅', chrome.warn && chrome.barHeight > 0 && chrome.barHeight <= 30 && chrome.connText === 'none' && chrome.dot.includes('ok'), JSON.stringify(chrome));
await goShown('#/task/task1');
await page.waitForSelector('[data-e2e="list-collapse"]');
const mainWidth = () => page.$eval('.split-main', (el) => Math.round(el.getBoundingClientRect().width));
const wide = await mainWidth();
await page.click('[data-e2e="list-collapse"]');
await page.waitForSelector('[data-e2e="list-expand"]');
const wider = await mainWidth();
const dots = await page.$$eval('.split.collapsed .mini-task', (els) => els.map((a) => ({ label: a.title, current: a.hasAttribute('aria-current'), waiting: a.classList.contains('waiting') })));
const firstOther = dots.findIndex((d) => !d.waiting);
check('收起后展开按钮下只放任务数，等你的点排最前', (await page.$eval('.mini-count', (el) => el.textContent)) === String(dots.length) && !dots.slice(firstOther).some((d) => d.waiting), JSON.stringify(dots.map((d) => d.waiting)));
check('任务列表收起：中间变宽，每个任务留一个状态点，当前任务标出来', wider - wide > 200 && dots.length > 0 && dots.filter((d) => d.current).length === 1 && dots.every((d) => d.label), JSON.stringify({ wide, wider, dots: dots.length }));
await page.reload();
await page.waitForSelector('.split-main');
check('收起后重新打开窗口还是收起的', await page.isVisible('[data-e2e="list-expand"]'));
await page.click('[data-e2e="list-expand"]');
await page.waitForSelector('[data-e2e="list-collapse"]');
check('展开后回到原来的宽度', (await mainWidth()) === wide);

// 任务列表行（v2.1 稿）：长标题最多两行，状态另起一行，下面一行时间和谁在做；200 个任务收起后窄栏自己滚动
const savedList = await page.evaluate(() => {
  const f = window.paldock.__f;
  const saved = f['task.list'];
  const base = saved[0];
  const long = '让 tools/tree.cjs 在项目根目录一直运行，并把打印出来的目录树截图发给我（Windows 上验证，进程要在任务结束后还活着）';
  f['task.list'] = Array.from({ length: 200 }, (_, i) => ({ ...base, task: { ...base.task, id: `long${i}`, title: `${long} 第 ${i} 个` }, activeAgent: '开发助手', waitingUnmet: i % 7 === 0 ? 1 : 0, waitingStuck: 0 }));
  location.hash = '#/task/long3';
  return saved;
});
await page.waitForSelector('[data-task-id="long199"]');
const rowShape = await page.$eval('[data-task-id="long1"]', (a) => {
  const [name, pill, preview] = a.children;
  const box = (el) => el.getBoundingClientRect();
  const line = parseFloat(getComputedStyle(name).lineHeight);
  return { lines: Math.round(box(name).height / line), pillBelow: box(pill).top >= box(name).bottom - 1, metaBelow: box(preview).top >= box(pill).bottom - 1, meta: preview.textContent };
});
check('任务行：长标题最多两行，状态另起一行，下面一行时间和谁在做', rowShape.lines === 2 && rowShape.pillBelow && rowShape.metaBelow && rowShape.meta.includes('开发助手'), JSON.stringify(rowShape));
await page.click('[data-e2e="list-collapse"]');
await page.waitForSelector('[data-e2e="list-expand"]');
const railScroll = await page.$eval('.mini-dots', (el) => {
  const before = el.scrollTop;
  el.scrollTop = 400;
  return { scrolls: el.scrollHeight > el.clientHeight, moved: el.scrollTop > before, count: el.children.length, toggleShown: document.querySelector('[data-e2e="list-expand"]').getBoundingClientRect().top >= 0 };
});
check('200 个任务时收起的窄栏自己滚动，展开按钮一直在', railScroll.scrolls && railScroll.moved && railScroll.count === 200 && railScroll.toggleShown, JSON.stringify(railScroll));
await page.click('[data-e2e="list-expand"]');
await page.evaluate((saved) => (window.paldock.__f['task.list'] = saved), savedList);


// 等待时看得见状态（AU-15）：「处理中」那一行写和渠道回执同一句，按秒走；没有回执输入时照旧写「正在回复」
const receiptLine = await page.evaluate(async () => {
  const chat = window.paldock.__f['chat.get'];
  const now = Date.now();
  chat.wakes = [{ ...chat.wakes[0], id: 9, status: 'running', runId: 'r9' }, ...chat.wakes];
  chat.receipt = { receivedMs: now - 65_000, wake: 'running', ahead: 0, startedMs: now - 59_200, waiting: null, last: { atMs: now - 5_000, kind: 'command' }, failure: null };
  location.hash = '#/chat?session=s1&r=' + now;
  const line = async () => {
    for (let i = 0; i < 50 && !document.querySelector('.message.live .hint'); i++) await new Promise((r) => setTimeout(r, 100));
    return document.querySelector('.message.live .hint')?.textContent ?? '';
  };
  const first = await line();
  await new Promise((r) => setTimeout(r, 1300));
  return { first, later: await line(), rows: document.querySelectorAll('.message.live').length };
});
check(
  '「处理中」那一行写回执同一句、按秒走、不带命令原文',
  receiptLine.first === '协调助手已开始处理 · 已用 59 秒' && receiptLine.later === '还在处理 · 已用 1 分钟 · 最近在：运行命令' && receiptLine.rows === 1,
  JSON.stringify(receiptLine),
);

// ---- 任务群中栏（AU-02 b 段，v2.1 稿）----
await go('#/task/task-au00');
await page.waitForSelector('.tg-stream .msg');
await page.waitForTimeout(300);
const group = await page.evaluate(() => {
  const main = document.querySelector('.tg-main');
  const text = (sel) => [...main.querySelectorAll(sel)].map((e) => e.textContent);
  const stream = main.querySelector('.tg-stream');
  return {
    tags: text('.tags > *'),
    mine: [...stream.querySelectorAll('.msg.mine .bubble')].map((b) => b.textContent.slice(0, 12)),
    others: [...stream.querySelectorAll('.msg:not(.mine) .msg-meta strong')].map((b) => b.textContent),
    feishu: text('.msg.mine .from-tag').includes('来自飞书'),
    elsewhere: [...stream.querySelectorAll('.msg.mine')].some((m) => m.textContent.includes('协调助手在对话里一起回复了') && m.querySelector('a[href*="session=s1"]')),
    approvals: stream.querySelectorAll('[data-e2e="approval"][data-status="pending"] [data-action="allow-once"]').length,
    decide: stream.querySelectorAll('[data-e2e="decide-card"]').length,
    decideButtons: [...stream.querySelectorAll('[data-e2e="decide-card"]')].map((c) => [...c.querySelectorAll('button')].map((b) => b.textContent).join('/')),
    // 未达成的卡上实心的不是接受类按钮（P4-08：失败不能被顺手放行）；卡住的仍是「通过」实心；退回理由框默认收起
    decidePrimary: [...stream.querySelectorAll('[data-e2e="decide-card"]')].map((c) => ({ unmet: c.textContent.includes('未达成'), primary: [...c.querySelectorAll('button.primary')].map((b) => b.textContent).join('/'), accept: c.querySelector('[data-e2e="accept"]')?.textContent, input: !!c.querySelector('input') })),
    sideApprovals: document.querySelectorAll('.tg-side [data-e2e="approval"]').length,
    sideDecisions: [...document.querySelectorAll('.tg-side button')].filter((b) => /通过|放弃这一步|重新开始/.test(b.textContent)).length,
    stuckAtBottom: Math.abs(stream.scrollHeight - stream.scrollTop - stream.clientHeight) < 4,
    hint: main.querySelector('.composer-foot .hint').textContent,
  };
});
check('任务群标签：项目、发起的对话、状态', group.tags[0] === 'PalDock' && group.tags[1] === '对话「P4 开发」' && group.tags.some((t) => t.startsWith('等你决定')), JSON.stringify(group.tags));
check('发言流：你说的在右边（原话三句 + 任务群里两句），成员在左边', group.mine.length === 5 && group.others.includes('协调助手') && group.others.includes('开发助手') && group.others.includes('审阅助手'), JSON.stringify({ mine: group.mine, others: group.others }));
check('发言流：飞书来的标「来自飞书」，回复在对话里的给链接', group.feishu && group.elsewhere);
check('审批卡和等你决定的卡在发言流里，右栏不重复', group.approvals === 1 && group.decide === 2 && group.decideButtons.every((b) => b.includes('放弃这一步')) && group.sideApprovals === 0 && group.sideDecisions === 0, JSON.stringify(group));
check(
  '等你决定的卡：未达成时接受写「接受并关闭」、不是实心，实心的是「重新开始」或没有；卡住的「通过」实心；退回理由框默认收起',
  group.decidePrimary.length === 2 && group.decidePrimary.every((d) => !d.input) && group.decidePrimary.some((d) => d.unmet) &&
    group.decidePrimary.every((d) => (d.unmet ? d.accept === '接受并关闭' && !/通过|接受/.test(d.primary) && (d.primary === '' || d.primary === '重新开始') : d.accept === '通过' && d.primary === '通过')),
  JSON.stringify(group.decidePrimary),
);
check('打开任务群停在最新一条；输入框下说明话交给哪个对话', group.stuckAtBottom && group.hint.includes('对话「P4 开发」'), JSON.stringify({ bottom: group.stuckAtBottom, hint: group.hint }));

// 任务页上不出现内部代号（角色代号、执行器代号、worktree、节点）
const words = await page.evaluate(() => {
  const text = document.querySelector('.task-group').innerText;
  return ['developer', 'tester', 'reviewer', 'coordinator', 'claude', 'codex', 'worktree', '节点', '执行器：'].filter((w) => text.includes(w));
});
check('任务页上没有内部代号', words.length === 0, words.join(','));

// 验收依据：卡片只放三行，点开看全文，Esc 关上
const req = await page.evaluate(async () => {
  const card = document.querySelector('.req-card .clamp3');
  const line = parseFloat(getComputedStyle(card).lineHeight);
  const lines = Math.round(card.getBoundingClientRect().height / line);
  document.querySelector('[data-action="requirement-open"]').click();
  const dialog = document.querySelector('dialog.req-dialog');
  const full = dialog.querySelector('.d-body').textContent === window.paldock.__f['task.get:task-au00'].requirement.body;
  return { lines, open: dialog.open, full, scrolls: dialog.querySelector('.d-body').scrollHeight > dialog.querySelector('.d-body').clientHeight };
});
await page.keyboard.press('Escape');
const reqClosed = await page.$eval('dialog.req-dialog', (d) => !d.open);
check('验收依据卡片三行，点开是全文（框内滚动），Esc 关上', req.lines === 3 && req.open && req.full && req.scrolls && reqClosed, JSON.stringify({ ...req, reqClosed }));

// 输入框：发给 task.say（带任务），发完说交给了哪个对话；结束了的任务照样能发
const said = await page.evaluate(async () => {
  const bridge = window.paldock;
  const original = bridge.request;
  const calls = [];
  bridge.__f['task.say'] = { sessionId: 's2' };
  bridge.request = (name, args) => (calls.push([name, args]), original(name, args));
  const input = document.getElementById('task-say');
  input.value = '日志也要，写清楚在哪';
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  for (let i = 0; i < 50 && !document.querySelector('.composer-foot a[href*="session=s2"]'); i++) await new Promise((r) => setTimeout(r, 50));
  bridge.request = original;
  const say = calls.find(([n]) => n === 'task.say')?.[1];
  return { taskId: say?.taskId, text: say?.text, cleared: document.getElementById('task-say').value === '', where: document.querySelector('.composer-foot .hint').textContent };
});
check('输入框发给协调助手：带上任务、原话不加前缀，发完说交给了哪个对话', said.taskId === 'task-au00' && said.text === '日志也要，写清楚在哪' && said.cleared && said.where.includes('已交给'), JSON.stringify(said));
const ended = await page.evaluate(async () => {
  const f = window.paldock.__f['task.get:task-au00'];
  const saved = f.task;
  f.task = { ...saved, status: 'cancelled' };
  location.hash = '#/task/task-au00?r=ended';
  await new Promise((r) => setTimeout(r, 600));
  const ok = !document.getElementById('task-say').disabled && !!document.querySelector('[data-action="task-say"]');
  f.task = saved;
  return ok;
});
check('结束了的任务输入框照样能用', ended);

// 群里 @ 成员（AU-09）：原话下面一行写投递到哪一步，用词和回执一样；送达未知能「再发一次」「不发了」，未送达写原因
await goShown('#/task/task-mention');
const mentions = await page.evaluate(async () => {
  const bridge = window.paldock;
  const line = (id) => document.querySelector(`[data-mention="${id}"]`);
  const text = (id) => line(id)?.textContent ?? '';
  const buttons = (id) => [...(line(id)?.querySelectorAll('button') ?? [])].map((b) => b.dataset.action);
  const shown = {
    queued: text('men-q').includes('已排队') && text('men-q').includes('这一步在审阅，审完后开一轮答复'),
    handed: text('men-h').startsWith('已送达 · 已交给执行器（还没读到）'),
    read: text('men-r').includes('已送达 · 已读到'),
    handled: text('men-d').includes('已送达 · 在这一轮处理了 · 新开了一轮答复（续用它原来的会话）'),
    // 3b：送到了、没在群里答的给「去执行记录看」（指向那次 Run）；答复记进群里的不给
    runLink: line('men-r')?.querySelector('[data-action="mention-run"]')?.getAttribute('href')?.includes('run=r1') && !line('men-d')?.querySelector('[data-action="mention-run"]'),
    // 成员的答复署成员的名字，不写协调助手
    memberReply: [...document.querySelectorAll('.tg-stream .msg')].some((el) => el.querySelector('.msg-meta strong')?.textContent === '开发助手' && el.textContent.includes('tasklist 能看到 tree-runner')),
    // 重发过的那条只显示最后一次，标第几次发
    unknown: !line('men-u1') && text('men-u2').startsWith('送达未知') && text('men-u2').includes('第 2 次发'),
    unknownButtons: buttons('men-u2').join(),
    stopped: text('men-s').includes('未送达') && text('men-s').includes('任务已叫停'),
    stoppedButtons: buttons('men-s').length,
    rejected: text('men-x').includes('执行器拒绝了这条消息'),
    rejectedButtons: buttons('men-x').join(),
    inSpeech: !!line('men-q')?.closest('.msg'),
    // AU-10：等判定的写明下游在等，给「只是问问」「按改要求处理」；它判为改要求的写明，给「其实只是问问」
    pending: text('men-r').includes('等判定：是问问还是改要求') && buttons('men-r').join() === 'mention-judge-question,mention-judge-change',
    changed: text('men-h').includes('它判为改要求') && buttons('men-h').join() === 'mention-judge-question',
  };
  const calls = [];
  const original = bridge.request;
  bridge.request = (name, args) => (calls.push([name, args]), name.startsWith('mention.') ? Promise.resolve({ ok: true, value: {} }) : original(name, args));
  line('men-u2').querySelector('[data-action="mention-resend"]').click();
  await new Promise((r) => setTimeout(r, 100));
  line('men-u2').querySelector('[data-action="mention-drop"]').click();
  await new Promise((r) => setTimeout(r, 100));
  line('men-r').querySelector('[data-action="mention-judge-change"]').click();
  await new Promise((r) => setTimeout(r, 100));
  bridge.request = original;
  const judged = calls.find(([n]) => n === 'mention.judge')?.[1];
  return { ...shown, resend: calls.find(([n]) => n === 'mention.resend')?.[1]?.mentionId, drop: calls.find(([n]) => n === 'mention.drop')?.[1]?.mentionId, judge: judged && `${judged.mentionId}:${judged.judgement}` };
});
check(
  '@ 成员的投递状态：排队（写原因）、已交给还没读到、已读到、处理了（写怎么带上的）；没在群里答的给「去执行记录看」；成员的答复署成员名；送达未知带「再发一次」「不发了」（发 mention.resend / drop）；未送达写原因，叫停的不能重发；等判定的可以替它判、判为改要求的可以更正（发 mention.judge）',
  mentions.queued && mentions.handed && mentions.read && mentions.handled && mentions.runLink && mentions.memberReply && mentions.unknown && mentions.unknownButtons === 'mention-resend,mention-drop' && mentions.stopped && mentions.stoppedButtons === 0 && mentions.rejected && mentions.rejectedButtons === 'mention-resend' && mentions.inSpeech && mentions.resend === 'men-u2' && mentions.drop === 'men-u2' && mentions.pending && mentions.changed && mentions.judge === 'men-r:change',
  JSON.stringify(mentions),
);
await goShown('#/task/task-mention?r=send');
const mentionSend = await page.evaluate(async () => {
  const bridge = window.paldock;
  const original = bridge.request;
  const calls = [];
  bridge.request = (name, args) => (calls.push([name, args]), name === 'task.mention' ? Promise.resolve({ ok: true, value: {} }) : original(name, args));
  const to = document.getElementById('task-say-to');
  const options = [...to.options].map((o) => o.textContent);
  to.value = 'm-dev';
  const input = document.getElementById('task-say');
  input.value = '日志路径改一下';
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  for (let i = 0; i < 50 && !calls.some(([n]) => n === 'task.mention'); i++) await new Promise((r) => setTimeout(r, 50));
  bridge.request = original;
  const sent = calls.find(([n]) => n === 'task.mention')?.[1];
  return { options, coordinator: options.some((o) => o.includes('协调助手') && o.startsWith('@')), sent: sent && { taskId: sent.taskId, memberId: sent.memberId, text: sent.text }, say: calls.some(([n]) => n === 'task.say') };
});
check(
  '输入框选了成员就发 task.mention（任务、成员、原话），不走 task.say；下拉里没有 @协调助手',
  mentionSend.options[0] === '交给协调助手' && !mentionSend.coordinator && mentionSend.sent?.taskId === 'task-mention' && mentionSend.sent?.memberId === 'm-dev' && mentionSend.sent?.text === '日志路径改一下' && !mentionSend.say,
  JSON.stringify(mentionSend),
);
// 打断并纠偏（AU-09 第 6 条）：选中正在干活的成员才出按钮；纠偏说明必填，空着不发；发出去带 interrupt
await page.evaluate(() => {
  const f = window.paldock.__f;
  f.__mention0 = f['task.get:task-mention'];
  const t = structuredClone(f.__mention0);
  t.members = t.members.map((m) => (m.id === 'm-dev' ? { ...m, status: 'working' } : m));
  f['task.get:task-mention'] = t;
});
await goShown('#/task/task-mention?r=interrupt');
const interrupting = await page.evaluate(async () => {
  const bridge = window.paldock;
  const original = bridge.request;
  const calls = [];
  bridge.request = (name, args) => (calls.push([name, args]), name === 'task.mention' ? Promise.resolve({ ok: true, value: {} }) : original(name, args));
  const to = document.getElementById('task-say-to');
  const button = document.querySelector('[data-action="task-interrupt"]');
  const hiddenForCoordinator = button.hidden;
  to.value = 'm-dev';
  to.dispatchEvent(new Event('change'));
  const shownForWorking = !button.hidden;
  to.value = 'm-test';
  to.dispatchEvent(new Event('change'));
  const hiddenForIdle = button.hidden;
  to.value = 'm-dev';
  to.dispatchEvent(new Event('change'));
  button.click();
  await new Promise((r) => setTimeout(r, 100));
  const blank = { error: document.querySelector('.tg-composer .error').textContent, sent: calls.length };
  document.getElementById('task-say').value = '先别改 README，改 docs/usage.md';
  button.click();
  for (let i = 0; i < 50 && !calls.some(([n]) => n === 'task.mention'); i++) await new Promise((r) => setTimeout(r, 50));
  bridge.request = original;
  const sent = calls.find(([n]) => n === 'task.mention')?.[1];
  return { hiddenForCoordinator, shownForWorking, hiddenForIdle, blank, sent: sent && { memberId: sent.memberId, text: sent.text, interrupt: sent.interrupt } };
});
await page.evaluate(() => {
  const f = window.paldock.__f;
  f['task.get:task-mention'] = f.__mention0;
});
check(
  '打断并纠偏：只有选中正在干活的成员才出按钮；纠偏说明空着不发、写明要写；发出的 task.mention 带 interrupt',
  interrupting.hiddenForCoordinator && interrupting.shownForWorking && interrupting.hiddenForIdle && interrupting.blank.sent === 0 && interrupting.blank.error.includes('纠偏说明') && interrupting.sent?.memberId === 'm-dev' && interrupting.sent?.interrupt === true && interrupting.sent?.text === '先别改 README，改 docs/usage.md',
  JSON.stringify(interrupting),
);
// 引用一条消息（plan：@ 时可以引用一条）：点消息上的「引用」，输入框上面出「引用：…」，随 @ 发出 quotedMessageId，发完清掉；× 不引用了
await goShown('#/task/task-mention?r=quote');
const quoted = await page.evaluate(async () => {
  const bridge = window.paldock;
  const original = bridge.request;
  const calls = [];
  bridge.request = (name, args) => (calls.push([name, args]), name === 'task.mention' ? Promise.resolve({ ok: true, value: {} }) : original(name, args));
  const wait = async (ok) => { for (let i = 0; i < 50 && !ok(); i++) await new Promise((r) => setTimeout(r, 50)); };
  const msgOf = (id) => [...document.querySelectorAll('.tg-stream .msg')].find((m) => m.querySelector(`[data-mention="${id}"]`));
  msgOf('men-h').querySelector('[data-action="quote"]').click();
  await wait(() => document.querySelector('.quote-chip'));
  const chip = document.querySelector('.quote-chip')?.textContent ?? '';
  document.querySelector('[data-action="quote-clear"]').click();
  await wait(() => !document.querySelector('.quote-chip'));
  const cleared = !document.querySelector('.quote-chip');
  msgOf('men-h').querySelector('[data-action="quote"]').click();
  await wait(() => document.querySelector('.quote-chip'));
  document.getElementById('task-say-to').value = 'm-dev';
  const input = document.getElementById('task-say');
  input.value = '按这条改';
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await wait(() => calls.some(([n]) => n === 'task.mention'));
  await wait(() => !document.querySelector('.quote-chip'));
  bridge.request = original;
  return { chip, cleared, quotedMessageId: calls.find(([n]) => n === 'task.mention')?.[1]?.quotedMessageId, gone: !document.querySelector('.quote-chip') };
});
check('引用一条消息：输入框上写引用了哪句，随 @ 发出引用的消息编号，发完清掉；× 不引用了', quoted.chip.includes('引用：@开发助手 日志写到') && quoted.cleared && quoted.quotedMessageId === 32 && quoted.gone, JSON.stringify(quoted));
// 长原话整段显示、不横向撑开；窄窗口下说明行和按钮换行，不溢出；交给谁的下拉不挤掉提示语
await goShown('#/task/task-mention?r=wide');
const mentionWide = () =>
  page.evaluate(() => {
    const stream = document.querySelector('.tg-stream');
    const long = document.querySelector('[data-mention="men-long"]')?.closest('.msg');
    const unknown = document.querySelector('[data-mention="men-u2"]');
    const hint = document.querySelector('.composer-foot .hint').getBoundingClientRect();
    return {
      full: long?.textContent.includes('最后把截图放在任务输出目录里') ?? false,
      overflow: stream.scrollWidth - stream.clientWidth,
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      lineFits: unknown.getBoundingClientRect().right <= stream.getBoundingClientRect().right + 1,
      hintWidth: Math.round(hint.width),
      composer: Math.round(document.querySelector('.tg-composer').getBoundingClientRect().height),
    };
  });
const wideMention = await mentionWide();
await page.setViewportSize({ width: 900, height: 800 });
await page.waitForTimeout(300);
const narrowMention = await mentionWide();
await page.setViewportSize({ width: 1280, height: 800 });
check('长 @ 原话整段显示、不横向撑开；下拉不挤掉输入框下的提示语', wideMention.full && wideMention.overflow <= 1 && wideMention.page <= 1 && wideMention.lineFits && wideMention.hintWidth >= 150 && wideMention.composer < 250, JSON.stringify(wideMention));
check('900 宽时 @ 的说明行和按钮不溢出', narrowMention.overflow <= 1 && narrowMention.page <= 1 && narrowMention.lineFits && narrowMention.hintWidth >= 80, JSON.stringify(narrowMention));

// 托管进程卡（AU-14）：挂在发起它的成员发言下；在运行、没确认停掉的能点停止（再停一次），停止发 process.stop；
// 已退出、已停止的没有按钮；长任务写「费用不在用量页里」，在跑时标「等长任务结束」；项目页「常驻进程」带任务链接；设置里防睡眠开关
await goShown('#/task/task-proc');
const procs = await page.evaluate(async () => {
  const bridge = window.paldock;
  const original = bridge.request;
  const calls = [];
  bridge.request = (name, args) => (calls.push([name, args]), original(name, args));
  const card = (id) => document.querySelector(`[data-process="${id}"]`);
  const button = (id) => card(id)?.querySelector('[data-action="process-stop"]')?.textContent ?? null;
  const shown = { web: button('hp-web'), api: button('hp-api'), stuck: button('hp-stuck'), late: button('hp-late') };
  card('hp-web').querySelector('[data-action="process-stop"]').click();
  await new Promise((r) => setTimeout(r, 200));
  bridge.request = original;
  return {
    shown,
    inSpeech: !!card('hp-web').closest('.msg'),
    stop: calls.find(([n]) => n === 'process.stop')?.[1]?.processId,
    cost: card('hp-job').textContent.includes('不在用量页里') && !card('hp-web').textContent.includes('不在用量页里'),
    waiting: card('hp-job').textContent.includes('等长任务结束') && !card('hp-late').textContent.includes('等长任务结束'),
    exitCode: card('hp-api').textContent.includes('退出码 1'),
    // 没确认停掉的说他看得懂的话，不说「补杀」
    stuckText: card('hp-stuck').textContent.includes('还在运行') && !document.getElementById('content').textContent.includes('补杀'),
  };
});
check('进程卡：成员发言下；能停的才有按钮，停止发 process.stop；长任务写费用和等它结束；退出码；没停掉的说「还在运行」', procs.inSpeech && procs.shown.web === '停止' && procs.shown.stuck === '再停一次' && procs.shown.api === null && procs.shown.late === null && procs.stop === 'hp-web' && procs.cost && procs.waiting && procs.exitCode && procs.stuckText, JSON.stringify(procs));
await goShown('#/project?ws=w1');
const resident = await page.evaluate(() => ({ cards: document.querySelectorAll('#proj-resident .process-card').length, links: document.querySelectorAll('#proj-resident a[href*="task-proc"]').length, reserved: !!document.querySelector('#proj-resident [data-e2e="reserved"]') }));
check('项目页「常驻进程」列出还在占名额的，带任务链接，不再是预留格子', resident.cards === 3 && resident.links === 3 && !resident.reserved, JSON.stringify(resident));
await goShown('#/settings?tier=advanced');
const awake = await page.evaluate(async () => {
  const box = document.querySelector('input[name="keep-awake"]');
  const seen = [];
  window.paldock.setKeepAwake = async (on) => void seen.push(on);
  box.click();
  await new Promise((r) => setTimeout(r, 200));
  return { checked: !box.checked ? 'was-on' : 'was-off', seen };
});
check('设置里「长任务运行时不让电脑自动睡眠」默认开，点了关掉', awake.checked === 'was-on' && awake.seen[0] === false, JSON.stringify(awake));
// 各项占多少（P6-04）：不点不算；点了从大到小列，没有的不写；页面重画后还在
const diskBefore = await page.$eval('[data-e2e="disk-use"]', (e) => e.innerText.replace(/\s+/g, ' '));
await page.click('[data-e2e="disk-use"] button');
await page.waitForFunction(() => document.querySelector('[data-e2e="disk-use"]').innerText.includes('一共'));
await goShown('#/settings?tier=advanced&r=disk');
const diskAfter = await page.$eval('[data-e2e="disk-use"]', (e) => e.innerText.replace(/\s+/g, ' '));
check(
  '诊断里点「算一下」：各项占多少从大到小、空着多少、没算进去几处；重画后还在',
  !diskBefore.includes('一共') && diskBefore.endsWith('算一下') && diskAfter.includes('一共 3.8 GB：备份 2.4 GB、工作目录 890 MB、数据库 523 MB、任务的产出 41.5 MB、其余 1.5 MB、日志 812 KB、个人空间 2 KB；这个盘还空着 118.4 GB；有 2 处没权限看，没算进去') && !diskAfter.includes('项目记忆') && diskAfter.endsWith('再算一次'),
  JSON.stringify({ diskBefore, diskAfter }),
);
// 清理旧文件（P6-04）：按类勾，换下来的数据默认不勾；再问一次写清各几份多大、找不回来；不确认不清；清完重算「占多少」
await page.click('[data-e2e="old-files-list"]');
await page.waitForSelector('[data-e2e="old-files-clear"]');
const tidySeen = await page.evaluate(() => ({
  ticks: [...document.querySelectorAll('[data-e2e="old-files-kind"]')].map((e) => [e.dataset.kind, e.querySelector('input').checked]),
  button: document.querySelector('[data-e2e="old-files-clear"]').textContent,
  wide: [...document.querySelectorAll('[data-e2e="old-files"], [data-e2e="old-files"] *')].some((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline'),
}));
await goShown('#/settings?tier=advanced&r=old');
const tidyCleared = await page.evaluate(async () => {
  const calls = [];
  const request = window.paldock.request;
  window.paldock.request = (name, args) => (calls.push([name, args]), request(name, args));
  const ask = window.confirm;
  const asked = [];
  const click = async (yes) => {
    window.confirm = (text) => (asked.push(text), yes);
    document.querySelector('[data-e2e="old-files-clear"]').click();
    await new Promise((r) => setTimeout(r, 300));
    return calls.map(([name]) => name);
  };
  const refused = [...(await click(false))];
  const agreed = [...(await click(true))];
  window.confirm = ask;
  window.paldock.request = request;
  const said = document.querySelector('[data-e2e="old-files"] [role="status"]').textContent;
  [...document.querySelectorAll('[data-e2e="old-files"] .diag-actions button')].at(-1).click();
  return { asked: asked[1], refused, agreed, ids: calls.find(([n]) => n === 'oldFiles.remove')?.[1].files.map((f) => f.id), said, closed: !!document.querySelector('[data-e2e="old-files-list"]') };
});
check(
  '诊断里「看看能清什么」：按类勾、换下来的数据默认不勾；再问一次写清各几份多大；点「取消」不清；清完说空出多少、哪份没清，重算「占多少」',
  JSON.stringify(tidySeen.ticks) === '[["upgrade_backup",true],["process_log",true],["replaced_data",false]]' && tidySeen.button === '清掉勾上的 3 份（1.2 GB）…' && !tidySeen.wide && tidyCleared.refused.length === 0 && tidyCleared.asked === '要清掉这些：\n\n· 升级前的自动备份：2 份，1.0 GB\n· 结束了的进程的日志：1 份，210 MB\n\n删了找不回来。' && JSON.stringify(tidyCleared.ids) === '["upgrade_backup/a","upgrade_backup/b","process_log/p1"]' && tidyCleared.agreed.includes('service.diskUse') && tidyCleared.agreed.includes('oldFiles.list') && tidyCleared.said === '清了 2 份，空出 740 MB。有 1 份没清：数据库第 61 版，升级前（没删成，可能被别的程序占着）。没有看的（是连到别处的链接）：D:\\PalDockData\\logs\\hosted。' && tidyCleared.closed,
  JSON.stringify({ tidySeen, tidyCleared }),
);
// 导出诊断（P6-06）：点了才收集；日志默认不勾；全文点开看；重画后勾过的还在；存的只交名字
await page.click('[data-e2e="diag-collect"]');
await page.waitForSelector('[data-e2e="diag-save"]');
const diagOf = () =>
  page.evaluate(() => ({
    ticks: [...document.querySelectorAll('[data-e2e="diag-entry"]')].map((e) => [e.dataset.name, e.querySelector('input').checked]),
    save: document.querySelector('[data-e2e="diag-save"]')?.textContent,
    drawn: [...document.querySelectorAll('.diag-text')].filter((e) => e.textContent).length,
    wide: [...document.querySelectorAll('[data-e2e="diag-export"], [data-e2e="diag-export"] *')].some((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline'),
  }));
const diagFirst = await diagOf();
await page.click('[data-name="starts.json"] input');
await page.click('[data-name="logs/service-2026-12-24.log"] input');
await page.click('[data-name="logs/service-2026-12-24.log"] summary');
await page.waitForFunction(() => document.querySelector('[data-name="logs/service-2026-12-24.log"] .diag-text').textContent);
await goShown('#/settings?tier=advanced&r=diag');
const diagAgain = await diagOf();
const diagLog = await page.evaluate(() => ({ text: document.querySelector('[data-name="logs/service-2026-12-24.log"] .diag-text').textContent, xss: window.__xss ?? 0 }));
await page.click('[data-e2e="diag-save"]');
await page.waitForFunction(() => document.querySelector('[data-e2e="diag-export"]').innerText.includes('已存到'));
const diagSaved = await page.evaluate(() => window.__savedDiag);
await page.evaluate(() => [...document.querySelectorAll('.diag-actions button')].at(-1).click());
const diagClosed = await page.evaluate(() => !!document.querySelector('[data-e2e="diag-collect"]') && !document.querySelector('[data-e2e="diag-entry"]'));
check(
  '诊断里点「导出诊断」：每份能看全文、日志默认不勾；重画后勾过的还在；存的是勾上的几份；收起回到按钮',
  JSON.stringify(diagFirst.ticks.map(([, on]) => on)) === '[true,true,true,false]' && diagFirst.save === '保存勾上的 3 份…' && diagFirst.drawn === 0 && !diagFirst.wide && !diagAgain.wide && JSON.stringify(diagAgain.ticks.map(([, on]) => on)) === '[true,false,true,true]' && diagLog.text.includes('<img src=x') && diagLog.xss === 0 && JSON.stringify(diagSaved) === '[["program.json","runs.json","logs/service-2026-12-24.log"]]' && diagClosed,
  JSON.stringify({ diagFirst, diagAgain, diagSaved, diagClosed }),
);

// 046 之前建的任务：原话后面说明开工后的话没记到任务上，给去对话的链接
const oldNote = await page.evaluate(async () => {
  const f = window.paldock.__f['task.get:task-au00'];
  const saved = f.talk.since;
  f.talk.since = new Date(Date.parse(f.task.createdAt) + 60_000).toISOString();
  location.hash = '#/task/task-au00?r=old';
  await new Promise((r) => setTimeout(r, 600));
  const lines = [...document.querySelectorAll('.tg-stream > *')];
  const at = lines.findIndex((e) => e.textContent.includes('没有记到任务上'));
  const note = lines[at];
  f.talk.since = saved;
  return { at, afterOrigin: at === 3, link: !!note?.querySelector('a[href*="session=s1"]') };
});
check('老任务说明开工后的话没记到任务上，排在原话之后，带去对话的链接', oldNote.afterOrigin && oldNote.link, JSON.stringify(oldNote));

// ---- 任务群右栏（AU-02 c 段，v2.1 稿）：成员、计划摘要、运行记录（关键节点）----
await goShown('#/task/task-au00?r=side');
await page.waitForSelector('.tg-side .tl');
await page.waitForTimeout(300);
const side = await page.evaluate(() => {
  const s = document.querySelector('.tg-side');
  const runs = s.querySelector('.r-runs');
  const rows = [...s.querySelectorAll('.tl')];
  return {
    members: [...s.querySelectorAll('.r-member b')].map((b) => b.textContent),
    plan: s.querySelector('.r-plan .r-head b')?.textContent,
    steps: [...s.querySelectorAll('.r-step')].map((r) => r.querySelector('[data-e2e="node-status"]').textContent),
    nodes: rows.length,
    latest: rows.at(-1)?.classList.contains('latest'),
    atLatest: Math.abs(runs.scrollHeight - runs.scrollTop - runs.clientHeight) < 4,
    overflow: s.scrollWidth - s.clientWidth,
  };
});
check('右栏：成员 4 个、计划第几版几步和每步状态短词', side.members.length === 4 && side.plan === '计划第 1 版 · 4 步 · 已确认' && side.steps.join('/') === '未达成，等你决定/卡住，等你处理/未达成，已由你关闭/阻塞', JSON.stringify(side));
check('运行记录：关键节点从早到晚，最新一条突出，打开时停在最新；右栏不横向滚动', side.nodes === 11 && side.latest && side.atLatest && side.overflow <= 0, JSON.stringify(side));

// 点最新那条（申请审批）：就地展开，中间跳到那张审批卡并闪一下
const jumped = await page.evaluate(async () => {
  document.querySelector('.tg-side .tl.latest .tl-row').click();
  for (let i = 0; i < 40 && !document.querySelector('.tg-side .tl.open'); i++) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 200));
  const card = document.getElementById('approval-appr_keep').closest('[data-at]');
  const box = card.getBoundingClientRect();
  const stream = document.querySelector('.tg-stream').getBoundingClientRect();
  return { open: !!document.querySelector('.tg-side .tl.open .tl-detail'), command: document.querySelector('.tg-side .tl.open')?.textContent.includes('Start-Process -FilePath'), flash: card.classList.contains('flash'), visible: box.bottom > stream.top && box.top < stream.bottom };
});
check('点一条关键节点：就地展开要紧几项，中间跳到当时那一句并闪一下', jumped.open && jumped.command && jumped.flash && jumped.visible, JSON.stringify(jumped));

// 点成员：资料面板盖住右栏；点计划：宽面板盖住中间，状态和原因占整行（不塞窄栏）
await page.click('.tg-side [data-member="m-dev"]');
await page.waitForSelector('.tg-side .profile .p-kv');
const prof = await page.evaluate(() => {
  const p = document.querySelector('.tg-side .profile');
  const side = document.querySelector('.tg-side').getBoundingClientRect();
  const box = p.getBoundingClientRect();
  return { covers: Math.abs(box.left - side.left) < 2 && Math.abs(box.width - side.width) < 2, text: p.innerText };
});
check('点成员：资料面板盖住右栏，写执行器、在哪干活、按哪版要求、交给谁', prof.covers && ['Codex · gpt-5.2-codex', 'D:\\PalDock', '验收依据 v1', '审阅助手'].every((t) => prof.text.includes(t)), JSON.stringify(prof).slice(0, 300));
await page.click('.tg-side [data-action="close-profile"]');
await page.click('.tg-side [data-action="open-plan"]');
await page.waitForSelector('.tg-panel .plan-nodes');
const panel = await page.evaluate(() => {
  const p = document.querySelector('.tg-panel').getBoundingClientRect();
  const main = document.querySelector('.tg-main').getBoundingClientRect();
  const status = document.querySelector('.tg-panel [data-e2e="plan-node"] td:nth-child(4)').getBoundingClientRect();
  return { covers: p.left <= main.left && p.right >= main.right - 2, statusWidth: Math.round(status.width), rowWidth: Math.round(document.querySelector('.tg-panel [data-e2e="plan-node"]').getBoundingClientRect().width), profileGone: !document.querySelector('.tg-side .profile'), deps: [...document.querySelectorAll('.tg-panel [data-e2e="plan-node"] td:nth-child(3)')].map((td) => td.textContent) };
});
await page.click('.tg-panel [data-action="close-panel"]');
const closed = await page.waitForSelector('.tg-panel', { state: 'detached', timeout: 3000 }).then(() => true, () => false);
check('点计划：宽面板盖住中间栏，每一步的状态和原因占整行，等哪一步写「要等第 N 步」、没有就不写；关掉回到任务群', panel.covers && panel.statusWidth > panel.rowWidth * 0.8 && panel.profileGone && closed && panel.deps.join('/') === '///要等第 3 步', JSON.stringify(panel));

// 带审批定位的链接（桌宠、待我处理）：只定位到审批卡，不打开执行记录盖住它；执行记录开着时点计划，换成计划面板
await goShown('#/task/task-au00?run=r-au00-4&approval=appr_keep');
await page.waitForSelector('#approval-appr_keep');
await page.waitForTimeout(300);
const located = await page.evaluate(() => !document.querySelector('.tg-panel'));
await goShown('#/task/task-au00?run=r-au00-4');
await page.waitForSelector('.tg-panel [data-e2e="run"]');
await page.click('.tg-side [data-action="open-plan"]');
const swapped = await page.waitForSelector('.tg-panel .plan-nodes', { timeout: 3000 }).then(() => true, () => false);
check('审批链接不被执行记录盖住；执行记录开着时点计划换成计划面板', located && swapped, JSON.stringify({ located, swapped }));
await page.click('.tg-panel [data-action="close-panel"]');

// 单个任务：右栏「执行记录 N 次」打开宽面板，里面是各次执行的完整记录
await goShown('#/task/task3');
await page.waitForSelector('.tg-side');
const single = await page.evaluate(() => ({ link: !!document.querySelector('.tg-side [data-action="open-runs"]'), plan: !!document.querySelector('.tg-side .r-plan') }));
if (single.link) await page.click('.tg-side [data-action="open-runs"]');
const runsPanel = single.link && (await page.waitForSelector('.tg-panel [data-e2e="run"]', { timeout: 3000 }).then(() => true, () => false));
check('单个任务：没有计划摘要；「执行记录」打开宽面板看各次执行', !single.plan && single.link && runsPanel, JSON.stringify({ ...single, runsPanel }));

// 较早的一次折起（分页，2026-12-04）：面板里只有概要；点开载入后换成完整的一块；从关键节点点过来的直接载入
const foldedBefore = await page.evaluate(() => ({ folded: !!document.querySelector('.tg-panel #run-r-single-0[data-folded]'), hint: !!document.querySelector('.tg-panel #run-r-single-0 [data-e2e="run-folded"]') }));
if (foldedBefore.folded) await page.click('.tg-panel #run-r-single-0 > summary');
const loaded = await page.waitForSelector('.tg-panel #run-r-single-0:not([data-folded]) [data-e2e="run-output"]', { timeout: 3000 }).then(() => true, () => false);
await goShown('#/task/task3?run=r-single-0');
// 以前的执行没有记版本和原因代码：写「没记下」；新的写出来（P6-14）
const runFacts = await page.evaluate(() => {
  const of = (id) => Object.fromEntries([...document.querySelectorAll(`.tg-panel #${id} > dl.facts dt`)].map((dt) => [dt.textContent, dt.nextElementSibling.textContent]));
  return { old: of('run-r-single-0'), now: of('run-r-single-1') };
});
check('一次执行的要点：为什么开、版本、实际模型、原因代码；以前没记的写「没记下」', runFacts.old['版本'] === '没记下' && runFacts.old['原因代码'] === '没记下' && !('为什么开这一轮' in runFacts.old) && runFacts.now['为什么开这一轮'] === '协调助手按计划派的，开工' && runFacts.now['版本'] === 'Codex 0.90.0 · PalDock 0.5.0' && runFacts.now['实际模型'] === '执行器没报' && !('原因代码' in runFacts.now), JSON.stringify(runFacts));
const direct = await page.waitForSelector('.tg-panel #run-r-single-0[open]:not([data-folded]) [data-e2e="run-output"]', { timeout: 3000 }).then(() => true, () => false);
check('较早的一次折起：只有概要，点开载入完整记录；从关键节点点过来的直接载入', foldedBefore.folded && foldedBefore.hint && loaded && direct, JSON.stringify({ ...foldedBefore, loaded, direct }));

// ---- 对话页（AU-17，对话 v2 稿）----
await page.evaluate(() => ['chat.listCollapsed', 'chat.sideCollapsed'].forEach((k) => localStorage.removeItem(k)));
await go('#/chat?session=s1&r=au17');
await page.waitForSelector('.chat-side .task-link');
const cv = await page.evaluate(() => {
  const list = document.querySelector('.chat-sessions');
  const stream = document.querySelector('.messages');
  return {
    rows: [...list.querySelectorAll('.session-row .name')].map((n) => n.textContent),
    groups: [...list.querySelectorAll('[data-e2e="chat-group"]')].map((g) => `${g.querySelector('.group-name').textContent}:${g.querySelector('.group-toggle').getAttribute('aria-expanded')}`),
    select: !!list.querySelector('select'),
    telegram: [...list.querySelectorAll('.from-tag')].map((t) => t.textContent),
    waitDot: !!list.querySelector('[aria-current] .wait-dot'),
    tasks: [...document.querySelectorAll('.chat-side .task-link')].map((a) => a.getAttribute('href')),
    head: document.querySelector('.chat-head .tags')?.textContent,
    collapsedPlans: [...stream.querySelectorAll('.sys-line a')].filter((a) => a.textContent === '在任务群里看').length,
    pendingPlan: !!stream.querySelector('.message-plan .plan-nodes'),
    approvalCard: !!stream.querySelector('#approval-appr_snake2'),
    bubbles: stream.querySelectorAll('.msg').length,
    overflow: stream.scrollWidth - stream.clientWidth,
  };
});
check('对话左栏按项目分组（两个项目和个人空间，顺序同项目页），默认全部展开，别的项目的对话也列着；没有下拉；来自 Telegram、等你的点', cv.rows.includes('文章排版') && cv.groups.join() === 'PalDock:true,博客:true,个人空间:true' && !cv.select && cv.telegram.join() === 'Telegram,飞书' && cv.waitDot, JSON.stringify(cv));
const agents = await page.evaluate(() => ({
  head: document.querySelector('[data-e2e="chat-agent"]')?.textContent,
  plan: [...document.querySelectorAll('.messages .plan-nodes .mid .hint')].map((x) => x.textContent).filter((t) => t.startsWith('派工用')),
}));
check('看得见谁在用什么：对话顶上写协调助手的执行器和模型，计划卡每一步写执行器和模型，跟随默认写「默认模型」', agents.head === '协调助手：Claude Code · 默认模型' && agents.plan.includes('派工用 Claude Code · demo-large') && agents.plan.includes('派工用 Codex · 默认模型') && agents.plan.every((t) => !/developer|tester|reviewer|coordinator/.test(t)), JSON.stringify(agents));
const md = await page.evaluate(() => {
  const bubble = [...document.querySelectorAll('.messages .bubble')].find((b) => b.textContent.includes('调研结论'));
  return {
    heading: bubble?.querySelector('.md-h')?.textContent,
    table: [...(bubble?.querySelectorAll('.md-table tr') ?? [])].map((tr) => [...tr.children].map((c) => c.textContent).join('/')),
    scroll: !!bubble?.querySelector('.table-scroll > .md-table'),
    list: bubble?.querySelectorAll('.md-list li').length,
    quote: bubble?.querySelector('.md-quote')?.textContent,
    bold: bubble?.querySelector('.md-p strong')?.textContent,
    code: !!bubble?.querySelector('.code-block.collapsed .code-copy'),
    raw: /###|\*\*|```|\| ---/.test(bubble?.textContent ?? ''),
    html: bubble?.querySelectorAll('script, iframe, img').length,
    literal: (bubble?.textContent ?? '').includes('<img src=x onerror=alert(1)>'),
  };
});
check('对话消息按 markdown 显示：标题、表格（横向滚动）、列表、引用、粗体、代码块（收起、能复制），不留记号原文；HTML 按原文显示、不执行', md.heading === '调研结论' && md.table.join() === '页面/组件/行数,对话页/MessageList/412,任务页/TaskTable/1280,设置页/新组件/96' && md.scroll && md.list === 2 && md.quote === '设置页不用动。' && md.bold === '两个' && md.code && !md.raw && md.html === 0 && md.literal, JSON.stringify(md));
const replyAgent = await page.evaluate(() => [...document.querySelectorAll('.messages .msg')].find((m) => m.textContent.includes('我拆成两步'))?.querySelector('.msg-time')?.title ?? '');
check('每条回复的时间上悬停写那次用的执行器和模型（中途换过执行器时和顶上不一样）', replyAgent.endsWith('用 Codex · 默认模型'), replyAgent);
await page.setViewportSize({ width: 900, height: 800 });
await page.waitForTimeout(200);
const head900 = await page.evaluate(() => {
  const tags = document.querySelector('.chat-head .tags');
  const hint = tags.querySelector('.hint');
  return { tags: Math.round(tags.getBoundingClientRect().height), cut: hint ? hint.scrollWidth > hint.clientWidth : null, overflow: tags.scrollWidth - tags.clientWidth };
});
await page.setViewportSize({ width: 1280, height: 800 });
check('900 宽时对话顶上的标记只占一行，放不下先省略「几个任务 · 开始于 …」', head900.tags <= 30 && head900.overflow <= 1, JSON.stringify(head900));
await goShown('#/task/task1');
await page.waitForSelector('.messages .fold, .tg-stream .fold', { state: 'attached' });
const handoff = await page.evaluate(() => {
  const msg = [...document.querySelectorAll('.msg')].find((m) => m.textContent.includes('需要你在测试库跑一条查询'));
  const fold = msg?.querySelector('details.fold');
  if (fold) fold.open = true;
  const block = fold?.querySelector('.code-block');
  return {
    found: !!msg,
    bold: fold?.querySelector('strong')?.textContent,
    toggle: block?.querySelector('.code-toggle')?.textContent,
    copy: !!block?.querySelector('.code-copy'),
    full: (block?.querySelector('pre')?.textContent ?? '').trim().split(String.fromCharCode(10)).length,
    cut: /还有 \d+ 行/.test(fold?.textContent ?? ''),
  };
});
check('交付记录展开后按 markdown 显示：代码块是全文（31 行），收起、能展开、能复制，不再截成前 20 行', handoff.found && handoff.bold === '需要你在测试库跑一条查询' && handoff.toggle === '展开（共 31 行）' && handoff.copy && handoff.full === 31 && !handoff.cut, JSON.stringify(handoff));
await goShown('#/chat?session=s1&r=au17');
await page.waitForSelector('.chat-side .task-link');
check('对话右栏：这个对话提出的任务，点了进任务群；顶上写几个任务、开始时间、从哪发起', cv.tasks.join() === '#/task/task-au00,#/task/task1,#/task/task3' && /3 个任务 · 开始于 .* · 在桌面发起/.test(cv.head), JSON.stringify(cv));
check('对话发言流：气泡、确认过的计划收成一行带「在任务群里看」、等你确认的计划整张卡、审批卡在流里；不横向滚动', cv.bubbles > 3 && cv.collapsedPlans >= 4 && cv.pendingPlan && cv.approvalCard && cv.overflow <= 0, JSON.stringify(cv));

// 「需要你做」卡片（E1）：标题、步骤、内容是可复制的代码块（超过 8 行收起）、做完发回什么；等你的有两个按钮，点「我发回来了」出输入框；处理过的写结果
const action = await page.evaluate(() => {
  const open = document.querySelector('[data-e2e="user-action"][data-status="open"]');
  const done = document.querySelector('[data-e2e="user-action"][data-status="answered"]');
  open?.querySelector('[data-e2e="action-answer"]')?.click();
  return {
    title: open?.querySelector('.s-card-head b')?.textContent,
    steps: open?.querySelectorAll('.action-steps li').length,
    copy: !!open?.querySelector('.code-copy'),
    folded: open?.querySelector('.code-toggle')?.textContent ?? null,
    sendBack: open?.textContent?.includes('做完发回：把结果表粘贴回来'),
    buttons: [...(open?.querySelectorAll(':scope > .actions button') ?? [])].map((b) => b.textContent),
    textarea: !!open?.querySelector('[data-e2e="action-text"]'),
    done: done?.textContent?.includes('你发回来了：16.2'),
    doneButtons: done?.querySelectorAll('button[data-e2e="action-answer"]').length,
  };
});
check('「需要你做」卡片：标题、步骤、可复制的代码块（长的收起）、做完发回什么；「我发回来了」「不做了」，点了出输入框；处理过的写「你发回来了：…」不再有按钮', action.title === '需要你做：在测试库跑一段查询，把结果发回来' && action.steps === 3 && action.copy && action.folded === '展开（共 9 行）' && action.sendBack && action.buttons.join() === '我发回来了,不做了' && action.textarea && action.done && action.doneButtons === 0, JSON.stringify(action));

// 链接（3.6）：https 链接点了经主进程打开（预览里记下来），http 的只显示文字；「已存：…」和另存的长内容后面有「在文件夹中显示」
const links = await page.evaluate(async () => {
  window.__opened = [];
  const main = document.querySelector('.chat-main');
  const web = [...main.querySelectorAll('[data-e2e="web-link"]')];
  web[0]?.click();
  const reveals = [...main.querySelectorAll('[data-e2e="reveal"]')];
  reveals.forEach((b) => b.click());
  await new Promise((r) => setTimeout(r, 50));
  return {
    web: web.map((a) => a.textContent),
    plain: [...main.querySelectorAll('span.md-link')].map((a) => a.textContent),
    reveals: reveals.map((b) => b.closest('[data-e2e="user-action"]') ? 'action' : 'saved'),
    opened: window.__opened,
  };
});
check('链接：https 的点了交给主进程打开，http 的只显示；「已存」那句和另存的长内容各有「在文件夹中显示」，点了把路径交给主进程', links.web.length === 1 && links.web[0].includes('https://example.com/design/admin-ux') && links.plain.length === 1 && links.reveals.sort().join() === 'action,saved' && links.opened.some(([k, v]) => k === 'url' && v === 'https://example.com/design/admin-ux') && links.opened.some(([k, v]) => k === 'reveal' && v.endsWith('调研结论.md')) && links.opened.some(([k, v]) => k === 'reveal' && v.endsWith('对账查询.sql')), JSON.stringify(links));

// 交给你决定的一步（3.7）：对话里和任务群同一张卡片，标题写要你决定什么、带任务名和原因，不再是带 Q 编号的系统消息
const chatDecide = await page.evaluate(() =>
  [...document.querySelectorAll('.chat-main [data-e2e="decide-card"]')].map((c) => ({
    head: c.querySelector('.s-card-head span')?.textContent,
    task: c.querySelector('.s-card-head .hint')?.textContent,
    why: !!c.querySelector('.why'),
    buttons: c.querySelectorAll('.actions button').length,
  })),
);
check('对话里交给你决定的两步各一张卡片：「没有达成，要你决定」「卡住了，要你处理」，写任务名和原因、带按钮；没有 Q 编号', chatDecide.length === 2 && chatDecide.map((d) => d.head).join() === '这一步没有达成，要你决定,这一步卡住了，要你处理' && chatDecide.every((d) => d.task === '让 tree.cjs 一直运行' && d.why && d.buttons > 0), JSON.stringify(chatDecide));

// 收起左栏和右栏：中间变宽；记在本机，重开还在；收起的左栏等你的排最前
await page.click('[data-e2e="chat-collapse"]');
await page.click('[data-e2e="chat-side-collapse"]');
const folded = await page.evaluate(() => ({
  cols: getComputedStyle(document.querySelector('.chat')).gridTemplateColumns,
  first: document.querySelector('.chat-sessions .mini-task')?.classList.contains('waiting'),
  count: document.querySelector('.chat-sessions .mini-count')?.textContent,
}));
await goShown('#/chat?session=s1&r=au17b');
await page.waitForSelector('[data-e2e="chat-expand"]');
const kept = await page.evaluate(() => !!document.querySelector('[data-e2e="chat-side-expand"]'));
check('对话列表和右栏都能收起，中间变宽；收起的列表等你的在前；重开还收着', /^56px .* 56px$/.test(folded.cols) && folded.first && folded.count === '6' && kept, JSON.stringify({ ...folded, kept }));
await page.click('[data-e2e="chat-expand"]');
await page.click('[data-e2e="chat-side-expand"]');

// 1100 宽：没设过时右栏默认收起，中间不窄于 600
await page.evaluate(() => ['chat.listCollapsed', 'chat.sideCollapsed'].forEach((k) => localStorage.removeItem(k)));
await page.setViewportSize({ width: 1100, height: 800 });
await page.reload();
await page.waitForSelector('.chat-main');
const narrowChat = await page.evaluate(() => ({ side: !!document.querySelector('[data-e2e="chat-side-expand"]'), mid: Math.round(document.querySelector('.chat-main').getBoundingClientRect().width), overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }));
check('对话页 1100 宽：右栏默认收起，中间够宽，整页不横向滚动', narrowChat.side && narrowChat.mid >= 600 && narrowChat.overflow <= 0, JSON.stringify(narrowChat));
await page.evaluate(() => localStorage.removeItem('chat.sideCollapsed'));
await page.setViewportSize({ width: 1440, height: 900 });
await page.reload();
await page.waitForSelector('.chat-main');

// 项目里还没有对话（只有自动建的空对话）：中间说跟协调助手说要做什么，右栏说任务会列在这里
await page.evaluate(() => {
  const f = window.paldock.__f;
  f.__chat = f['chat.get'];
  f['chat.get'] = { ...f.__chat, messages: [], plans: [], gitOps: [], cleanups: [], questions: [], tasks: [] };
});
await go('#/chat?session=s1&r=empty');
await page.waitForSelector('.chat-empty');
const emptyChat = await page.evaluate(() => ({ mid: document.querySelector('.chat-empty').textContent, side: document.querySelector('.chat-side .empty')?.textContent }));
check('项目里还没有对话：中间和右栏都写接下来会怎样', emptyChat.mid.includes('跟协调助手说要做什么') && (emptyChat.side ?? '').includes('会列在这里'), JSON.stringify(emptyChat));
await page.evaluate(() => {
  const f = window.paldock.__f;
  f['chat.get'] = f.__chat;
});

// 撤回助手的改动（AU-10）：卡片写基线和不撤的原因；改动块、删除新建的文件、恢复被删掉的文件分三组；长路径不撑宽
await page.evaluate(() => {
  const f = window.paldock.__f;
  const c = structuredClone(f.__chat);
  const long = 'apps/desktop/renderer/src/views/一个很长很长的目录名/再来一层也很长的目录名/客户月度下单报告 生成脚本.ts';
  const hunk = (id, path, patch, change) => ({ id, path, patch, evidenced: true, note: '助手写的（和它的写入记录逐行核对上了）', stagedByUser: false, ...(change ? { change } : {}) });
  c.gitOps = [
    {
      id: 'gop-revert', workspaceId: 'w1', sessionId: 's1', runId: null, kind: 'revert', status: 'proposed', result: null, version: 0,
      createdAt: '2026-12-04T15:00:00.000Z', decidedAt: null, confirmedAt: null,
      request: {
        kind: 'revert', head: 'a1b2c3d4e5f6a7b8c9d0', scope: { kind: 'session', label: '这个对话发起的任务', taskIds: [] },
        hunks: [
          hunk('0:0', long, `diff --git a/${long} b/${long}\n@@ -80,3 +80,3 @@\n line 79\n-line 80\n+line 80（助手改的）\n line 81\n`),
          hunk('1:0', 'reports/新建的汇总.md', 'diff --git a/reports/新建的汇总.md b/reports/新建的汇总.md\nnew file mode 100644\n@@ -0,0 +1,2 @@\n+# 汇总\n+第二行\n', 'created'),
          hunk('2:0', 'docs/旧说明.md', 'diff --git a/docs/旧说明.md b/docs/旧说明.md\ndeleted file mode 100644\n@@ -1,1 +0,0 @@\n-旧的\n', 'deleted'),
        ],
        kept: { staged: 2, committed: 1, unattributed: 3 },
      },
    },
  ];
  f['chat.get'] = c;
});
await go('#/chat?session=s1&r=revert');
await page.waitForSelector('[aria-label="撤回助手的改动卡片"]');
const revertCard = await page.evaluate(() => {
  const card = document.querySelector('[aria-label="撤回助手的改动卡片"]');
  const text = card.textContent;
  return {
    groups: [...card.querySelectorAll('.git-group')].map((g) => [g.querySelector('strong')?.textContent ?? '', g.querySelectorAll('details').length]),
    baseline: text.includes('基线：工作区相对暂存区') && text.includes('7 天内可以恢复'),
    kept: text.includes('不撤：2 块已暂存，1 个文件已提交，3 块混了不是这一轮的改动（你在别的时候改的或别的任务的）或没法逐行核对（含二进制）。'),
    checked: [...card.querySelectorAll('input[type=checkbox]')].every((b) => b.checked),
    overflow: Math.round(card.scrollWidth - card.clientWidth),
    page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
});
check('撤回卡片：写基线和不撤的原因，改动块 / 删除新建的文件 / 恢复被删掉的文件分三组、默认全勾；长路径不撑宽', revertCard.baseline && revertCard.kept && revertCard.checked && JSON.stringify(revertCard.groups) === JSON.stringify([['', 1], ['删除这个新建的文件', 1], ['恢复这个被删掉的文件', 1]]) && revertCard.overflow <= 1 && revertCard.page <= 0, JSON.stringify(revertCard));
// 撤回卡片有「来源不确定」组（命令写的、你同时改的）：单列、默认不勾；勾了它或会删新文件时，确认前多一步写明「其中 N 块可能有你自己改的」「会删掉的新文件」
await page.evaluate(() => {
  const f = window.paldock.__f;
  const c = structuredClone(f.__chat);
  const unsure = (id, path, patch, change) => ({ id, path, patch, evidenced: false, uncertain: true, note: '这次任务期间发生、但核对不上助手的写入（你同时改的、命令写的或证据对不上），默认不勾', stagedByUser: false, ...(change ? { change } : {}) });
  c.gitOps = [
    {
      id: 'gop-revert2', workspaceId: 'w1', sessionId: 's1', runId: null, kind: 'revert', status: 'proposed', result: null, version: 0,
      createdAt: '2026-12-09T06:00:00.000Z', decidedAt: null, confirmedAt: null,
      request: {
        kind: 'revert', head: 'a1b2c3d4e5f6a7b8c9d0', scope: { kind: 'session', label: '这个对话发起的任务', taskIds: [] },
        hunks: [
          { id: '0:0', path: 'a.txt', patch: 'diff --git a/a.txt b/a.txt\n@@ -1 +1 @@\n-原来的\n+助手改的\n', evidenced: true, note: '助手写的（和它的写入记录逐行核对上了）', stagedByUser: false },
          unsure('1:0', 'b.txt', 'diff --git a/b.txt b/b.txt\n@@ -1 +1 @@\n-原来的\n+命令改的\n'),
          unsure('2:0', 'reports/命令生成的.md', 'diff --git a/reports/命令生成的.md b/reports/命令生成的.md\nnew file mode 100644\n@@ -0,0 +1 @@\n+生成的\n', 'created'),
        ],
        kept: { staged: 0, committed: 0, unattributed: 0, untrackedDeleted: 1 },
      },
    },
  ];
  f['chat.get'] = c;
  window.__calls = [];
  const bridge = window.paldock;
  if (!bridge.__original) bridge.__original = bridge.request;
  bridge.request = (name, args) => (window.__calls.push([name, args]), bridge.__original(name, args));
});
await go('#/chat?session=s1&r=revert2');
await page.waitForSelector('[aria-label="撤回助手的改动卡片"] input[type=checkbox]');
const unsureCard = await page.evaluate(() => {
  const card = document.querySelector('[aria-label="撤回助手的改动卡片"]');
  const groups = [...card.querySelectorAll('.git-group')];
  return {
    groups: groups.map((g) => [g.querySelector('strong')?.textContent ?? '', g.querySelectorAll('details').length]),
    checked: groups.map((g) => [...g.querySelectorAll('input[type=checkbox]')].map((b) => b.checked)),
    kept: card.textContent.includes('不撤：1 个运行前没进 git 的文件被删了，PalDock 恢复不了。'),
    internal: /assistant|during|uncertain/.test(card.textContent),
  };
});
check(
  '撤回卡片：「来源不确定」组单列、默认不勾，助手写的默认勾；运行前没进 git 的文件被删记个数；不出现内部叫法',
  JSON.stringify(unsureCard.groups) === JSON.stringify([['助手写的', 1], ['这一轮期间变的，来源不确定（命令写的、你同时改的都在这里；默认不勾，勾了才撤）', 2]]) &&
    JSON.stringify(unsureCard.checked) === JSON.stringify([[true], [false, false]]) && unsureCard.kept && !unsureCard.internal,
  JSON.stringify(unsureCard),
);
// 先只勾一块来源不确定的（b.txt），点撤回出确认面板；再多勾新建的那个文件：面板收起，重新点撤回时数字是新的
const unsureBoxes = '[aria-label="撤回助手的改动卡片"] .git-group:nth-of-type(2) input[type=checkbox]';
const panelNow = () =>
  page.evaluate(() => {
    const panel = document.querySelector('[data-e2e="revert-confirm"]');
    return {
      shown: !!panel && !panel.hidden,
      unsure: panel?.querySelector('[data-e2e="revert-confirm-unsure"]')?.textContent ?? '',
      created: panel?.querySelector('[data-e2e="revert-confirm-created"]')?.textContent ?? '',
      decided: window.__calls.filter(([n]) => n === 'gitop.decide').length,
    };
  });
await page.locator(unsureBoxes).nth(0).check();
await page.click('[aria-label="撤回助手的改动卡片"] .actions button.primary');
const firstStep = await panelNow();
await page.locator(unsureBoxes).nth(1).check();
const afterChange = await panelNow();
check(
  '撤回卡片：确认面板出来以后又改了勾选，面板收起（不按旧数字确认）',
  firstStep.shown && firstStep.unsure.startsWith('其中 1 块来源不确定') && firstStep.created === '' && !afterChange.shown && afterChange.decided === 0,
  JSON.stringify({ firstStep, afterChange }),
);
await page.click('[aria-label="撤回助手的改动卡片"] .actions button.primary');
const confirmStep = await panelNow();
await page.click('[data-e2e="revert-confirm-yes"]');
await page.waitForTimeout(200);
const decidedWith = await page.evaluate(() => window.__calls.find(([n]) => n === 'gitop.decide')?.[1]?.hunkIds ?? null);
check(
  '撤回卡片：勾了来源不确定的块再点撤回，先写「其中 2 块来源不确定，可能有你自己改的」和会删掉的新文件，再点确认才发出去，带上勾的三块',
  confirmStep.shown && confirmStep.decided === 0 && confirmStep.unsure.startsWith('其中 2 块来源不确定，可能有你自己改的') && confirmStep.created === '会删掉的新文件 1 个：reports/命令生成的.md' &&
    JSON.stringify(decidedWith) === JSON.stringify(['0:0', '1:0', '2:0']),
  JSON.stringify({ confirmStep, decidedWith }),
);
await page.evaluate(() => {
  const f = window.paldock.__f;
  f['chat.get'] = f.__chat;
  if (window.paldock.__original) window.paldock.request = window.paldock.__original;
});

// 还没有项目：说清楚两种文件夹怎么加（git 仓库直接加；普通文件夹先列初始化步骤，你确认才做），页面留边距
await page.evaluate(() => {
  const f = window.paldock.__f;
  f.__ws = f['workspace.list'];
  f['workspace.list'] = [];
});
await go('#/chat?r=noproj');
await page.waitForSelector('[data-e2e="chat-add-project"]');
const noProject = await page.evaluate(() => {
  const a = document.querySelector('.chat-noproj');
  return { ways: [...a.querySelectorAll('.add-ways li')].map((li) => li.textContent), left: Math.round(a.querySelector('h2').getBoundingClientRect().left - document.querySelector('main').getBoundingClientRect().left) };
});
check('还没有项目：写清 git 仓库直接加、普通文件夹先列初始化步骤你确认才做；不贴边', noProject.ways.length === 2 && noProject.ways[0].includes('直接加') && noProject.ways[1].includes('你确认后才做') && noProject.left >= 16, JSON.stringify(noProject));
await page.evaluate(() => {
  const f = window.paldock.__f;
  f['workspace.list'] = f.__ws;
});

// ---- 对话里等你确认的计划（AU-17 验收后续，稿 a3）：没有开工预检问题时是一张轻卡 ----
const lightPlan = async (patch) => {
  await page.evaluate((patch) => {
    const f = window.paldock.__f;
    f.__chat ??= f['chat.get'];
    const c = structuredClone(f.__chat);
    c.plans = c.plans.map((p) => {
      if (p.plan.status !== 'proposed') return p;
      const next = { ...p, preflight: p.preflight && { ...p.preflight, status: 'clear', issues: [] } };
      if (patch.checks) next.nodes = next.nodes.map((n, i) => ({ ...n, node: { ...n.node, checkCommand: i === 0 ? { executable: 'pnpm', args: ['test', '--', 'snake'] } : null } }));
      if (patch.running) next.confirmedRevision = 1, next.plan = { ...next.plan, revision: 2 };
      if (patch.removed) next.adds = next.adds.map((a) => ({ ...a, removedByYou: true }));
      if (patch.readonly) next.readOnlyPlan = true;
      if (patch.reviewer) next.nodes = next.nodes.map((n, i) => (i === 1 ? { ...n, node: { ...n.node, role: 'reviewer' }, roleName: '审阅助手' } : n));
      return next;
    });
    f['chat.get'] = c;
  }, patch);
  await goShown(`#/chat?session=s1&r=light${Object.keys(patch).join('')}${Math.random()}`);
  await page.waitForSelector('[data-e2e="plan-light"]');
  return page.evaluate(() => {
    const card = document.querySelector('[data-e2e="plan-light"]');
    return {
      head: card.querySelector('.s-card-head').textContent,
      steps: [...card.querySelectorAll('.plan-list li')].map((li) => li.textContent),
      perStepCards: card.querySelectorAll('.plan-nodes').length,
      buttons: [...card.querySelectorAll('.plan-decide button')].map((b) => b.textContent),
      checks: card.querySelector('[data-e2e="plan-checks"] summary')?.textContent ?? null,
      checkText: card.querySelector('[data-e2e="plan-checks"]')?.textContent ?? '',
      textarea: !!card.querySelector('textarea'),
      link: card.querySelector('.plan-edit-link')?.textContent,
      adds: card.querySelector('[data-e2e="plan-adds"]')?.textContent ?? null,
      addsWarn: !!card.querySelector('[data-e2e="plan-adds"].warning'),
      readonly: card.querySelector('[data-e2e="plan-readonly"]')?.textContent ?? null,
      reviewerNode: card.querySelector('[data-e2e="plan-reviewer-node"]')?.textContent ?? null,
    };
  });
};
const simple = await lightPlan({});
check(
  '对话里没有预检问题的计划：一张轻卡，标题行写等你确认、第几版、几步、任务名；每步一行「谁 + 做什么」，依赖在行尾；没有每步一张小卡；没有检查命令就不写那一行；意见框默认不出',
  simple.head.includes('等你确认') && simple.head.includes('计划第 1 版 · 2 步') && simple.head.includes('补贪吃蛇的说明截图') && simple.steps.length === 2 && simple.steps[0].startsWith('开发助手') && simple.steps[1].startsWith('测试助手') && simple.steps[1].endsWith('要等第 1 步') && simple.perStepCards === 0 && simple.checks === null && !simple.textarea && simple.buttons.join() === '确认，开工,改一下,不做了' && simple.link === '在任务页修改',
  JSON.stringify(simple),
);
check('计划用到项目里还没有的助手（AU-22）：卡上写「确认后会加上」，第一次加的不标提醒色', simple.adds === '确认后会加上：测试助手。' && !simple.addsWarn, JSON.stringify(simple));
const readd = await lightPlan({ removed: 1 });
check('你撤掉过的助手又被用到（AU-22）：卡上写明要你点确认、不会自动开始，标提醒色', readd.adds === '确认后会加上：测试助手。测试助手是你撤掉过的，这份计划要你点确认，不会自动开始。' && readd.addsWarn, JSON.stringify(readd));
check('会改文件的计划不出「改成直接查」', simple.readonly === null, JSON.stringify(simple));
const withChecks = await lightPlan({ checks: 1 });
check('有检查命令：卡上写「确认计划也就确认了这 N 条检查命令」，展开看得到命令原文', withChecks.checks === '确认计划也就确认了这 1 条检查命令（以你的账户权限运行、可以联网）' && withChecks.checkText.includes('pnpm test -- snake'), JSON.stringify(withChecks));
// 改一下：点了才出意见框，发出去就是退回（带意见）；不做了：再确认一次才取消任务
await page.click('[data-e2e="plan-edit"]');
await page.fill('[data-e2e="plan-light"] textarea', '第二步先不要');
await page.evaluate(() => (window.__sent = []));
await page.evaluate(() => {
  const real = window.paldock.request;
  window.paldock.request = (name, args) => (window.__sent.push([name, args]), real(name, args));
});
await page.click('[data-e2e="plan-edit-send"]');
await page.waitForFunction(() => window.__sent.some(([n]) => n === 'plan.reject'));
const rejected = await page.evaluate(() => window.__sent.find(([n]) => n === 'plan.reject')[1]);
// 示例数据不真退回（发不出去时意见框留着、字不丢）：点「算了」收起
await page.evaluate(() => [...document.querySelectorAll('[data-e2e="plan-light"] .plan-decide button')].find((b) => b.textContent === '算了')?.click());
await lightPlan({});
await page.click('[data-e2e="plan-quit"]');
const quitAsk = await page.evaluate(() => ({ text: document.querySelector('[data-e2e="plan-light"] .warning')?.textContent, sent: window.__sent.some(([n]) => n === 'task.cancel') }));
await page.click('[data-e2e="plan-quit-confirm"]');
await page.waitForFunction(() => window.__sent.some(([n]) => n === 'task.cancel'));
check('「改一下」点了才出意见框，发出去是带意见的退回；「不做了」先问一次，确定后才取消任务', rejected.note === '第二步先不要' && quitAsk.text?.includes('任务会取消') && !quitAsk.sent, JSON.stringify({ rejected, quitAsk }));
const readonlyPlan = await lightPlan({ readonly: 1 });
await page.click('[data-e2e="plan-ask-directly"]');
await page.waitForFunction(() => window.__sent.some(([n, a]) => n === 'plan.reject' && a.note?.includes('直接查')));
const askDirectly = await page.evaluate(() => window.__sent.findLast(([n]) => n === 'plan.reject')[1]);
check(
  '不改任何文件的计划（2026-12-04 只读调研）：卡上写可以让协调助手直接查、不会自动开始；「改成直接查」是带这句话的退回',
  readonlyPlan.readonly?.includes('不会改任何文件') && readonlyPlan.readonly.includes('不会自动开始') && askDirectly.note.startsWith('这份计划不会改任何文件，不用派给助手'),
  JSON.stringify({ readonlyPlan: readonlyPlan.readonly, askDirectly }),
);
const oldReviewer = await lightPlan({ reviewer: 1 });
await page.click('[data-e2e="plan-redo"]');
await page.waitForFunction(() => window.__sent.some(([n, a]) => n === 'plan.reject' && a.note?.includes('审阅由 PalDock')));
const redo = await page.evaluate(() => window.__sent.findLast(([n]) => n === 'plan.reject')[1]);
check(
  '还在等确认的老计划里有审阅助手当执行者：卡上写清现在不支持、请协调助手重出，没有「确认」，「退回重出」是带说明的退回',
  oldReviewer.reviewerNode?.startsWith('这份计划里有审阅助手当执行者的步骤，现在不支持，请让协调助手重新出一份') && oldReviewer.buttons.join() === '改一下,不做了' && redo.note.includes('不要把它排成步骤') && simple.reviewerNode === null,
  JSON.stringify({ oldReviewer: oldReviewer.reviewerNode, buttons: oldReviewer.buttons, redo }),
);
const revision = await lightPlan({ running: 1 });
check('在跑的任务提新一版：按钮是「确认，换成这一版」「改一下」「不换，按第 1 版继续」', revision.buttons.join() === '确认，换成这一版,改一下,不换，按第 1 版继续', JSON.stringify(revision.buttons));
await page.evaluate(() => {
  const f = window.paldock.__f;
  f['chat.get'] = f.__chat;
});

// ---- 待我处理（AU-18，待我处理 v2 稿）----
// 多项目：PalDock 有 5 条（其中 2 条卡住）、博客只有 1 条通知、再加一个没事的项目；有事的在前，只有通知的其次，没事的最后并且淡
await page.evaluate(() => {
  const f = window.paldock.__f;
  f.__ws = f['workspace.list'];
  f['workspace.list'] = [...f.__ws, { ...f.__ws[1], id: 'w3', name: 'yunxiao-regression-测试集（2026 Q4 大模型回归）', rootPath: 'D:\\work\\clients\\某客户\\yunxiao-regression-2026q4\\packages\\runner' }];
});
await go('#/attention?r=au18');
await page.waitForSelector('.proj-dir [data-e2e="dir-row"]');
const dirOf = () =>
  page.evaluate(() => ({
    rows: [...document.querySelectorAll('.proj-dir [data-e2e="dir-row"]')].map((r) => ({
      ws: r.dataset.ws,
      wait: r.querySelector('[data-e2e="cnt-wait"]')?.textContent ?? '',
      stuck: r.querySelector('[data-e2e="cnt-stuck"]')?.textContent ?? '',
      notices: r.querySelector('[data-e2e="cnt-notices"]')?.textContent ?? '',
      quiet: r.classList.contains('quiet'),
      current: r.hasAttribute('aria-current'),
    })),
    cards: [...document.querySelectorAll('[data-e2e="attention-item"]')].map((c) => ({ ws: c.dataset.ws, kind: c.dataset.kind, tag: c.querySelector('.proj-tag')?.textContent ?? '' })),
    head: document.querySelector('.att-top')?.textContent,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }));
const allDir = await dirOf();
const [allRow, ...projRows] = allDir.rows;
check(
  '待我处理目录：全部项目在最上面；每个项目「等你 N」「卡住 N」醒目，通知另写「N 条通知」；有事的在前、只有通知的其次、没事的最后且淡（没事的个人空间也一样）',
  allRow.ws === '' && allRow.current && allRow.wait === '等你 6' && allRow.stuck === '卡住 2' && allRow.notices === '1 条通知' && projRows.map((r) => r.ws).join() === 'w1,w2,wp,w3' && projRows[1].wait === '' && projRows[1].notices === '1 条通知' && !projRows[1].quiet && projRows[2].quiet && projRows[3].quiet && allDir.overflow <= 0,
  JSON.stringify(allDir.rows),
);
// 图标栏铃铛：和「全部项目」的等你数一致（通知不算）；只有通知时一个小点、没有数字
const badgeOf = () => page.evaluate(() => { const b = document.querySelector('[data-e2e="attention-count"]'); return { text: b.textContent, dot: b.hasAttribute('data-dot'), label: b.getAttribute('aria-label'), w: Math.round(b.getBoundingClientRect().width) }; });
await page.evaluate(() => window.__previewEvent({ type: 'task.status_changed', aggregateId: 'x', payload: {} }));
await page.waitForFunction(() => document.querySelector('[data-e2e="attention-count"]').textContent === '6');
const bell = await badgeOf();
await page.evaluate(() => {
  const f = window.paldock.__f;
  f.__att0 = f['attention.list'];
  f['attention.list'] = f.__att0.filter((i) => i.kind === 'notice');
  window.__previewEvent({ type: 'task.status_changed', aggregateId: 'x', payload: {} });
});
await page.waitForFunction(() => document.querySelector('[data-e2e="attention-count"]').hasAttribute('data-dot'));
const bellDot = await badgeOf();
await page.evaluate(() => {
  const f = window.paldock.__f;
  f['attention.list'] = f.__att0;
  window.__previewEvent({ type: 'task.status_changed', aggregateId: 'x', payload: {} });
});
await page.waitForFunction(() => document.querySelector('[data-e2e="attention-count"]').textContent === '6');
check('图标栏铃铛的数字等于「全部项目」的等你数（通知不算）；只有通知时一个小点、不显示数字', bell.text === '6' && !bell.dot && bellDot.text === '' && bellDot.dot && bellDot.w === 8 && bellDot.label === '1 条通知', JSON.stringify({ bell, bellDot }));
check('全部项目时每张卡写项目名', allDir.cards.length === 7 && allDir.cards.every((c) => c.tag === (c.ws === 'w1' ? 'PalDock' : '博客')), JSON.stringify(allDir.cards));
// 从备份恢复后的说明卡（P6-02）：在最上面，一直留着，点「知道了」才收；没有别的事时图标栏给一个小点
await page.evaluate(() => {
  const f = window.paldock.__f;
  f['attention.list'] = [];
  f['restore.notice'] = { seq: 7, at: '2026-12-23T06:00:00.000Z', lines: ['这份数据和上次用的不是同一份，最后一条记录在 12 月 22 日 14:00。', '有 2 条提醒的时间已过，没有补发：「交周报」「一条名字特别特别长的待办'.concat('很长'.repeat(60), '」。')], accounts: [{ id: 'acct_1', version: 2, provider: 'feishu', displayName: '名字特别特别长的账号'.repeat(12), told: true }, { id: 'acct_2', version: 2, provider: 'telegram', displayName: '我', told: false }] };
  window.__previewEvent({ type: 'data.restored', aggregateId: 'data', payload: {} });
});
await page.waitForSelector('[data-e2e="restore-card"]');
await page.waitForFunction(() => document.querySelector('[data-e2e="attention-count"]').hasAttribute('data-dot'));
const restoreSeen = { ...(await badgeOf()), ...(await page.evaluate(() => ({ lines: document.querySelectorAll('[data-e2e="restore-card"] li').length, accounts: document.querySelectorAll('[data-e2e="restore-unbind"]').length, keep: document.querySelectorAll('[data-e2e="restore-keep"]').length, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }))) };
await page.evaluate(() => {
  window.paldock.__f['restore.notice'] = null;
  window.__previewEvent({ type: 'data.restore_seen', aggregateId: 'data', payload: { seq: 7 } });
});
await page.waitForFunction(() => !document.querySelector('[data-e2e="restore-card"]') && !document.querySelector('[data-e2e="attention-count"]').hasAttribute('data-dot'));
// 恢复数据以前发的话又投来（P6-02）：原话、哪来的、两个按钮；长的不撑宽；点了带着那一句的编号和选的哪个
await page.evaluate(() => {
  const f = window.paldock.__f;
  f['restore.held'] = [
    { token: 't1', provider: 'feishu', text: '把登录页改了', at: '2026-12-23T05:00:00.000Z' },
    { token: 't2', provider: 'telegram', text: 'https://example.com/'.concat('verylong'.repeat(60)), at: '2026-12-23T05:10:00.000Z' },
  ];
  const real = window.paldock.request;
  window.__held = [];
  window.paldock.request = (name, args) => (name === 'restore.settleHeld' && window.__held.push(args), real(name, args));
  window.__previewEvent({ type: 'data.held_changed', aggregateId: 'data', payload: { waiting: 2 } });
});
await page.waitForSelector('[data-e2e="held-card"]');
await page.waitForFunction(() => document.querySelector('[data-e2e="attention-count"]').hasAttribute('data-dot'));
const heldSeen = { ...(await badgeOf()), ...(await page.evaluate(() => ({ items: [...document.querySelectorAll('[data-e2e="held-item"]')].map((x) => x.textContent), overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }))) };
await page.click('[data-e2e="held-item"]:nth-of-type(1) [data-e2e="held-forward"]');
await page.click('[data-e2e="held-item"]:nth-of-type(2) [data-e2e="held-drop"]');
const heldSettled = await page.evaluate(() => {
  window.paldock.__f['restore.held'] = [];
  window.__previewEvent({ type: 'data.held_changed', aggregateId: 'data', payload: { waiting: 0 } });
  return window.__held;
});
await page.waitForFunction(() => !document.querySelector('[data-e2e="held-card"]') && !document.querySelector('[data-e2e="attention-count"]').hasAttribute('data-dot'));
check(
  '恢复数据以前发的话：原话和来处都在、长的不撑宽、图标栏一个小点；再交和不用了各带对的那一句；处理完就收',
  heldSeen.items.length === 2 && heldSeen.items[0].includes('「把登录页改了」 · 飞书') && heldSeen.items[1].includes('Telegram') && heldSeen.overflow <= 0 && heldSeen.dot && heldSeen.label === '有恢复数据以前发的话等你看' && JSON.stringify(heldSettled) === JSON.stringify([{ token: 't1', forward: true }, { token: 't2', forward: false }]),
  JSON.stringify({ heldSeen, heldSettled }),
);
// 上次没退干净的执行器（P6-03）：认得出的给「结束它们」，说不清的只给「我看过了」；结束不掉说还剩谁；都解开就收
await page.evaluate(() => {
  const f = window.paldock.__f;
  const started = '2026-12-24T01:00:00.000Z';
  f['oldRun.list'] = [
    { runId: 'r1', taskId: 't1', title: '登录页 · 改样式', state: 'alive', dir: `D:\\${'很长的目录名'.repeat(40)}`, since: started, processes: [{ pid: 4120, name: 'claude.exe', startedAt: started }, { pid: 4188, name: 'node.exe', startedAt: started }], why: null, waiting: ['「补测试」'], writes: true, stopped: false, resume: true, talk: false },
    { runId: 'r2', taskId: 't2', title: '写文档', state: 'unclear', dir: 'D:\\docs', since: started, processes: [{ pid: 5000, name: 'python.exe', startedAt: started }], why: null, waiting: [], writes: false, stopped: false, resume: true, talk: true },
    { runId: 'r3', taskId: 't3', title: '改接口', state: 'alive', dir: 'D:\\api', since: started, processes: [{ pid: 6000, name: 'node.exe', startedAt: started }], why: null, waiting: [], writes: true, stopped: true, resume: false, talk: false },
  ];
  f['oldRun.end'] = { left: '上次的执行器或它跑的命令还在：claude.exe（PID 4120）' };
  const real = window.paldock.request;
  window.__old = [];
  window.paldock.request = (name, args) => (/^oldRun\.(end|clear)$/.test(name) && window.__old.push([name, args.runId]), real(name, args));
  window.__previewEvent({ type: 'run.old_checked', aggregateId: 'r1', payload: { state: 'alive' } });
});
await page.waitForSelector('[data-e2e="old-runs"]');
await page.waitForFunction(() => document.querySelector('[data-e2e="attention-count"]').hasAttribute('data-dot'));
const oldSeen = {
  ...(await badgeOf()),
  ...(await page.evaluate(() => ({
    runs: [...document.querySelectorAll('[data-e2e="old-run"]')].map((x) => ({ text: x.textContent, end: !!x.querySelector('[data-e2e="old-run-end"]'), clear: !!x.querySelector('[data-e2e="old-run-clear"]') })),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }))),
};
if (process.env.OLD_RUNS_SHOT) await page.screenshot({ path: process.env.OLD_RUNS_SHOT });
await page.click('[data-e2e="old-run-end"]');
await page.waitForFunction(() => document.querySelector('.att-main > .error').textContent !== '');
const oldLeft = await page.evaluate(() => document.querySelector('.att-main > .error').textContent);
await page.click('[data-e2e="old-run-clear"]');
const oldCalls = await page.evaluate(() => {
  window.paldock.__f['oldRun.list'] = [];
  window.__previewEvent({ type: 'run.old_checked', aggregateId: 'r1', payload: { state: 'released' } });
  return window.__old;
});
await page.waitForFunction(() => !document.querySelector('[data-e2e="old-runs"]') && !document.querySelector('[data-e2e="attention-count"]').hasAttribute('data-dot'));
check(
  '上次没退干净的执行器：认得出的给「结束它们」、说不清的只给「我看过了」，列出进程和谁在等；结束不掉说还剩谁；长目录不撑宽；解开就收；只读的对话说再发一句也行，叫停的不说续做',
  oldSeen.runs.length === 3 && oldSeen.runs[0].text.includes('结束它们再续做') && !oldSeen.runs[0].text.includes('再发一句') && oldSeen.runs[1].text.includes('再发一句') && !oldSeen.runs[2].text.includes('续做') && oldSeen.runs[2].text.includes('叫停的执行器') && oldSeen.runs[0].end && !oldSeen.runs[0].clear && !oldSeen.runs[1].end && oldSeen.runs[1].clear && oldSeen.runs[0].text.includes('claude.exe（PID 4120）') && oldSeen.runs[0].text.includes('在等这个目录的：「补测试」') && oldSeen.overflow <= 0 && oldSeen.dot && oldSeen.label === '上次的执行器没退干净' && oldLeft.includes('claude.exe（PID 4120）') && JSON.stringify(oldCalls) === JSON.stringify([['oldRun.end', 'r1'], ['oldRun.clear', 'r2']]),
  JSON.stringify({ oldSeen: { ...oldSeen, runs: oldSeen.runs.map((r) => r.text.slice(-160)) }, oldLeft, oldCalls }),
);
await page.evaluate(() => {
  const f = window.paldock.__f;
  f['attention.list'] = f.__att0;
  window.__previewEvent({ type: 'task.status_changed', aggregateId: 'x', payload: {} });
});
await page.waitForFunction(() => document.querySelectorAll('[data-e2e="attention-item"]').length === 7);
check('从备份恢复的说明：两行都在、停用的手机账号每个能解绑、长标题不撑宽；没有别的事时图标栏一个小点；看过就收', restoreSeen.lines === 2 && restoreSeen.accounts === 2 && restoreSeen.keep === 1 && restoreSeen.overflow <= 0 && restoreSeen.dot && restoreSeen.text === '' && restoreSeen.label === '有一张从备份恢复的说明', JSON.stringify(restoreSeen));
// 设置 → 高级 → 从备份恢复（P6-02）：三种各写各的；比程序新的灰掉并写原因；点了只把名字交给主进程；窄窗口不撑宽
await page.evaluate(() => {
  const one = (name, over) => ({ name, kind: 'manual', at: '2026-12-22T02:00:00.000Z', database: 58, bytes: 5 * 1024 * 1024, artifacts: true, memory: 2, memoryFailed: 1, desktopSettings: true, ...over });
  window.paldock.__f.__backups = [one('new', { database: 9999 }), one('manual', { otherComputer: `DESKTOP-${'A'.repeat(90)}` }), one('up', { kind: 'upgrade', artifacts: false, memory: 0, memoryFailed: 0, desktopSettings: false }), one('old', { kind: 'replaced', database: null }), ...Array.from({ length: 6 }, (_, i) => one(`more${i}`))];
});
await go('#/settings?tier=advanced&r=p6');
await page.waitForSelector('#restore [data-e2e="backup-row"]');
await page.click('#restore [data-name="manual"] button');
const backupsSeen = await page.evaluate(() => ({
  rows: [...document.querySelectorAll('#restore [data-e2e="backup-row"]')].slice(0, 4).map((r) => ({ text: r.innerText.replace(/\s+/g, ' '), off: r.querySelector('button').disabled })),
  more: document.querySelector('#restore details summary')?.textContent,
  picked: window.paldock.__restored,
  overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
}));
check(
  '从备份恢复：三种各写各的，里面有什么、多大都写；比程序新的灰掉并写原因；超过 8 份的收起来；点了交给主进程',
  backupsSeen.rows[0].off && backupsSeen.rows[0].text.includes('恢复不了') && !backupsSeen.rows[1].off && backupsSeen.rows[1].text.includes('手动备份 · 5.0 MB') && backupsSeen.rows[1].text.includes('有 1 个项目的记忆当时没备份成；是在另一台电脑（DESKTOP-') && backupsSeen.rows[2].text.includes('升级前自动备份') && backupsSeen.rows[3].text.includes('恢复之前的数据') && backupsSeen.more === '更早的 2 份' && backupsSeen.picked === 'manual' && backupsSeen.overflow <= 0,
  JSON.stringify(backupsSeen),
);
await go('#/attention?r=p6');
await page.waitForFunction(() => document.querySelectorAll('[data-e2e="attention-item"]').length === 7);
// 选一个项目：右边只剩它的卡片，数字（等你 + 通知）和卡片数对得上；选中记在地址里，切页回来还在
await page.click('.proj-dir [data-e2e="dir-row"][data-ws="w1"]');
await page.waitForFunction(() => location.hash === '#/attention?ws=w1' && document.querySelectorAll('[data-e2e="attention-item"]').length === 6);
await go('#/tasks');
await page.goBack();
await page.waitForFunction(() => location.hash === '#/attention?ws=w1' && document.querySelector('.proj-dir [aria-current]')?.dataset.ws === 'w1');
const one = await dirOf();
const sums = [];
for (const ws of ['w1', 'w2', 'w3']) {
  sums.push(
    await (async () => {
    await go(`#/attention?ws=${ws}`);
    await page.waitForFunction((w) => document.querySelector('.proj-dir [aria-current]')?.dataset.ws === w, ws);
    const d = await dirOf();
    const row = d.rows.find((r) => r.ws === ws);
    const n = (t) => Number(t.match(/\d+/)?.[0] ?? 0);
    return { ws, counted: n(row.wait) + n(row.notices), cards: d.cards.length, others: d.cards.filter((c) => c.ws !== ws).length, tags: d.cards.filter((c) => c.tag).length };
    })(),
  );
}
check('选中一个项目只剩它的卡片、卡片上不再写项目名；地址里记着，切页回来还在；每个项目「等你」加「通知」等于它的卡片数', one.cards.length === 6 && sums.every((s) => s.counted === s.cards && s.others === 0 && s.tags === 0), JSON.stringify(sums));
const emptyProject = await page.evaluate(() => document.querySelector('.att-empty')?.textContent ?? '');
check('没事的项目：右边写清楚这里会出现什么', emptyProject.includes('没有要你处理的事') && emptyProject.includes('等你确认的计划'), emptyProject);
// 「需要你做」卡片在待我处理里（E1 3.3.1）：一张一行，写做完发回什么，铃铛数字跟着加；点了到对话里那张卡片并闪一下
await page.evaluate(() => {
  const f = window.paldock.__f;
  f.__att1 = f['attention.list'];
  f['attention.list'] = [...f.__att1, { kind: 'user_action', itemId: 'act-open', taskId: 'conv1', runId: 'r1', title: '在测试库跑一段查询，把结果发回来', reason: '做完发回：把结果表粘贴回来，或导出成 CSV 拖进对话', since: new Date().toISOString(), read: false, workspaceId: 'w1', stuck: false, subtaskId: null, sessionId: 's1' }];
  window.__previewEvent({ type: 'user_action.changed', aggregateId: 'act-open', payload: { sessionId: 's1', taskId: 'conv1', status: 'open' } });
});
await goShown('#/attention?type=user_action');
await page.waitForFunction(() => document.querySelector('[data-e2e="attention-count"]').textContent === '7');
const actRow = await page.evaluate(() => {
  const cards = [...document.querySelectorAll('[data-e2e="attention-item"]')];
  const c = cards.find((x) => x.dataset.kind === 'user_action');
  return { n: cards.length, tag: c?.querySelector('.att-tag')?.textContent, title: c?.querySelector('.title')?.textContent, why: c?.querySelector('.why')?.textContent, go: c?.querySelector('[data-e2e="att-go"]')?.textContent, chips: [...document.querySelectorAll('[data-e2e="att-filter"]')].map((x) => x.textContent) };
});
await page.click('[data-e2e="attention-item"][data-kind="user_action"] [data-e2e="att-go"]');
await page.waitForFunction(() => location.hash === '#/chat?session=s1&action=act-open' && document.getElementById('action-act-open')?.classList.contains('flash'));
const actJump = await page.evaluate(() => {
  const r = document.getElementById('action-act-open').getBoundingClientRect();
  return { visible: r.top >= 0 && r.top < innerHeight };
});
check('「需要你做」在待我处理里一张一行：写做完发回什么，铃铛数字跟着加；点了到对话里那张卡片并闪一下', actRow.n === 1 && actRow.tag === '需要你做' && actRow.title === '在测试库跑一段查询，把结果发回来' && actRow.why?.includes('做完发回：把结果表粘贴回来') && actRow.go === '去对话里看卡片' && actJump.visible, JSON.stringify({ actRow, actJump }));
// 任务详情：在等你做事的那一步写「等你」，下面一行点了到对话里那张卡片
await page.evaluate(() => {
  const f = window.paldock.__f;
  f['attention.list'] = f.__att1;
  f.__task0 = f['task.get'];
  const t = structuredClone(f.__task0);
  t.plan.nodes[1] = { ...t.plan.nodes[1], asking: { actionId: 'act-open', title: '在测试库跑一段查询，把结果发回来', sessionId: 's1' } };
  f['task.get'] = t;
});
await goShown('#/task/task1');
const askNode = await page.evaluate(() => {
  const node = [...document.querySelectorAll('.r-step')][1];
  const a = node?.querySelector('[data-e2e="node-ask"]');
  return { status: node?.querySelector('[data-e2e="node-status"]')?.textContent, text: a?.textContent, href: a?.getAttribute('href') };
});
await page.click('.r-step [data-e2e="node-ask"]');
await page.waitForFunction(() => location.hash === '#/chat?session=s1&action=act-open');
const planOpened = await page.evaluate(() => !!document.querySelector('.tg-panel .plan-nodes'));
check('任务详情里在等你做事的那一步写「等你」，点「需要你做：…」到对话里那张卡片（不展开计划面板）', askNode.status === '等你' && askNode.text === '需要你做：在测试库跑一段查询，把结果发回来' && askNode.href === '#/chat?session=s1&action=act-open' && !planOpened, JSON.stringify({ askNode, planOpened }));
// 等你判定的 @（AU-10）：节点写「等你」和「等你判定 @谁 的那句…」，任务状态写进「等你决定」；待我处理里一张一行，去任务群判定
await page.evaluate(() => {
  const f = window.paldock.__f;
  const t = structuredClone(f.__task0);
  t.plan.nodes[1] = { ...t.plan.nodes[1], judging: { mentionId: 'men-j', text: '等你判定 @测试 的那句是问问还是改要求' } };
  f['task.get'] = t;
  f['attention.list'] = [...f.__att1, { kind: 'judgement', itemId: 'men-j', taskId: 'task1', runId: 'r1', title: '订单统计', reason: '等你判定 @测试 的那句是问问还是改要求', since: new Date().toISOString(), read: false, workspaceId: 'w1', stuck: false, subtaskId: null }];
});
await goShown('#/task/task1');
const judgingNode = await page.evaluate(() => {
  const node = [...document.querySelectorAll('.r-step')][1];
  return { status: node?.querySelector('[data-e2e="node-status"]')?.textContent, text: node?.querySelector('[data-e2e="node-judging"]')?.textContent, task: document.querySelector('[data-e2e="task-status"]')?.textContent };
});
await goShown('#/attention?type=judgement');
const judgingCard = await page.evaluate(() => {
  const c = [...document.querySelectorAll('[data-e2e="attention-item"]')].find((x) => x.dataset.kind === 'judgement');
  return { tag: c?.querySelector('.att-tag')?.textContent, why: c?.querySelector('.why')?.textContent, go: c?.querySelector('[data-e2e="att-go"]')?.textContent };
});
check(
  '等你判定的 @：节点写「等你」和原因，任务状态写进「等你决定」，待我处理里一张「等你判定」卡、去任务群判定',
  judgingNode.status === '等你' && judgingNode.text === '等你判定 @测试 的那句是问问还是改要求' && judgingNode.task?.includes('1 条 @ 待判定') && judgingCard.tag === '等你判定' && judgingCard.why?.includes('等你判定 @测试') && judgingCard.go === '去任务群判定',
  JSON.stringify({ judgingNode, judgingCard }),
);
await page.evaluate(() => {
  const f = window.paldock.__f;
  f['attention.list'] = f.__att1;
});
await page.evaluate(() => {
  const f = window.paldock.__f;
  f['task.get'] = f.__task0;
});
// 右边按稿 v2-a：顶上按类别筛选（只列有的类别，选中的记在地址里），每条一张整卡，能做的决定在卡里
const cardsOf = () =>
  page.evaluate(() => ({
    chips: [...document.querySelectorAll('[data-e2e="att-filter"]')].map((c) => `${c.textContent}${c.getAttribute('aria-pressed') === 'true' ? '*' : ''}`),
    cards: [...document.querySelectorAll('[data-e2e="attention-item"]')].map((li) => ({
      filter: li.dataset.filter,
      tag: li.querySelector('.att-tag')?.textContent,
      where: li.querySelector('.att-where')?.textContent ?? '',
      buttons: [...li.querySelectorAll('button:not(.attention-item)')].map((b) => b.textContent),
    })),
  }));
await goShown('#/attention');
const v2a = await cardsOf();
await page.click('[data-e2e="att-filter"][data-filter="stuck"]');
await page.waitForFunction(() => location.hash === '#/attention?type=stuck' && document.getElementById('content').dataset.shown === location.hash);
const stuckOnly = await cardsOf();
await goShown('#/tasks');
await page.goBack();
await page.waitForFunction(() => document.getElementById('content').dataset.shown === '#/attention?type=stuck');
const stuckBack = await cardsOf();
const cardOf = (pick) => v2a.cards.find(pick) ?? { where: '', buttons: [] };
const approvalCard = cardOf((c) => c.filter === 'approval');
check(
  '待我处理右边：顶上按类别筛选、只列有的类别，选中的记在地址里；卡上写「项目 · 助手 · 任务或步骤」；审批、等你决定、开工预检的按钮都在卡里',
  v2a.chips.join() === '全部 7*,审批 1,未达成和卡住 2,开工预检 1,计划待确认 1,执行状态待确认 1,通知 1' &&
    stuckOnly.cards.length === 2 && stuckOnly.cards.every((c) => c.filter === 'stuck') && stuckOnly.chips.includes('未达成和卡住 2*') && stuckBack.cards.length === 2 &&
    approvalCard.where.startsWith('PalDock · 测试助手 · ') && approvalCard.buttons.includes('仅此一次') && approvalCard.buttons.includes('拒绝') &&
    cardOf((c) => c.tag === '等你决定').buttons.includes('放弃这一步') &&
    cardOf((c) => c.filter === 'preflight').buttons.includes('不需要这些文件，照常开工') &&
    cardOf((c) => c.filter === 'unconfirmed').buttons.join() === '去任务页确认',
  JSON.stringify({ chips: v2a.chips, stuck: stuckOnly.chips, cards: v2a.cards }),
);
// 等你确认的计划：一张卡，写第几版、几步、哪个对话提的；这里不确认，按钮去对话
await goShown('#/attention?r=plan');
await page.waitForSelector('[data-e2e="attention-item"][data-kind="plan"]');
const planCard = await page.evaluate(() => {
  const li = document.querySelector('[data-e2e="attention-item"][data-kind="plan"]');
  return { text: li.textContent, buttons: [...li.querySelectorAll('button')].map((b) => b.textContent) };
});
await page.click('[data-e2e="plan-go"]');
await page.waitForFunction(() => location.hash.startsWith('#/chat?session=s1'));
check('等你确认的计划：写第几版、几步、哪个对话提的；只有「去对话里确认」，点了到那个对话', planCard.text.includes('计划第 1 版 · 2 步 · 协调助手在对话「P4 开发」里提的') && planCard.buttons.at(-1) === '去对话里确认' && !planCard.buttons.some((b) => b.includes('确认计划')), JSON.stringify(planCard));
// 顶上「有执行器断线」能点：到待我处理，滚到执行状态待确认那条并闪一下
await page.evaluate(() => document.getElementById('executor-warning').removeAttribute('hidden'));
await page.click('[data-e2e="executor-warning-go"]');
const warnFlashed = await page.waitForFunction(() => document.querySelector('[data-kind="unconfirmed_run"].flash'), null, { timeout: 3000 }).then(() => true, () => false);
check('顶上「有执行器断线」点了到待我处理，滚到执行状态待确认那条并闪一下', warnFlashed);
// 没有任何待办：两边都说清楚
await page.evaluate(() => {
  const f = window.paldock.__f;
  f.__att = f['attention.list'];
  f['attention.list'] = [];
});
await go('#/attention?r=none');
await page.waitForSelector('.att-empty');
const none = await dirOf();
check('没有任何待办：全部项目写「没有要你处理的」，每个项目都淡，右边写会出现什么', none.rows.every((r) => !r.wait && !r.notices) && none.rows.slice(1).every((r) => r.quiet), JSON.stringify(none.rows));
// 很多条：目录和右边各自滚动，整页不横向滚动
await page.evaluate(() => {
  const f = window.paldock.__f;
  // 每条审批各自一组（同一组的审批会合成一张卡）
  f['attention.list'] = Array.from({ length: 120 }, (_, i) => ({ ...f.__att[i % 5], ...(f.__att[i % 5].approval ? { approval: { ...f.__att[i % 5].approval, id: `a${i}`, groupId: null } } : {}), itemId: `x${i}`, title: `${f.__att[i % 5].title}（第 ${i + 1} 条，标题故意写得很长很长，看会不会把右边撑宽或者挤到时间那一列）` }));
});
await go('#/attention?r=long');
await page.waitForSelector('[data-e2e="attention-item"]');
const long = await page.evaluate(() => {
  const main = document.querySelector('.att-main');
  return { cards: document.querySelectorAll('[data-e2e="attention-item"]').length, scrolls: main.scrollHeight > main.clientHeight, pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, listOverflow: main.scrollWidth - main.clientWidth };
});
check('很多条：右边自己滚动，长标题不撑宽', long.cards === 120 && long.scrolls && long.pageOverflow <= 0 && long.listOverflow <= 0, JSON.stringify(long));
await page.evaluate(() => {
  const f = window.paldock.__f;
  f['attention.list'] = f.__att;
  f['workspace.list'] = f.__ws;
});

// 1100 宽：中间至少 400，发言流不横向滚动
await page.setViewportSize({ width: 1100, height: 800 });
await goShown('#/task/task-au00?r=narrow');
await page.waitForTimeout(600);
const narrow = await page.evaluate(() => {
  const s = document.querySelector('.tg-stream');
  return { mid: Math.round(document.querySelector('.tg-main').getBoundingClientRect().width), overflow: s.scrollWidth - s.clientWidth };
});
await page.setViewportSize({ width: 1280, height: 800 });
check('1100 宽：中间够宽，发言流不横向滚动', narrow.mid >= 400 && narrow.overflow <= 0, JSON.stringify(narrow));

// ---- AU-19 项目页（稿 项目页v2）----
await page.setViewportSize({ width: 1440, height: 900 });
await goShown('#/project?ws=w1');
const proj = await page.evaluate(() => {
  const dir = [...document.querySelectorAll('.proj-dir [data-e2e="dir-row"]')].map((r) => ({ ws: r.dataset.ws, text: r.querySelector('.att-counts')?.textContent ?? '', current: r.hasAttribute('aria-current') }));
  // 常驻进程 AU-14 起做好了（列表和停止按钮），只剩外部 MCP 是预留格子
  const reserved = ['#proj-mcp'].map((sel) => document.querySelector(sel)?.querySelectorAll('button, input, select, textarea, a, [tabindex]').length ?? -1);
  return {
    dir,
    jump: [...document.querySelectorAll('[data-e2e="proj-jump"]')].map((b) => b.textContent),
    heads: [...document.querySelectorAll('.proj-agents thead th')].map((th) => th.textContent),
    modelSelects: document.querySelectorAll('.proj-agents select.model').length,
    roles: document.querySelectorAll('[data-e2e="proj-role"]').length,
    stats: [...document.querySelectorAll('#proj-status a[data-e2e="proj-stat"]')].map((a) => `${a.textContent}|${a.getAttribute('href')}`),
    residentStat: document.querySelector('#proj-status .stat-link.off')?.tagName ?? null,
    reserved,
    mcpInput: !!document.querySelector('[aria-label="启用的外部 MCP"]'),
    grantRows: [...document.querySelectorAll('#proj-grant .grant-label')].map((l) => l.textContent),
    grantSelects: document.querySelectorAll('#proj-grant select').length,
    grantEdits: document.querySelectorAll('#proj-grant [data-e2e="grant-edit"]').length,
    duty: [...document.querySelectorAll('.proj-agents tbody tr')].map((tr) => tr.querySelector('td.grow')?.firstChild?.textContent ?? ''),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
});
check(
  '项目页：目录每个项目写任务数和等你几件（和待我处理同一个数）；顶上快捷跳转；助手表四列、模型是真下拉；项目现况点了去对应页面（常驻进程跳到本页那一块）',
  proj.dir.find((d) => d.ws === 'w1')?.text === '任务 5等你 6' && proj.dir.find((d) => d.ws === 'w1').current && proj.dir.find((d) => d.ws === 'w2')?.text === '任务 0' &&
    proj.jump.join() === '助手,项目现况,近况,关注规则,巡检,待办,记忆,授权,其他设置,外部 MCP,常驻进程' && proj.heads.join() === '角色,负责,执行器,模型,提示词' && proj.roles > 0 && proj.modelSelects === proj.roles &&
    proj.stats.join() === '对话 3 ›|#/chat?ws=w1,任务 5 ›|#/tasks?ws=w1,等你处理 6 ›|#/attention?ws=w1,常驻进程 3 ›|#proj-resident' && proj.residentStat === null &&
    proj.grantRows.join() === '助手能碰的范围,需要批准时,联网,工作方式,团队还是单人,简单计划自动确认,手机上能批到哪' && proj.overflow <= 0,
  JSON.stringify(proj),
);
check(
  '项目页：「负责」一列是一句短话（不是给助手看的长职责）；授权表平时只写现在的值和「改」，没有下拉',
  proj.duty.length > 0 && proj.duty.every((d) => d.length > 0 && d.length <= 20) && proj.duty.includes('写代码、跑命令') && proj.grantSelects === 0 && proj.grantEdits === proj.grantRows.length,
  JSON.stringify({ duty: proj.duty, grantSelects: proj.grantSelects, grantEdits: proj.grantEdits }),
);
// 授权表：点「改」才出下拉；换了值写出改了以后会怎样；「取消」收起、值没变
await page.click('[data-e2e="grant-edit"][data-key="workspaceMode"]');
const grantOpen = await page.evaluate(() => {
  const row = document.querySelector('#proj-grant .grant-row[data-key="workspaceMode"]');
  const sel = row.querySelector('select');
  const before = row.querySelector('[data-e2e="grant-consequence"]').textContent;
  sel.value = [...sel.options].find((o) => !o.selected).value;
  sel.dispatchEvent(new Event('change'));
  return { selects: document.querySelectorAll('#proj-grant select').length, before, after: row.querySelector('[data-e2e="grant-consequence"]').textContent, save: !!row.querySelector('[data-e2e="grant-save"]') };
});
await page.click('#proj-grant .grant-row[data-key="workspaceMode"] .actions button:not(.primary)');
const grantClosed = await page.evaluate(() => ({ selects: document.querySelectorAll('#proj-grant select').length, now: document.querySelector('#proj-grant .grant-row[data-key="workspaceMode"] .grant-now')?.textContent ?? '' }));
check(
  '授权表：点「改」才出下拉，换了值才写「改了以后…」，有保存；取消收起，还是原来的值',
  grantOpen.selects === 1 && grantOpen.before === '' && grantOpen.after.startsWith('改了以后') && grantOpen.save && grantClosed.selects === 0 && grantClosed.now.length > 0,
  JSON.stringify({ grantOpen, grantClosed }),
);
check('项目页：外部 MCP 一格写「还不能用」，里面没有任何可点的控件；原来的外部 MCP 输入框拿掉了', proj.reserved.every((n) => n === 0) && !proj.mcpInput, JSON.stringify({ reserved: proj.reserved, mcpInput: proj.mcpInput }));
// 快捷跳转：点「授权」滚到那一块（停在跳转条下面），标题短暂高亮；地址不变
await page.click('[data-e2e="proj-jump"][data-target="grant"]');
await page.waitForTimeout(700);
const projJumped = await page.evaluate(() => {
  const bar = document.querySelector('.proj-jump').getBoundingClientRect();
  const sec = document.getElementById('proj-grant').getBoundingClientRect();
  return { gap: Math.round(sec.top - bar.bottom), flash: document.getElementById('proj-grant-title').classList.contains('flash'), hash: location.hash, barTop: Math.round(bar.top) };
});
check('项目页：点快捷跳转滚到那一块、标题高亮，跳转条一直在顶上，地址不变', projJumped.gap >= 0 && projJumped.gap < 40 && projJumped.flash && projJumped.hash === '#/project?ws=w1', JSON.stringify(projJumped));
// 添加项目：点开是几种方式（选文件夹、新建空项目），「算了」收起；没有项目时一直摆着、没有「添加项目」按钮
await page.click('[data-e2e="dir-add"]');
const addOpen = await page.evaluate(() => ({ pick: !!document.querySelector('[data-e2e="dir-pick"]'), create: !!document.querySelector('[data-e2e="dir-create"]'), name: !!document.querySelector('input[aria-label="新项目的名字"]') }));
await page.click('.dir-ways button.quiet');
const addClosed = await page.evaluate(() => !document.querySelector('[data-e2e="dir-pick"]'));
await page.evaluate(() => {
  const f = window.paldock.__f;
  f.__wsP = f['workspace.list'];
  f['workspace.list'] = [];
});
await goShown('#/project?r=none');
const noProj = await page.evaluate(() => ({ pick: !!document.querySelector('[data-e2e="dir-pick"]'), create: !!document.querySelector('[data-e2e="dir-create"]'), add: !!document.querySelector('[data-e2e="dir-add"]'), right: document.querySelector('.proj-main')?.textContent ?? '' }));
await page.evaluate(() => {
  const f = window.paldock.__f;
  f['workspace.list'] = f.__wsP;
});
check(
  '项目目录「添加项目」点开是选文件夹和新建空项目，能收起；没有项目时这几种方式一直摆在目录里',
  addOpen.pick && addOpen.create && addOpen.name && addClosed && noProj.pick && noProj.create && !noProj.add && noProj.right.includes('还没有项目'),
  JSON.stringify({ addOpen, addClosed, noProj }),
);

// 新建空项目：建好以后在目录下面说建在了哪（路径可能很长，换行不撑宽）
await goShown('#/project?ws=w1');
await page.evaluate(() => {
  window.paldock.pickProject = async () => 'D:\\projects\\notes-parent';
  window.paldock.__f['workspace.create'] = { rootPath: 'D:\\projects\\notes-parent\\读书笔记' };
});
if (!(await page.$('[data-e2e="dir-pick"]'))) await page.click('[data-e2e="dir-add"]');
await page.fill('input[aria-label="新项目的名字"]', '读书笔记');
await page.click('[data-e2e="dir-create"]');
const createdMsg = await page.waitForSelector('[data-e2e="dir-created"]', { timeout: 3000 }).then((el) => el.textContent(), () => '');
await page.evaluate(() => {
  window.paldock.pickProject = async () => undefined;
  delete window.paldock.__f['workspace.create'];
});
check('新建空项目：建好以后说「新项目建好了，在 …」带完整路径，添加的几种方式收起', createdMsg === '新项目建好了，在 D:\\projects\\notes-parent\\读书笔记' && !(await page.$('[data-e2e="dir-pick"]')), createdMsg);
// 任务页按项目筛（从项目现况点「任务」进来）：顶上一个能去掉的「项目：博客」，空的时候说这个项目还没有任务
await goShown('#/tasks?ws=w2');
const scoped = await page.evaluate(() => ({
  tag: document.querySelector('[data-e2e="tasks-scope"] .scope-name')?.textContent ?? '',
  clear: document.querySelector('[data-e2e="tasks-scope"] .scope-clear')?.getAttribute('href'),
  empty: document.querySelector('.split-main .empty')?.textContent ?? '',
  rows: document.querySelectorAll('[data-e2e="task-row"], .mini-task').length,
}));
await goShown('#/tasks');
const unscoped = await page.evaluate(() => ({ tag: !!document.querySelector('[data-e2e="tasks-scope"]'), rows: document.querySelectorAll('[data-e2e="task-row"], .mini-task').length }));
check(
  '任务页按项目筛：顶上写「项目：博客」能点 × 去掉；这个项目没任务时就这么说；不筛时没有这个标签',
  scoped.tag === '项目：博客' && scoped.clear === '#/tasks' && scoped.rows === 0 && scoped.empty === '「博客」还没有任务。' && !unscoped.tag && unscoped.rows > 0,
  JSON.stringify({ scoped, unscoped }),
);

// ---- AU-22 按项目的助手名单：名字下面写怎么来的；更多设置里不能撤的勾选框点不了、写原因 ----
await page.setViewportSize({ width: 1440, height: 900 });
await goShown('#/project?ws=w1');
await page.click('.proj-more summary');
const roster = await page.evaluate(() => ({
  sources: [...document.querySelectorAll('[data-e2e="proj-role"]')].map((tr) => `${tr.querySelector('strong').textContent}:${tr.querySelector('[data-e2e="role-source"]').textContent}`),
  more: [...document.querySelectorAll('.proj-more tbody tr')].map((tr) => ({
    name: tr.children[1].textContent,
    disabled: tr.querySelector('input[type="checkbox"]').disabled,
    lock: tr.querySelector('[data-e2e="role-lock"]')?.textContent ?? null,
    lockInWide: !tr.querySelector('[data-e2e="role-lock"]') || !!tr.querySelector('td.grow [data-e2e="role-lock"]'),
  })),
  // 来源写在宽的「负责」列，角色名一行不折
  sourceInWide: [...document.querySelectorAll('[data-e2e="role-source"]')].every((el) => el.closest('td.grow')),
  nameOneLine: [...document.querySelectorAll('[data-e2e="proj-role"] strong')].every((el) => el.getClientRects().length === 1 && el.getBoundingClientRect().height < 30),
  overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  head: document.getElementById('proj-assistants-title').textContent,
  faded: [...document.querySelectorAll('[data-e2e="proj-role"]')].map((tr) => Number(getComputedStyle(tr.children[0]).opacity)),
}));
// 1100 宽时整张助手表放得下，「编辑提示词」不被切（AU-22 审阅）
await page.setViewportSize({ width: 1100, height: 900 });
await page.waitForTimeout(200);
const narrowTable = await page.evaluate(() => {
  const t = document.querySelector('.proj-agents');
  const wrap = t.parentElement.getBoundingClientRect();
  return { scroll: t.scrollWidth - t.parentElement.clientWidth, buttonsInside: [...t.querySelectorAll('[data-e2e="role-prompt-open"]')].every((b) => b.getBoundingClientRect().right <= wrap.right + 0.5) };
});
await page.setViewportSize({ width: 1440, height: 900 });
const day = (min) => new Date(at(min)).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
check(
  '助手名单（AU-22）：每个助手名字下写怎么来的（默认、因为哪个任务、手动加、撤掉了、还没加）；标题写另有几个没加，没加和撤掉的整行变淡；1100 宽整张表放得下；更多设置里协调助手不列，审阅和还有步骤在跑的勾选框点不了、写明原因；来源和原因写在宽列里，角色名一行',
  roster.sources.join('|') ===
    ['协调助手:新建项目时默认加的', `开发助手:因为「修复导出按钮在 Safari 上点了没反应、导…」加的 · ${day(60 * 24)}`, `测试助手:你手动加的 · ${day(60 * 30)}`, '审阅助手:新建项目时默认加的', `文档助手:你撤掉了 · ${day(60 * 5)}；计划再用到时要你点确认`, '调研助手:还没加：计划用到时，你确认计划就会加上'].join('|') &&
    JSON.stringify(roster.more) ===
      JSON.stringify([
        { name: '开发助手', disabled: true, lock: '启用：有 2 个步骤在排队或在跑，做完才能撤', lockInWide: true },
        { name: '测试助手', disabled: false, lock: null, lockInWide: true },
        { name: '审阅助手', disabled: true, lock: '启用：判定完成要用，不能撤', lockInWide: true },
        { name: '文档助手', disabled: false, lock: null, lockInWide: true },
        { name: '调研助手', disabled: false, lock: null, lockInWide: true },
      ]) &&
    roster.sourceInWide && roster.nameOneLine && roster.overflow <= 0 &&
    roster.head === '助手 4（另有 2 个没加）' && roster.faded.join() === '1,1,1,1,0.5,0.5' && narrowTable.scroll <= 0 && narrowTable.buttonsInside,
  JSON.stringify({ roster, narrowTable }),
);

// ---- AU-21 项目页「编辑提示词」（稿 系统提示词 v1 f / g）----
await page.setViewportSize({ width: 1440, height: 900 });
await goShown('#/project?ws=w1');
const promptButtons = await page.evaluate(() => [...document.querySelectorAll('[data-e2e="proj-role"] [data-e2e="role-prompt-open"]')].length === document.querySelectorAll('[data-e2e="proj-role"]').length);
await page.click('[data-e2e="role-prompt-open"][data-role="developer"]');
await page.waitForSelector('dialog[data-e2e="role-prompt"][open]');
const rp = await page.evaluate(() => {
  const d = document.querySelector('dialog[data-e2e="role-prompt"]');
  return {
    title: d.querySelector('h2').textContent,
    meta: d.querySelector('.role-prompt-head .hint').textContent,
    base: d.querySelector('.role-readonly .prompt-text').textContent === window.paldock.__f['rolePrompt.get'].base,
    inputs: [...d.querySelectorAll('[data-e2e="role-prompt-input"]')].map((t) => `${t.getAttribute('aria-label')}:${t.value}`),
    save: d.querySelector('[data-e2e="role-prompt-save"]').disabled,
    finalOpen: d.querySelector('.role-final').open,
    overflow: d.scrollWidth - d.clientWidth,
  };
});
await page.fill('[data-e2e="role-prompt-input"][data-key="habits"]', '先读测试再动手');
const rpTyped = await page.evaluate(() => !document.querySelector('[data-e2e="role-prompt-save"]').disabled);
await page.click('[data-e2e="role-prompt-reset"]');
const rpReset = await page.evaluate(() => ({ empty: [...document.querySelectorAll('[data-e2e="role-prompt-input"]')].every((t) => t.value === ''), save: document.querySelector('[data-e2e="role-prompt-save"]').disabled }));
await page.click('[data-e2e="role-prompt-final-toggle"]');
const rpFinal = await page.evaluate(() => ({ text: document.querySelector('[data-e2e="role-prompt-final"]').textContent === window.paldock.__f['rolePrompt.get'].final, visible: document.querySelector('[data-e2e="role-prompt-final"]').getBoundingClientRect().height > 0, size: document.querySelector('[data-e2e="role-prompt-final-size"]').textContent }));
await page.keyboard.press('Escape');
const rpClosed = await page.waitForFunction(() => !document.querySelector('dialog[data-e2e="role-prompt"]'), null, { timeout: 2000 }).then(() => true, () => false);
check(
  '编辑提示词：助手表每行都有；弹框左边是这个助手的基础运行约定原文（只读），右边三段默认空；改了才能保存、恢复默认清空；拼好的全文默认收起、点开是服务端拼的全文；没改时 Esc 直接关',
  promptButtons && rp.title === '开发助手的提示词' && rp.meta === 'PalDock 项目 · 还没改过' && rp.base && rp.inputs.join() === '职责:,做事习惯:,汇报风格:' && rp.save && !rp.finalOpen && rp.overflow <= 0 &&
    rpTyped && rpReset.empty && rpReset.save && rpFinal.text && rpFinal.visible && rpFinal.size.startsWith('= 基础运行约定 + 使用者档案 + 这个助手的三段 · 约 ') && rpClosed,
  JSON.stringify({ promptButtons, rp, rpTyped, rpReset, rpFinal, rpClosed }),
);
// 改过的：标题写第几版、哪天改的；三段是存着的；全文里档案在前、三段在后
await page.evaluate((v) => (window.paldock.__f['rolePrompt.get'] = v), rolePromptFilled('称呼：Willem', { duty: '写代码、跑命令', habits: '', reporting: '先说结果' }));
await page.click('[data-e2e="role-prompt-open"][data-role="developer"]');
await page.waitForSelector('dialog[data-e2e="role-prompt"][open]');
const rpFilled = await page.evaluate(() => {
  const d = document.querySelector('dialog[data-e2e="role-prompt"]');
  const final = d.querySelector('[data-e2e="role-prompt-final"]').textContent;
  return { meta: d.querySelector('.role-prompt-head .hint').textContent, inputs: [...d.querySelectorAll('[data-e2e="role-prompt-input"]')].map((t) => t.value), order: final.indexOf('称呼：Willem') < final.indexOf('职责：\n写代码、跑命令') && final.indexOf('称呼：Willem') > 0 };
});
await page.keyboard.press('Escape');
await page.waitForFunction(() => !document.querySelector('dialog[data-e2e="role-prompt"]'), null, { timeout: 2000 }).catch(() => {});
check('编辑提示词：改过的写第几版、哪天改的，三段是存着的，全文里档案在前、三段在后', rpFilled.meta === 'PalDock 项目 · 第 2 版 · 11/30 改过' && rpFilled.inputs.join('|') === '写代码、跑命令||先说结果' && rpFilled.order, JSON.stringify(rpFilled));

// AU-21 审阅：改过的行标「已改」；「去设置里看」走和关闭同一个确认（选「不」不跳）；三段旁边提醒不写密钥；协调助手写明和单人共用
const rpTags = await page.evaluate(() => [...document.querySelectorAll('[data-e2e="proj-role"]')].filter((r) => r.querySelector('[data-e2e="role-prompt-edited"]')).map((r) => r.querySelector('strong').textContent));
await page.evaluate(() => (window.confirm = () => ((window.__asked = (window.__asked ?? 0) + 1), window.__answer)));
await page.click('[data-e2e="role-prompt-open"][data-role="developer"]');
await page.waitForSelector('dialog[data-e2e="role-prompt"][open]');
await page.fill('[data-e2e="role-prompt-input"][data-key="habits"]', '先读测试');
await page.evaluate(() => (window.__answer = false));
await page.click('[data-e2e="role-prompt-to-settings"]');
const rpStay = await page.evaluate(() => ({ asked: window.__asked, open: !!document.querySelector('dialog[data-e2e="role-prompt"][open]'), hash: location.hash, value: document.querySelector('[data-e2e="role-prompt-input"][data-key="habits"]').value, secret: document.querySelector('[data-e2e="role-prompt-secret"]')?.textContent, shared: !!document.querySelector('[data-e2e="role-prompt-shared"]') }));
await page.evaluate(() => (window.__answer = true));
await page.click('[data-e2e="role-prompt-to-settings"]');
await page.waitForFunction(() => location.hash === '#/settings/prompts' && !document.querySelector('dialog[data-e2e="role-prompt"]'), null, { timeout: 2000 }).catch(() => {});
const rpLeft = await page.evaluate(() => ({ asked: window.__asked, gone: !document.querySelector('dialog[data-e2e="role-prompt"]'), hash: location.hash }));
await goShown('#/project?ws=w1');
await page.evaluate(() => (window.paldock.__f['rolePrompt.get'] = { ...window.paldock.__f['rolePrompt.get'], role: 'coordinator', roleName: '单人助手' }));
await page.click('[data-e2e="role-prompt-open"][data-role="coordinator"]');
await page.waitForSelector('dialog[data-e2e="role-prompt"][open]');
const rpCoord = await page.evaluate(() => ({ title: document.querySelector('dialog[data-e2e="role-prompt"] h2').textContent, shared: document.querySelector('[data-e2e="role-prompt-shared"]')?.textContent, foot: document.querySelector('.role-prompt-foot .hint').textContent }));
await page.keyboard.press('Escape');
await page.waitForFunction(() => !document.querySelector('dialog[data-e2e="role-prompt"]'), null, { timeout: 2000 }).catch(() => {});
check(
  '编辑提示词（AU-21 审阅）：改过的行标「已改」；有没保存的改动时点「去设置里看」先问，选「不」留在弹框、改的还在，选「是」才跳；三段旁提醒不写密钥；协调助手那一行写明和单人共用、单人模式标题写单人助手',
  rpTags.join() === '开发助手' && rpStay.asked === 1 && rpStay.open && rpStay.hash.startsWith('#/project') && rpStay.value === '先读测试' &&
    rpStay.secret === '这三段会原样发给 Codex 和 Claude Code，不要写密码、密钥这类内容。' && !rpStay.shared && rpLeft.asked === 2 && rpLeft.gone && rpLeft.hash === '#/settings/prompts' &&
    rpCoord.title === '单人助手的提示词' && rpCoord.shared === '团队模式的协调助手和单人模式的助手共用这三段。' && rpCoord.foot.startsWith('保存后，单人助手从你下一句话起用新会话'),
  JSON.stringify({ rpTags, rpStay, rpLeft, rpCoord }),
);

// ---- AU-20 设置里的「系统提示词」页（稿 系统提示词 v1）----
await page.setViewportSize({ width: 1440, height: 900 });
await goShown('#/settings/prompts');
const prompts = await page.evaluate(() => {
  const reserved = [...document.querySelectorAll('[data-e2e="prompt-reserved"]')];
  return {
    nav: [...document.querySelectorAll('[data-e2e="settings-nav"]')].map((a) => `${a.textContent}${a.hasAttribute('aria-current') ? '*' : ''}`),
    blocks: [...document.querySelectorAll('[data-e2e="prompt-block"], [data-e2e="prompt-reserved"]')].map((b) => b.querySelector('h3').textContent),
    open: document.querySelectorAll('details[open]').length,
    reservedControls: reserved.map((b) => b.querySelectorAll('button, input, select, textarea, a, details, [tabindex]').length),
    reservedText: reserved.every((b) => b.textContent.includes('还不能用')),
    size: document.querySelector('[data-e2e="prompts-size"]').textContent,
    undo: document.querySelector('[data-e2e="prompts-undo"]').disabled,
    save: document.querySelector('[data-e2e="prompts-save"]').disabled,
    clear: document.querySelector('[data-e2e="profile-clear"]').disabled,
    coordinator: window.paldock.__f['prompts.get'].base.coordinator,
  };
});
check(
  '系统提示词页：设置左边分页；5 块默认全部收起；桌宠、记忆、文件清单写「还不能用」且没有可点的东西；档案空时撤销、保存、恢复为空都不能点',
  prompts.nav.join() === '常用设置,偏好,系统提示词*' && prompts.blocks.join() === '基础运行约定,使用者档案,桌宠,记忆使用约定,工作区文件清单' && prompts.open === 0 &&
    prompts.reservedControls.every((n) => n === 0) && prompts.reservedText && prompts.size === `5 块 · 现在能用 2 块 · 协调助手拿到的最多，合起来大约 ${[...prompts.coordinator].length.toLocaleString('en-US')} 字` &&
    prompts.undo && prompts.save && prompts.clear,
  JSON.stringify({ ...prompts, coordinator: undefined }),
);
// 点开基础运行约定和协调助手：显示的是生成函数拼出的原文，一字不差
await page.click('[data-e2e="prompt-toggle"][data-key="base"]');
await page.click('[data-e2e="prompt-toggle"][data-key="base-coordinator"]');
const baseText = await page.evaluate(() => ({ text: document.querySelector('[data-key="base-coordinator"] [data-e2e="prompt-text"]').textContent, want: window.paldock.__f['prompts.get'].base.coordinator }));
check('系统提示词页：基础运行约定点开是协调助手的原文（和运行时生成的逐字相同）', baseText.text === baseText.want && baseText.want.includes('propose_plan'), baseText.text.split('\n')[0]);
// 改档案：打字时光标不跳、撤销和保存亮起、写「改了，还没保存」；切走再回来草稿还在、展开的块还开着；撤销回到空
await page.click('[data-e2e="prompt-toggle"][data-key="profile"]');
await page.click('[data-e2e="profile-input"]');
await page.keyboard.type('称呼：Willem');
const typed = await page.evaluate(() => ({
  focus: document.activeElement?.dataset.e2e,
  undo: document.querySelector('[data-e2e="prompts-undo"]').disabled,
  save: document.querySelector('[data-e2e="prompts-save"]').disabled,
  dirty: document.querySelector('[data-e2e="profile-dirty"]').textContent,
  size: document.querySelector('[data-e2e="profile-size"]').textContent,
  secret: document.querySelector('[data-e2e="profile-secret"]')?.textContent === '档案会原样发给 Codex 和 Claude Code，不要写密码、密钥这类内容。',
}));
await goShown('#/tasks');
await goShown('#/settings/prompts');
const back = await page.evaluate(() => ({ value: document.querySelector('[data-e2e="profile-input"]').value, open: [...document.querySelectorAll('details[open]')].map((d) => d.dataset.key ?? d.closest('[data-key]')?.dataset.key) }));
// 超过 4000 字：写明超了多少、保存不能点
await page.evaluate(() => {
  const t = document.querySelector('[data-e2e="profile-input"]');
  t.value = '字'.repeat(4003);
  t.dispatchEvent(new Event('input'));
});
const tooLong = await page.evaluate(() => ({ size: document.querySelector('[data-e2e="profile-size"]').textContent, save: document.querySelector('[data-e2e="prompts-save"]').disabled, undo: document.querySelector('[data-e2e="prompts-undo"]').disabled }));
check('系统提示词页：档案超过 4000 字写明超了多少，保存不能点、撤销能点', tooLong.size === '4,003 / 4,000 字，超了 3 字，删短才能保存' && tooLong.save && !tooLong.undo, JSON.stringify(tooLong));
await page.click('[data-e2e="prompts-undo"]');
const undone = await page.waitForFunction(() => document.querySelector('[data-e2e="profile-input"]')?.value === '' && document.querySelector('[data-e2e="prompts-save"]').disabled, null, { timeout: 3000 }).then(() => true, () => false);
check(
  '系统提示词页：改档案时光标不跳、撤销和保存亮起、写「改了，还没保存」；切走再回来草稿和展开的块都还在；撤销回到原来',
  typed.focus === 'profile-input' && !typed.undo && !typed.save && typed.dirty === '改了，还没保存' && typed.size === '9 / 4,000 字（每个助手每次开新会话都带上）' && typed.secret &&
    back.value === '称呼：Willem' && back.open.includes('profile') && back.open.includes('base') && undone,
  JSON.stringify({ typed, back, undone }),
);
// 现在就让助手换新会话：先列出哪些项目哪些助手会换、谁正在跑一轮；确认后写一句结果；没开过会话时只说不用换
await page.click('[data-e2e="refresh-open"]');
await page.waitForSelector('dialog.refresh-dialog[open]');
const refreshDialog = await page.evaluate(() => ({
  projects: [...document.querySelectorAll('[data-e2e="refresh-project"]')].map((li) => [...li.children].map((c) => c.textContent).join('|')),
  confirm: document.querySelector('[data-e2e="refresh-confirm"]').textContent,
}));
await page.click('[data-e2e="refresh-confirm"]');
const refreshDone = await page.waitForSelector('[data-e2e="refresh-done"]', { timeout: 3000 }).then((el) => el.textContent(), () => '');
await page.evaluate(() => (window.paldock.__f['sessions.refreshPlan'] = { projects: [], sessions: 0 }));
await page.click('[data-e2e="refresh-open"]');
await page.waitForSelector('dialog.refresh-dialog[open]');
const refreshNone = await page.evaluate(() => ({ none: !!document.querySelector('[data-e2e="refresh-none"]'), confirm: !!document.querySelector('[data-e2e="refresh-confirm"]') }));
await page.click('dialog.refresh-dialog .actions button');
check(
  '换新会话：确认框按项目列出会换的助手、谁正在跑一轮要等跑完，按钮写几个项目几个会话；确认后写一句结果；没有开过会话的只说不用换、没有确认按钮',
  refreshDialog.projects.join() === 'PalDock|协调助手（3 个对话）、开发助手、审阅助手|开发助手正在跑一轮，不打断它,博客|协调助手（1 个对话）' &&
    refreshDialog.confirm === '换新会话（2 个项目、6 个会话）' && refreshDone === '记下了 6 个会话：协调助手从你下一句话起用新会话，带上最近的小结和最近几条消息；专业助手下一轮照旧并写小结，再下一轮起用新会话。' && refreshNone.none && !refreshNone.confirm,
  JSON.stringify({ refreshDialog, refreshDone, refreshNone }),
);

// 1100 宽：块的说明换到下一行，不横向滚动；常用设置还是原来那些
await page.setViewportSize({ width: 1100, height: 800 });
const promptsNarrow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth + (document.querySelector('.set-main').scrollWidth - document.querySelector('.set-main').clientWidth));
await goShown('#/settings?tier=advanced');
const classic = await page.evaluate(() => ({ title: document.getElementById('settings-title')?.textContent, nav: document.querySelector('[data-e2e="settings-nav"][aria-current]')?.textContent, channels: [...document.querySelectorAll('.set-main h3')].some((x) => x.textContent === '外部渠道') }));
await page.setViewportSize({ width: 1440, height: 900 });
check('系统提示词页 1100 宽不横向滚动；常用设置在左边分页的第一项，原来的内容都在（高级档）', promptsNarrow <= 0 && classic.title === '常用设置' && classic.nav === '常用设置' && classic.channels, JSON.stringify({ promptsNarrow, classic }));
// 不确定是否送达的（P6-05）：渠道那一块里一行，点开列标题和时间，页面重画后照旧展开；没有的渠道不出这一行，也没有重发的按钮
await page.evaluate(() => {
  const channel = (provider, unsure) => ({ settings: { provider, enabled: true, proxyUrl: null, version: 1 }, status: { provider, state: 'connected', detail: null, since: '2026-12-24T01:00:00.000Z', recoveredAt: null }, appId: null, recentlyRecovered: false, unsure });
  window.paldock.__f['channel.overview'] = [channel('feishu', [{ title: '到点提醒：吃药', at: '2026-12-24T01:30:00.000Z' }, { title: '协调助手在等你决定', at: '2026-12-23T09:12:00.000Z' }]), channel('telegram', [])];
});
await goShown('#/settings?tier=advanced&r=unsure');
const unsureRows = await page.evaluate(() => [...document.querySelectorAll('.channel')].map((x) => x.querySelector('.unsure summary')?.textContent ?? null));
await page.click('.unsure summary');
await goShown('#/settings?tier=advanced&r=unsure2');
const unsureOpen = await page.evaluate(() => ({ open: document.querySelector('.unsure').open, rows: [...document.querySelectorAll('.unsure li')].map((x) => x.textContent), buttons: document.querySelectorAll('.unsure button').length }));
check('渠道那一块：「有 N 条不确定是否送达」点开列标题和时间，重画后还展开，没有重发按钮；没有的渠道不出', unsureRows.join() === '有 2 条不确定是否送达,' && unsureOpen.open && unsureOpen.rows.length === 2 && unsureOpen.rows[0].includes('到点提醒：吃药') && unsureOpen.buttons === 0, JSON.stringify({ unsureRows, unsureOpen }));
await page.evaluate(() => void (window.paldock.__f['channel.overview'] = []));

// ---- AU-13 开工会：任务群里的开工会卡、任务状态、任务列表、待我处理、项目页开关 ----
await page.setViewportSize({ width: 1280, height: 800 });
await goShown('#/task/task-kick');
const kickWait = await page.evaluate(() => {
  const card = document.querySelector('[data-e2e="kickoff-card"]');
  return {
    status: card?.dataset.status,
    head: card?.querySelector('.s-card-head .status')?.textContent,
    taskStatus: document.querySelector('[data-e2e="task-status"]')?.textContent,
    askUser: card?.querySelectorAll('li[data-ask-user="true"]').length,
    answers: [...(card?.querySelectorAll('.kickoff-answer') ?? [])].map((a) => a.textContent),
    members: [...(card?.querySelectorAll('.kickoff-members li') ?? [])].map((li) => li.textContent),
    reply: !!card?.querySelector('[data-e2e="kickoff-reply"]'),
    asked: [...(card?.querySelectorAll('[data-e2e="kickoff-asked"] > li') ?? [])].map((li) => li.querySelector('p')?.textContent.slice(0, 12)),
    rest: card?.querySelector('[data-e2e="kickoff-rest"]')?.tagName,
    // 回答框紧跟在问你的那组下面、在其余的问题前面
    replyFirst: !!card && [...card.children].indexOf(card.querySelector('.kickoff-reply')) === [...card.children].indexOf(card.querySelector('[data-e2e="kickoff-asked"]')) + 1 &&
      [...card.children].indexOf(card.querySelector('.kickoff-reply')) < [...card.children].indexOf(card.querySelector('[data-e2e="kickoff-rest"]')),
  };
});
check(
  '开工会卡的编号和发给你的那张问题一致：问你的两条在前编 1、2（原来是第 1 和第 4 条），回答框紧跟其下，协调助手答了的另起一组、不编号',
  kickWait.asked.join() === '开发助手：导出文件的编码,测试助手：导出的列顺序要' && kickWait.rest === 'UL' && kickWait.replyFirst,
  JSON.stringify({ asked: kickWait.asked, rest: kickWait.rest, replyFirst: kickWait.replyFirst }),
);
check(
  '开工会等你答：卡上写「等你回答」、问你的两条标出来、协调助手答的写明是它答的、「以后也适用」写明还存不了；任务状态写「开工会等你答」；卡上能直接答',
  kickWait.status === 'waiting_user' && kickWait.head === '开工会 · 等你回答' && kickWait.taskStatus === '开工会等你答' && kickWait.askUser === 2 &&
    kickWait.answers.filter((a) => a === '等你答').length === 2 && kickWait.answers.some((a) => a.startsWith('协调助手答') && a.includes('记忆功能做好后才能存')) &&
    kickWait.answers.some((a) => a.startsWith('协调助手的建议带 BOM')) &&
    kickWait.members.join() === '开发助手提了 2 个问题,测试助手提了 2 个问题' && kickWait.reply,
  JSON.stringify(kickWait),
);
// 卡上答：走「回复这张编号问题」（chat.reply 带开工会那张问题的编号），答完清空输入框
await page.evaluate(() => {
  window.__replies = [];
  const request = window.paldock.request;
  window.paldock.request = async (name, args) => (name === 'chat.reply' ? (window.__replies.push(args), { ok: true, value: { status: 'delivered', noticeId: args.noticeId } }) : request(name, args));
});
await page.fill('[data-e2e="kickoff-reply"]', '1. 带 BOM。2. 和页面一致。');
await page.click('[data-e2e="kickoff-send"]');
await page.waitForFunction(() => window.__replies.length === 1);
const replied = await page.evaluate(() => ({ args: window.__replies[0], left: document.querySelector('[data-e2e="kickoff-reply"]')?.value }));
check('卡上答开工会：回复的是开工会那张编号问题，答完输入框清空', replied.args.noticeId === 57 && replied.args.text === '1. 带 BOM。2. 和页面一致。' && replied.left === '', JSON.stringify(replied));
// 开工会变了（kickoff.changed 带任务 ID）：任务页跟着重画
await page.evaluate(() => {
  const k = window.paldock.__f['task.get:task-kick'].kickoff.kickoff;
  k.status = 'started';
  window.__previewEvent({ type: 'kickoff.changed', aggregateId: k.id, payload: { taskId: 'task-kick', status: 'started' } });
});
await page.waitForFunction(() => document.querySelector('[data-e2e="kickoff-card"]')?.dataset.status === 'started', null, { timeout: 3000 }).catch(() => {});
const kickRedraw = await page.evaluate(() => ({ status: document.querySelector('[data-e2e="kickoff-card"]')?.dataset.status, reply: !!document.querySelector('[data-e2e="kickoff-reply"]'), taskStatus: document.querySelector('[data-e2e="task-status"]')?.textContent }));
await page.evaluate(() => (window.paldock.__f['task.get:task-kick'].kickoff.kickoff.status = 'waiting_user'));
check('开工会变了任务页跟着重画：开工后不再有回答框，任务状态回到步骤的状态', kickRedraw.status === 'started' && !kickRedraw.reply && kickRedraw.taskStatus === '排队中', JSON.stringify(kickRedraw));

await goShown('#/task/task-kick2');
const kickStarted = await page.evaluate(() => {
  const card = document.querySelector('[data-e2e="kickoff-card"]');
  return {
    head: card?.querySelector('.s-card-head .status')?.textContent,
    brief: card?.querySelectorAll('.kickoff-brief p').length,
    note: card?.textContent.includes('测试助手没问上'),
    timeout: card?.textContent.includes('超时没交'),
    pointers: [...(card?.querySelectorAll('.kickoff-answer') ?? [])].filter((a) => a.textContent === '你答了，见下面「记下的回答」').length,
    recorded: [...(card?.querySelectorAll('[data-e2e="kickoff-recorded"]') ?? [])].map((r) => r.textContent),
  };
});
check(
  '已开工的开工会：开工说明一栏一行、谁没问上写明原因；你的回答原样显示一次（「记下的回答」），问题下面只指过去',
  kickStarted.head === '开工会 · 已开工' && kickStarted.brief === 4 && kickStarted.note && kickStarted.timeout && kickStarted.pointers === 2 &&
    kickStarted.recorded.length === 1 && kickStarted.recorded[0] === '记下的回答（原样记进验收依据的新一版）1. 带 BOM，Excel 要能直接打开。2. 列顺序和页面一致。',
  JSON.stringify(kickStarted),
);
await goShown('#/task/task-kick3');
const kickAsking = await page.evaluate(() => {
  const card = document.querySelector('[data-e2e="kickoff-card"]');
  return { head: card?.querySelector('.s-card-head .status')?.textContent, members: [...(card?.querySelectorAll('.kickoff-members li') ?? [])].map((li) => li.textContent), answers: card?.querySelectorAll('.kickoff-answer').length, taskStatus: document.querySelector('[data-e2e="task-status"]')?.textContent };
});
check('成员在问：写谁在看计划、谁交了几个问题，问题下面先不写回答；任务状态写「开工会中」', kickAsking.head === '开工会 · 成员在看计划、提问题' && kickAsking.members.join() === '开发助手在看计划,测试助手提了 1 个问题' && kickAsking.answers === 0 && kickAsking.taskStatus === '开工会中', JSON.stringify(kickAsking));
await page.setViewportSize({ width: 1100, height: 800 });
await goShown('#/task/task-kick');
const kickNarrow = await page.evaluate(() => document.querySelector('.tg-stream').scrollWidth - document.querySelector('.tg-stream').clientWidth);
await page.setViewportSize({ width: 1280, height: 800 });
check('开工会卡 1100 宽不横向滚动', kickNarrow <= 0, String(kickNarrow));

// 任务列表和待我处理：开工会等你答算「等你」，卡片去任务页回答；成员在问、协调助手作答时不算
await page.evaluate((extra) => {
  window.paldock.__f['task.list'] = [...window.paldock.__f['task.list'], extra.row];
  window.paldock.__f['attention.list'] = [...window.paldock.__f['attention.list'], extra.attention];
}, kickoffExtras);
await goShown('#/tasks');
await page.click('.chips button:nth-child(2)');
await page.waitForFunction(() => document.querySelector('.chips button[aria-pressed="true"]')?.textContent.startsWith('等你'));
const kickRow = await page.evaluate(() => [...document.querySelectorAll('[data-e2e="task-row"]')].find((r) => r.dataset.taskId === 'task-kick')?.querySelector('[data-e2e="task-row-status"]')?.textContent);
await page.click('.chips button:nth-child(1)');
check('任务列表：开工会等你答的任务在「等你」里，状态写「开工会等你答」', kickRow === '开工会等你答', String(kickRow));
await goShown('#/attention');
const kickCard = await page.evaluate(() => {
  const c = document.querySelector('[data-e2e="attention-item"][data-kind="kickoff"]');
  return { tag: c?.querySelector('.att-tag')?.textContent, why: c?.querySelector('.why')?.textContent, go: c?.querySelector('[data-e2e="att-go"]')?.textContent };
});
await page.click('[data-e2e="attention-item"][data-kind="kickoff"] [data-e2e="att-go"]');
await page.waitForFunction(() => location.hash.startsWith('#/task/task-kick'), null, { timeout: 3000 }).catch(() => {});
const kickGo = await page.evaluate(() => location.hash);
await page.evaluate((extra) => {
  window.paldock.__f['task.list'] = window.paldock.__f['task.list'].filter((r) => r !== extra.row && r.task.id !== extra.row.task.id);
  window.paldock.__f['attention.list'] = window.paldock.__f['attention.list'].filter((i) => i.kind !== 'kickoff');
}, kickoffExtras);
check('待我处理：开工会等你答一张卡，写几个问题要你答，按钮去任务页回答', kickCard.tag === '开工会等你答' && kickCard.why === '开工前成员有 2 个问题要你答，答完才开工' && kickCard.go === '去任务页回答' && kickGo.startsWith('#/task/task-kick'), JSON.stringify({ kickCard, kickGo }));

await goShown('#/project');
const kickSwitch = await page.evaluate(() => {
  const row = document.querySelector('#proj-other .grant-row[data-key="kickoff"]');
  return { label: row?.querySelector('.grant-label')?.textContent, value: row?.querySelector('.grant-value')?.textContent ?? '' };
});
check('项目页其他设置：「开工前先开会」默认开，写明每个角色要多花一轮用量', kickSwitch.label === '开工前先开会' && kickSwitch.value.startsWith('开：') && kickSwitch.value.includes('每个角色要多花一轮用量'), JSON.stringify(kickSwitch));

// ---- 个人空间（AU-16） ----
await goShown('#/project');
const personalDir = await page.evaluate(() => ({
  rows: [...document.querySelectorAll('.proj-dir [data-e2e="dir-row"]')].map((r) => r.dataset.ws),
  sepAfterFirst: document.querySelector('.proj-dir .dir-scroll > .dir-row + .dir-sep') !== null,
  count: document.querySelector('.proj-dir .dir-head .hint')?.textContent,
  selected: document.querySelector('.proj-dir [aria-current="page"]')?.dataset.ws,
  personalBadge: document.querySelector('.proj-dir [data-ws="wp"]')?.children.length,
}));
check('项目目录：个人空间在第一行、和项目隔开，不算进项目个数、不写任务数；没指定时仍落在第一个项目', personalDir.rows.join() === 'all,wp,w1,w2' && personalDir.sepAfterFirst && personalDir.count === '2' && personalDir.selected === 'w1' && personalDir.personalBadge === 2, JSON.stringify(personalDir));
await goShown('#/project?ws=wp');
const personalPage = await page.evaluate(() => ({
  sections: [...document.querySelectorAll('.proj-main > .proj-sec')].map((x) => x.id),
  chips: [...document.querySelectorAll('[data-e2e="proj-jump"]')].map((b) => b.textContent),
  roles: [...document.querySelectorAll('[data-e2e="proj-role"] strong')].map((x) => x.textContent),
  about: document.querySelector('[data-e2e="personal-about"]')?.textContent ?? '',
  overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
}));
check('个人空间页只列用得上的：这里能做什么、只有协调助手（执行器和模型能改）、对话；没有授权、工作方式、常驻进程', personalPage.sections.join() === 'proj-about,proj-assistants,proj-status' && personalPage.chips.join() === '这里能做什么,助手,现况' && personalPage.roles.join() === '协调助手' && personalPage.about.includes('不改文件') && personalPage.overflow <= 0, JSON.stringify(personalPage));

// ---- 用量（AU-11） ----
await goShown('#/usage?by=task');
const usage = await page.evaluate(() => ({
  range: document.querySelector('[data-e2e="usage-range"][aria-pressed="true"]')?.dataset.range,
  by: document.querySelector('[data-e2e="usage-by"]')?.value,
  cost: document.querySelector('[data-e2e="usage-cost"]')?.textContent ?? '',
  kickoff: document.querySelector('[data-e2e="usage-kickoff"]')?.textContent ?? '',
  rows: [...document.querySelectorAll('[data-e2e="usage-row"]')].map((r) => ({ category: r.dataset.category, href: r.querySelector('[data-e2e="usage-link"]')?.getAttribute('href') ?? null, cost: r.lastElementChild?.textContent })),
  models: [...document.querySelectorAll('[data-e2e="usage-model"] option')].map((o) => o.textContent),
  note: document.querySelector('[data-e2e="usage-note"]')?.textContent ?? '',
  figures: [...document.querySelectorAll('.usage-figure')].map((f) => f.firstElementChild?.textContent),
  heads: [...document.querySelectorAll('.usage-rows th')].map((t) => t.textContent),
  cacheWrite: document.querySelector('[data-e2e="usage-row"] td:nth-child(6)')?.textContent ?? '',
  overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  internal: /tester|claude|codex_|kickoff/.test(document.querySelector('.usage-page')?.textContent ?? ''),
}));
check(
  '用量页：默认近 7 天；合计写「已知费用合计 $X，覆盖 a/b 次运行」，开工会单写一句；多的在前，任务点回任务、对话点回对话；没金额的写未上报；口径写在页面上',
  usage.range === '7d' && usage.by === 'task' && usage.cost.startsWith('已知费用合计 $41.29，覆盖 38/64 次运行') && usage.kickoff.startsWith('其中开工会 6 次') &&
    usage.rows[0].href === '#/task/task1' && usage.rows.some((r) => r.href === '#/chat?session=s1') && usage.rows.some((r) => r.category === 'kickoff') && usage.rows.some((r) => r.cost === '未上报') &&
    usage.models.join() === '全部模型,opus,gpt-5.5-codex,执行器默认（没回报具体模型）' && usage.note.includes('订阅登录时不等于') && usage.overflow <= 0 && !usage.internal,
  JSON.stringify(usage),
);
// 开工后的来回（AU-13 衡量）：两组、退回三种（你退回单列）、反问；开过的那组旁边写开工会花了多少；口径写明按任务创建时间
const reworkCard = () =>
  page.evaluate(() => ({
    heads: [...document.querySelectorAll('.usage-rework-rows th')].map((t) => t.textContent),
    rows: [...document.querySelectorAll('[data-e2e="rework-row"]')].map((r) => [...r.children].map((c) => c.textContent)),
    few: [...document.querySelectorAll('[data-e2e="rework-few"]')].map((t) => t.closest('tr')?.dataset.kickoff),
    cost: document.querySelector('[data-e2e="rework-kickoff-cost"]')?.textContent ?? null,
    unknown: document.querySelector('[data-e2e="rework-unknown"]')?.textContent ?? null,
    note: document.querySelector('[data-e2e="rework-note"]')?.textContent ?? '',
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }));
const reworkBoth = await reworkCard();
check(
  '开工后的来回：两组都有数时各一行，审阅退回 / 检查没过自动退回 / 你退回三种分开、写合计和平均；开过的那组下面写开工会花了多少；改版前没记是谁的另写一句；口径写按任务创建时间',
  reworkBoth.heads.join() === ',任务,审阅退回,检查没过自动退回,你退回,助手问协调助手' &&
    reworkBoth.rows[0].join('|') === '开过开工会|8|3 次 · 平均 0.4|2 次 · 平均 0.3|1 次 · 平均 0.1|4 次 · 平均 0.5' &&
    reworkBoth.rows[1].join('|') === '没开开工会|12|14 次 · 平均 1.2|6 次 · 平均 0.5|5 次 · 平均 0.4|19 次 · 平均 1.6' &&
    reworkBoth.few.length === 0 && reworkBoth.cost?.startsWith('开过的那组，开工会花了 6 次运行：输入 17.2 万、输出 1.6 万，已知费用合计 $1.39，覆盖 4/6 次运行') &&
    reworkBoth.unknown === '另有 3 次退回是改版前的，当时没记是谁退回的，没算进上面三种。' && reworkBoth.note.includes('按任务创建时间') && reworkBoth.note.includes('开工会里的提问不算') && reworkBoth.overflow <= 0,
  JSON.stringify(reworkBoth),
);
const savedRework = await page.evaluate(() => structuredClone(window.paldock.__f['usage.rework']));
await page.evaluate(() => {
  const r = window.paldock.__f['usage.rework'];
  r.withKickoff = { ...r.withKickoff, tasks: 0, reviewerReworks: 0, checkReworks: 0, userReworks: 0, asks: 0, kickoffUsage: { ...r.withKickoff.kickoffUsage, runs: 0 } };
  r.withoutKickoff = { ...r.withoutKickoff, tasks: 3, reviewerReworks: 2, checkReworks: 0, userReworks: 4, unknownReworks: 0, asks: 1 };
});
await goShown('#/usage?by=project');
await goShown('#/usage?by=task');
const reworkOne = await reworkCard();
check(
  '开工后的来回：只有一组有任务时另一组写「—」、不写开工会花费；任务少于 5 个标「任务太少，仅供参考」；你退回的单列不并进审阅',
  reworkOne.rows[0].join('|') === '开过开工会|0|—|—|—|—' && reworkOne.rows[1].join('|') === '没开开工会任务太少，仅供参考|3|2 次 · 平均 0.7|0 次 · 平均 0.0|4 次 · 平均 1.3|1 次 · 平均 0.3' &&
    reworkOne.few.join() === 'false' && reworkOne.cost === null && reworkOne.unknown === null,
  JSON.stringify(reworkOne),
);
await page.evaluate(() => {
  const r = window.paldock.__f['usage.rework'];
  r.withoutKickoff = { ...r.withoutKickoff, tasks: 0, reviewerReworks: 0, userReworks: 0, asks: 0 };
});
await goShown('#/usage?by=project');
await goShown('#/usage?by=task');
const reworkNone = await page.evaluate(() => ({ empty: document.querySelector('[data-e2e="usage-rework"] .empty')?.textContent ?? null, rows: document.querySelectorAll('[data-e2e="rework-row"]').length }));
check('开工后的来回：两组都没有任务时只写一句，不出空表', reworkNone.empty === '这段时间没有建过两步以上的计划任务。' && reworkNone.rows === 0, JSON.stringify(reworkNone));
await page.evaluate((v) => (window.paldock.__f['usage.rework'] = v), savedRework);
await page.selectOption('[data-e2e="usage-model"]', '-');
await page.waitForFunction(() => location.hash.includes('model=-'));
await page.click('[data-e2e="usage-range"][data-range="custom"]');
await page.waitForFunction(() => location.hash.includes('range=custom'));
const customHash = await page.evaluate(() => location.hash);
await goShown('#/usage?by=member');
const memberRows = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('[data-e2e="usage-row"]')].map((r) => [r.querySelector('td')?.textContent ?? '', !!r.querySelector('[data-e2e="usage-link"]')])));
const costHead = await page.evaluate(() => [...document.querySelectorAll('.usage-rows th')].at(-1)?.textContent);
check('用量页按成员：没记成员的两行（对话里的回合、当时未记录成员）不是链接；费用的表头写「执行器估算」', memberRows['对话里的回合'] === false && memberRows['当时未记录成员'] === false && Object.values(memberRows).filter(Boolean).length === 2 && costHead === '已知费用（执行器估算）', JSON.stringify({ memberRows, costHead }));
check(
  '用量页：缓存写入和缓存命中分开列（合计一格、表里一列），口径写明单列',
  usage.figures.includes('缓存写入') && usage.heads.join() === '任务,运行,输入,输出,缓存命中,缓存写入,已知费用（执行器估算）' && usage.cacheWrite === '48.8 万' && usage.note.includes('缓存写入单列'),
  JSON.stringify({ figures: usage.figures, heads: usage.heads, cacheWrite: usage.cacheWrite }),
);
check('用量页：筛选和范围记在地址里；切到自定义先填上刚才看的那 7 天', /model=-/.test(customHash) && /from=\d{4}-\d{2}-\d{2}/.test(customHash) && /to=\d{4}-\d{2}-\d{2}/.test(customHash) && /by=task/.test(customHash), customHash);

// ---- 待办页（P5-01）：四栏、今天按宿主给的次序、周期提醒只有停掉、操作发出去的参数、交办只列项目、窄窗口不横向滚动 ----
stage('待办页');
await page.evaluate(() => {
  window.__todoCalls = [];
  const request = window.paldock.request;
  window.paldock.request = (name, args) => (name.startsWith('todo.') && name !== 'todo.board' && window.__todoCalls.push({ name, args }), request(name, args));
});
await goShown('#/todos');
const todoPage = await page.evaluate(() => {
  const col = (key) => document.querySelector(`[data-e2e="todo-col-${key}"]`);
  const titles = (el) => [...(el?.querySelectorAll('.todo-title') ?? [])].map((t) => t.textContent);
  const card = (id) => document.querySelector(`[data-todo="${id}"]`);
  const acts = (id) => [...(card(id)?.querySelectorAll(':scope > .todo-actions > button') ?? [])].map((b) => b.textContent);
  const main = document.querySelector('main');
  return {
    counts: ['today', 'upcoming', 'parked', 'closed'].map((k) => col(k)?.querySelector('.todo-count')?.textContent),
    today: titles(col('today')?.querySelector('.todo-ordered')),
    confirm: titles(document.querySelector('[data-e2e="todo-confirm"]')),
    reasons: card('td1')?.querySelector('.todo-reason')?.textContent ?? '',
    recurring: acts('td2'),
    recurringLater: acts('td9'),
    confirmActs: acts('td6'),
    stop: [...(card('td2')?.querySelectorAll('.todo-more button.danger') ?? [])].map((b) => b.textContent),
    plain: acts('td5'),
    date: document.querySelector('[data-e2e="todo-date"]')?.textContent ?? '',
    layout: (() => {
      const box = (k) => col(k)?.getBoundingClientRect();
      return { todayLeft: box('today').left, othersLeft: ['upcoming', 'parked', 'closed'].map((k) => box(k).left), stacked: box('upcoming').top < box('parked').top && box('parked').top < box('closed').top };
    })(),
    closed: acts('td12'),
    attention: card('td4')?.querySelector('[data-e2e="todo-task"]')?.className ?? '',
    taskHref: card('td4')?.querySelector('[data-e2e="todo-task"] a')?.getAttribute('href') ?? null,
    delegateClosed: !card('td4')?.querySelector('[data-e2e="todo-delegate-project"]') && !!card('td4')?.querySelector('[data-e2e="todo-delegate-open"]'),
    missedOpen: document.querySelector('[data-e2e="todo-missed"]')?.open ?? null,
    overflow: main.scrollWidth - main.clientWidth,
    cardsFit: [...document.querySelectorAll('.todo-card')].every((c) => c.scrollWidth <= c.clientWidth + 1),
    internal: /waiting_|postponed|cancelled|succeeded|\btd\d|todo_/.test(document.querySelector('.todo-page')?.textContent ?? ''),
  };
});
check(
  '待办页：四栏带条数，页头只写今天的日子；今天按宿主给的次序和依据，等你确认在今天顶上（确认完成、还没好）；周期提醒今天要响的是「这次做了」、不在今天的没有主按钮、停掉在更多里；了结的只有「重新打开」',
  todoPage.counts.join() === '6,3,2,2' && todoPage.today.join('|') === '整理第四季度报销单据，把出差的火车票、住宿发票和打车记录按项目分开，周五前交给财务|吃药|给房东回消息|首页导航改成两级菜单|买牛奶' &&
    todoPage.confirm.join() === '核对体检报告里的几项指标，看要不要复查' && todoPage.reasons === '你置顶的，明天截止，标了重要' &&
    todoPage.recurring.join() === '这次做了' && todoPage.recurringLater.join() === '' && todoPage.stop.join() === '停掉' && todoPage.confirmActs.join() === '确认完成,还没好' &&
    todoPage.plain.join() === '完成' && todoPage.closed.join() === '重新打开' && todoPage.date === '今天 12 月 17 日（周四）',
  JSON.stringify(todoPage),
);
await page.click('[data-todo="td4"] .todo-more summary');
await page.click('[data-todo="td4"] [data-e2e="todo-delegate-open"]');
const delegate = await page.evaluate(() => {
  const select = document.querySelector('[data-todo="td4"] [data-e2e="todo-delegate-project"]');
  return { projects: [...(select?.options ?? [])].map((o) => o.textContent), chosen: select?.value ?? null };
});
check(
  '待办页：交办的任务失败了标出来、能点到任务页；交办默认收着，点开只列项目（没有个人空间），项目里的待办默认选自己的项目；有重要的错过提醒时那一块展开；没有内部名字、不横向滚动、长标题换行',
  todoPage.attention.includes('attention') && todoPage.taskHref === '#/task/task1' && todoPage.delegateClosed && delegate.projects.join() === 'PalDock,博客' && delegate.chosen === 'w1' && todoPage.missedOpen === true && !todoPage.internal && todoPage.overflow <= 0 && todoPage.cardsFit,
  JSON.stringify({ todoPage, delegate }),
);
check('待办页 1280 宽：两栏，今天占左边一整列，其余三栏在右边竖着叠', todoPage.layout.othersLeft.every((x) => x > todoPage.layout.todayLeft + 100) && todoPage.layout.stacked, JSON.stringify(todoPage.layout));
await page.click('[data-todo="td5"] [data-act="done"]');
await page.waitForFunction(() => { const n = document.querySelector('[data-e2e="todo-notice"]'); return n && !n.hidden && n.textContent; });
// 回执固定在视野里：往下翻着点的也看得见
const toast = await page.evaluate(() => {
  const n = document.querySelector('[data-e2e="todo-notice"]');
  const r = n.getBoundingClientRect();
  return { text: n.textContent, scrolled: document.querySelector('main').scrollTop, inView: r.top >= 0 && r.bottom <= innerHeight && r.height > 0 };
});
check('待办页：往下翻着点完成，回执固定在窗口里看得见', toast.inView && toast.scrolled > 0 && toast.text === '好，「买牛奶」标成完成了；提醒也停了。', JSON.stringify(toast));
const snoozeOptions = await page.evaluate(() => [...document.querySelectorAll('[data-todo="td5"] [data-e2e="todo-snooze"] option')].map((o) => [o.textContent, o.value]));
await page.selectOption('[data-todo="td5"] [data-e2e="todo-snooze"]', 'pick');
const picker = await page.evaluate(() => !!document.querySelector('[data-todo="td5"] [data-e2e="todo-snooze-pick"]'));
await page.selectOption('[data-todo="td3"] [data-e2e="todo-snooze"]', snoozeOptions.find(([label]) => label === '明早 09:00')[1]);
await page.fill('[data-e2e="todo-add"]', '提醒我明天下午三点交报告');
await page.click('.todo-add button');
await page.waitForFunction(() => window.__todoCalls.length >= 3);
const todoCalls = await page.evaluate(() => ({ calls: window.__todoCalls, notice: document.querySelector('[data-e2e="todo-notice"]')?.textContent, input: document.querySelector('[data-e2e="todo-add"]')?.value }));
check(
  '待办页：完成、稍后提醒（明早 09:00，本机时间写法）、快速输入发出去的参数对；回执显示在上面，记下了就清空输入框；「自己选时间…」才出时间框',
  todoCalls.calls[0]?.name === 'todo.act' && todoCalls.calls[0].args.action === 'done' && todoCalls.calls[0].args.todoId === 'td5' && todoCalls.calls[0].args.expectedVersion === 1 &&
    todoCalls.calls[1]?.args.action === 'snooze' && /^\d{4}-\d{2}-\d{2} 09:00$/.test(todoCalls.calls[1].args.at) &&
    todoCalls.calls[2]?.name === 'todo.add' && todoCalls.calls[2].args.text === '提醒我明天下午三点交报告' && todoCalls.notice === '记下了：买牛奶（记在个人待办）。' && todoCalls.input === '' && picker,
  JSON.stringify({ todoCalls, snoozeOptions, picker }),
);
await page.setViewportSize({ width: 860, height: 800 });
await goShown('#/usage');
await goShown('#/todos');
// 任务页反查：交办出来的任务在右栏最上面写来自哪条待办，没交办的不写
await goShown('#/task/task1');
const origin = await page.evaluate(() => ({ text: document.querySelector('[data-e2e="todo-origin"]')?.textContent ?? null, href: document.querySelector('[data-e2e="todo-origin"] a')?.getAttribute('href') ?? null }));
await goShown('#/task/task3');
const noOrigin = await page.evaluate(() => !document.querySelector('[data-e2e="todo-origin"]'));
check('任务页反查待办：交办出来的写「来自你的待办」能点回待办页；不是交办的不写', origin.text === '来自你的待办：「首页导航改成两级菜单」（进行中）' && origin.href === '#/todos' && noOrigin, JSON.stringify({ origin, noOrigin }));
// 项目页「这个项目的待办」（监督 12-18 定）：只读，今天的在前带依据，其余按最早的日子，一条一行；没有操作按钮；底下去待办页
await goShown('#/project?ws=w1');
const projTodos = await page.evaluate(() => {
  const box = document.querySelector('[data-e2e="proj-todos"]');
  return {
    groups: [...(box?.querySelectorAll('.proj-todo-group') ?? [])].map((g) => g.textContent),
    rows: [...(box?.querySelectorAll('[data-e2e="proj-todo"]') ?? [])].map((r) => r.textContent),
    controls: box?.querySelectorAll('button, input, select, textarea').length ?? -1,
    link: box?.querySelector('[data-e2e="proj-todos-link"]')?.getAttribute('href') ?? null,
    jumpAfterStatus: [...document.querySelectorAll('.proj-main > .proj-sec')].map((x) => x.id).slice(1, 3).join(),
  };
});
await goShown('#/project?ws=w2');
const projNoTodos = await page.evaluate(() => document.querySelector('[data-e2e="proj-todos"]')?.textContent ?? null);
check(
  '项目页「这个项目的待办」：只读、没有操作按钮；今天的在前带依据，其余按最早的日子，一条一行写状态和日子；底下「去待办页」；没有的写一句',
  projTodos.groups.join() === '今天 2,其余 3' && projTodos.rows[0]?.startsWith('首页导航改成两级菜单进行中') && projTodos.rows[0].includes('推过来的') &&
    projTodos.rows[1]?.includes('今天截止') && projTodos.rows[2]?.includes('做') && projTodos.rows[3]?.includes('等别人') && projTodos.rows[4]?.includes('下次提醒') &&
    projTodos.controls === 0 && projTodos.link === '#/todos' && projTodos.jumpAfterStatus === 'proj-status,proj-todos' && projNoTodos?.startsWith('这个项目现在没有待办。'),
  JSON.stringify({ projTodos, projNoTodos }),
);
// 项目页「记忆」块（P5-12，设计 Q4）：待办下面；决定在前，来源一行带「去原消息」；还在写的不给按钮；改口前的收起；候选确认了才算
await goShown('#/project?ws=w1');
const memBlock = await page.evaluate(() => {
  const box = document.getElementById('proj-memory');
  return {
    after: [...document.querySelectorAll('.proj-main > .proj-sec')].map((x) => x.id).join().includes('proj-todos,proj-memory'),
    jump: [...document.querySelectorAll('[data-e2e="proj-jump"]')].some((b) => b.dataset.target === 'memory' && b.textContent === '记忆'),
    state: box?.querySelector('[data-e2e="memory-state"]')?.textContent ?? null,
    items: [...(box?.querySelectorAll('[data-e2e="memory-item"]') ?? [])].map((c) => ({ title: c.querySelector('.todo-title-row')?.textContent, buttons: [...c.querySelectorAll('button')].map((b) => b.textContent), link: c.querySelector('[data-e2e="memory-source-link"]')?.getAttribute('href') ?? null })),
    old: box?.querySelector('[data-e2e="memory-old"] summary')?.textContent ?? null,
    oldOpen: box?.querySelector('[data-e2e="memory-old"]')?.open ?? null,
    candidate: box?.querySelector('[data-e2e="memory-candidate"]')?.textContent ?? null,
    empty: !!box?.querySelector('[data-e2e="memory-empty"]'),
    clear: box?.querySelector('[data-e2e="memory-clear"]')?.textContent ?? null,
  };
});
check(
  '项目页「记忆」块：在待办下面、跳转条有「记忆」；记忆进程状态一句；决定在前带来源和「去原消息」，每条「改」「忘掉」；还在写的那条没有按钮；改口前的收在「已改口 1 条」；候选写依据、「确认」「不要」；底部「清掉这个项目的记忆…」',
  memBlock.after && memBlock.jump && memBlock.state === '记忆进程：正常。' && memBlock.items.length === 3 && memBlock.items[0].title.startsWith('决定记账本决定用 SQLite') && memBlock.items[0].link?.startsWith('#/chat') &&
    memBlock.items[0].buttons.join() === '改,忘掉' && memBlock.items[2].title.includes('还在写') && memBlock.items[2].buttons.length === 0 && memBlock.old?.startsWith('已改口 1 条') && memBlock.oldOpen === false &&
    memBlock.candidate?.includes('依据：「导出的表格用 Excel 打开别乱码」') && memBlock.candidate.includes('确认') && memBlock.candidate.includes('不要') && !memBlock.empty && memBlock.clear === '清掉这个项目的记忆…',
  JSON.stringify(memBlock),
);
// 忘掉多问一句；清掉两步，第二步输入项目名才能点
await page.evaluate(() => {
  window.__memCalls = [];
  const original = window.paldock.request;
  window.__memOriginal = original;
  window.paldock.request = (name, args) => (name.startsWith('memory.') && name !== 'memory.page' && window.__memCalls.push({ name, args }), original(name, args));
});
await page.click('[data-memory="mm2"] [data-act="ask-forget"]');
const askForget = await page.evaluate(() => ({ confirm: document.querySelector('[data-memory="mm2"] [data-e2e="memory-forget-confirm"]')?.textContent ?? null, calls: window.__memCalls.length }));
await page.click('[data-memory="mm2"] [data-act="forget"]');
await page.waitForTimeout(300);
await page.click('[data-e2e="memory-clear"]');
const clearSteps = { first: await page.evaluate(() => ({ text: document.querySelector('[data-e2e="memory-clear-dialog"] p')?.textContent ?? null, all: document.querySelector('[data-e2e="memory-clear-dialog"]')?.textContent ?? '', go: document.querySelector('[data-e2e="memory-clear-go"]')?.hidden ?? null })) };
await page.click('[data-e2e="memory-clear-next"]');
await page.fill('[data-e2e="memory-clear-name"]', '博客');
clearSteps.wrong = await page.evaluate(() => document.querySelector('[data-e2e="memory-clear-go"]').disabled);
await page.fill('[data-e2e="memory-clear-name"]', 'PalDock');
clearSteps.right = await page.evaluate(() => document.querySelector('[data-e2e="memory-clear-go"]').disabled);
await page.click('[data-e2e="memory-clear-go"]');
await page.waitForTimeout(300);
const memCalls = await page.evaluate(() => ({ calls: window.__memCalls, notice: document.querySelector('[data-e2e="pref-notice"]')?.textContent ?? null, dialog: !!document.querySelector('[data-e2e="memory-clear-dialog"]') }));
await page.evaluate(() => (window.paldock.request = window.__memOriginal));
check(
  '项目页「记忆」：忘掉先问「忘掉了找不回来」（换版本时的备份里还有的写哪天自动清掉）再发；清掉第一步写清清什么、不清什么（含 PalDock 数据库备份那句），第二步项目名对上才能点，发出去的参数对，回执显示、对话框收起',
  askForget.confirm?.includes('忘掉了找不回来') && askForget.confirm.includes('对话里的原话、已经发给助手的内容不清。') && clearSteps.first.all.includes('PalDock 记下的发给助手的内容里已经发过的也不清') && /换版本时留的记忆库备份里还有，\d+ 月 \d+ 日自动清掉。/.test(askForget.confirm) && askForget.calls === 0 && memCalls.calls[0]?.name === 'memory.forget' && JSON.stringify(memCalls.calls[0].args) === '{"workspaceId":"w1","ids":["mm2"]}' &&
    clearSteps.first.text?.startsWith('会清掉这个项目的全部记忆') && clearSteps.first.all.includes('换版本时留的记忆库备份里这个项目的文件一起删') && clearSteps.first.all.includes('可能还有当时排队等写的原文和候选') && clearSteps.first.go === true && clearSteps.wrong === true && clearSteps.right === false &&
    memCalls.calls[1]?.name === 'memory.clear' && memCalls.calls[1].args.confirmName === 'PalDock' && memCalls.notice === '清掉了这个项目的 4 条记忆。' && !memCalls.dialog,
  JSON.stringify({ askForget, clearSteps, memCalls }),
);
// 空的写怎么记；macOS（用不了）只写一句原因，没有按钮
await goShown('#/project?ws=w2');
const memEmpty = await page.evaluate(() => document.querySelector('[data-e2e="memory-empty"]')?.textContent ?? null);
const savedMem = await page.evaluate(() => structuredClone(window.paldock.__f['memory.page:w1']));
await page.evaluate((v) => (window.paldock.__f['memory.page:w1'] = { ...v, stateText: '这一版 macOS 上没有项目记忆', writable: false, items: [], candidates: [] }), savedMem);
await goShown('#/project?ws=w1');
const memMac = await page.evaluate(() => ({ text: document.getElementById('proj-memory')?.textContent ?? null, controls: document.getElementById('proj-memory')?.querySelectorAll('button, textarea, input').length ?? -1 }));
await page.evaluate((v) => (window.paldock.__f['memory.page:w1'] = v), savedMem);
check(
  '项目页「记忆」：空的写「这个项目还没有记忆…个人空间里说的进偏好；接了群的对话这一版不读也不写」；macOS 上只写「这一版 macOS 上没有项目记忆」，没有可点的',
  memEmpty === '这个项目还没有记忆。在这个项目的对话里说「记住，…」就会记在这里；个人空间里说的进偏好，不进这里；接了群的对话这一版不读也不写记忆。' && memMac.text?.endsWith('这一版 macOS 上没有项目记忆。') && memMac.controls === 0,
  JSON.stringify({ memEmpty, memMac }),
);
// 窄窗口跳转条折成几行：点「待办」，那一块的标题停在跳转条下面看得见（让开的高度按跳转条实际的高度，不写死）
await goShown('#/project?ws=w1');
await page.click('[data-e2e="proj-jump"][data-target="todos"]');
await page.waitForTimeout(700);
const narrowJump = await page.evaluate(() => {
  const bar = document.querySelector('.proj-jump').getBoundingClientRect();
  const title = document.getElementById('proj-todos-title').getBoundingClientRect();
  return { barHeight: Math.round(bar.height), gap: Math.round(title.top - bar.bottom) };
});
check('项目页窄窗口：跳转条折行后点「待办」，块标题不被跳转条盖住', narrowJump.barHeight > 84 && narrowJump.gap >= 0 && narrowJump.gap < 60, JSON.stringify(narrowJump));
await goShown('#/todos');
const todoNarrow = await page.evaluate(() => ({
  overflow: document.querySelector('main').scrollWidth - document.querySelector('main').clientWidth,
  cols: getComputedStyle(document.querySelector('.todo-board')).gridTemplateColumns.split(' ').length,
  cardsFit: [...document.querySelectorAll('.todo-card')].every((c) => c.scrollWidth <= c.clientWidth + 1),
  rightOfToday: ['upcoming', 'parked', 'closed'].every((k) => document.querySelector(`[data-e2e="todo-col-${k}"]`).getBoundingClientRect().left > document.querySelector('[data-e2e="todo-col-today"]').getBoundingClientRect().right),
}));
check('待办页窄窗口（860）：两栏，今天在左、其余在右竖着叠，不横向滚动，卡片里没有东西撑出框', todoNarrow.overflow <= 0 && todoNarrow.cols === 2 && todoNarrow.rightOfToday && todoNarrow.cardsFit, JSON.stringify(todoNarrow));
await page.setViewportSize({ width: 1280, height: 800 });
const savedBoard = await page.evaluate(() => structuredClone(window.paldock.__f['todo.board']));
await page.evaluate((v) => (window.paldock.__f['todo.board'] = v), emptyTodoBoard);
await goShown('#/usage');
await goShown('#/todos');
const todoEmpty = await page.evaluate(() => ({ text: document.querySelector('[data-e2e="todo-empty"]')?.textContent ?? null, board: !!document.querySelector('.todo-board'), add: !!document.querySelector('[data-e2e="todo-add"]') }));
check('待办页一条都没有：不出四个空栏，写一句怎么开始，快速输入还在', todoEmpty.text?.includes('提醒我') && todoEmpty.text.includes('记一下') && !todoEmpty.board && todoEmpty.add, JSON.stringify(todoEmpty));
await page.evaluate((v) => (window.paldock.__f['todo.board'] = v), savedBoard);

// ---- 偏好页（P5-04，监督 12-18 G1–G8）：分组、按级别、各种卡片的按钮、没发给助手、来源、按地方筛、改字 / 改时段 / 加时段发的参数、窄窗口、空页 ----
stage('偏好页');
await page.evaluate(() => {
  window.__prefCalls = [];
  const request = window.paldock.request;
  window.paldock.request = (name, args) => ((name.startsWith('pref.') || name.startsWith('personal.')) && name !== 'pref.page' && window.__prefCalls.push({ name, args }), request(name, args));
});
await goShown('#/settings/prefs');
const prefCard = () =>
  page.evaluate(() => {
    const card = (id) => document.querySelector(`[data-pref="${id}"]`);
    const acts = (id) => [...(card(id)?.querySelectorAll(':scope > .todo-actions > button') ?? [])].map((b) => b.textContent);
    const col = (k) => document.querySelector(`[data-e2e="pref-col-${k}"]`);
    const main = document.querySelector('main');
    return {
      nav: [...document.querySelectorAll('.set-nav a')].filter((a) => a.getAttribute('href') === '#/settings/prefs').map((a) => a.textContent),
      count: document.querySelector('[data-e2e="pref-count"]')?.textContent,
      places: [...document.querySelectorAll('[data-e2e="pref-place"]')].map((a) => `${a.textContent}${a.getAttribute('aria-current') ? '*' : ''}`),
      cols: ['active', 'candidates', 'paused'].map((k) => col(k)?.querySelector('.todo-count')?.textContent),
      levels: [...(col('active')?.querySelectorAll('.pref-level') ?? [])].map((h) => h.firstChild.textContent),
      acts: Object.fromEntries(['pf1', 'pf2', 'pf5', 'pf6', 'pf8', 'pf9', 'pf10', 'pf11'].map((id) => [id, acts(id).join()])),
      notSent: [...document.querySelectorAll('[data-e2e="pref-notsent"]')].map((n) => n.closest('[data-pref]').dataset.pref),
      link: card('pf1')?.querySelector('[data-e2e="pref-source-link"]')?.getAttribute('href') ?? null,
      noLink: !card('pf2')?.querySelector('[data-e2e="pref-source-link"]'),
      guessed: card('pf3')?.textContent.includes('助手按你这句话记的') ?? false,
      rule: card('pf2')?.textContent.includes('时段：每周一到周五 09:00–12:00') ?? false,
      oldOpen: document.querySelector('[data-e2e="pref-old"]')?.open ?? null,
      addRule: !!document.querySelector('[data-e2e="pref-add-rule"]'),
      sideRight: col('candidates').getBoundingClientRect().left > col('active').getBoundingClientRect().right,
      overflow: main.scrollWidth - main.clientWidth,
      cardsFit: [...document.querySelectorAll('.pref-card')].every((c) => c.scrollWidth <= c.clientWidth + 1),
      internal: /notify\.|quiet|silent|project_rule|\bpf\d|\bsession\b|\blong\b|superseded|candidate/.test(document.querySelector('.pref-page')?.textContent ?? ''),
    };
  });
const prefs = await prefCard();
check(
  '偏好页：设置左栏有「偏好」；生效 / 候选 / 暂停带条数，生效按会话、项目、长期分小标题；宽窗口候选和暂停在右边',
  prefs.nav.join() === '偏好' && prefs.count === '7 条生效 · 1 条候选等你确认' && prefs.places.join() === '全部*,个人空间,PalDock,博客' && prefs.cols.join() === '7,1,1' && prefs.levels.join() === '会话,项目,长期' && prefs.sideRight,
  JSON.stringify(prefs),
);
check(
  '偏好页按钮（G1/G2）：文字的改字、暂停、删除；通知时段改时段；「先别催」只能删；私事多「所有项目也用」；暂停的恢复；候选确认 / 不要；已替换、已过期的只能删',
  prefs.acts.pf1 === '改字,暂停,删除' && prefs.acts.pf2 === '改时段,暂停,删除' && prefs.acts.pf5 === '删除' && prefs.acts.pf6 === '改字,暂停,所有项目也用,删除' &&
    prefs.acts.pf8 === '恢复,改字,删除' && prefs.acts.pf9 === '确认,不要' && prefs.acts.pf10 === '删除' && prefs.acts.pf11 === '删除' && prefs.addRule,
  JSON.stringify(prefs.acts),
);
check(
  '偏好页：超长没发给助手的那条标出来；来源有原消息的能点过去（带消息号），飞书来的不带链接；助手记的写明；时段写全；已替换 · 已过期默认收着；没有内部名字、不横向滚动、卡片不撑出框',
  prefs.notSent.join() === 'pf7' && prefs.link === '#/chat?session=s1&msg=3' && prefs.noLink && prefs.guessed && prefs.rule && prefs.oldOpen === false && !prefs.internal && prefs.overflow <= 0 && prefs.cardsFit,
  JSON.stringify(prefs),
);
// 恢复、改字、改时段、加一条通知时段：发出去的参数对，回执显示
await page.click('[data-pref="pf8"] [data-act="resume"]');
await page.waitForFunction(() => window.__prefCalls.length >= 1);
const prefNotice = await page.waitForFunction(() => { const n = document.querySelector('[data-e2e="pref-notice"]'); return n && !n.hidden && n.textContent; }).then((h) => h.jsonValue());
await page.click('[data-pref="pf1"] [data-act="edit"]');
await page.fill('[data-pref="pf1"] textarea.pref-edit', '这个对话里汇报先给结论');
const editCount = await page.$eval('[data-pref="pf1"] .pref-edit-hint', (p) => p.textContent);
await page.click('[data-pref="pf1"] .pref-form button.primary');
await page.waitForFunction(() => window.__prefCalls.length >= 2 && !document.querySelector('[data-pref="pf1"] textarea'));
await page.click('[data-pref="pf2"] [data-act="edit"]');
const ruleShown = await page.evaluate(() => {
  const f = document.querySelector('[data-pref="pf2"] [data-e2e="pref-rule-form"]');
  return { values: [...(f?.querySelectorAll('input, select') ?? [])].map((x) => x.value), where: !!f?.querySelector('select[aria-label="管哪里"]') };
});
await page.fill('[data-pref="pf2"] input[aria-label="结束"]', '11:30');
await page.click('[data-pref="pf2"] [data-e2e="pref-rule-form"] button.primary');
await page.waitForFunction(() => window.__prefCalls.length >= 3);
await page.click('[data-e2e="pref-add-rule"]');
const addWhere = await page.evaluate(() => {
  const s = document.querySelector('[data-e2e="pref-col-active"] > [data-e2e="pref-rule-form"] select[aria-label="管哪里"]');
  return { options: [...(s?.options ?? [])].map((o) => o.textContent), chosen: s?.value ?? null };
});
await page.click('[data-e2e="pref-col-active"] > [data-e2e="pref-rule-form"] button.primary');
await page.waitForFunction(() => window.__prefCalls.length >= 4);
const prefCalls = await page.evaluate(() => window.__prefCalls);
const [resume, editText, editRule, addRule] = prefCalls;
check(
  '偏好页：恢复、改字（就在卡片里，数字数）、改时段（带原来的值，不能改管哪里）、加一条通知时段（管哪里只列长期和项目，默认长期）发出去的参数对，回执显示',
  resume?.name === 'pref.act' && resume.args.id === 'pf8' && resume.args.action === 'resume' && resume.args.expectedVersion === 1 && prefNotice === '「周报写短一点」恢复了。' &&
    editText?.name === 'pref.edit' && editText.args.id === 'pf1' && editText.args.text === '这个对话里汇报先给结论' && editCount.includes('还能写 289 字') &&
    ruleShown.values.join() === '09:00,12:00,workday,quiet' && !ruleShown.where &&
    editRule?.name === 'pref.rule' && editRule.args.id === 'pf2' && editRule.args.expectedVersion === 1 && editRule.args.from === '09:00' && editRule.args.to === '11:30' && editRule.args.days === 'workday' && editRule.args.tier === 'quiet' &&
    addWhere.options.join() === '长期（所有项目）,只管项目「PalDock」,只管项目「博客」' && addWhere.chosen === 'long' &&
    addRule?.name === 'pref.rule' && addRule.args.workspaceId === null && addRule.args.id === undefined && addRule.args.from === '14:00' && addRule.args.to === '16:00',
  JSON.stringify({ prefCalls, prefNotice, editCount, ruleShown, addWhere }),
);
// 按地方筛（G4）：只列那里拿到的，其余折成一行；加时段默认管这个项目
await goShown('#/settings/prefs?place=w1');
await page.click('[data-e2e="pref-add-rule"]');
const prefW1 = await page.evaluate(() => {
  const more = document.querySelector('[data-e2e="pref-nothere"]');
  return {
    places: [...document.querySelectorAll('[data-e2e="pref-place"]')].filter((a) => a.getAttribute('aria-current')).map((a) => a.textContent),
    active: document.querySelectorAll('[data-e2e="pref-col-active"] .pref-level-group [data-pref]').length,
    more: more?.querySelector('summary')?.textContent ?? null,
    moreOpen: more?.open ?? null,
    where: document.querySelector('[data-e2e="pref-col-active"] > [data-e2e="pref-rule-form"] select[aria-label="管哪里"]')?.value ?? null,
  };
});
await page.click('[data-e2e="pref-col-active"] > [data-e2e="pref-rule-form"] .todo-actions button:not(.primary)');
check('偏好页选了项目：生效只列那里拿到的 3 条，其余折成「另有 4 条在这里不用」默认收着；加通知时段默认只管这个项目', prefW1.places.join() === 'PalDock' && prefW1.active === 3 && prefW1.more === '另有 4 条在这里不用（私事、别的项目、别的对话）' && prefW1.moreOpen === false && prefW1.where === 'w1', JSON.stringify(prefW1));
// 监督审 f26331c：删除多一步（J6）、没填全不能保存（J4）
await goShown('#/settings/prefs');
const callsBefore = await page.evaluate(() => window.__prefCalls.length);
await page.click('[data-pref="pf8"] [data-act="ask-delete"]');
const askDelete = await page.$eval('[data-pref="pf8"] [data-e2e="pref-delete-confirm"]', (d) => [...d.querySelectorAll('span, button')].map((x) => x.textContent).join());
await page.click('[data-pref="pf8"] [data-act="keep"]');
const prefKept = await page.evaluate(() => ({ confirm: !!document.querySelector('[data-pref="pf8"] [data-e2e="pref-delete-confirm"]'), calls: window.__prefCalls.length }));
await page.click('[data-pref="pf8"] [data-act="ask-delete"]');
await page.click('[data-pref="pf8"] [data-act="delete"]');
await page.waitForFunction((n) => window.__prefCalls.length > n, callsBefore);
const deleted = await page.evaluate((n) => window.__prefCalls[n], callsBefore);
check(
  '偏好页删除多一步（J6）：点「删除」先问「删了找不回来。」，「不删」收回、什么都不发；「确定删除」才发删除',
  askDelete === '删了找不回来。,确定删除,不删' && !prefKept.confirm && prefKept.calls === callsBefore && deleted?.name === 'pref.act' && deleted.args.id === 'pf8' && deleted.args.action === 'delete',
  JSON.stringify({ askDelete, prefKept, deleted }),
);
await goShown('#/settings/prefs');
await page.click('[data-pref="pf1"] [data-act="edit"]');
await page.fill('[data-pref="pf1"] textarea.pref-edit', '  ');
const emptyText = await page.$eval('[data-pref="pf1"] [data-e2e="pref-edit-save"]', (b) => b.disabled);
await page.fill('[data-pref="pf1"] textarea.pref-edit', '汇报先给结论');
const filledText = await page.$eval('[data-pref="pf1"] [data-e2e="pref-edit-save"]', (b) => b.disabled);
await page.click('[data-pref="pf1"] .pref-form button:not(.primary)');
await page.click('[data-e2e="pref-add-rule"]');
const newRule = '[data-e2e="pref-col-active"] > [data-e2e="pref-rule-form"]';
await page.fill(`${newRule} input[aria-label="开始"]`, '');
const emptyFrom = await page.$eval(`${newRule} [data-e2e="pref-rule-save"]`, (b) => b.disabled);
await page.fill(`${newRule} input[aria-label="开始"]`, '13:00');
const filledFrom = await page.$eval(`${newRule} [data-e2e="pref-rule-save"]`, (b) => b.disabled);
await page.click(`${newRule} .todo-actions button:not(.primary)`);
check('偏好页没填全不能保存（J4）：改字清空、钟点空着时保存是灰的，填上就能点', emptyText && !filledText && emptyFrom && !filledFrom, JSON.stringify({ emptyText, filledText, emptyFrom, filledFrom }));
// 通知规则没写进提示时换一句（J8）；长标题收成 3 行、长原话收成 2 行，带「展开」（J12）
const longText = '给外部客户的邮件草稿都用敬语，落款写团队名，不写个人名，附件名带日期，正文先写结论再写细节，最后一段写下一步谁来做、什么时候做完。'.repeat(3);
await page.evaluate((longText) => {
  const f = structuredClone(window.paldock.__f['pref.page']);
  const pf4 = f.active.find((x) => x.id === 'pf4');
  pf4.notSent = true;
  const pf7 = f.active.find((x) => x.id === 'pf7');
  pf7.text = longText;
  pf7.source = { ...pf7.source, quote: longText };
  window.__savedPrefPage = window.paldock.__f['pref.page'];
  window.paldock.__f['pref.page'] = f;
}, longText);
await goShown('#/usage');
await goShown('#/settings/prefs');
await page.waitForTimeout(50);
const clampOf = () =>
  page.evaluate(() => {
    const boxes = [...document.querySelectorAll('[data-pref="pf7"] .pref-clamp-box')];
    // 标题的「展开」在框里；原话的在来源那一行最后（L6）
    const moreOf = (b) => b.querySelector('.pref-more') ?? b.closest('li')?.querySelector(':scope > .pref-more');
    return boxes.map((b) => ({ clamped: b.querySelector('.pref-clamp').classList.contains('clamped'), lines: Math.round(b.querySelector('.pref-clamp').clientHeight / parseFloat(getComputedStyle(b.querySelector('.pref-clamp')).lineHeight)), more: moreOf(b) ? !moreOf(b).hidden : false }));
  });
const notSentTexts = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('[data-e2e="pref-notsent"]')].map((n) => [n.closest('[data-pref]').dataset.pref, n.textContent])));
const clampBefore = await clampOf();
const shortMore = await page.evaluate(() => [...document.querySelectorAll('[data-pref="pf1"] .pref-more')].filter((b) => !b.hidden).length);
// L6：短原话不收、不另起行（来源那行一行排完）；长原话的「展开」在「· 你说的 · 桌面…」后面，是那一行最后一个
const quoteLayout = await page.evaluate(() => {
  const lineOf = (el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight));
  const shortLi = document.querySelector('[data-pref="pf1"] li .pref-clamp-box')?.closest('li');
  const longLi = document.querySelector('[data-pref="pf7"] li .pref-clamp-box')?.closest('li');
  const more = longLi?.querySelector(':scope > .pref-more');
  const how = [...(longLi?.childNodes ?? [])].findIndex((n) => n.nodeType === 3 && n.textContent.startsWith(' · '));
  return { shortLines: shortLi ? lineOf(shortLi) : null, shortClamped: !!shortLi?.querySelector('.clamped'), moreLast: !!more && longLi.lastElementChild === more && [...longLi.childNodes].indexOf(more) > how && how > 0, moreBelowQuote: !!more && more.getBoundingClientRect().top >= longLi.querySelector('.pref-clamp').getBoundingClientRect().bottom - 1 };
});
await page.click('[data-pref="pf7"] .pref-clamp-box:first-of-type .pref-more');
const clampAfter = await clampOf();
await page.evaluate(() => (window.paldock.__f['pref.page'] = window.__savedPrefPage));
check(
  '偏好页（J8 / J12）：通知规则没写进提示写「PalDock 照样按它执行」，文字的还是「删掉或暂停几条」；长标题收成 3 行、长原话 2 行，带「展开」，点开那段不再收；短的不出「展开」、原话短的那行不断行，长原话的「展开」在来源那行最后（L6）',
  notSentTexts.pf4?.includes('PalDock 照样按它执行') && notSentTexts.pf7?.includes('删掉或暂停几条') &&
    clampBefore.length === 2 && clampBefore.every((c) => c.clamped && c.more) && clampBefore[0].lines === 3 && clampBefore[1].lines === 2 && shortMore === 0 &&
    clampAfter.length === 2 && clampAfter[0].clamped === false && clampAfter[0].more === false && clampAfter[1].clamped &&
    quoteLayout.shortLines === 1 && !quoteLayout.shortClamped && quoteLayout.moreLast && quoteLayout.moreBelowQuote,
  JSON.stringify({ notSentTexts, clampBefore, clampAfter, shortMore, quoteLayout }),
);
// 底部「个人数据」（G3）：导出存成文件；清除两次确认（先给「先导出一份」，再输入「清除」才能点）
await goShown('#/settings/prefs');
// 另存取消（L5）：不说「导出了」，说没有存；再选了位置存下：说存到哪，存的是宿主给的那份
await page.evaluate(() => localStorage.removeItem('preview.save'));
await page.click('[data-e2e="pref-export"]');
await page.waitForFunction(() => document.querySelector('[data-e2e="pref-notice"]')?.textContent.includes('没有存'));
const exportCancel = await page.evaluate(() => document.querySelector('[data-e2e="pref-notice"]').textContent);
// 写不进去（M6）：系统给的英文原因前面加半句中文
await page.evaluate(() => localStorage.setItem('preview.saveError', 'EACCES: permission denied'));
await page.click('[data-e2e="pref-export"]');
await page.waitForFunction(() => document.querySelector('[data-e2e="pref-notice"]')?.textContent.includes('EACCES'));
const exportFailed = await page.evaluate(() => document.querySelector('[data-e2e="pref-notice"]').textContent);
await page.evaluate(() => localStorage.removeItem('preview.saveError'));
await page.evaluate(() => localStorage.setItem('preview.save', 'D:/导出'));
await page.click('[data-e2e="pref-export"]');
await page.waitForFunction(() => document.querySelector('[data-e2e="pref-notice"]')?.textContent.startsWith('导出了'));
const exportSaved = await page.evaluate(() => ({ notice: document.querySelector('[data-e2e="pref-notice"]').textContent, saved: window.__saved }));
await page.evaluate(() => localStorage.removeItem('preview.save'));
const exported = JSON.parse(exportSaved.saved.at(-1).content);
const exportName = exportSaved.saved.at(-1).name;
await page.click('[data-e2e="pref-clear"]');
const clearFirst = await page.evaluate(() => {
  const d = document.querySelector('[data-e2e="pref-clear-dialog"]');
  return { open: d?.open ?? false, text: d?.textContent ?? '', second: d?.querySelector('[data-e2e="pref-clear-second"]')?.hidden, go: d?.querySelector('[data-e2e="pref-clear-go"]')?.hidden, exportBtn: !!d?.querySelector('[data-e2e="pref-clear-export"]') };
});
await page.click('[data-e2e="pref-clear-next"]');
await page.fill('[data-e2e="pref-clear-word"]', '清 除');
const goBlocked = await page.$eval('[data-e2e="pref-clear-go"]', (b) => b.disabled);
await page.fill('[data-e2e="pref-clear-word"]', '清除');
await page.click('[data-e2e="pref-clear-go"]');
await page.waitForFunction(() => window.__prefCalls.some((c) => c.name === 'personal.clear'));
await page.waitForFunction(() => document.querySelector('[data-e2e="pref-notice"]')?.textContent.startsWith('清除了'));
const cleared = await page.evaluate(() => ({ call: window.__prefCalls.filter((c) => c.name.startsWith('personal.')), dialog: !!document.querySelector('[data-e2e="pref-clear-dialog"]'), notice: document.querySelector('[data-e2e="pref-notice"]').textContent }));
check(
  '偏好页底部「个人数据」：导出经另存对话框存成一个 JSON 文件，取消了说没有存、存下了说存到哪（L5）；清除第一步写清清什么不清什么和备份那句、给「先导出一份」，第二步输入「清除」才能点，发出去带确认词，回执显示',
  exported.version === 1 && exported.preferences.length === 1 && exportName === 'paldock-personal-20261218.json' &&
    exportCancel.includes('没有存（另存时取消了）') && !exportCancel.includes('导出了') && exportFailed.startsWith('没有存下，那个位置写不进去：EACCES') && exportSaved.saved.length === 3 && exportSaved.notice.startsWith('导出了，存到 D:/导出/paldock-personal-20261218.json') &&
    clearFirst.open && clearFirst.text.includes('共 11 条') && clearFirst.text.includes('项目里的待办不动') && clearFirst.text.includes('backups 目录') && clearFirst.second === true && clearFirst.go === true && clearFirst.exportBtn &&
    goBlocked && JSON.stringify(cleared.call) === '[{"name":"personal.export","args":{}},{"name":"personal.export","args":{}},{"name":"personal.export","args":{}},{"name":"personal.clear","args":{"confirm":"清除"}}]' && !cleared.dialog && cleared.notice.includes('项目「PalDock」3 条'),
  JSON.stringify({ exported, exportName, exportCancel, exportFailed, exportSaved: exportSaved.notice, clearFirst, goBlocked, cleared }),
);
await page.setViewportSize({ width: 860, height: 800 });
await goShown('#/settings/prefs');
const prefNarrow = await page.evaluate(() => ({
  cols: getComputedStyle(document.querySelector('.pref-board')).gridTemplateColumns.split(' ').length,
  overflow: document.querySelector('main').scrollWidth - document.querySelector('main').clientWidth,
  cardsFit: [...document.querySelectorAll('.pref-card')].every((c) => c.scrollWidth <= c.clientWidth + 1),
}));
check('偏好页窄窗口（860）：一栏，不横向滚动，卡片不撑出框', prefNarrow.cols === 1 && prefNarrow.overflow <= 0 && prefNarrow.cardsFit, JSON.stringify(prefNarrow));
await page.click('[data-e2e="pref-to-candidates"]');
await page.waitForTimeout(50);
const toCandidates = await page.evaluate(() => Math.round(document.querySelector('[data-e2e="pref-col-candidates"]').getBoundingClientRect().top));
check('偏好页窄窗口：顶上「1 条候选等你确认」点了滚到候选那一栏（J13）', toCandidates >= 0 && toCandidates < 120, String(toCandidates));
await page.setViewportSize({ width: 1280, height: 800 });
const savedPrefs = await page.evaluate(() => structuredClone(window.paldock.__f['pref.page']));
await page.evaluate((v) => (window.paldock.__f['pref.page'] = v), emptyPrefPage);
await goShown('#/usage');
await goShown('#/settings/prefs');
const prefEmpty = await page.evaluate(() => ({ add: !!document.querySelector('[data-e2e="pref-empty"] [data-e2e="pref-add-rule"]'), text: document.querySelector('[data-e2e="pref-empty"]')?.textContent ?? null, board: !!document.querySelector('.pref-board'), places: document.querySelectorAll('[data-e2e="pref-place"]').length, count: document.querySelector('[data-e2e="pref-count"]')?.textContent, data: !!document.querySelector('[data-e2e="pref-data"]') }));
check('偏好页一条都没有：不出空栏和筛选，写一句怎么在对话里说，候选那句说「在偏好页确认」，也能加通知时段（J7）；底部「个人数据」还在（个人空间的待办可能有）', prefEmpty.text?.includes('记住，') && prefEmpty.text.includes('今天别催我') && prefEmpty.text.includes('你在偏好页确认了才算') && prefEmpty.add && !prefEmpty.board && prefEmpty.places === 0 && prefEmpty.count === '还没有记下的偏好' && prefEmpty.data, JSON.stringify(prefEmpty));
await page.evaluate((v) => (window.paldock.__f['pref.page'] = v), savedPrefs);
// 「去原消息」那句比取到的还早：说一声（J10）；找得到的不说
const savedChat = await page.evaluate(() => {
  const saved = window.paldock.__f['chat.get'];
  const f = structuredClone(saved);
  f.messages.push({ id: 900, sessionId: 's1', runId: null, role: 'system', body: '这一轮我从你的说法里猜了 1 条习惯，记成候选：1. 汇报先给结论（只在个人空间用）。你确认了才算，没确认的 7 天后自动删，到偏好页确认。', channel: null, createdAt: new Date().toISOString() });
  window.paldock.__f['chat.get'] = f;
  return saved;
});
await goShown('#/chat?session=s1&msg=99999');
const tooOld = await page.waitForFunction(() => { const t = document.querySelector('[data-e2e="msg-missing"]'); return t && !t.hidden && t.textContent; }).then((x) => x.jsonValue());
await page.evaluate(() => (document.getElementById('msg-toast').hidden = true));
await goShown('#/chat?session=s1&msg=1');
await page.waitForTimeout(100);
const foundShown = await page.evaluate(() => ({ toast: !document.getElementById('msg-toast')?.hidden, flashed: !!document.getElementById('msg-1'), prefsLink: [...document.querySelectorAll('[data-e2e="prefs-link"]')].map((a) => `${a.textContent}:${a.getAttribute('href')}`) }));
await page.evaluate((v) => (window.paldock.__f['chat.get'] = v), savedChat);
check('对话页「去原消息」找不到那句：出一句「原消息比较早，这里翻不到了」；找得到的不出（J10）', tooOld === '原消息比较早，这里翻不到了；原话在偏好页那张卡片上。' && !foundShown.toast && foundShown.flashed, JSON.stringify({ tooOld, foundShown }));
check('对话里「这一轮记成候选」那句后面有「去偏好页」链接', foundShown.prefsLink.join() === '去偏好页:#/settings/prefs', JSON.stringify(foundShown.prefsLink));

server.close();

// 对话页左栏按项目分组（2026-12-04 Willem：要像 Claude 那样，不要下拉）：三个项目加个人空间，一个 15 个对话、一个没有、一个有等你的
// ---- 设置首页（AU-07，稿 设置首页 v1）：改前、预览中、已保存、要确认的一项、测试连接、高级档、没有项目，1280 和 1024 两个宽度 ----
// 每个状态都量：页面和右栏不横向滚动、每块卡片里没有东西撑出框
stage('设置首页');
const homeServer = previewServer(structuredClone(fixtures));
const sp = await browser.newPage({ viewport: { width: 1280, height: 800 } });
sp.on('pageerror', (e) => console.error('页面错误', e.message));
const homeFit = () =>
  sp.evaluate(() => {
    const main = document.querySelector('.set-main');
    const over = [...document.querySelectorAll('.sh-block, .sh-block *')].filter((el) => !['SELECT', 'TEXTAREA', 'INPUT', 'OPTION'].includes(el.tagName) && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === 'visible' && el.clientWidth > 0).length;
    return { page: document.documentElement.scrollWidth - document.documentElement.clientWidth, main: main.scrollWidth - main.clientWidth, over };
  });
const fits = (f) => f.page <= 0 && f.main <= 0 && f.over === 0;
/** 记下页面发出去的命令（名字和参数）。 */
const recordCalls = () =>
  sp.evaluate(() => {
    const bridge = window.paldock;
    window.__calls = [];
    if (!bridge.__original) bridge.__original = bridge.request;
    bridge.request = (name, args) => (window.__calls.push([name, args]), bridge.__original(name, args));
  });
// 每个状态从新打开的页面开始（没保存的选择、展开着的项目存在页面里，只换地址不会清）
const homeAt = async (url, hash) => {
  await sp.goto(`${url}${hash}`);
  await sp.reload();
  await sp.waitForSelector(hash.includes('advanced') ? '[data-e2e="settings-ops"][data-loaded]' : '[data-e2e="settings-disturb-preview"][data-loaded]', { timeout: 5000 });
};
const editorOf = '[data-e2e="settings-project"][data-ws="w1"]';
const previewLoaded = () => sp.waitForSelector(`${editorOf} [data-e2e="settings-approve-preview"][data-loaded]`, { timeout: 5000 });
for (const width of [1280, 1024]) {
  await sp.setViewportSize({ width, height: 800 });
  // a 改前：项目都收成一行；第一屏就看到「什么事还会打扰我」和那句「安静工作，但紧急事项仍提醒我」
  await homeAt(homeServer.url, '#/settings');
  const before = await sp.evaluate(() => {
    const disturb = document.getElementById('disturb').getBoundingClientRect();
    const quiet = document.querySelector('[data-e2e="settings-preset"][data-preset="quiet"]');
    return {
      editors: document.querySelectorAll('.sh-editor').length,
      rows: document.querySelectorAll('[data-e2e="settings-project"]').length,
      disturbTop: Math.round(disturb.top),
      quiet: quiet?.textContent.startsWith('安静工作，但紧急事项仍提醒我'),
      quietTop: Math.round(quiet.getBoundingClientRect().bottom),
      blocks: [...document.querySelectorAll('.sh-block h3')].map((x) => x.textContent).join('|'),
      internal: /\b(developer|reviewer|coordinator|L[012]|settings\.preview|focus\.set)\b/.test(document.querySelector('.set-main').innerText),
    };
  });
  const fitBefore = await homeFit();
  check(
    `设置首页 ${width}：改前，项目都收成一行；普通档只有三块；「安静工作，但紧急事项仍提醒我」在第一屏；不出现内部名；不挤`,
    before.editors === 0 && before.rows === 2 && before.quiet && before.quietTop <= 800 && before.blocks === '谁替我批|什么事还会打扰我|执行器' && !before.internal && fits(fitBefore),
    JSON.stringify({ before, fitBefore }),
  );
  // b 预览中：改三项，下拉框描边、下面写原来是什么，预览框虚线、变了的句子标出来，底部「改了 3 处」
  await sp.click(`${editorOf} [data-e2e="settings-project-edit"]`);
  await previewLoaded();
  await sp.selectOption(`${editorOf} select[data-field="approver"]`, 'me');
  await sp.selectOption(`${editorOf} select[data-field="network"]`, 'off');
  await sp.selectOption(`${editorOf} select[data-field="remote"]`, 'L0');
  await previewLoaded();
  const preview = await sp.evaluate((sel) => {
    const row = document.querySelector(sel);
    return {
      changed: row.querySelectorAll('.sh-field.changed').length,
      note: row.querySelector('.sh-field.changed .sh-dirty')?.textContent,
      pending: row.querySelector('.sh-preview')?.classList.contains('pending'),
      diff: [...row.querySelectorAll('.sh-preview li.diff')].map((li) => li.textContent),
      dirty: row.querySelector('[data-e2e="settings-dirty"]')?.textContent,
      save: !row.querySelector('[data-e2e="settings-save"]').disabled,
    };
  }, editorOf);
  const fitPreview = await homeFit();
  check(
    `设置首页 ${width}：预览中，改了的下拉框写原来是什么，预览框标出变了的句子（联网改成问你、外面只发提醒），底部「改了 3 处，还没保存」；不挤`,
    preview.changed === 3 && preview.note === '改了：原来是「协调助手代批」' && preview.pending && preview.diff.some((t) => t.startsWith('按你的设置会问你：联网安装依赖')) && preview.diff.some((t) => t.startsWith('在飞书 / Telegram 上只发提醒')) && preview.dirty === '改了 3 处，还没保存' && preview.save && fits(fitPreview),
    JSON.stringify({ preview, fitPreview }),
  );
  // c 已保存：走现有命令（项目授权一次、外部渠道等级一次），底部写保存后那两句
  await recordCalls();
  await sp.click(`${editorOf} [data-e2e="settings-save"]`);
  await sp.waitForSelector(`${editorOf} [data-e2e="settings-saved"]`, { timeout: 5000 });
  // 只看改东西的命令（读的那些按名字排除）
  const saved = await sp.evaluate((sel) => ({ calls: window.__calls.filter(([n]) => !/\.(list|get|overview|grants|settings|preview|models|stats|status|report|notice|held|config|pairings|accounts|groups)$/.test(n)), line: document.querySelector(`${sel} [data-e2e="settings-saved"]`).textContent }), editorOf);
  const grantCall = saved.calls.find(([n]) => n === 'project.setGrant')?.[1];
  const levelCall = saved.calls.find(([n]) => n === 'workspace.setRemoteApprovalLevel')?.[1];
  check(
    `设置首页 ${width}：已保存，只走现有的两个命令；底部写收紧的马上生效、放宽的从之后开始的步骤算起、外面的等级马上按新的`,
    grantCall?.approver === 'me' && grantCall?.network === 'off' && grantCall?.access === undefined && levelCall?.level === 'L0' && saved.calls.length === 2 &&
      saved.line.includes('收紧的马上生效，正在跑的那一步下一次请求就按新的判；放宽的从之后开始的步骤算起') && saved.line.includes('已经发出去的审批也在点的时候按新的判断'),
    JSON.stringify(saved),
  );
  // d 要确认的一项：选「完全访问」先弹确认框；「不改」就还是原来的，确认了才选上（还要保存）
  await sp.selectOption(`${editorOf} select[data-field="access"]`, 'full');
  await sp.waitForSelector('dialog[data-e2e="settings-confirm"][open]', { timeout: 3000 });
  const dialogText = await sp.$eval('dialog[data-e2e="settings-confirm"]', (d) => d.textContent);
  const fitConfirm = await homeFit();
  await sp.click('dialog[data-e2e="settings-confirm"] button:not(.primary)');
  await sp.waitForTimeout(200);
  const kept = await sp.$eval(`${editorOf} select[data-field="access"]`, (s) => s.value);
  await sp.selectOption(`${editorOf} select[data-field="access"]`, 'full');
  await sp.click('[data-e2e="settings-confirm-yes"]');
  await sp.waitForSelector(`${editorOf} [data-e2e="settings-dirty"]`, { timeout: 3000 });
  const confirmed = await sp.evaluate((sel) => ({ value: document.querySelector(`${sel} select[data-field="access"]`).value, dirty: document.querySelector(`${sel} [data-e2e="settings-dirty"]`).textContent }), editorOf);
  check(
    `设置首页 ${width}：选「完全访问」先弹确认框，用项目页那句原话；「不改」还是当前项目，确认了才选上、还要保存`,
    dialogText.includes('确定给「PalDock」开「完全访问」吗？') && dialogText.includes('「完全访问」放宽的是执行器本身的访问边界') && dialogText.includes('还要在下面点「保存」才生效') && kept === 'project' && confirmed.value === 'full' && confirmed.dirty === '改了 1 处，还没保存' && fits(fitConfirm),
    JSON.stringify({ kept, confirmed, fitConfirm }),
  );
  await sp.click(`${editorOf} [data-e2e="settings-undo"]`);
  // e 测试连接：点了发 agent.testConnection；正常、没登录两张卡，测完写时间、几秒、没花额度
  const untested = await sp.$eval('[data-e2e="settings-executor"][data-executor="codex"]', (c) => c.innerText);
  check(`设置首页 ${width}：还没点测试连接时 Codex 登录写「点测试连接时才查」`, untested.includes('没查（Codex 的登录点「测试连接」时才查）'), untested);
  await recordCalls();
  await sp.evaluate(() => (window.paldock.__f['agent.settings'].tests = { codex: window.paldock.__f['agent.testConnection:codex'] }));
  await sp.click('[data-e2e="test-connection"][data-executor="codex"]');
  await sp.waitForFunction(() => document.querySelector('[data-e2e="settings-executor"][data-executor="codex"] [data-e2e="test-done"]')?.textContent.includes('用了'), null, { timeout: 5000 });
  const exe = await sp.evaluate(() => {
    const card = (r) => document.querySelector(`[data-e2e="settings-executor"][data-executor="${r}"]`);
    return {
      calls: window.__calls.filter(([n]) => n === 'agent.testConnection').map(([, a]) => a.executor),
      codex: card('codex').dataset.status,
      codexText: card('codex').innerText,
      claude: card('claude').dataset.status,
      claudeText: card('claude').innerText,
    };
  });
  await sp.evaluate(() => document.getElementById('executors').scrollIntoView());
  const fitTesting = await homeFit();
  check(
    `设置首页 ${width}：测试连接只发 agent.testConnection；Codex 正常（登录写「已登录」、版本够用、测完用了几秒没花额度），Claude Code 没登录写怎么办和哪些助手开不了工；不挤`,
    exe.calls.join() === 'codex' && exe.codex === '正常' && exe.codexText.includes('已登录') && exe.codexText.includes('0.171.0，够用（至少要 0.166.0）') && exe.codexText.includes('用了 1.2 秒 · 没发模型请求，没花额度') &&
      exe.claude === '没登录' && exe.claudeText.includes('没登录。怎么办：打开终端运行一次 claude') && exe.claudeText.includes('开发助手、文档助手现在开不了工') && fits(fitTesting),
    JSON.stringify({ exe, fitTesting }),
  );
  // e2 测试连接查到 Codex 没登录、但程序能用（只靠环境变量里的 key 也能开工）：右上角不写「正常」，写出两边对不上
  await sp.evaluate(() => {
    const f = window.paldock.__f;
    const test = { ...f['agent.testConnection:codex'], discovery: { ...f['agent.testConnection:codex'].discovery, loggedIn: false } };
    f['agent.testConnection:codex'] = test;
    f['agent.settings'].tests = { codex: test };
  });
  await sp.click('[data-e2e="test-connection"][data-executor="codex"]');
  await sp.waitForFunction(() => document.querySelector('[data-e2e="settings-executor"][data-executor="codex"]')?.dataset.status !== '正常', null, { timeout: 5000 }).catch(() => {});
  const mixed = await sp.$eval('[data-e2e="settings-executor"][data-executor="codex"]', (c) => ({ status: c.dataset.status, text: c.innerText }));
  const fitMixed = await homeFit();
  check(
    `设置首页 ${width}：Codex 能用但测试连接查到没登录，右上角写「能用，但查到没登录」，登录一行写怎么办；不挤`,
    mixed.status === '能用，但查到没登录' && mixed.text.includes('没登录。怎么办：打开终端运行一次 codex') && !mixed.text.includes('\n正常\n') && fits(fitMixed),
    JSON.stringify({ mixed, fitMixed }),
  );
  // f 高级档：每类操作怎么走（只读）、外部渠道、桌宠和启动、对外接口、外部 MCP、准备命令、诊断、关于
  await homeAt(homeServer.url, '#/settings?tier=advanced');
  const adv = await sp.evaluate(() => ({
    ops: document.querySelectorAll('[data-e2e="settings-ops"] .sh-op').length,
    fixed: [...document.querySelectorAll('[data-e2e="settings-ops"] .sh-op')].filter((r) => r.textContent.includes('总是问你')).length,
    worktree: document.querySelector('[data-op="inventory_worktrees"]')?.firstChild.textContent,
    blocks: [...document.querySelectorAll('.sh-block > .sh-head h3')].map((x) => x.textContent).join('|'),
    selects: [...document.querySelectorAll('#ops select, .sh-block select')].every((s) => s.tagName === 'SELECT'),
    diag: document.getElementById('diag')?.innerText,
  }));
  const fitAdv = await homeFit();
  check(
    `设置首页 ${width}：高级档，每类操作怎么走只读（16 类，规则定的 7 类写「总是问你」，工作树改叫工作目录），其余各块都在；不挤`,
    adv.ops === 16 && adv.fixed === 7 && adv.worktree === '只读盘点项目里登记的工作目录' && adv.blocks === '每类操作现在怎么走|外部渠道|桌宠和启动|对外接口|外部 MCP|独立工作目录的准备命令|从备份恢复|诊断|关于' &&
      adv.diag.includes('保留 14 天') && adv.diag.includes('备份 2 份') && fits(fitAdv),
    JSON.stringify({ adv, fitAdv }),
  );
}
// 「版本太低」：Codex 低于最低版本，写至少要哪一版、怎么更新
const lowServer = previewServer(versionLowFixtures());
await sp.setViewportSize({ width: 1280, height: 800 });
await homeAt(lowServer.url, '#/settings');
const low = await sp.$eval('[data-e2e="settings-executor"][data-executor="codex"]', (c) => ({ status: c.dataset.status, text: c.innerText }));
check('设置首页：Codex 版本太低，写至少要 0.166.0、更新后再测；登录写「没查」', low.status === '版本太低' && low.text.includes('0.152.0，太低：至少要 0.166.0') && low.text.includes('更新 Codex') && low.text.includes('没查（版本不对'), JSON.stringify(low));
lowServer.close();
// g 没有项目：谁替我批写「还没有项目」给添加项目；免打扰正常提醒；两个执行器都没找到
const emptyServer = previewServer(noProjectFixtures());
for (const width of [1280, 1024]) {
  await sp.setViewportSize({ width, height: 800 });
  await homeAt(emptyServer.url, '#/settings');
  const empty = await sp.evaluate(() => ({
    approve: document.getElementById('approve').innerText,
    add: !!document.querySelector('[data-e2e="settings-add-project"]'),
    preset: document.querySelector('[data-e2e="settings-preset"].on')?.dataset.preset,
    exe: [...document.querySelectorAll('[data-e2e="settings-executor"]')].map((c) => c.dataset.status).join(),
  }));
  const fitEmpty = await homeFit();
  check(`设置首页 ${width}：没有项目，写「还没有项目」给添加项目、说明个人空间不用设；正常提醒；两个执行器都没找到；不挤`, empty.approve.includes('还没有项目') && empty.approve.includes('个人空间只读不改，不用设') && empty.add && empty.preset === 'normal' && empty.exe === '没找到,没找到' && fits(fitEmpty), JSON.stringify({ empty, fitEmpty }));
}
// 正常提醒时选「安静工作」：默认是所有项目里卡住的事；收窄到点名的项目；预览跟着变，保存发 focus.set
await sp.setViewportSize({ width: 1280, height: 800 });
await homeAt(homeServer.url, '#/settings');
await sp.evaluate(() => {
  window.paldock.__f['focus.get'] = { active: false, mode: null, until: null, exceptions: [], rules: [], lastSummary: null };
  window.__previewEvent({ type: 'focus.changed', aggregateId: 'focus', payload: { active: false, until: null } });
});
await sp.waitForSelector('[data-e2e="settings-preset"][data-preset="normal"].on', { timeout: 3000 });
await sp.click('[data-e2e="settings-preset"][data-preset="quiet"]');
await sp.waitForSelector('[data-e2e="settings-disturb-preview"].pending[data-loaded]', { timeout: 3000 });
const quietAll = await sp.evaluate(() => ({ chips: [...document.querySelectorAll('[data-e2e="settings-focus-chip"]')].map((c) => c.textContent).join('|'), preview: document.querySelector('[data-e2e="settings-disturb-preview"]').innerText }));
await sp.selectOption('[data-e2e="settings-focus-add"]', 'w2');
await sp.waitForSelector('[data-e2e="settings-disturb-preview"].pending[data-loaded]', { timeout: 3000 });
const quietOne = await sp.evaluate(() => ({ chips: [...document.querySelectorAll('[data-e2e="settings-focus-chip"]')].map((c) => c.textContent).join('|'), preview: document.querySelector('[data-e2e="settings-disturb-preview"]').innerText }));
await recordCalls();
await sp.click('[data-e2e="settings-focus-save"]');
await sp.waitForTimeout(300);
const focusSet = await sp.evaluate(() => window.__calls.find(([n]) => n === 'focus.set')?.[1]);
check(
  '设置首页：正常提醒时选「安静工作」默认是所有项目里卡住的事，预览写所有项目仍立即提醒；可以收窄到点名的项目；保存发 focus.set',
  quietAll.chips === '所有项目里卡住的事' && quietAll.preview.includes('例外：所有项目里阻塞的事项仍然立即提醒你') && quietOne.chips === '博客×' && quietOne.preview.includes('例外：项目「博客」里阻塞的事项') &&
    focusSet?.mode === 'exceptions' && JSON.stringify(focusSet.exceptions) === '[{"kind":"workspace","id":"w2"}]' && focusSet.minutes === 60,
  JSON.stringify({ quietAll, quietOne, focusSet }),
);
// 托盘、桌宠、/dnd 开的免打扰（没有例外）：照旧，写明等于完全静音
await sp.evaluate(() => {
  const f = window.paldock.__f;
  f['focus.get'] = { active: true, mode: 'exceptions', until: new Date(Date.now() + 90 * 60_000).toISOString(), exceptions: [], rules: [], lastSummary: null };
  window.__previewEvent({ type: 'focus.changed', aggregateId: 'focus', payload: { active: true, until: null } });
});
await sp.waitForFunction(() => document.querySelector('[data-e2e="settings-focus-now"]')?.textContent.includes('等于完全静音'), null, { timeout: 3000 }).catch(() => {});
const oldFocus = await sp.evaluate(() => ({ now: document.querySelector('[data-e2e="settings-focus-now"]').textContent, warn: document.getElementById('disturb').innerText.includes('没选：等于完全静音') }));
check('设置首页：没带例外的免打扰照旧显示，写明等于完全静音', oldFocus.now.includes('没有例外（等于完全静音）') && oldFocus.warn, JSON.stringify(oldFocus));
// 偏好里的通知规则在管（P5-04）：设置首页和左栏都写来由，左栏的按钮是「这次先关掉」
await sp.evaluate(() => {
  const f = window.paldock.__f;
  f['focus.get'] = { active: true, mode: 'exceptions', until: new Date(Date.now() + 90 * 60_000).toISOString(), exceptions: [{ kind: 'all', id: '', label: '所有项目' }], rules: ['按你的规则 09:00–12:00 安静工作', '另有 项目「博客」 09:00–10:30 安静工作'], lastSummary: null };
  // 在时段里说了一条规则（K4）：页面收到偏好变了也重查，不靠 focus.changed
  window.__previewEvent({ type: 'preference.changed', aggregateId: 'pf2', payload: { scope: 'long', kind: 'notify', status: 'active', fields: ['text'], removed: false } });
});
await sp.waitForFunction(() => document.querySelector('[data-e2e="settings-focus-now"]')?.textContent.includes('按你的规则') && document.getElementById('focus-end')?.textContent === '这次先关掉', null, { timeout: 3000 }).catch(() => {});
const ruleFocus = await sp.evaluate(() => ({ now: document.querySelector('[data-e2e="settings-focus-now"]').textContent, button: document.getElementById('focus-end').textContent, detail: document.querySelector('#focus-pop .focus-detail').textContent, rail: document.getElementById('focus-state').hidden }));
check(
  '免打扰来自偏好里的通知规则（收到偏好变了就重查）：设置首页写「按你的规则…」和怎么这次先关掉；左栏点开写来由，按钮是「这次先关掉」',
  ruleFocus.now === '现在：按你的规则 09:00–12:00 安静工作；另有 项目「博客」 09:00–10:30 安静工作（偏好里的通知规则；选「正常提醒」并保存 = 这次先关掉）' &&
    ruleFocus.button === '这次先关掉' && ruleFocus.detail.startsWith('按你的规则 09:00–12:00 安静工作；另有') && ruleFocus.detail.includes('只关这一段，下次照常') && !ruleFocus.rail,
  JSON.stringify(ruleFocus),
);
// 项目多于 5 个：先列最近活跃的 5 个，其余收在「还有 N 个项目」里
const manyServer = previewServer(manyProjectsFixtures());
await homeAt(manyServer.url, '#/settings');
const many = await sp.evaluate(() => ({ rows: [...document.querySelectorAll('[data-e2e="settings-project"]')].map((r) => r.dataset.ws), more: document.querySelector('[data-e2e="settings-more-projects"]')?.textContent }));
await sp.click('[data-e2e="settings-more-projects"]');
await sp.waitForTimeout(300);
const manyAll = await sp.$$eval('[data-e2e="settings-project"]', (rs) => rs.length);
check('设置首页：7 个项目先列最近活跃的 5 个（有对话的排前面），其余收在「还有 2 个项目」里，点开全列', many.rows.length === 5 && many.rows[0] === 'w1' && many.more === '还有 2 个项目' && manyAll === 7, JSON.stringify({ many, manyAll }));
manyServer.close();
emptyServer.close();
homeServer.close();
await sp.close();

const grouped = previewServer(groupedChatFixtures());
const groupState = () =>
  page.evaluate(() =>
    [...document.querySelectorAll('[data-e2e="chat-group"]')].map((g) => ({
      ws: g.dataset.ws,
      open: g.querySelector('.group-toggle').getAttribute('aria-expanded'),
      shown: !g.hidden,
      rows: [...g.querySelectorAll('.group-body:not([hidden]) .session-row:not([hidden]) .name')].length,
      waiting: g.querySelector('.group-waiting:not([hidden])')?.textContent ?? null,
      empty: g.querySelector('.empty')?.textContent ?? null,
    })),
  );
await page.goto(`${grouped.url}#/chat?session=s1`);
await page.evaluate(() => localStorage.clear());
await page.reload();
await page.waitForSelector('[data-e2e="chat-group"]');
const g0 = await groupState();
const fit = await page.evaluate(() => {
  const list = document.querySelector('.chat-sessions').getBoundingClientRect();
  const heads = [...document.querySelectorAll('.group-head')].filter((x) => x.getBoundingClientRect().bottom <= list.bottom).length;
  const row = document.querySelector('.chat-sessions .session-row').getBoundingClientRect().height;
  return { heads, row, more: document.querySelector('[data-ws="w1"] .group-more:not([hidden])')?.textContent, plus: getComputedStyle(document.querySelector('.group-new')).opacity };
});
check('分组默认全部展开，顺序同项目页；没有对话的项目也有一组，写「还没有对话」；对话多的组先显示 10 条', g0.map((g) => `${g.ws}:${g.open}:${g.rows}`).join() === 'w1:true:10,w2:true:0,w3:true:2,wp:true:1' && g0[1].empty === '还没有对话' && fit.more === '再显示 5 条', JSON.stringify({ g0, fit }));
check('每条对话一行（32 到 36 像素），1280×800 不滚动看得到至少三个组名；组名旁的「+」常显', fit.row >= 32 && fit.row <= 36 && fit.heads >= 3 && Number(fit.plus) > 0, JSON.stringify(fit));
await page.click('[data-ws="w1"] .group-more');
check('点「再显示 5 条」后这一组全显示', (await groupState())[0].rows === 15);
await page.click('[data-e2e="chat-group"][data-ws="w3"] .group-toggle');
await page.reload();
await page.waitForSelector('[data-e2e="chat-group"]');
const g1 = await groupState();
check('点组名折叠，重开后还折叠着；折叠着的组写几个在等你；当前对话没变', g1[2].open === 'false' && g1[2].rows === 0 && g1[2].waiting === '1 个在等你' && g1[0].open === 'true' && (await page.evaluate(() => location.hash)) === '#/chat?session=s1', JSON.stringify(g1[2]));
await page.fill('input[data-keep="chat-filter"]', '账');
const g2 = await groupState();
await page.fill('input[data-keep="chat-filter"]', '');
const g3 = await groupState();
check('搜索跨所有项目、不管折叠：命中的组展开，没命中的组不显示；清掉搜索词回到原来的折叠', g2.filter((g) => g.shown).map((g) => `${g.ws}:${g.rows}`).join() === 'w3:1' && g3[2].open === 'false' && g3.every((g) => g.shown), JSON.stringify({ g2, g3 }));
const longName = await page.evaluate(() => {
  const name = document.querySelector('[data-e2e="chat-group"][data-ws="w3"] .group-name');
  const list = document.querySelector('.chat-sessions');
  return { cut: name.scrollWidth > name.clientWidth, title: name.closest('button').title, overflow: list.scrollWidth - list.clientWidth };
});
check('项目名长了省略号截断、悬停看全名；左栏不横向滚动', longName.cut && longName.title.startsWith('家庭账本') && longName.overflow <= 0, JSON.stringify(longName));
await page.click('[data-e2e="chat-group"][data-ws="wp"] .session-link');
await page.waitForFunction(() => document.querySelector('.chat-head .tag')?.textContent === '个人空间', null, { timeout: 5000 }).catch(() => {});
const switched = await page.evaluate(() => ({ hash: location.hash, tag: document.querySelector('.chat-head .tag')?.textContent, current: document.querySelector('[aria-current="page"]')?.closest('[data-e2e="chat-group"]')?.dataset.ws }));
check('点别的项目里的对话就切到那个项目的那个对话', switched.hash === '#/chat?session=sp' && switched.tag === '个人空间' && switched.current === 'wp', JSON.stringify(switched));
grouped.close();

// 添加项目后选中新项目（2026-12-04 缺陷 A：以前留在原来选中的项目上，紧接着改助手的执行器就改到了别的项目）
const adder = previewServer(addProjectFixtures());
await page.goto(`${adder.url}#/project?ws=w1`);
await page.evaluate(() => localStorage.setItem('preview.pick', 'D:\\新加的项目'));
await page.waitForSelector('[data-e2e="dir-add"]');
await page.click('[data-e2e="dir-add"]');
await page.click('[data-e2e="dir-pick"]');
await page.waitForFunction(() => location.hash === '#/project?ws=w9', null, { timeout: 5000 }).catch(() => {});
await page.waitForFunction(() => document.getElementById('project-title')?.textContent === '新加的项目', null, { timeout: 5000 }).catch(() => {});
const addedState = await page.evaluate(() => ({
  hash: location.hash,
  title: document.getElementById('project-title')?.textContent,
  selected: document.querySelector('.proj-dir [aria-current="page"]')?.dataset.ws,
  assistants: document.querySelector('#proj-assistants .proj-sec-head .hint')?.textContent ?? '',
}));
check('添加项目后选中新项目，助手那一块写着是哪个项目', addedState.hash === '#/project?ws=w9' && addedState.title === '新加的项目' && addedState.selected === 'w9' && addedState.assistants.startsWith('「新加的项目」'), JSON.stringify(addedState));
await page.evaluate(() => localStorage.removeItem('preview.pick'));
adder.close();

// 一个项目都没有：对话页落在个人空间的对话里，顶上说清楚、给「添加项目」；项目页选中个人空间，添加项目的几种方式摆出来
const bare = previewServer(noProjectFixtures());
await page.goto(`${bare.url}#/chat`);
await page.waitForSelector('[data-e2e="personal-note"]', { timeout: 5000 });
const bareChat = await page.evaluate(() => ({
  note: document.querySelector('[data-e2e="personal-note"]')?.textContent ?? '',
  add: !!document.querySelector('[data-e2e="personal-note"] [data-e2e="chat-add-project"]'),
  empty: document.querySelector('.chat-empty strong')?.textContent,
  tag: document.querySelector('.chat-head .tag')?.textContent,
  side: document.querySelector('[data-e2e="personal-side"]')?.textContent ?? '',
}));
check('没有项目时对话页落在个人空间：写明不改代码、能记待办和提醒，给「添加项目」；右栏说这里不派任务', bareChat.tag === '个人空间' && bareChat.note.includes('不改文件') && bareChat.note.includes('记待办') && !bareChat.note.includes('后面的版本') && bareChat.add && bareChat.empty === '想聊什么都可以' && bareChat.side.includes('不派任务'), JSON.stringify(bareChat));
await goShown('#/project');
const bareProject = await page.evaluate(() => ({
  selected: document.querySelector('.proj-dir [aria-current="page"]')?.dataset.ws,
  ways: !!document.querySelector('[data-e2e="dir-pick"]'),
  count: document.querySelector('.proj-dir .dir-head .hint')?.textContent,
  hint: document.querySelector('#proj-about .hint')?.textContent ?? '',
}));
check('没有项目时项目页选中个人空间，添加项目的方式直接摆出来，项目个数 0', bareProject.selected === 'wp' && bareProject.ways && bareProject.count === '0' && bareProject.hint.includes('先在左边的项目目录里添加'), JSON.stringify(bareProject));
bare.close();

// ---- 项目管家（P5 第三片界面，稿 p5-slice3-screens.md）：看板、近况、关注规则、巡检；外部文字当纯文字；交给助手看看写明要叫模型、跳到对话 ----
stage('项目管家');
const stewardServer = previewServer(stewardFixtures());
await page.setViewportSize({ width: 1280, height: 800 });
await page.goto(`${stewardServer.url}#/project?ws=all`);
await page.waitForSelector('[data-e2e="board"]');
await page.evaluate(() => {
  window.__stewardCalls = [];
  const request = window.paldock.request;
  window.paldock.request = (name, args) => ((name.startsWith('steward.') || name.startsWith('inspection.')) && !['steward.board', 'steward.project', 'inspection.view'].includes(name) && window.__stewardCalls.push({ name, args }), request(name, args));
});
const boardPage = await page.evaluate(() => ({
  first: document.querySelector('.proj-dir .dir-scroll .dir-row')?.textContent ?? null,
  current: document.querySelector('.proj-dir [aria-current="page"]')?.dataset.ws ?? null,
  rows: [...document.querySelectorAll('[data-e2e="board-row"]')].map((r) => r.dataset.ws),
  health: [...document.querySelectorAll('[data-e2e="board-row"] [data-e2e="health"]')].map((x) => x.textContent),
  inspectLinks: [...document.querySelectorAll('[data-e2e="board-row"] a[data-e2e="board-inspect"]')].map((x) => x.textContent),
  title: document.getElementById('project-title')?.textContent ?? null,
}));
check(
  '看板：左列最上面「全部项目」写几个项目几个有风险、选中；每个项目一行按宿主的次序；健康带记号；巡检那一列有命中、恢复的才能点',
  boardPage.first === '全部项目4 个项目 · 1 个有风险' && boardPage.current === 'all' && boardPage.rows.join() === 'w2,w1,w3,w4' && boardPage.title === '全部项目' &&
    boardPage.health.join() === '▲ 有风险,● 正常,○ 未知,◌ 待更新' && boardPage.inspectLinks.join() === '13:55 2 条 ›,15:10 恢复 ›',
  JSON.stringify(boardPage),
);
await page.click('[data-e2e="board-row"][data-ws="w1"] [data-e2e="health-basis"]');
await page.waitForFunction(() => document.getElementById('content')?.dataset.shown === '#/project?ws=w1');
await page.waitForTimeout(400);
const boardJump = await page.evaluate(() => {
  const r = document.getElementById('proj-recent')?.getBoundingClientRect();
  return { top: r ? Math.round(r.top) : null, order: [...document.querySelectorAll('.proj-main > .proj-sec')].map((x) => x.id).slice(1, 5).join() };
});
check('看板上点健康的依据：去那个项目，滚到「近况」；近况、关注规则、巡检排在项目现况下面', boardJump.top !== null && boardJump.top >= 0 && boardJump.top < 300 && boardJump.order === 'proj-status,proj-recent,proj-rules,proj-inspect', JSON.stringify(boardJump));
const recentPage = await page.evaluate(() => {
  const box = document.getElementById('proj-recent');
  const blocks = ['proj-recent', 'proj-rules', 'proj-inspect'].map((id) => document.getElementById(id));
  return {
    stage: box.querySelector('[data-e2e="steward-stage"]')?.value,
    stageOptions: [...box.querySelectorAll('[data-e2e="steward-stage"] option')].map((o) => o.textContent).join(),
    basis: box.querySelector('[data-e2e="health-basis"]')?.textContent,
    milestone: box.querySelector('[data-e2e="milestone"]')?.textContent,
    waiting: [...box.querySelectorAll('[data-e2e="waiting-item"]')].map((w) => ({ github: !!w.querySelector('[data-e2e="from-github"]'), stale: w.querySelector('[data-e2e="not-checking"]')?.textContent ?? null, buttons: [...w.querySelectorAll('button, a.small-btn')].map((b) => b.textContent) })),
    recent: [...box.querySelectorAll('[data-e2e="recent-item"]')].map((r) => ({ text: r.querySelector('.steward-text').textContent, buttons: [...r.querySelectorAll('button')].map((b) => b.textContent) })),
    // 外部文字里的尖括号只是字：页面上没有冒出 b、script、img 元素，也没有 onerror 属性
    planted: blocks.reduce((n, b) => n + b.querySelectorAll('b, script, img, [onerror]').length, 0),
    raw: box.textContent.includes('<script>alert(1)</script>') && box.textContent.includes('<img src=x onerror=alert(1)>'),
    handOverPrimary: [...box.querySelectorAll('[data-e2e="hit-hand-over"]')].some((b) => b.classList.contains('primary')),
    more: box.querySelector('[data-e2e="recent-more"]')?.textContent,
  };
});
check(
  '近况：阶段三个选项、健康写依据、里程碑；等跟进待办那类只有「去待办」，指派那类「知道了」「交给助手看看 · 要叫一次模型」和核对过的「去 GitHub」，巡检没在查的多一行灰字；外部文字按纯文字画；交给助手看看不是实心按钮',
  recentPage.stage === 'iterating' && recentPage.stageOptions === '迭代,待上线,已上线' && recentPage.basis === ' 12-22 15:10 默认分支 Actions 运行恢复了（工作流 CI）' && recentPage.milestone === '12-28 支付改版' &&
    recentPage.waiting.length === 3 && recentPage.waiting[0].buttons.join() === '去待办 ›' && !recentPage.waiting[0].github &&
    recentPage.waiting[1].buttons.join() === '知道了,交给助手看看 · 要叫一次模型,去 GitHub ›' && recentPage.waiting[1].stale === null && recentPage.waiting[1].github &&
    recentPage.waiting[2].buttons.join() === '知道了,交给助手看看 · 要叫一次模型' && recentPage.waiting[2].stale === '巡检没在查，这条可能已经变了。' &&
    recentPage.recent[0].buttons.length === 0 && recentPage.recent[1].buttons.join() === '知道了,记成待办,交给助手看看 · 要叫一次模型,去 GitHub ›' && recentPage.recent[3].buttons.join() === '记成待办,交给助手看看 · 要叫一次模型' &&
    recentPage.recent[4].buttons.length === 0 && recentPage.planted === 0 && recentPage.raw && !recentPage.handOverPrimary && recentPage.more === '▸ 更早的',
  JSON.stringify(recentPage),
);
await page.click('[data-e2e="recent-more"]');
await page.waitForFunction(() => document.querySelectorAll('#proj-recent [data-e2e="recent-item"]').length === 9);
const paged = await page.evaluate(() => ({ last: [...document.querySelectorAll('#proj-recent [data-e2e="recent-item"]')].at(-1).textContent, more: !!document.querySelector('[data-e2e="recent-more"]'), note: document.querySelector('.steward-more')?.textContent }));
check('近况「更早的」：用上一页给的记号接着往下列，到底了不再给按钮，底部写只列最近 30 天', paged.last.includes('你把阶段改成「迭代」') && !paged.more && paged.note?.includes('只列最近 30 天'), JSON.stringify(paged));
// 记成待办以后宿主那一条的 hit.todo 变成 true（这里替宿主改预览数据），重画出来那一行写「已记成待办」、按钮收掉
await page.evaluate(() => {
  const request = window.paldock.request;
  window.paldock.request = (name, args) => {
    if (name === 'steward.hitToTodo') for (const i of window.paldock.__f['steward.project:w1'].recent.items) if (i.ref === args.hitId) i.hit.todo = true;
    return request(name, args);
  };
});
await page.evaluate(() => window.scrollTo(0, 0));
await page.click('#proj-recent [data-e2e="recent-item"]:nth-child(2) [data-e2e="hit-todo"]');
await page.waitForFunction(() => document.querySelector('#proj-recent [data-e2e="steward-receipt"]'));
// 重画后先按原位置对齐几帧、再滚过去：等到回执连续 10 帧都在窗口里（位置定下来了），两秒等不到就照实判不过
await page.waitForFunction(() => {
  const r = document.querySelector('#proj-recent [data-e2e="steward-receipt"]')?.getBoundingClientRect();
  window.__inViewFrames = r && r.top >= 0 && r.bottom <= window.innerHeight + 1 ? (window.__inViewFrames ?? 0) + 1 : 0;
  return window.__inViewFrames >= 10;
}, null, { timeout: 2000, polling: 'raf' }).catch(() => {});
const todoRow = await page.evaluate(() => {
  const row = document.querySelector('#proj-recent [data-e2e="recent-item"][data-key$=":h-58"]');
  const receipt = row?.querySelector('[data-e2e="steward-receipt"]');
  const r = receipt?.getBoundingClientRect();
  return {
    receipt: receipt?.textContent ?? null,
    receipts: document.querySelectorAll('[data-e2e="steward-receipt"]').length,
    inView: !!r && r.top >= 0 && r.bottom <= window.innerHeight + 1,
    done: row?.querySelector('[data-e2e="hit-todo-done"]')?.textContent ?? null,
    button: !!row?.querySelector('[data-e2e="hit-todo"]'),
    already: document.querySelector('#proj-recent [data-e2e="recent-item"][data-key$=":h-57"] [data-e2e="hit-todo-done"]')?.textContent ?? null,
  };
});
check(
  '审 6dc39c6 U2：记成待办的结果写在点的那一行上、在窗口里看得见；那一行写「已记成待办」、按钮收掉（宿主 hit.todo）；早就记过的那一行一打开就是「已记成待办」',
  todoRow.receipt === '记成待办了：看新 issue #58（acme/shop）。' && todoRow.receipts === 1 && todoRow.inView && todoRow.done === '已记成待办' && !todoRow.button && todoRow.already === '已记成待办',
  JSON.stringify(todoRow),
);
const todoReceipt = todoRow.receipt;
await page.selectOption('[data-e2e="steward-stage"]', 'pre_release');
await page.waitForFunction(() => window.__stewardCalls.length >= 2);
await page.click('#proj-recent [data-e2e="waiting-item"]:nth-child(2) [data-e2e="hit-hand-over"]');
await page.waitForFunction(() => location.hash.startsWith('#/chat'));
const handed = await page.evaluate(() => ({ hash: location.hash, calls: window.__stewardCalls }));
check(
  '近况上的动作：记成待办回执留在块里；改阶段发 setStage；「交给助手看看」发 handOver 后跳到返回的那个对话',
  todoReceipt === '记成待办了：看新 issue #58（acme/shop）。' && handed.calls[0]?.name === 'steward.hitToTodo' && handed.calls[0].args.hitId === 'h-58' &&
    handed.calls[1]?.name === 'steward.setStage' && handed.calls[1].args.stage === 'pre_release' && handed.calls[2]?.name === 'steward.handOver' && handed.calls[2].args.hitId === 'h-42' && handed.hash.includes('session=s1'),
  JSON.stringify(handed),
);
// 交给助手看看那一轮提的计划：对话里的计划卡片写明只能在卡片上点确认
const handOverPlan = await page.evaluate(() => document.querySelector('[data-e2e="plan-handover"]')?.textContent ?? null);
check('交给助手看看那一轮提的计划：卡片上一行写明是看了外面来的资料以后提的，只能在卡片上点确认', handOverPlan === '这份计划是助手看了外面来的资料以后提的，只能在计划卡片上点确认，回话确认不算。', JSON.stringify(handOverPlan));
await goShown('#/project?ws=w1');
const rulesPage = await page.evaluate(() => {
  const box = document.getElementById('proj-rules');
  return {
    rows: [...box.querySelectorAll('[data-e2e="rule-item"]')].map((r) => ({ text: r.querySelector('.steward-text').textContent, buttons: [...r.querySelectorAll('button')].map((b) => b.textContent), source: r.querySelector('.steward-source').textContent })),
    kinds: [...box.querySelectorAll('[data-e2e="rule-kind"] option')].map((o) => o.textContent),
    labelHidden: box.querySelector('[data-e2e="rule-label"]').hidden,
    freeText: box.querySelectorAll('textarea').length,
  };
});
check(
  '关注规则：每条写那一句、怎么叫你（会叫你不在电脑前发单聊 / 只在桌面告诉你 / 带这些标签的升成叫你）、谁加的、暂停或接着盯和删；加一条只给五种，没有自由文字',
  rulesPage.rows.length === 3 && rulesPage.rows[0].text === '替我盯着：本地检查再失败就叫你会叫你，不在电脑前发单聊' && rulesPage.rows[0].buttons.join() === '暂停,删' && rulesPage.rows[0].source === '你在桌面说的 · 12-22' &&
    rulesPage.rows[1].text.includes('来自 GitHub') && rulesPage.rows[1].text.endsWith('只在桌面告诉你') && rulesPage.rows[2].text.includes('带这些标签的升成叫你') && rulesPage.rows[2].text.endsWith('暂停着') && rulesPage.rows[2].buttons.join() === '接着盯,删' &&
    rulesPage.kinds.length === 5 && rulesPage.labelHidden && rulesPage.freeText === 0,
  JSON.stringify(rulesPage),
);
await page.click('[data-e2e="rule-add-open"]');
await page.selectOption('[data-e2e="rule-kind"]', 'label');
const labelShown = await page.evaluate(() => !document.querySelector('[data-e2e="rule-label"]').hidden);
await page.fill('[data-e2e="rule-label"]', '紧急');
await page.click('[data-e2e="rule-add"]');
await page.waitForFunction(() => document.querySelector('#proj-rules [data-e2e="steward-receipt"]'));
const ruleAdded = await page.evaluate(() => ({ call: window.__stewardCalls.at(-1), receipt: document.querySelector('#proj-rules [data-e2e="steward-receipt"]').textContent }));
check('关注规则「加一条」：选了「带某个标签」才出标签框，发 ruleAdd 带 kind 和标签，回执写在块里', labelShown && ruleAdded.call.name === 'steward.ruleAdd' && ruleAdded.call.args.kind === 'label' && ruleAdded.call.args.label === '紧急' && ruleAdded.receipt.startsWith('加好了'), JSON.stringify({ labelShown, ruleAdded }));
const inspectPage = await page.evaluate(() => {
  const box = document.getElementById('proj-inspect');
  return {
    status: box.querySelector('[data-e2e="inspect-status"]')?.textContent,
    login: box.querySelector('[data-e2e="watch-login"]')?.textContent,
    watches: [...box.querySelectorAll('.steward-watch')].map((l) => l.textContent),
    labels: [...box.querySelectorAll('[data-e2e="urgent-label"]')].map((l) => l.firstChild.textContent),
    token: !!box.querySelector('[data-e2e="token-input"]'),
    tokenType: box.querySelector('[data-e2e="token-input"]')?.type,
    buttons: [...box.querySelectorAll('.actions button')].map((b) => b.textContent),
    createTask: box.textContent.includes('建一条'),
  };
});
check(
  '巡检（接过）：状态行写令牌、上次、间隔；「指派给我」旁边写用户名；每种写怎么叫你；要叫我的标签；接过以后有令牌框（密码框）；查一次、关掉巡检；没有「建任务」这个选项',
  inspectPage.status === '不带令牌查 · 15:10 恢复 · 现在每 15 分钟查一次' && inspectPage.login === '（demo-user）' && inspectPage.watches[0] === ' 新 issue · 只在桌面告诉你' && inspectPage.watches[3] === ' 默认分支 Actions 运行失败 · 会叫你，不在电脑前发单聊' &&
    inspectPage.labels.join() === 'bug,p0' && inspectPage.token && inspectPage.tokenType === 'password' && inspectPage.buttons.join() === '查一次,关掉巡检' && !inspectPage.createTask,
  JSON.stringify(inspectPage),
);
await page.fill('[data-e2e="token-input"]', 'github_pat_EXAMPLE_ONLY');
await page.click('[data-e2e="token-save"]');
await page.waitForFunction(() => window.__stewardCalls.at(-1)?.name === 'inspection.configure');
const tokenSent = await page.evaluate(() => ({ call: window.__stewardCalls.at(-1), left: document.querySelector('[data-e2e="token-input"]')?.value ?? '', page: document.getElementById('content').textContent.includes('github_pat_EXAMPLE_ONLY') }));
await page.click('[data-e2e="watch-prs"]');
await page.waitForFunction(() => window.__stewardCalls.at(-1)?.args.watch);
const watchSent = await page.evaluate(() => window.__stewardCalls.at(-1).args.watch);
check('巡检：令牌点了存就从输入框清掉、页面上不留原文，发 configure 带令牌；取消一个勾发整组看什么', tokenSent.call.args.token === 'github_pat_EXAMPLE_ONLY' && tokenSent.left === '' && !tokenSent.page && watchSent.prs === false && watchSent.issues === true && watchSent.urgentLabels.join() === 'bug,p0', JSON.stringify({ tokenSent, watchSent }));
await goShown('#/project?ws=w2');
const inspectOff = await page.evaluate(() => {
  const box = document.getElementById('proj-inspect');
  return { text: box.querySelector('[data-e2e="inspect-off"]')?.textContent, buttons: [...box.querySelectorAll('button')].map((b) => b.textContent), token: !!box.querySelector('[data-e2e="token-input"]'), waiting: document.querySelector('[data-e2e="waiting-empty"]')?.textContent, recent: document.querySelector('[data-e2e="recent-empty"]')?.textContent, rules: document.querySelector('[data-e2e="rule-empty"]')?.textContent };
});
check(
  '巡检没接：一句说明 GitHub 看得到你的 IP 和仓库名，只有「打开巡检」，没有令牌框；近况、等跟进、规则空的各写一句',
  inspectOff.text?.includes('GitHub 看得到你的 IP 和仓库名') && inspectOff.buttons.join() === '打开巡检' && !inspectOff.token && inspectOff.waiting === '现在没有等跟进的。' && inspectOff.recent === '最近 30 天还没有近况。' && inspectOff.rules?.startsWith('还没有规则'),
  JSON.stringify(inspectOff),
);
// ---- 审 6dc39c6 U1、U2：没做成的红字留到下一次动作；旧的成功回执不冒充；换页面清掉 ----
/** 等这一页整页重画过一次（动作做完都重画）：先给现在的页面做个记号，等到没有记号的新页面。 */
const markPage = () => page.evaluate(() => (document.querySelector('.proj-main').dataset.old = '1'));
const repainted = () => page.waitForFunction(() => { const m = document.querySelector('.proj-main'); return m && !m.dataset.old; });
const receiptsOf = () => page.evaluate(() => [...document.querySelectorAll('[data-e2e="steward-receipt"]')].map((x) => {
  const r = x.getBoundingClientRect();
  return { text: x.textContent, error: x.dataset.error, red: getComputedStyle(x).color, where: x.closest('[data-key], .s-card')?.dataset.key ?? x.closest('.s-card')?.id, inView: r.top >= 0 && r.bottom <= window.innerHeight + 1 };
}));
await goShown('#/project?ws=w1');
await page.click('[data-e2e="rule-add-open"]');
await page.click('[data-e2e="rule-add"]');
await page.waitForFunction(() => document.querySelector('#proj-rules [data-e2e="steward-receipt"]'));
const beforeFail = await receiptsOf();
await page.evaluate(() => (window.paldock.__f['steward.rulePause'] = { ok: false, text: '这条规则已经删了。' }));
await markPage();
await page.click('#proj-rules [data-e2e="rule-item"]:nth-child(1) [data-e2e="rule-pause"]');
await repainted();
const failedOnce = await receiptsOf();
// 再重画一次（宿主发 steward.changed 也是这样）：红字还在
await markPage();
await page.evaluate(() => window.dispatchEvent(new Event('focus')));
await page.evaluate(() => (location.hash = location.hash));
await page.waitForTimeout(300);
const failedKept = await receiptsOf();
check(
  '审 6dc39c6 U1：块里的动作没做成，红字写在那一行、整页重画以后还在；前一次「加好了」的回执不再留着冒充这一次',
  beforeFail.length === 1 && beforeFail[0].text.startsWith('加好了') &&
    failedOnce.length === 1 && failedOnce[0].text === '这条规则已经删了。' && failedOnce[0].error === 'true' && failedOnce[0].where === 'proj-rules' && failedOnce[0].inView &&
    failedKept.length === 1 && failedKept[0].text === '这条规则已经删了。',
  JSON.stringify({ beforeFail, failedOnce, failedKept }),
);
// 宿主拒了命令（抛错）也一样是红字
await page.evaluate(() => delete window.paldock.__f['steward.acknowledge']);
await markPage();
await page.click('#proj-recent [data-e2e="waiting-item"]:nth-child(2) [data-e2e="hit-ack"]');
await repainted();
const thrown = await receiptsOf();
check('审 6dc39c6 U1：命令被拒（抛错）的原因同样红字写在点的那一行（指派那条），上一次的红字换掉', thrown.length === 1 && thrown[0].text === '预览里没有 steward.acknowledge' && thrown[0].error === 'true', JSON.stringify(thrown));
// 存令牌没成：明说没存上
const savedConfigure = await page.evaluate(() => window.paldock.__f['inspection.configure']);
await page.evaluate(() => (window.paldock.__f['inspection.configure'] = { ok: false, text: '系统凭据库打不开。' }));
await page.fill('[data-e2e="token-input"]', 'github_pat_EXAMPLE_ONLY');
await markPage();
await page.click('[data-e2e="token-save"]');
await repainted();
const tokenFailed = await page.evaluate(() => {
  const row = document.querySelector('[data-e2e="token-input"]').closest('.grant-row');
  const x = row.querySelector('[data-e2e="steward-receipt"]');
  return { text: x?.textContent ?? null, error: x?.dataset.error, all: document.querySelectorAll('[data-e2e="steward-receipt"]').length, left: document.getElementById('content').textContent.includes('github_pat_EXAMPLE_ONLY') };
});
await page.evaluate((v) => (window.paldock.__f['inspection.configure'] = v), savedConfigure);
check('审 6dc39c6 U1：存令牌没成，令牌那一行红字「令牌没存上：」加原因；页面上不留令牌原文', tokenFailed.text === '令牌没存上：系统凭据库打不开。' && tokenFailed.error === 'true' && tokenFailed.all === 1 && !tokenFailed.left, JSON.stringify(tokenFailed));
// actWith 本身（别的块的动作）：没做成的原因在页面顶上的错误行，重画以后还在
await markPage();
await page.locator('#proj-assistants select').first().selectOption('codex');
await repainted();
await page.waitForTimeout(100);
const pageError = await page.evaluate(() => ({ text: document.querySelector('[data-e2e="page-error"]')?.textContent, receipts: document.querySelectorAll('[data-e2e="steward-receipt"]').length }));
check('审 6dc39c6 U1：项目页别的动作没做成（actWith），原因留在页面顶上的错误行，重画以后还在；管家块里上一次的红字清掉', pageError.text === '预览里没有 agent.setOverride' && pageError.receipts === 0, JSON.stringify(pageError));
// 查一次：回执在按钮旁、看得见；换页面再回来，结果都清掉
await page.evaluate(() => window.scrollTo(0, 0));
await page.click('[data-e2e="inspect-check"]');
await page.waitForFunction(() => document.querySelector('#proj-inspect [data-e2e="steward-receipt"]'));
await page.waitForTimeout(100);
const checked = await receiptsOf();
const errorAfterCheck = await page.evaluate(() => document.querySelector('[data-e2e="page-error"]')?.textContent);
await goShown('#/project?ws=w2');
await goShown('#/project?ws=w1');
const afterLeave = await page.evaluate(() => ({ receipts: document.querySelectorAll('[data-e2e="steward-receipt"]').length, error: document.querySelector('[data-e2e="page-error"]')?.textContent }));
check(
  '审 6dc39c6 U2：「查一次」的回执写在巡检块按钮下面、在窗口里看得见，上一次的错误行清掉；换个项目再回来，回执和错误都不在了',
  checked.length === 1 && checked[0].text.startsWith('查了：') && checked[0].where === 'proj-inspect' && checked[0].inView && errorAfterCheck === '' && afterLeave.receipts === 0 && afterLeave.error === '',
  JSON.stringify({ checked, errorAfterCheck, afterLeave }),
);
// 小项 5、6：健康未知、没有依据写灰字；令牌已存时没有输入框，点「换一个」才有；「删掉令牌」发 token: null
await goShown('#/project?ws=w3');
const saved = await page.evaluate(() => {
  const input = document.querySelector('[data-e2e="token-input"]');
  return { saved: document.querySelector('[data-e2e="token-saved"]')?.textContent, inputShown: !!input && input.checkVisibility(), basis: document.querySelector('#proj-recent [data-e2e="health-basis-none"]')?.textContent };
});
await page.click('[data-e2e="token-swap"]');
const tokenSwapped = await page.evaluate(() => document.querySelector('[data-e2e="token-input"]').checkVisibility());
await page.click('[data-e2e="token-remove"]');
await page.waitForFunction(() => window.__stewardCalls.at(-1)?.name === 'inspection.configure' && window.__stewardCalls.at(-1).args.workspaceId === 'w3');
const removed = await page.evaluate(() => window.__stewardCalls.at(-1).args);
check(
  '审 6dc39c6 小项 6、5：令牌已存只写「令牌已存」、没有输入框，点「换一个」才出；「删掉令牌」发 token: null；健康未知又没依据写「依据：没有可用的证据」',
  saved.saved === '令牌已存（系统凭据库），不显示原文。' && !saved.inputShown && tokenSwapped && removed.token === null && Object.keys(removed).join() === 'workspaceId,token' && saved.basis === ' 依据：没有可用的证据',
  JSON.stringify({ saved, tokenSwapped, removed }),
);
await goShown('#/project?ws=all');
const wideBasis = await page.evaluate(() => ({
  none: document.querySelector('[data-e2e="board-row"][data-ws="w3"] [data-e2e="health-basis-none"]')?.textContent,
  noneGray: document.querySelector('[data-e2e="board-row"][data-ws="w3"] [data-e2e="health-basis-none"]')?.classList.contains('hint'),
  narrowRows: [...document.querySelectorAll('.board-basis')].filter((r) => r.checkVisibility()).length,
}));
check('审 6dc39c6 小项 5：看板上健康未知又没依据的那一行写灰字「没有可用的证据」；宽窗口依据写在健康下面，不另起一行', wideBasis.none === '没有可用的证据' && wideBasis.noneGray && wideBasis.narrowRows === 0, JSON.stringify(wideBasis));

// ---- 审 cc2f131 N1：后台事件带来的重画不拿走正在填的字、不收起打开的编辑处、不抢焦点，近况翻到的页数和位置照旧 ----
await page.evaluate(() => {
  window.__projectReads = 0;
  const request = window.paldock.request;
  window.paldock.request = (name, args) => {
    if (name === 'steward.project' && args.workspaceId === 'w1') window.__projectReads++;
    // 记成待办：宿主那一条的 hit.todo 变成 true（第一页、第二页的预览数据都改）
    if (name === 'steward.hitToTodo') for (const [k, v] of Object.entries(window.paldock.__f)) if (k.startsWith('steward.project')) for (const i of v.recent?.items ?? []) if (i.ref === args.hitId) i.hit.todo = true;
    return request(name, args);
  };
});
await goShown('#/project?ws=w1');
await page.click('[data-e2e="recent-more"]');
await page.waitForFunction(() => document.querySelectorAll('#proj-recent [data-e2e="recent-item"]').length === 9);
await page.click('[data-e2e="milestone-edit"]');
await page.fill('[data-e2e="milestone-title"]', '支付改');
await page.click('[data-e2e="rule-add-open"]');
await page.selectOption('[data-e2e="rule-kind"]', 'label');
await page.fill('[data-e2e="rule-label"]', '紧');
await page.fill('[data-e2e="inspect-login"]', 'demo-us');
await page.fill('[data-e2e="urgent-input"]', 'p');
await page.fill('[data-e2e="token-input"]', 'github_pat_EX');
await page.evaluate(() => document.querySelector('[data-e2e="recent-item"][data-key$=":h-60"]').scrollIntoView({ block: 'center' }));
await page.focus('[data-e2e="milestone-title"]');
await page.evaluate(() => document.querySelector('[data-e2e="milestone-title"]').setSelectionRange(1, 1));
const rowTop = () => page.evaluate(() => { const row = document.querySelector('[data-e2e="recent-item"][data-key$=":h-60"]'); return row ? Math.round(row.getBoundingClientRect().top) : null; });
const beforeTop = await rowTop();
const readsBefore = await page.evaluate(() => window.__projectReads);
// 别的项目变了：这一页不重画
await page.evaluate(() => window.__previewEphemeral({ type: 'steward.changed', workspaceId: 'w2' }));
await page.waitForTimeout(300);
const otherProject = await page.evaluate(() => window.__projectReads);
await markPage();
await page.evaluate(() => window.__previewEphemeral({ type: 'steward.changed', workspaceId: 'w1' }));
await repainted();
await page.waitForTimeout(100);
const stillThere = await page.evaluate(() => {
  const v = (e2e) => document.querySelector(`[data-e2e="${e2e}"]`)?.value ?? null;
  const active = document.activeElement;
  return {
    reads: window.__projectReads,
    title: v('milestone-title'),
    addOpen: document.querySelector('.steward-add')?.open,
    kind: v('rule-kind'),
    labelShown: document.querySelector('[data-e2e="rule-label"]')?.checkVisibility(),
    label: v('rule-label'),
    login: v('inspect-login'),
    urgent: v('urgent-input'),
    token: v('token-input'),
    focus: active?.dataset?.e2e ?? active?.tagName,
    caret: active?.selectionStart,
    items: document.querySelectorAll('#proj-recent [data-e2e="recent-item"]').length,
  };
});
const afterTop = await rowTop();
check(
  '审 cc2f131 N1：后台查完一轮（steward.changed）重画以后，里程碑编辑框、「加一条」（带标签那一种）照旧打开，五个框里打的字都在，焦点和光标还在里程碑名字上；近况还是翻到的两页、眼前那一行不跳；别的项目变了这一页不重画',
  otherProject === readsBefore && stillThere.reads === readsBefore + 2 && stillThere.title === '支付改' && stillThere.addOpen && stillThere.kind === 'label' && stillThere.labelShown && stillThere.label === '紧' && stillThere.login === 'demo-us' && stillThere.urgent === 'p' &&
    stillThere.token === 'github_pat_EX' && stillThere.focus === 'milestone-title' && stillThere.caret === 1 && stillThere.items === 9 && afterTop !== null && Math.abs(afterTop - beforeTop) <= 2,
  JSON.stringify({ readsBefore, otherProject, stillThere, beforeTop, afterTop }),
);
// ---- 审 cc2f131 N2：第二页上的条目点了动作，重画以后那一行和它的结果还在眼前 ----
await markPage();
await page.click('[data-e2e="recent-item"][data-key$=":h-60"] [data-e2e="hit-todo"]', { timeout: 3000 }).catch(() => {});
await repainted().catch(() => {});
await page.waitForFunction(() => {
  const r = document.querySelector('[data-e2e="recent-item"][data-key$=":h-60"] [data-e2e="steward-receipt"]')?.getBoundingClientRect();
  window.__inViewFrames2 = r && r.top >= 0 && r.bottom <= window.innerHeight + 1 ? (window.__inViewFrames2 ?? 0) + 1 : 0;
  return window.__inViewFrames2 >= 10;
}, null, { timeout: 2000, polling: 'raf' }).catch(() => {});
const page2 = await page.evaluate(() => {
  const row = document.querySelector('[data-e2e="recent-item"][data-key$=":h-60"]');
  const receipt = row?.querySelector('[data-e2e="steward-receipt"]');
  const r = receipt?.getBoundingClientRect();
  return { items: document.querySelectorAll('#proj-recent [data-e2e="recent-item"]').length, done: row?.querySelector('[data-e2e="hit-todo-done"]')?.textContent ?? null, receipt: receipt?.textContent ?? null, inView: !!r && r.top >= 0 && r.bottom <= window.innerHeight + 1, title: document.querySelector('[data-e2e="milestone-title"]')?.value ?? null };
});
check(
  '审 cc2f131 N2：在第二页那一条上点「记成待办」，重画以后还是两页，那一行写「已记成待办」，回执在那一行下面、在窗口里；还没存的里程碑名字也还在',
  page2.items === 9 && page2.done === '已记成待办' && page2.receipt?.startsWith('记成待办了') && page2.inView && page2.title === '支付改',
  JSON.stringify(page2),
);
// 换页面再回来：打开的编辑处、翻到的页数都不跟过来
await goShown('#/project?ws=w2');
await goShown('#/project?ws=w1');
const fresh = await page.evaluate(() => ({ items: document.querySelectorAll('#proj-recent [data-e2e="recent-item"]').length, editing: !!document.querySelector('[data-e2e="milestone-title"]'), addOpen: document.querySelector('.steward-add')?.open }));
check('审 cc2f131 N1：换个项目再回来，近况回到第一页，里程碑编辑框和「加一条」收起', fresh.items === 7 && !fresh.editing && !fresh.addOpen, JSON.stringify(fresh));

await page.setViewportSize({ width: 860, height: 800 });
// 审 6dc39c6 U3：860 宽看板六列都在、表格本身不横向滚，依据另起一行写「依据：…」
await goShown('#/project?ws=all');
const boardNarrow = await page.evaluate(() => {
  const table = document.querySelector('[data-e2e="board"]');
  const box = table.closest('.table-scroll');
  const rows = [...document.querySelectorAll('[data-e2e="board-row"]')];
  return {
    table: table.scrollWidth,
    box: box.clientWidth,
    boxScroll: box.scrollWidth - box.clientWidth,
    headers: [...table.querySelectorAll('th')].filter((th) => th.checkVisibility()).length,
    inspectRight: Math.max(...rows.map((r) => r.querySelector('[data-e2e="board-inspect-cell"]').getBoundingClientRect().right)),
    window: window.innerWidth,
    basisRows: [...document.querySelectorAll('.board-basis')].filter((r) => r.checkVisibility()).map((r) => r.textContent),
    basisInCell: rows.filter((r) => r.querySelector('.board-wide')?.checkVisibility()).length,
    // 名字和阶段不被挤成一字一行（纸面窄图）
    // 量字本身占几行（格子的高度跟着同一行别的格子走，不能用）
    split: [...table.querySelectorAll('.board-name, .board-stage, th:not(.board-wrap)')].filter((x) => {
      const range = document.createRange();
      range.selectNodeContents(x);
      return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1;
    }).map((x) => x.textContent),
  };
});
check(
  '审 6dc39c6 U3：860 宽看板六列都看得见，表格宽不超过它的滚动框、框不横向滚，巡检那一格右边在窗口里；名字、阶段和短表头不拆字；依据另起一行写「依据：…」，没依据的写「依据：没有可用的证据」',
  boardNarrow.table <= boardNarrow.box && boardNarrow.boxScroll <= 0 && boardNarrow.headers === 6 && boardNarrow.inspectRight <= boardNarrow.window && boardNarrow.basisInCell === 0 && boardNarrow.split.length === 0 &&
    boardNarrow.basisRows.length === 4 && boardNarrow.basisRows.every((t) => t.startsWith('依据：')) && boardNarrow.basisRows.includes('依据：没有可用的证据') && boardNarrow.basisRows.includes('依据：12-22 13:55 默认分支 Actions 运行失败（工作流 CI）'),
  JSON.stringify(boardNarrow),
);
const narrowSteward = [];
for (const hash of ['#/project?ws=all', '#/project?ws=w1']) {
  await goShown(hash);
  narrowSteward.push(await page.evaluate(() => { const m = document.querySelector('.proj-main'); return m.scrollWidth - m.clientWidth; }));
}
check('项目管家窄窗口（860）：看板和项目页的三块都不横向滚动', narrowSteward.every((x) => x <= 1), JSON.stringify(narrowSteward));
await page.setViewportSize({ width: 1280, height: 800 });
stewardServer.close();

// ---- P5 第四片包 5：偏好页上面的「助手」一块；个人空间对话里的简报卡片 ----
const briefServer = previewServer(briefFixtures());
await page.setViewportSize({ width: 1280, height: 800 });
await page.goto(`${briefServer.url}#/settings/prefs`);
await page.waitForSelector('[data-e2e="assistant-block"]');
await page.evaluate(() => {
  window.__assistantCalls = [];
  const request = window.paldock.request;
  window.paldock.request = (name, args) => (name === 'assistant.saveSettings' && window.__assistantCalls.push(args), request(name, args));
});
const assistantPage = await page.evaluate(() => {
  const block = document.querySelector('[data-e2e="assistant-block"]');
  const options = (e2e) => [...block.querySelectorAll(`[data-e2e="${e2e}"] option`)].map((o) => o.textContent).join();
  const order = [...document.querySelector('.pref-page').children].map((c) => c.dataset.e2e ?? c.className.split(' ')[0]);
  return {
    order: order.slice(0, 3).join(),
    style: block.querySelector('[data-e2e="assistant-style"]').value,
    level: block.querySelector('[data-e2e="assistant-proactivity"]').value,
    morning: block.querySelector('[data-e2e="assistant-morning"]').value,
    cap: block.querySelector('[data-e2e="assistant-cap"]').value,
    styles: options('assistant-style'),
    levels: options('assistant-proactivity'),
    capFirst: block.querySelector('[data-e2e="assistant-cap"] option').textContent,
    hint: block.querySelector('[data-e2e="assistant-level-hint"]').textContent,
    labels: [...block.querySelectorAll('.sh-label')].map((l) => l.textContent).join(),
  };
});
check(
  '偏好页上面的「助手」一块：标题行下面、偏好之前；说话风格三档、主动程度三档、当天简报时刻、每日上限（缺省「按主动程度（8 条）」）；主动程度那一档写明管什么',
  assistantPage.order === 'sh-top,assistant-block,pref-board' && assistantPage.style === 'plain' && assistantPage.level === 'mid' && assistantPage.morning === '08:30' && assistantPage.cap === 'auto' &&
    assistantPage.styles === '平常,简短直接,亲切一点' && assistantPage.levels === '低,中,高' && assistantPage.capFirst === '按主动程度（8 条）' && assistantPage.hint.startsWith('主动程度「中」：') &&
    assistantPage.labels === '说话风格,主动程度,当天简报,每日主动消息上限',
  JSON.stringify(assistantPage),
);
await page.selectOption('[data-e2e="assistant-style"]', 'brief');
await page.waitForFunction(() => !document.getElementById('pref-toast')?.hidden);
await page.selectOption('[data-e2e="assistant-cap"]', '12');
await page.waitForFunction(() => window.__assistantCalls.length === 2);
await page.waitForTimeout(200);
const assistantSaved = await page.evaluate(() => ({ calls: window.__assistantCalls, toast: document.getElementById('pref-toast')?.textContent }));
check(
  '改了就存：只带改的那一项（风格存枚举值，上限存数字），回执写在偏好页的提示条里',
  JSON.stringify(assistantSaved.calls) === JSON.stringify([{ style: 'brief' }, { dailyCap: 12 }]) && assistantSaved.toast === '每日主动消息最多 12 条。',
  JSON.stringify(assistantSaved),
);

// 复核 S2：时刻框清空不存，当场放回存着的值、说一句没改
await page.evaluate(() => {
  const box = document.querySelector('[data-e2e="assistant-morning"]');
  box.value = '';
  box.dispatchEvent(new Event('change', { bubbles: true }));
});
await page.waitForFunction(() => document.getElementById('pref-toast')?.textContent.includes('没改'));
await page.waitForTimeout(200);
const morningCleared = await page.evaluate(() => ({ value: document.querySelector('[data-e2e="assistant-morning"]').value, calls: window.__assistantCalls.length, toast: document.getElementById('pref-toast')?.textContent }));
check(
  '当天简报的时刻框清空：不存，框里当场回到存着的 08:30，提示条说没改（复核 S2）',
  morningCleared.value === '08:30' && morningCleared.calls === 2 && morningCleared.toast === '当天简报的时刻不能空着，还是 08:30，没改。',
  JSON.stringify(morningCleared),
);
// 复核 S3：主动程度「高」的说明写明当天那份和免打扰结束那份照出
await page.evaluate(() => {
  const request = window.paldock.request;
  window.paldock.request = async (name, args) => {
    const answer = await request(name, args);
    return name === 'assistant.settings' ? { ...answer, value: { ...answer.value, proactivity: 'high' } } : answer;
  };
});
await goShown('#/settings');
await goShown('#/settings/prefs');
const highHint = await page.evaluate(() => document.querySelector('[data-e2e="assistant-level-hint"]').textContent);
check('主动程度「高」的说明：当天的简报、免打扰结束时那一份照出，回到电脑那一份门槛更低（复核 S3）', highHint === '主动程度「高」：当天的简报、免打扰结束时那一份照出；离开 15 分钟以上回到电脑就出一份。忙的时候 15 分钟合成一条。', highHint);

await goShown('#/chat?session=sp');
await page.waitForSelector('[data-e2e="brief-card"]');
const briefPage = await page.evaluate(() => {
  const stream = document.querySelector('.messages');
  const order = [...stream.children].filter((c) => c.dataset.at).map((c) => (c.dataset.e2e === 'brief-card' ? c.id : 'message'));
  const cards = [...document.querySelectorAll('[data-e2e="brief-card"]')];
  const [morning, back, capped] = cards;
  return {
    order,
    head: morning.querySelector('.brief-head').textContent,
    sections: [...morning.querySelectorAll('[data-e2e="brief-section"]')].map((s) => `${s.dataset.key}:${[...s.querySelectorAll('[data-e2e="brief-jump"]')].map((a) => `${a.textContent}${a.getAttribute('href')}`).join('|')}`),
    hits: [...morning.querySelectorAll('[data-e2e="brief-hit"]')].map((r) => ({ github: !!r.querySelector('[data-e2e="from-github"]'), buttons: [...r.querySelectorAll('button')].map((b) => b.textContent) })),
    handOverPrimary: [...morning.querySelectorAll('[data-e2e="brief-hand-over"]')].some((b) => b.classList.contains('primary')),
    planted: morning.querySelectorAll('.brief-hits b, .brief-hits img, [onerror]').length,
    raw: morning.textContent.includes('<img src=x onerror=alert(1)>'),
    backJumps: [...back.querySelectorAll('[data-e2e="brief-jump"]')].map((a) => `${a.textContent}${a.getAttribute('href')}`),
    backSections: [...back.querySelectorAll('[data-e2e="brief-section"]')].length,
    quiet: capped.querySelector('[data-e2e="brief-quiet"]')?.textContent ?? null,
    morningQuiet: !!morning.querySelector('[data-e2e="brief-quiet"]'),
  };
});
check(
  '简报卡片插在个人空间的对话里出的那一刻；今天的简报五节按次序，每节最多一个跳转（今天先做→待办页，等你的→待批的）；外部标题按纯文字画、标「来自 GitHub」，「交给助手看看 · 要叫一次模型」不是实心按钮，核对过网址的才有「去 GitHub」',
  briefPage.order.length === 6 && briefPage.order.slice(2, 5).join() === 'brief-brf1,brief-brf2,brief-brf3' && !briefPage.order[1].startsWith('brief-') && !briefPage.order[5].startsWith('brief-') && briefPage.head.startsWith('今天的简报 · ') && briefPage.head.endsWith(' · 只在桌面') &&
    briefPage.sections.join() === 'today:看今天的次序 ›#/todos,missed:,waiting:去看待批的 ›#/attention?type=approval,changes:,inspection:' &&
    briefPage.hits.length === 2 && briefPage.hits.every((x) => x.github) && briefPage.hits[0].buttons.join() === '交给助手看看 · 要叫一次模型,去 GitHub ›' && briefPage.hits[1].buttons.join() === '交给助手看看 · 要叫一次模型' &&
    !briefPage.handOverPrimary && briefPage.planted === 0 && briefPage.raw && !briefPage.morningQuiet,
  JSON.stringify(briefPage),
);
check(
  '「你回来了」：各节不放按钮，整张卡片只一个（去看等你确认的→待办页）；过了上限没弹的那一份写明',
  briefPage.backSections === 2 && briefPage.backJumps.join() === '去看等你确认的 ›#/todos' && briefPage.quiet === '过了今天的主动消息上限，这一份没弹通知。',
  JSON.stringify(briefPage),
);
const briefMarks = await page.evaluate(() => {
  const today = document.querySelector('#brief-brf1 [data-key="today"] .brief-lines');
  const missed = document.querySelector('#brief-brf1 [data-key="missed"] .brief-lines');
  return { today: getComputedStyle(today).listStyleType, first: today.querySelector('li')?.textContent ?? '', missed: getComputedStyle(missed).listStyleType };
});
check('「今天先做」的行只留序号、不再加圆点；别的节照旧是圆点（复核 S4）', briefMarks.today === 'none' && /^1\. /.test(briefMarks.first) && briefMarks.missed === 'disc', JSON.stringify(briefMarks));
await page.setViewportSize({ width: 860, height: 800 });
await page.waitForTimeout(300);
const briefNarrow = await page.evaluate(() => {
  const m = document.querySelector('.messages');
  const card = document.querySelector('#brief-brf1');
  return { overflow: m.scrollWidth - m.clientWidth, cardOverflow: card.scrollWidth - card.clientWidth };
});
check('窄窗口（860）：简报卡片里长的外部标题折行，卡片和对话都不横向滚动', briefNarrow.overflow <= 1 && briefNarrow.cardOverflow <= 1, JSON.stringify(briefNarrow));
await page.setViewportSize({ width: 1280, height: 800 });
await page.click('#brief-brf1 [data-e2e="brief-hand-over"]');
await page.waitForFunction(() => location.hash.includes('session=s1'), null, { timeout: 5000 });
check('点「交给助手看看」：跳到助手回复的那个对话', (await page.evaluate(() => location.hash)).includes('session=s1'), await page.evaluate(() => location.hash));
await goShown('#/chat?session=sp2');
await page.waitForSelector('#brief-dayend1');
const dayEndPage = await page.evaluate(() => {
  const card = document.querySelector('#brief-dayend1');
  const morning = document.querySelector('#brief-brf9');
  const links = (root) => [...root.querySelectorAll('[data-e2e="brief-link"]')].map((a) => `${a.textContent}→${a.getAttribute('href')}`);
  return {
    kind: card.dataset.kind,
    head: card.querySelector('.brief-head strong').textContent,
    counts: card.querySelector('[data-e2e="brief-counts"]').textContent,
    sections: [...card.querySelectorAll('[data-e2e="brief-section"]')].map((s) => `${s.dataset.key}:${s.querySelector('h4').textContent}:${s.querySelectorAll('.brief-lines li').length}`),
    links: links(card),
    emptyLists: card.querySelectorAll('ul.brief-lines:empty').length,
    first: morning.querySelector('[data-e2e="brief-section"]').dataset.key,
    firstHead: morning.querySelector('[data-e2e="brief-section"] h4').textContent,
    morningLinks: links(morning),
  };
});
check(
  '「今天先到这」当场那张卡：已完成 / 卡在哪 / 下一步三栏，下一步能点（回那条待办所在的对话，没有对话的去待办页），没有空的列表；第二天的简报第一节是「昨天停在哪」（P5-10）',
  dayEndPage.kind === 'day_end' && dayEndPage.head === '今天先到这' && dayEndPage.counts === '做完 2 件 · 卡着 2 件 · 下一步 2 件' &&
    dayEndPage.sections.join() === 'done:已完成:2,stuck:卡在哪:2,next:下一步:2' && dayEndPage.links.join() === '「写周报」：补上数据那一节→#/chat?ws=wp&session=sp,明天先做：「约体检」→#/todos' && dayEndPage.emptyLists === 0 &&
    dayEndPage.first === 'yesterday' && dayEndPage.firstHead === '昨天停在哪' && dayEndPage.morningLinks.join() === '「写周报」（做完了）→#/chat?ws=wp&session=sp,明天先做：「约体检」→#/todos',
  JSON.stringify(dayEndPage),
);
briefServer.close();

// ---- 长内容只排版看得见的部分 ----
const big = previewServer(bigFixtures().fixtures);
await page.goto(`${big.url}#/attention`);
await page.evaluate(() => localStorage.clear());
await page.reload();
await page.waitForSelector('[data-e2e="attention-item"]', { state: 'attached' });

// a. 点开很远的那条审批：滚到并闪一下，过一会儿（离屏条目陆续画出来）仍在屏幕上
await go('#/task/task1?approval=appr_far');
const flashed = await page.waitForSelector('#timeline-appr_far.flash', { timeout: 5000 }).then(() => true, () => false);
await page.waitForTimeout(1500);
const inView = await page.evaluate(() => {
  const r = document.getElementById('timeline-appr_far')?.getBoundingClientRect();
  return r ? { top: Math.round(r.top), bottom: Math.round(r.bottom), height: innerHeight } : null;
});
check('点开很远的审批：滚到并闪一下', flashed && !!inView && inView.top >= 0 && inView.bottom <= inView.height, JSON.stringify(inView));

/** 屏幕三分之一高处那个元素：记下它，事件重绘后按同一位置找回来，比它离视口顶的距离。 */
const anchorShift = async (container, fire) => {
  const before = await page.evaluate((sel) => {
    const box = document.querySelector(sel).getBoundingClientRect();
    const el = document.elementFromPoint(box.left + box.width / 2, box.top + Math.min(box.height, innerHeight - box.top) / 3);
    const path = [];
    for (let n = el; n && n !== document.querySelector('#content'); n = n.parentElement) path.unshift([...n.parentElement.children].indexOf(n));
    return { path, top: el.getBoundingClientRect().top, text: el.textContent.slice(0, 30) };
  }, container);
  await page.evaluate(() => window.__paldockPerf?.take?.());
  await page.evaluate(fire);
  await page.waitForTimeout(800);
  const after = await page.evaluate((path) => {
    let el = document.querySelector('#content');
    for (const i of path) el = el?.children[i];
    return el ? { top: el.getBoundingClientRect().top, text: el.textContent.slice(0, 30) } : null;
  }, before.path);
  return { shift: after ? Math.round(after.top - before.top) : null, same: after?.text === before.text };
};

// b. 往上翻到中间时来了事件重绘：对话、任务详情各一次
await go('#/chat?session=s1');
await page.waitForSelector('.messages .msg', { state: 'attached' });
await page.waitForTimeout(800);
await page.evaluate(() => { const m = document.querySelector('.messages'); m.scrollTop = m.scrollHeight / 2; });
await page.waitForTimeout(800);
const chatShift = await anchorShift('.messages', () => window.__previewEvent({ type: 'plan.proposed', aggregateId: 'p-big', payload: { taskId: 'task1' } }));
check('对话往上翻到中间时事件重绘，正看着的那条不动', chatShift.same && Math.abs(chatShift.shift) <= 4, JSON.stringify(chatShift));
// 任务群（AU-02 b 段）：发言流自己滚动
await go('#/task/task1');
await page.waitForSelector('.tg-stream .msg', { state: 'attached' });
await page.waitForTimeout(800);
await page.evaluate(() => { const m = document.querySelector('.tg-stream'); m.scrollTop = m.scrollHeight / 2; });
await page.waitForTimeout(800);
const taskShift = await anchorShift('.tg-stream', () => window.__previewEvent({ type: 'task.status_changed', aggregateId: 'task1', payload: {} }));
check('任务详情翻到中间时事件重绘，正看着的那条不动', taskShift.same && Math.abs(taskShift.shift) <= 4, JSON.stringify(taskShift));

// c. 从对话底部一路往上翻，每次 400 像素：正看着的那条每次都应正好下移 400（到顶前），不乱跳
await go('#/attention');
await page.waitForSelector('[data-e2e="attention-item"]', { state: 'attached' });
await go('#/chat?session=s1');
await page.waitForSelector('.messages .msg', { state: 'attached' });
await page.waitForTimeout(800);
// 诊断（监督审 5b877b5 N7：整套脚本里偶发直接到看门狗，慢帧那条没出）：页面每 20 步、每次慢帧报一次进度，
// 超时那句话带上停在第几步、最后一帧在页面时钟的第几毫秒、离超时那一刻多久。只加诊断，不改超时
let scrollProgress = null;
const scrollStarted = Date.now();
await page.exposeFunction('__scrollProgress', (steps, slowFrames, frameAt) => void (scrollProgress = { steps, slowFrames, frameAt, at: Date.now() }));
stage('对话从底部往上翻到顶，正看着的内容不乱跳', () =>
  scrollProgress
    ? `停在第 ${scrollProgress.steps} 步附近（慢帧 ${scrollProgress.slowFrames} 次），最后一帧在页面时钟 ${scrollProgress.frameAt} 毫秒，那次进度是 ${Math.round((Date.now() - scrollProgress.at) / 1000)} 秒前报的，循环跑了 ${Math.round((scrollProgress.at - scrollStarted) / 1000)} 秒`
    : `页面一次进度都没报（循环没开始，或第一帧就没等到），已过 ${Math.round((Date.now() - scrollStarted) / 1000)} 秒`,
);
const jumps = await page.evaluate(async () => {
  const box = document.querySelector('.messages');
  // 等两帧；页面不在前台时浏览器可能不再出帧，最多等 500 毫秒（排版由下面量位置时同步算）
  const frame = () =>
    new Promise((r) => {
      const t = setTimeout(r, 500);
      requestAnimationFrame(() => requestAnimationFrame(() => (clearTimeout(t), r())));
    });
  const found = [];
  let steps = 0;
  let stalled = 0;
  // 诊断（偶发超过看门狗的 120 秒）：正常每步等两帧共约 35 毫秒（每帧约 17 毫秒，4 遍 953 步里没有一步超过 400 毫秒）；
  // 一步等帧超过 400 毫秒（快到 500 毫秒的兜底了）算一次慢帧，累计 60 次就停下按失败记，说是浏览器不出帧。
  // 60 次 × 最多 500 毫秒 = 30 秒，加上正常的 35 秒左右，还在 120 秒以内，先于看门狗报出来。
  let slowFrames = 0;
  while (box.scrollTop > 0 && steps < 2000 && stalled < 3 && slowFrames < 60) {
    const rect = box.getBoundingClientRect();
    // 正看着的那条：跨过视口三分之一高那条线的消息（点在两条消息的空隙里时也找得到）
    const y = rect.top + rect.height / 3;
    const el = [...box.children].find((c) => { const r = c.getBoundingClientRect(); return r.height > 0 && r.bottom >= y; });
    if (!el) break;
    const t0 = el.getBoundingClientRect().top;
    const s0 = box.scrollTop;
    box.scrollBy(0, -400);
    const waited = performance.now();
    await frame();
    const slow = performance.now() - waited > 400;
    if (slow) slowFrames++;
    // 不等它回来（报进度不拖慢这一步）
    if (slow || steps % 20 === 0) void window.__scrollProgress(steps, slowFrames, Math.round(performance.now()));
    const moved = el.getBoundingClientRect().top - t0;
    // 到顶时滚不满 400：按实际滚了多少算（scrollTop 可能被滚动锚定改过，只在滚满时比）
    if (s0 >= 400 && Math.abs(moved - 400) > 40) found.push({ step: steps, moved: Math.round(moved) });
    // 往上滚了，正看着的那条却没往下移（内容没动）：连着 3 次就停下，记为失败，不空转。
    // 不看 scrollTop：上面的消息排版后变高，滚动锚定会把 scrollTop 往回加，那仍是在前进
    stalled = moved < 1 ? stalled + 1 : 0;
    steps++;
  }
  return { steps, slowFrames, found: found.slice(0, 5), count: found.length, stalled: stalled >= 3, top: box.scrollTop === 0 };
});
check(
  '对话从底部往上翻到顶，正看着的内容不乱跳',
  jumps.count === 0 && !jumps.stalled && jumps.top && jumps.slowFrames < 60,
  jumps.slowFrames >= 60 ? `浏览器这段时间不出帧（${jumps.slowFrames} 次慢帧，第 ${jumps.steps} 步停下）` : JSON.stringify(jumps),
);

// d. 停在对话底部时来了新消息（事件重绘）：仍然跟到底部，新消息看得见
const follow = await page.evaluate(async () => {
  const box = () => document.querySelector('.messages');
  box().scrollTop = box().scrollHeight;
  await new Promise((r) => setTimeout(r, 300));
  const chat = window.paldock.__f['chat.get'];
  chat.messages = [...chat.messages, { ...chat.messages.at(-1), id: chat.messages.length + 1, body: '新来的一条：发布清单已经整理好了' }];
  window.__previewEvent({ type: 'plan.proposed', aggregateId: 'p-big', payload: { taskId: 'task1' } });
  await new Promise((r) => setTimeout(r, 800));
  const b = box();
  return { gap: Math.round(b.scrollHeight - b.scrollTop - b.clientHeight), last: b.lastElementChild?.textContent.includes('新来的一条') };
});
check('停在对话底部时来了新消息，仍跟到底部', follow.last && follow.gap <= 2, JSON.stringify(follow));

// e. 往上翻着时来了新消息（AU-01）：不跳，底部出「有 N 条新消息」；对话里点它到底，任务群里自己翻到底也收起
const hintAfterNew = async (sel, add) => {
  await page.evaluate(async (sel) => {
    const b = document.querySelector(sel);
    b.scrollTop = b.scrollHeight / 2;
    await new Promise((r) => setTimeout(r, 300));
  }, sel);
  await page.evaluate(add);
  await page.waitForTimeout(800);
  return page.evaluate((sel) => {
    const b = document.querySelector(sel);
    const hint = b.querySelector(':scope > [data-e2e="new-messages"]');
    return { gap: Math.round(b.scrollHeight - b.scrollTop - b.clientHeight), text: hint?.textContent ?? null, button: hint?.tagName === 'BUTTON' };
  }, sel);
};
const chatHint = await hintAfterNew('.messages', () => {
  const chat = window.paldock.__f['chat.get'];
  chat.messages = [...chat.messages, { ...chat.messages.at(-1), id: chat.messages.length + 1, createdAt: new Date().toISOString(), body: '翻历史时来的一条' }];
  window.__previewEvent({ type: 'plan.proposed', aggregateId: 'p-big', payload: { taskId: 'task1' } });
});
await page.click('[data-e2e="new-messages"]');
await page.waitForTimeout(500);
const chatAfter = await page.evaluate(() => {
  const b = document.querySelector('.messages');
  return { gap: Math.round(b.scrollHeight - b.scrollTop - b.clientHeight), hint: !!b.querySelector('[data-e2e="new-messages"]') };
});
check('对话往上翻着时来了新消息：不跳到底，底部出「有 1 条新消息」，点了才到底并收起', chatHint.text === '有 1 条新消息 ↓' && chatHint.button && chatHint.gap > 200 && chatAfter.gap <= 2 && !chatAfter.hint, JSON.stringify({ chatHint, chatAfter }));
await go('#/task/task1');
await page.waitForSelector('.tg-stream .msg', { state: 'attached' });
await page.waitForTimeout(800);
const taskHint = await hintAfterNew('.tg-stream', () => {
  const plan = window.paldock.__f['task.get'].plan;
  const now = new Date().toISOString();
  const [x, y] = plan.timeline.entries.filter((e) => e.kind !== 'request');
  plan.timeline.entries = [...plan.timeline.entries, { ...x, at: now }, { ...y, at: now }];
  window.__previewEvent({ type: 'task.status_changed', aggregateId: 'task1', payload: {} });
});
await page.evaluate(async () => {
  const b = document.querySelector('.tg-stream');
  b.scrollTop = b.scrollHeight;
  await new Promise((r) => setTimeout(r, 400));
});
const taskAfter = await page.evaluate(() => !!document.querySelector('.tg-stream [data-e2e="new-messages"]'));
check('任务群往上翻着时来了新发言：不跳，底部出「有 2 条新消息」；自己翻到底后收起', taskHint.text === '有 2 条新消息 ↓' && taskHint.button && taskHint.gap > 200 && !taskAfter, JSON.stringify({ taskHint, taskAfter }));
big.close();

// ---- 点击测试（2026-12-23）发现的问题：悬停、换页、窄窗口、连点 ----
const ui = previewServer();
const up = await browser.newPage({ viewport: { width: 1100, height: 760 } });
up.on('pageerror', (e) => console.error('页面错误', e.message));
/** 打开一个地址（重新载入，示例数据和页面状态都回到开头），等页面画好；calls 记下之后每次调了哪个命令。 */
const uiOpen = async (hash, url = ui.url) => {
  await up.goto('about:blank');
  await up.goto(`${url}${hash}`);
  await up.waitForFunction(() => document.getElementById('content')?.dataset.shown === location.hash, null, { timeout: 5000 });
  await up.evaluate(() => {
    window.__calls = [];
    const real = window.paldock.request;
    window.paldock.request = (name, args) => (window.__calls.push({ name, args }), real(name, args));
  });
};
/** 在同一个窗口里换页（不重新载入）。 */
const uiGo = async (hash) => {
  await up.evaluate((h) => (location.hash = h), hash);
  await up.waitForFunction(() => document.getElementById('content')?.dataset.shown === location.hash, null, { timeout: 5000 });
};
const uiCalls = (name) => up.evaluate((n) => window.__calls.filter((c) => c.name === n).length, name);

// U0 同一页重画（来了事件、断过线）时，还没提交的选择和写了一半的字不能丢
/** 和后台事件一样重画一次这一页，等画完：换上来的是新节点。 */
const redraw = async () => {
  await up.evaluate(() => {
    document.querySelector('#content').firstElementChild.dataset.old = '1';
    window.__previewEphemeral({ type: 'events.skipped' });
  });
  await up.waitForFunction(() => document.querySelector('#content').firstElementChild && !document.querySelector('#content > [data-old]'), null, { timeout: 5000 });
};
/** 对话 s1 里放上清理、提交、撤回三张等确认的卡片。 */
const openCards = async () => {
  await uiOpen('#/tasks');
  await up.evaluate(() => {
    const f = window.paldock.__f;
    const chat = f['chat.get'];
    const hunk = (id, path, evidenced, more = {}) => ({ id, path, patch: `@@ -1 +1 @@\n-${path}\n+${id}\n`, evidenced, note: evidenced ? '助手写的' : '本轮期间发生的改动', stagedByUser: false, ...more });
    const op = (id, kind, request) => ({ id, workspaceId: 'w1', sessionId: 's1', runId: null, kind, status: 'proposed', version: 0, result: null, createdAt: chat.session.createdAt, decidedAt: null, request: { kind, scope: { kind: 'session', label: '这一轮', taskIds: [] }, head: 'a1b2c3d4e5f6', ...request } });
    chat.gitOps = [
      op('keep-commit', 'commit', { branch: 'main', message: '改样式', staged: [], hunks: [hunk('0:0', 'src/a.ts', true), hunk('1:0', 'src/b.ts', true), hunk('2:0', 'src/c.ts', false)] }),
      op('keep-revert', 'revert', { hunks: [hunk('0:0', 'src/a.ts', true), hunk('1:0', 'src/d.ts', false, { uncertain: true })] }),
    ];
    const done = chat.cleanups[0];
    chat.cleanups = [{ ...done, id: 'keep-clean', status: 'proposed', version: 0, results: [], decidedAt: null }];
    f['gitop.decide'] = {};
    f['cleanup.decide'] = {};
  });
  await uiGo('#/chat?session=s1');
};
const cardState = () =>
  up.evaluate(() => {
    const boxes = (label) => [...document.querySelector(`.git-card[aria-label="${label}"]`).querySelectorAll('input[type=checkbox]')].map((b) => b.checked);
    return { commit: boxes('提交卡片'), revert: boxes('撤回助手的改动卡片'), clean: [...document.querySelectorAll('.cleanup-card select')].map((s) => s.value) };
  });
await openCards();
const cardsDefault = await cardState();
await up.locator('.git-card[aria-label="提交卡片"] input').nth(0).uncheck();
await up.locator('.git-card[aria-label="提交卡片"] input').nth(2).check();
await up.locator('.git-card[aria-label="撤回助手的改动卡片"] input').nth(0).uncheck();
await up.locator('.git-card[aria-label="撤回助手的改动卡片"] input').nth(1).check();
await up.locator('.cleanup-clean select').first().selectOption('keep');
await up.locator('.cleanup-dirty select').first().selectOption('backup_remove');
const cardsChosen = await cardState();
await redraw();
const cardsAfter = await cardState();
await up.locator('.git-card[aria-label="提交卡片"] button.primary').click();
await up.waitForTimeout(200);
const cardsSent = await up.evaluate(() => window.__calls.filter((c) => c.name === 'gitop.decide').map((c) => c.args));
check(
  '来了事件重画：清理卡片选的处置、提交卡片和撤回卡片改过的勾选都还在，确认时发出去的就是选的那几块',
  JSON.stringify(cardsAfter) === JSON.stringify(cardsChosen) && JSON.stringify(cardsChosen) !== JSON.stringify(cardsDefault) && cardsChosen.commit.join() === 'false,true,true' && cardsChosen.revert.join() === 'false,true' &&
    cardsSent.length === 1 && cardsSent[0].opId === 'keep-commit' && cardsSent[0].expectedVersion === 0 && cardsSent[0].hunkIds.join() === '1:0,2:0',
  JSON.stringify({ cardsDefault, cardsChosen, cardsAfter, cardsSent }),
);
// 卡片的版本变了、条目换了：不沿用旧选择，回到默认（块的编号是按次序给的，同一个编号会落到别的块上）
const cardReset = {};
for (const how of ['version', 'items']) {
  await openCards();
  await up.locator('.git-card[aria-label="提交卡片"] input').nth(0).uncheck();
  await up.locator('.git-card[aria-label="撤回助手的改动卡片"] input').nth(0).uncheck();
  await up.locator('.cleanup-clean select').first().selectOption('keep');
  await up.evaluate((kind) => {
    const chat = window.paldock.__f['chat.get'];
    for (const card of [...chat.gitOps, ...chat.cleanups]) {
      if (kind === 'version') card.version += 1;
      else if (card.request) card.request.hunks[0] = { ...card.request.hunks[0], path: 'src/other.ts', patch: '@@ -9 +9 @@\n-x\n+y\n' };
      else card.scan = { ...card.scan, items: card.scan.items.filter((i) => i.category !== 'dirty') };
    }
  }, how);
  await redraw();
  const s = await cardState();
  cardReset[how] = { commit: s.commit.join(), revert: s.revert.join(), clean: await up.locator('.cleanup-clean select').first().inputValue() };
}
check('卡片版本变了，或里面的条目换了：旧的勾选和处置不带过来，回到默认', Object.values(cardReset).every((r) => r.commit === 'true,true,false' && r.revert === 'true,false' && r.clean === 'remove'), JSON.stringify(cardReset));

// U0 任务群里选的 @ 成员，重画后还在；发出去后回到「交给协调助手」（和以前一样）
await uiOpen('#/tasks');
await up.evaluate(() => {
  const f = window.paldock.__f;
  f['task.mention'] = {};
  for (const m of f['task.get:task-mention'].members) m.status = 'working';
});
await uiGo('#/task/task-mention');
const sayTo = () =>
  up.evaluate(() => {
    const el = document.querySelector('#task-say-to');
    return { to: el.selectedOptions[0].textContent, text: document.querySelector('#task-say').value, interrupt: !document.querySelector('[data-action="task-interrupt"]').hidden };
  });
const mentionIds = await up.evaluate(() => [...document.querySelector('#task-say-to').options].map((o) => o.value).filter(Boolean));
await up.selectOption('#task-say-to', mentionIds.at(-1));
await up.fill('#task-say', '把标题改短');
const toPicked = await sayTo();
await redraw();
const toAfter = await sayTo();
await up.press('#task-say', 'Enter');
await up.waitForFunction(() => document.querySelector('#task-say').value === '', null, { timeout: 3000 }).catch(() => {});
await redraw();
const toSent = await sayTo();
const mentionSent = await up.evaluate(() => window.__calls.filter((c) => c.name === 'task.mention').map((c) => c.args.memberId));
check(
  '任务群里选了 @ 成员、写了一半时来了重画：对象、文字、「打断并纠偏」都还在；发给的就是选的那个；发完回到「交给协调助手」',
  toPicked.to.startsWith('@') && toPicked.interrupt && JSON.stringify(toAfter) === JSON.stringify(toPicked) && mentionSent.length === 1 && mentionSent[0] === mentionIds.at(-1) && toSent.to === '交给协调助手' && toSent.text === '' && !toSent.interrupt,
  JSON.stringify({ toPicked, toAfter, toSent, mentionSent }),
);

// U0 写了一半的设置，重画后还在：准备命令、计划里的检查命令、新令牌的名称和勾选、交办到哪个项目
const halfKept = {};
await uiOpen('#/project?ws=w1');
await up.fill('[aria-label="准备命令"]', 'pnpm-half');
await up.fill('[aria-label="准备命令参数"]', 'install\n--half');
await redraw();
halfKept.prepare = [await up.inputValue('[aria-label="准备命令"]'), await up.inputValue('[aria-label="准备命令参数"]')].join('|');
// 存好了：服务端的值变了，按新的显示，不把刚才写的带回来
await up.evaluate(() => (window.paldock.__f['project.assistants'].workspace.prepareCommand = { executable: 'npm', args: ['ci'] }));
await redraw();
halfKept.prepareSaved = [await up.inputValue('[aria-label="准备命令"]'), await up.inputValue('[aria-label="准备命令参数"]')].join('|');
await uiOpen('#/tasks');
await up.evaluate(() => {
  const f = window.paldock.__f;
  const detail = f['task.get'];
  f['task.get'] = { ...detail, plan: { ...detail.plan, plan: { ...detail.plan.plan, status: 'proposed' }, actions: { confirm: true, reject: true, edit: true } } };
});
await uiGo('#/task/task1');
await up.click('[data-action="open-plan"]');
await up.locator('[aria-label$="的检查命令"]').first().fill('pnpm-check');
await up.locator('[aria-label$="的检查命令参数"]').first().fill('test');
await redraw();
if (!(await up.locator('[aria-label$="的检查命令"]').count())) await up.click('[data-action="open-plan"]');
halfKept.plan = [await up.locator('[aria-label$="的检查命令"]').first().inputValue(), await up.locator('[aria-label$="的检查命令参数"]').first().inputValue()].join('|');
await uiOpen('#/settings?tier=advanced');
await up.fill('[aria-label="令牌名称"]', '我的客户端');
await up.check('[aria-label^="开放 "]');
const boundId = await up.evaluate(() => [...document.querySelector('[aria-label="只绑定一个会话"]').options].at(-1).value);
await up.selectOption('[aria-label="只绑定一个会话"]', boundId);
await redraw();
halfKept.token = await up.evaluate(() => ({ name: document.querySelector('[aria-label="令牌名称"]').value, open: document.querySelector('[aria-label^="开放 "]').checked, bound: document.querySelector('[aria-label="只绑定一个会话"]').value }));
await uiOpen('#/todos');
// 这一块收在卡片的「更多」里，直接在页面里点
const delegateTo = await up.evaluate(() => {
  document.querySelector('[data-e2e="todo-delegate-open"]').click();
  const el = document.querySelector('[data-e2e="todo-delegate-project"]');
  return (el.value = [...el.options].find((o) => !o.selected).value);
});
await redraw();
halfKept.delegate = (await up.evaluate(() => document.querySelector('[data-e2e="todo-delegate-project"]').value)) === delegateTo;
check(
  '写了一半的准备命令、计划里的检查命令、新令牌的名称和勾选、交办选的项目，重画后还在；准备命令存好后按存好的显示',
  halfKept.prepare === 'pnpm-half|install\n--half' && halfKept.prepareSaved === 'npm|ci' && halfKept.plan === 'pnpm-check|test' && halfKept.token.name === '我的客户端' && halfKept.token.open && halfKept.token.bound === boundId && halfKept.delegate,
  JSON.stringify(halfKept),
);

// U0 没做成时不丢字、说得出来：改记忆没存成、新建对话失败；导出的文件名用本机日期
await uiOpen('#/project?ws=w1');
await up.locator('[data-e2e="memory-item"] [data-act="edit"]').first().click();
await up.waitForSelector('[data-e2e="memory-edit-save"]');
await up.fill('[aria-label="改成"]', '改了一半的记忆');
await redraw();
const memoryLeft = await up.evaluate(() => document.querySelector('[aria-label="改成"]').closest('.pref-form').querySelector('.pref-edit-hint').textContent);
await up.evaluate(() => delete window.paldock.__f['memory.correct']);
await up.click('[data-e2e="memory-edit-save"]');
await up.waitForTimeout(400);
const memoryFailed = await up.evaluate(() => ({ text: document.querySelector('[aria-label="改成"]')?.value ?? null, notice: document.querySelector('#pref-toast')?.textContent ?? '' }));
await uiOpen('#/chat?session=s1');
await up.evaluate(() => {
  const real = window.paldock.request;
  window.paldock.request = (name, args) => (name === 'chat.newSession' ? Promise.resolve({ ok: false, code: 'unavailable', message: '数据库正忙，没建成' }) : real(name, args));
});
await up.locator('.chat-sessions button[aria-label*="新建对话"]').first().click();
await up.waitForTimeout(200);
const newChatError = await up.evaluate(() => [...document.querySelectorAll('.chat-sessions .error')].map((e) => e.textContent).join(''));
await up.keyboard.press('Control+k');
await up.fill('dialog.switcher input', '没有这个名字的对话');
await up.keyboard.press('Enter');
await up.waitForTimeout(200);
const switcherError = await up.evaluate(() => document.querySelector('dialog.switcher .error')?.textContent ?? '');
const away = await browser.newPage({ timezoneId: 'Asia/Shanghai' });
await away.goto(`${ui.url}#/settings/prefs`);
await away.waitForSelector('[data-e2e="pref-export"]');
await away.evaluate(() => (window.paldock.__f['personal.export'] = { exportedAt: '2026-12-22T17:30:00.000Z', preferences: [], todos: [] }));
await away.click('[data-e2e="pref-export"]');
await away.waitForFunction(() => window.__saved?.length, null, { timeout: 3000 });
const exportedAs = await away.evaluate(() => window.__saved[0].name);
await away.close();
check(
  '改记忆没存成：写的字和编辑框都在，剩几个字跟着重画算对；新建对话（左栏的「+」、Ctrl+K）没成会说原因；导出文件名用本机的日期',
  memoryLeft.includes(`还能写 ${300 - 7} 字`) && memoryFailed.text === '改了一半的记忆' && memoryFailed.notice !== '' && newChatError.includes('数据库正忙') && switcherError.includes('数据库正忙') && exportedAs === 'paldock-personal-20261223.json',
  JSON.stringify({ memoryLeft, memoryFailed, newChatError, switcherError, exportedAs }),
);

// 1 选中的筛选按钮，鼠标停上去也看得清字（悬停的浅底以前盖掉了选中的深底，字还是浅色）
/** 元素的字和它自己底色的对比度（WCAG）。 */
const contrastOf = (selector) =>
  up.evaluate((sel) => {
    const el = document.querySelector(sel);
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const lum = (color) => {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = [...ctx.getImageData(0, 0, 1, 1).data].map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const s = getComputedStyle(el);
    const [a, b] = [lum(s.color), lum(s.backgroundColor)].sort((x, y) => y - x);
    return Math.round(((a + 0.05) / (b + 0.05)) * 100) / 100;
  }, selector);
const hovered = {};
for (const colorScheme of ['light', 'dark']) {
  await up.emulateMedia({ colorScheme });
  for (const [hash, selector] of [['#/tasks', '.split-list .chip[aria-pressed="true"]'], ['#/usage', '[data-e2e="usage-range"][aria-pressed="true"]']]) {
    await uiOpen(hash);
    await up.hover(selector);
    await up.waitForTimeout(250);
    hovered[`${colorScheme} ${hash}`] = await contrastOf(selector);
  }
}
await up.emulateMedia({ colorScheme: 'light' });
check('选中的筛选按钮（任务、用量），鼠标停上去字和底的对比度仍不低于 4.5，浅色深色都是', Object.values(hovered).every((n) => n >= 4.5), JSON.stringify(hovered));

// 2 没发出去的字换页不丢：对话、任务群、新建任务；只在内存里，发出去就清
await uiOpen('#/chat?session=s1');
await up.evaluate(() => {
  const f = window.paldock.__f;
  f['chat.get:s2'] = { ...f['chat.get'], session: { ...f['chat.get'].session, sessionId: 's2' } };
  f['task.create'] = f['task.get'];
  f['chat.send'] = { messageId: 1 };
  f['workspace.inspect'] = { state: 'repo', path: 'D:\\PalDock' };
});
await up.fill('#chat-input', '写到一半的话');
await uiGo('#/chat?session=s2');
const draftOther = await up.inputValue('#chat-input');
await uiGo('#/tasks');
await uiGo('#/chat?session=s1');
const draftBack = await up.inputValue('#chat-input');
await up.press('#chat-input', 'Enter');
await up.waitForFunction(() => document.querySelector('#chat-input')?.value === '', null, { timeout: 3000 }).catch(() => {});
await uiGo('#/tasks');
await uiGo('#/chat?session=s1');
const draftSent = await up.inputValue('#chat-input');
await uiGo('#/task/task1');
await up.fill('#task-say', '群里写到一半');
await uiGo('#/chat?session=s1');
await uiGo('#/task/task1');
const draftGroup = await up.inputValue('#task-say');
const draftStored = await up.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }).includes('写到一半'));
check(
  '对话和任务群里没发出去的字，换页再回来还在；各个对话分开记；发出去就清；不写进浏览器存储',
  draftOther === '' && draftBack === '写到一半的话' && draftSent === '' && draftGroup === '群里写到一半' && !draftStored,
  JSON.stringify({ draftOther, draftBack, draftSent, draftGroup, draftStored }),
);
await up.evaluate(() => localStorage.setItem('preview.pick', 'D:\\PalDock'));
await uiGo('#/new');
await up.click('form.new-task .row button');
await up.waitForFunction(() => document.querySelector('#project')?.value !== '', null, { timeout: 3000 });
await up.fill('#goal', '给登录页加「记住我」');
await up.fill('#check-exe', 'pnpm');
await up.fill('#check-args', 'test');
await up.check('#check-confirmed');
await uiGo('#/tasks');
await uiGo('#/new');
const draftNew = await up.evaluate(() => ({ project: document.querySelector('#project').value, goal: document.querySelector('#goal').value, exe: document.querySelector('#check-exe').value, args: document.querySelector('#check-args').value, confirmShown: !document.querySelector('.check-confirm').hidden, confirmed: document.querySelector('#check-confirmed').checked }));
// 「基于此任务继续」是另一张表单，不串
await uiGo('#/new?from=task3');
const draftFrom = await up.inputValue('#goal');
await uiGo('#/new');
await up.check('#check-confirmed');
await up.click('form.new-task button[type=submit]');
await up.waitForFunction(() => location.hash.startsWith('#/task/'), null, { timeout: 3000 }).catch(() => {});
await uiGo('#/new');
const draftCreated = await up.evaluate(() => ['#project', '#goal', '#check-exe', '#check-args'].map((s) => document.querySelector(s).value).join(''));
await up.evaluate(() => localStorage.removeItem('preview.pick'));
check(
  '新建任务填到一半，换页再回来还在（项目、目标、检查命令），检查命令要重新勾确认；「基于此任务继续」不串；建好后清掉',
  draftNew.project !== '' && draftNew.goal === '给登录页加「记住我」' && draftNew.exe === 'pnpm' && draftNew.args === 'test' && draftNew.confirmShown && !draftNew.confirmed && draftFrom === '' && draftCreated === '',
  JSON.stringify({ draftNew, draftFrom, draftCreated }),
);

// 3 双击只算一次：对话「发送」、待办「记下」
await uiOpen('#/chat?session=s1');
await up.evaluate(() => localStorage.setItem('preview.delay', 'chat.send:150,todo.add:150'));
await up.fill('#chat-input', '只发一遍');
await up.evaluate(() => {
  const button = [...document.querySelectorAll('.chat-main button')].find((b) => b.textContent.trim() === '发送');
  button.click();
  button.click();
});
await up.waitForTimeout(500);
const sentOnce = await uiCalls('chat.send');
await uiGo('#/todos');
await up.fill('[data-e2e="todo-add"]', '记一下买牛奶');
await up.evaluate(() => {
  const button = document.querySelector('.todo-add button');
  button.click();
  button.click();
});
await up.waitForTimeout(500);
const addedOnce = await uiCalls('todo.add');
await up.evaluate(() => localStorage.removeItem('preview.delay'));
check('双击「发送」只发一遍，双击「记下」只记一条', sentOnce === 1 && addedOnce === 1, JSON.stringify({ sentOnce, addedOnce }));

// 5 对话里的计划卡片：窗口窄时各格折行，字不叠在一起
/** 计划卡片一步里，字和字有没有叠在一起（按每行文字的框比，同一格里的不算）。 */
const planOverlap = () =>
  up.evaluate(() => {
    const boxes = (td) => {
      const range = document.createRange();
      range.selectNodeContents(td);
      return [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1);
    };
    const rows = [...document.querySelectorAll('.message-plan .plan-nodes tr[data-e2e="plan-node"]')];
    const hit = rows.filter((tr) => {
      const cells = [...tr.children].map(boxes);
      return cells.some((a, i) => cells.slice(i + 1).some((b) => a.some((x) => b.some((y) => Math.min(x.right, y.right) - Math.max(x.left, y.left) > 1 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 1))));
    });
    const out = rows.filter((tr) => [...tr.children].some((td) => boxes(td).some((r) => r.right > tr.getBoundingClientRect().right + 1)));
    return { rows: rows.length, overlap: hit.length, out: out.length };
  });
const planFits = {};
for (const width of [720, 800, 860, 960, 1100]) {
  await up.setViewportSize({ width, height: 760 });
  await uiOpen('#/chat?session=s1');
  planFits[width] = await planOverlap();
}
await up.setViewportSize({ width: 1100, height: 760 });
check('对话里的计划卡片：720 到 1100 宽，每一步的字不叠在一起、不出卡片', Object.values(planFits).every((r) => r.rows > 0 && r.overlap === 0 && r.out === 0), JSON.stringify(planFits));

// 6 窗口窄时列表和详情上下排：点一个任务，滚到它的详情；同一个任务重画不再滚
await up.setViewportSize({ width: 860, height: 760 });
await uiOpen('#/tasks');
await up.click('[data-e2e="task-row"][data-task-id="task1"]');
await up.waitForFunction(() => document.getElementById('content')?.dataset.shown?.startsWith('#/task/task1'), null, { timeout: 5000 });
await up.waitForTimeout(400);
const detailTop = () => up.evaluate(() => Math.round(document.querySelector('.split-main').getBoundingClientRect().top - document.getElementById('content').getBoundingClientRect().top));
const topAfterClick = await detailTop();
await up.evaluate(() => (document.getElementById('content').scrollTop = 0));
await up.evaluate(() => window.__previewEvent({ type: 'task.status_changed', aggregateId: 'task1', payload: {} }));
await up.waitForTimeout(500);
const scrollAfterEvent = await up.evaluate(() => document.getElementById('content').scrollTop);
await up.click('[data-e2e="task-row"][data-task-id="task-au00"]');
await up.waitForFunction(() => document.getElementById('content')?.dataset.shown?.startsWith('#/task/task-au00'), null, { timeout: 5000 });
await up.waitForTimeout(400);
const topAfterOther = await detailTop();
await up.setViewportSize({ width: 1100, height: 760 });
check('窗口 860 宽时点一个任务：滚到它的详情；自己翻回列表后来了事件不抢着滚；再点另一个又滚过去', Math.abs(topAfterClick) <= 2 && scrollAfterEvent === 0 && Math.abs(topAfterOther) <= 2, JSON.stringify({ topAfterClick, scrollAfterEvent, topAfterOther }));

// 7 过时的话：待办、提醒、偏好、项目记忆都已经有了，不再写「后面的版本才有」
await uiOpen('#/project?ws=wp');
const aboutText = await up.evaluate(() => document.querySelector('[data-e2e="personal-about"]')?.textContent ?? '');
await uiGo('#/settings/prompts');
const reservedTexts = await up.evaluate(() => Object.fromEntries([...document.querySelectorAll('[data-e2e="prompt-reserved"]')].map((b) => [b.querySelector('h3').textContent, b.textContent])));
check(
  '个人空间写能记待办、提醒、记偏好；「记忆使用约定」写项目记忆已经有了、约定还不能改；都不说以后才有记忆和提醒',
  aboutText.includes('记待办') && aboutText.includes('提醒') && aboutText.includes('偏好') && !aboutText.includes('后面的版本') &&
    reservedTexts['记忆使用约定']?.includes('项目记忆已经有了') && !reservedTexts['记忆使用约定'].includes('等记忆功能做好') && !reservedTexts['工作区文件清单']?.includes('和记忆一起做'),
  JSON.stringify({ aboutText, reservedTexts }),
);

// 8 外部 MCP 现在还不能用：设置页和项目页说法一致，不再指去项目页设
await uiOpen('#/settings?tier=advanced');
const mcpSettings = await up.evaluate(() => {
  const el = document.getElementById('mcp');
  return { text: el?.innerText ?? '', links: el?.querySelectorAll('a, button, input, select').length };
});
await uiGo('#/project?ws=w1');
const mcpProject = await up.evaluate(() => document.getElementById('proj-mcp')?.innerText ?? '');
check('外部 MCP：设置页和项目页都写「还不能用」，设置页没有「去项目页」那几行', mcpSettings.text.includes('还不能用') && mcpSettings.links === 0 && mcpProject.includes('还不能用'), JSON.stringify({ mcpSettings, mcpProject }));

// 10 有执行在跑时，「取消任务」先确认一次；没有在跑的直接取消
const cancelButton = '.tg-head-actions button.danger';
await uiOpen('#/task/task1');
await up.evaluate(() => (window.paldock.__f['task.cancel'] = {}));
await up.click(cancelButton);
await up.waitForTimeout(200);
const askedCancel = await up.evaluate(() => {
  const d = document.querySelector('dialog.confirm[open]');
  return { title: d?.querySelector('h2')?.textContent ?? null, text: d?.innerText ?? '', focus: d?.contains(document.activeElement) ? document.activeElement.textContent : null };
});
const cancelBefore = await uiCalls('task.cancel');
if (askedCancel.title) await up.click('dialog.confirm[open] .actions button:first-child');
const cancelKept = await uiCalls('task.cancel');
if (askedCancel.title) {
  await up.click(cancelButton);
  await up.click('dialog.confirm[open] .danger-fill');
  await up.waitForFunction(() => !document.querySelector('dialog.confirm'), null, { timeout: 3000 }).catch(() => {});
}
const cancelDone = await uiCalls('task.cancel');
await uiOpen('#/tasks');
await up.evaluate(() => {
  for (const n of window.paldock.__f['task.get'].plan.nodes) for (const r of n.runs) r.run.status = 'succeeded';
});
await uiGo('#/task/task1');
await up.click(cancelButton);
await up.waitForTimeout(200);
const idleCancel = { asked: await up.evaluate(() => !!document.querySelector('dialog.confirm[open]')), calls: await uiCalls('task.cancel') };
check(
  '取消任务：有执行在跑时先问一次（写明任务名和后果，光标停在「先不取消」），点了才取消；没有在跑的不问',
  askedCancel.title?.includes('界面改版') && askedCancel.focus === '先不取消' && cancelBefore === 0 && cancelKept === 0 && cancelDone === 1 && !idleCancel.asked && idleCancel.calls === 1,
  JSON.stringify({ askedCancel, cancelBefore, cancelKept, cancelDone, idleCancel }),
);

// 11 任务列表：取消的、失败的不再是绿色标签
await uiOpen('#/chat');
await up.evaluate(() => {
  const f = window.paldock.__f;
  const base = f['task.list'].find((t) => t.subtaskStatus === 'succeeded' && !t.unmetClosed);
  const as = (id, status) => ({ ...base, task: { ...base.task, id, title: id, status }, subtaskStatus: status });
  f['task.list'] = [...f['task.list'], as('t-cancelled', 'cancelled'), as('t-failed', 'failed')];
});
await uiGo('#/tasks');
const pillOf = (id) =>
  up.evaluate((x) => {
    const row = document.querySelector(`[data-task-id="${x}"] [data-e2e="task-row-status"]`);
    return { text: row.textContent, bg: getComputedStyle(row).backgroundColor, color: getComputedStyle(row).color };
  }, id);
const pills = { done: await pillOf('task3'), cancelled: await pillOf('t-cancelled'), failed: await pillOf('t-failed') };
check('任务列表：「已取消」「失败」不用「已完成」的绿色标签', pills.cancelled.text === '已取消' && pills.failed.text === '失败' && pills.cancelled.bg !== pills.done.bg && pills.failed.bg !== pills.done.bg && pills.cancelled.color !== pills.done.color && pills.failed.color !== pills.done.color, JSON.stringify(pills));

// 12、18 小窗口：整个窗口不滚，要滚的是里面那一块；左边图标栏一直放得下，「设置」够得着
/** 按几种窗口大小打开，看整个窗口横竖各能滚多少、「设置」在不在窗口里。 */
const windowFit = async (cases) => {
  const out = {};
  for (const [width, height, hash] of cases) {
    await up.setViewportSize({ width, height });
    await uiOpen(hash);
    out[`${width}x${height} ${hash}`] = await up.evaluate(() => {
      const root = document.documentElement;
      const nav = document.querySelector('.rail nav');
      return { x: root.scrollWidth - root.clientWidth, y: root.scrollHeight - root.clientHeight, settings: nav.scrollHeight <= nav.clientHeight && document.querySelector('.rail nav a.bottom').getBoundingClientRect().bottom <= innerHeight };
    });
  }
  await up.setViewportSize({ width: 1100, height: 760 });
  return out;
};
const narrowFit = await windowFit([[720, 760, '#/project?ws=w1'], [860, 760, '#/project?ws=w1'], [720, 760, '#/project?ws=wp']]);
check('项目页 720、860 宽：整个窗口不横着滚', Object.values(narrowFit).every((s) => s.x <= 0), JSON.stringify(narrowFit));

// 13、17、19、20 版式小处
await uiOpen('#/project?ws=all');
const boardGap = await up.evaluate(() => Math.round(document.querySelector('.proj-main > :not(.error)').getBoundingClientRect().top - document.querySelector('.proj-main').getBoundingClientRect().top));
check('「全部项目」顶上留白，不贴着窗口边', boardGap >= 16, String(boardGap));

// 14 Ctrl+K 里打了字，按一次 Esc 就关（和提示写的一样）
await uiOpen('#/chat?session=s1');
await up.keyboard.press('Control+k');
await up.fill('dialog.switcher input', '打包');
await up.keyboard.press('Escape');
await up.waitForTimeout(150);
const switcherOpen = await up.evaluate(() => !!document.querySelector('dialog.switcher'));
check('快速切换里打了字，按一次 Esc 就关掉', !switcherOpen, String(switcherOpen));

// 15 底部的回执只留在这一页：换到别的页就收起
await uiOpen('#/todos');
await up.evaluate(() => (window.paldock.__f['todo.add'] = { added: true, receipt: '记下了：买牛奶。' }));
await up.fill('[data-e2e="todo-add"]', '记一下买牛奶');
await up.press('[data-e2e="todo-add"]', 'Enter');
await up.waitForSelector('#todo-toast:not([hidden])');
const toastHere = await up.evaluate(() => document.querySelector('#todo-toast').textContent);
await uiGo('#/tasks');
const toastAway = await up.evaluate(() => !document.querySelector('#todo-toast').hidden);
check('待办页的回执，换到别的页就收起', toastHere.startsWith('记下了') && !toastAway, JSON.stringify({ toastHere, toastAway }));
/** 元素里的字占了几行。 */
const linesOf = (selector) =>
  up.evaluate((s) => {
    const range = document.createRange();
    range.selectNodeContents(document.querySelector(s));
    return new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
  }, selector);
await up.setViewportSize({ width: 720, height: 760 });
await uiOpen('#/todos');
const addLines = await linesOf('.todo-add button');
await up.setViewportSize({ width: 1100, height: 760 });
check('待办页 720 宽：「记下」两个字在一行里', addLines === 1, String(addLines));
const short = await windowFit([[720, 440, '#/tasks'], [720, 440, '#/chat?session=s1'], [1100, 560, '#/usage']]);
check('窗口矮（440、560 高，开着免打扰）：整个窗口不滚，左边图标栏每一项连「设置」都放得下', Object.values(short).every((s) => s.x <= 0 && s.y <= 0 && s.settings), JSON.stringify(short));
await uiOpen('#/usage');
const usageCards = await up.evaluate(() => {
  const [a, b, page] = ['.usage-summary', '.usage-rework', '.usage-page'].map((s) => document.querySelector(s).getBoundingClientRect());
  return { gap: Math.round(b.top - a.bottom), widths: [a, b, page].map((r) => Math.round(r.width)) };
});
check('用量页：两张卡中间有间隔，和下面的表一样宽', usageCards.gap >= 8 && new Set(usageCards.widths).size === 1, JSON.stringify(usageCards));
await uiOpen('#/task/task1');
const planHead = [await linesOf('.r-plan .r-head b'), await linesOf('.r-plan .r-head .hint')];
check('任务右栏：「计划第 1 版 · 2 步 · 已确认」和「点开看每一步」各自在一行里，不从中间断开', planHead.join() === '1,1', planHead.join());

// 21 mac / Linux 的路径：开头的斜杠不跑到末尾（路径从左边省略，用了从右往左的排法）
await uiOpen('#/tasks');
await up.evaluate(() => {
  const f = window.paldock.__f;
  for (const w of [f['workspace.list'].find((x) => x.id === 'w1'), f['project.assistants'].workspace]) w.rootPath = '/tmp/a/b';
});
await uiGo('#/project?ws=w1');
/** 屏幕上从左到右看到的第一个字和最后一个字。 */
const edges = (selector) =>
  up.evaluate((s) => {
    const walker = document.createTreeWalker(document.querySelector(s), NodeFilter.SHOW_TEXT);
    const text = walker.nextNode();
    const at = [...text.data].map((ch, i) => {
      const range = document.createRange();
      range.setStart(text, i);
      range.setEnd(text, i + 1);
      return { ch, x: range.getBoundingClientRect().left };
    });
    return at.sort((a, b) => a.x - b.x).map((c) => c.ch).join('');
  }, selector);
const pathSeen = [await edges('[data-ws="w1"] .dir-path'), await edges('.proj-id .dir-path')];
check('项目目录和项目页标题里的 /tmp/a/b 照原样显示', pathSeen.every((p) => p === '/tmp/a/b'), JSON.stringify(pathSeen));

// 新令牌只显示一次：来了事件重画也要留着，直到点「完成」或离开这一页；只在这一页的内存里
await uiOpen('#/settings?tier=advanced');
await up.evaluate(() => {
  window.paldock.__f['external.create'] = { token: 'demo-token-once', config: null };
  window.__logged = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) console[level] = (...args) => window.__logged.push(args.join(' '));
});
const tokenShown = () => up.evaluate(() => [...document.querySelectorAll('#external textarea')].some((t) => t.value === 'demo-token-once'));
await up.fill('[aria-label="令牌名称"]', '我的客户端');
await up.click('.ext-new button.primary');
await up.waitForFunction(() => document.querySelector('#external textarea'), null, { timeout: 3000 });
const tokenOnce = { made: await tokenShown() };
await redraw();
tokenOnce.redrawn = await tokenShown();
tokenOnce.stored = await up.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }).includes('demo-token-once') || window.__logged.join().includes('demo-token-once'));
await uiGo('#/tasks');
await uiGo('#/settings?tier=advanced');
tokenOnce.back = await tokenShown();
await up.fill('[aria-label="令牌名称"]', '第二个');
await up.click('.ext-new button.primary');
await up.waitForFunction(() => document.querySelector('#external textarea'), null, { timeout: 3000 });
await up.evaluate(() => [...document.querySelectorAll('#external button')].find((b) => b.textContent === '完成').click());
await up.waitForTimeout(300);
tokenOnce.closed = await tokenShown();
tokenOnce.name = await up.inputValue('[aria-label="令牌名称"]');
check('新令牌只显示一次的那段：来了事件重画还在；点「完成」或离开这一页就没了；不进浏览器存储和控制台', tokenOnce.made && tokenOnce.redrawn && !tokenOnce.stored && !tokenOnce.back && !tokenOnce.closed && tokenOnce.name === '', JSON.stringify(tokenOnce));

// ---- 桌宠页面（第二次独立审查 A4 到 A9）：替掉 preload 桥，只看页面自己的行为 ----
const petOff = { active: false, until: null, mode: 'exceptions', exceptions: [], rules: [] };
const petSession = (sessionId, title) => ({ session: { sessionId, title, createdAt: '2026-12-01T00:00:00Z' }, workspaceName: 'PalDock', waiting: false, thinking: false, unread: 0, last: null });
/** 开一个桌宠页；clock：用假钟。value / fail / delay 按命令名给返回值、失败原因、等多久。 */
const petOpen = async ({ value = {}, fail = {}, delay = {}, clock = false } = {}) => {
  const page = await browser.newPage({ viewport: { width: 340, height: 490 }, reducedMotion: 'reduce' });
  page.on('pageerror', (e) => console.error('桌宠页面错误', e.message));
  if (clock) await page.clock.install({ time: new Date('2026-12-23T08:00:00Z') });
  await page.addInitScript((d) => {
    const noop = () => () => {};
    const w = (window.__pet = { ...d, events: [], settings: [], view: { size: 'm', reducedMotion: 'system', avatar: null, locked: false, walk: false, sounds: false, volume: 0.5, bubbleDwell: 'auto', clickThrough: false, fullscreen: false } });
    window.paldock = {
      request: async (name) => {
        if (w.delay[name]) await new Promise((r) => setTimeout(r, w.delay[name]));
        return w.fail[name] ? { ok: false, code: 'internal', message: w.fail[name] } : { ok: true, value: w.value[name] ?? null };
      },
      status: async () => ({ state: 'connected', interruptedRuns: 0 }),
      onEvent: (l) => (w.events.push(l), () => {}), onEphemeral: noop, onStatus: noop, onNavigate: noop,
      pet: {
        hit() {}, move() {}, moved() {}, menu() {}, open() {}, walk() {}, fling() {}, halt() {}, track() {}, toggle() {}, room: (rect, bubble) => (w.room = { rect, bubble }),
        onSettings: (l) => (w.settings.push(l), setTimeout(() => l(w.view), 0), () => {}), onInterrupt: noop, onSummon: noop, onCursor: noop, onWalked: noop, onLanded: noop,
      },
    };
  }, { value: { 'attention.list': [], 'task.list': [], 'chat.overview': [petSession('a', 'A'), petSession('b', 'B')], 'focus.get': petOff, ...value }, fail, delay });
  await page.goto(`${ui.url}pet.html`);
  const wait = (ms) => (clock ? page.clock.runFor(ms) : page.waitForTimeout(ms));
  await wait(clock ? 1500 : 700);
  return {
    page,
    wait,
    say: async (text) => (await page.fill('#quick-text', text), await page.press('#quick-text', 'Enter'), await wait(150)),
    event: (event) => page.evaluate((e) => window.__pet.events.forEach((l) => l(e)), event),
    replied: async (sessionId) => (await page.evaluate((id) => window.__pet.events.forEach((l) => l({ type: 'message.created', payload: { sessionId: id, role: 'assistant' } })), sessionId), await wait(700)),
    lock: async (locked) => (await page.evaluate((v) => window.__pet.settings.forEach((l) => l({ ...window.__pet.view, locked: v })), locked), await wait(100)),
    lines: () => page.evaluate(() => [...document.querySelectorAll('#bubble-lines li > * > span')].map((e) => e.textContent)),
    status: () => page.evaluate(() => (document.getElementById('status').hidden ? '' : document.getElementById('status').textContent)),
    /** 收起再点开。 */
    reopen: async () => (await page.evaluate(() => document.getElementById('bubble-close').click()), await wait(100), await page.click('#pet'), await wait(100)),
  };
};
const petReply = { 'chat.get': { session: { title: 'A' }, messages: [{ role: 'assistant', body: '新回复的正文', createdAt: '2026-12-23T08:00:00Z' }] } };

// A4 没显示过的回复不算看过：在看 B 时 A 的到了；锁着屏时到的
const petSeen = await petOpen({ value: petReply });
await petSeen.page.click('#pet');
await petSeen.page.selectOption('#quick-session', 'a');
await petSeen.say('问 A');
await petSeen.page.selectOption('#quick-session', 'b');
await petSeen.replied('a');
await petSeen.reopen();
await petSeen.page.selectOption('#quick-session', 'a');
await petSeen.wait(100);
const seenOther = { first: await petSeen.lines() };
await petSeen.reopen();
seenOther.again = await petSeen.lines();
await petSeen.say('再问 A');
await petSeen.lock(true);
await petSeen.replied('a');
const seenLocked = { locked: await petSeen.lines() };
await petSeen.page.evaluate(() => document.getElementById('bubble-close').click());
await petSeen.lock(false);
await petSeen.page.click('#pet');
await petSeen.wait(100);
seenLocked.first = await petSeen.lines();
await petSeen.reopen();
seenLocked.again = await petSeen.lines();
await petSeen.page.close();
const foldedReply = (lines) => lines.length === 1 && lines[0].startsWith('上一条回复');
check(
  '桌宠：别的对话里到的、锁屏时到的回复，切过去或解锁后先照常展开一次；展开过、收起了才收成一行',
  seenOther.first.join() === '新回复的正文' && foldedReply(seenOther.again) && !seenLocked.locked.join().includes('正文') && seenLocked.first.join() === '新回复的正文' && foldedReply(seenLocked.again),
  JSON.stringify({ seenOther, seenLocked }),
);

// A5 待办条数取失败一次，下一次刷新（最多 30 秒）就重取
const petTodos = await petOpen({ clock: true, value: { 'todo.board': { confirm: [{}, {}], missed: [{ open: true }] } }, fail: { 'todo.board': '忙' } });
const todoRetry = { failed: await petTodos.status() };
await petTodos.page.evaluate(() => (window.__pet.fail = {}));
await petTodos.wait(31_000);
todoRetry.after = await petTodos.status();
await petTodos.page.close();
check('桌宠：待办条数取失败一次，下一次刷新就重取，不等 5 分钟', todoRetry.failed === '' && todoRetry.after.includes('3 条'), JSON.stringify(todoRetry));

// A6 待办那个调用慢，姿态不跟着慢
const petSlow = await petOpen({ clock: true, delay: { 'todo.board': 8_000 }, value: { 'todo.board': { confirm: [{}], missed: [] } } });
await petSlow.page.evaluate(() => (window.__pet.value['attention.list'] = [{ kind: 'approval', title: 'x' }]));
await petSlow.event({ type: 'todo.changed', payload: { status: 'active' } });
await petSlow.wait(1_000);
const slowPose = await petSlow.page.getAttribute('#pet', 'data-pose');
await petSlow.page.evaluate(() => (window.__pet.value['attention.list'] = []));
await petSlow.event({ type: 'approval.resolved', payload: {} });
await petSlow.wait(9_000);
const slowTodos = await petSlow.status();
await petSlow.page.close();
check('桌宠：待办条数取得慢时，「等你」的姿态不等它；取到了再补上那一行', slowPose === 'waiting' && slowTodos.includes('1 条'), JSON.stringify({ slowPose, slowTodos }));

// A7 结束免打扰失败，说的是还开着；没设上的照旧
const petDnd = await petOpen({ value: { 'focus.get': { ...petOff, active: true, until: new Date(Date.now() + 3_600_000).toISOString() } }, fail: { 'focus.end': '服务忙', 'focus.set': '服务忙' } });
await petDnd.page.evaluate(() => document.querySelector('[data-do="dnd"]').click());
await petDnd.wait(300);
const dndFailed = { end: await petDnd.status() };
await petDnd.page.evaluate((off) => (window.__pet.value['focus.get'] = off), petOff);
await petDnd.event({ type: 'focus.changed', payload: {} });
await petDnd.wait(600);
await petDnd.page.evaluate(() => document.querySelector('[data-do="dnd"]').click());
await petDnd.wait(300);
dndFailed.set = await petDnd.status();
await petDnd.page.close();
check('桌宠：结束免打扰失败写「没结束，现在还开着」加原因，和「没设上」分开', dndFailed.end === '免打扰没结束，现在还开着：服务忙' && dndFailed.set === '免打扰没设上：服务忙', JSON.stringify(dndFailed));

// A8 提示很长：输入框和两个按钮一直看得见，长的那段自己滚
const petLong = {};
for (const [n, size, height] of [[600, 'm', 490], [2000, 'm', 490], [400, 's', 450], [400, 'l', 550]]) {
  const p = await petOpen({ fail: { 'chat.send': 'D:/很长的路径/'.repeat(n / 10) } });
  await p.page.setViewportSize({ width: size === 'l' ? 380 : 340, height });
  await p.page.evaluate((s) => window.__pet.settings.forEach((l) => l({ ...window.__pet.view, size: s })), size);
  await p.page.click('#pet');
  await p.say('你好');
  petLong[`${n} ${size}`] = await p.page.evaluate(() => {
    const box = document.getElementById('bubble').getBoundingClientRect();
    const seen = (id) => {
      const r = document.getElementById(id).getBoundingClientRect();
      return r.height > 0 && r.top >= box.top && r.bottom <= box.bottom && box.top >= 0;
    };
    const answer = document.getElementById('bubble-answer');
    answer.scrollTop = 1e6;
    return { input: seen('quick-text'), later: seen('later'), open: seen('open-main'), scrolls: answer.scrollTop > 0, wide: answer.scrollWidth <= answer.clientWidth };
  });
  await p.page.close();
}
check('桌宠：提示很长时输入框和两个按钮都在气泡里看得见，长的那段自己滚得到底', Object.values(petLong).every((s) => Object.values(s).every(Boolean)), JSON.stringify(petLong));

// A9 没发出去：字放回输入框，提示留到再发成功或自己改了字
const petSend = await petOpen({ fail: { 'chat.send': '服务忙' } });
const petBox = async () => ({ text: await petSend.page.inputValue('#quick-text'), hint: (await petSend.page.isVisible('#bubble-answer')) ? await petSend.page.innerText('#bubble-answer') : '' });
await petSend.page.click('#pet');
await petSend.page.selectOption('#quick-session', 'a');
await petSend.say('一段写了很久的话');
const notSent = { now: await petBox() };
await petSend.reopen();
notSent.reopened = await petBox();
await petSend.page.selectOption('#quick-session', 'b');
notSent.other = await petBox();
await petSend.page.selectOption('#quick-session', 'a');
notSent.back = await petBox();
await petSend.page.press('#quick-text', 'End');
await petSend.page.type('#quick-text', '。');
notSent.edited = await petBox();
await petSend.page.press('#quick-text', 'Enter');
await petSend.wait(150);
notSent.failedAgain = await petBox();
await petSend.page.evaluate(() => (window.__pet.fail = {}));
await petSend.page.press('#quick-text', 'Enter');
await petSend.wait(150);
notSent.sent = await petBox();
// 发的时候切走了：字回到原来那个对话，不落到眼前这个
await petSend.page.evaluate(() => ((window.__pet.fail = { 'chat.send': '服务忙' }), (window.__pet.delay = { 'chat.send': 300 })));
await petSend.say('切走前发的');
await petSend.page.selectOption('#quick-session', 'b');
await petSend.wait(400);
notSent.switched = await petBox();
await petSend.page.selectOption('#quick-session', 'a');
notSent.returned = await petBox();
await petSend.page.close();
const sameBox = (s, text, hint) => s.text === text && s.hint === hint;
check(
  '桌宠：没发出去的字放回输入框；提示收起再开、切走再回来都在，自己改了字或再发成功才没；发的时候切走了，字回到原来的对话',
  sameBox(notSent.now, '一段写了很久的话', '没发出去：服务忙') && sameBox(notSent.reopened, '一段写了很久的话', '没发出去：服务忙') && sameBox(notSent.other, '', '') && sameBox(notSent.back, '一段写了很久的话', '没发出去：服务忙') &&
    sameBox(notSent.edited, '一段写了很久的话。', '') && sameBox(notSent.failedAgain, '一段写了很久的话。', '没发出去：服务忙') && notSent.sent.text === '' && notSent.sent.hint.startsWith('已发给') &&
    sameBox(notSent.switched, '', '') && sameBox(notSent.returned, '切走前发的', '没发出去：服务忙'),
  JSON.stringify(notSent),
);

// 收起时提示一行丢掉，只留还在等回复的那句
const petHint = await petOpen({ value: { 'chat.send': {}, ...petReply } });
await petHint.page.click('#pet');
await petHint.page.selectOption('#quick-session', 'a');
await petHint.say('你在忙什么');
await petHint.reopen();
const hintKept = { answered: await petHint.page.isVisible('#bubble-answer') };
await petHint.say('问一句');
await petHint.reopen();
hintKept.waiting = await petHint.page.isVisible('#bubble-answer');
await petHint.replied('a');
hintKept.replied = await petHint.page.isVisible('#bubble-answer');
// A1 页面这一半：气泡开着报气泡那一块，收起了报状态行或没有
hintKept.room = await petHint.page.evaluate(() => {
  const r = document.getElementById('bubble').getBoundingClientRect();
  const { rect, bubble } = window.__pet.room ?? {};
  return !!bubble && Math.abs(rect.y - r.top) <= 1 && Math.abs(rect.height - r.height) <= 1;
});
await petHint.page.evaluate(() => document.getElementById('bubble-close').click());
await petHint.wait(100);
hintKept.roomClosed = await petHint.page.evaluate(() => window.__pet.room?.rect);
await petHint.page.close();
check('桌宠：收起时提示丢掉，只留还在等回复的那句；气泡占的那一块照实报给主进程，收起了报没有', !hintKept.answered && hintKept.waiting && !hintKept.replied && hintKept.room && hintKept.roomClosed === null, JSON.stringify(hintKept));
await up.close();
ui.close();
await browser.close();
process.exit(results.every((r) => r.pass) ? 0 : 1);
