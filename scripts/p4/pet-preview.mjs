/**
 * P4-03 / P4-22 桌宠预览：不启动 Electron，用示例数据替代 preload 桥，把六种姿态、状态气泡、悬停按钮和几个动作各截一张图。
 * 用法：pnpm build 之后 `node scripts/p4/pet-preview.mjs <输出目录> [dark]`（需要 playwright）。
 */
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = resolve(fileURLToPath(import.meta.url), '../../../apps/desktop/static');
const out = resolve(process.argv[2] ?? 'pet-preview');
const dark = process.argv[3] === 'dark';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const server = createServer(async (req, res) => {
  try {
    const file = join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
    // 先读再写头：读不到时还能回 404（先写头的话 Windows 上会报 ERR_HTTP_HEADERS_SENT）
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(body);
  } catch {
    res.writeHead(404).end();
  }
}).listen(0);
const port = server.address().port;

const task = (title, subtaskStatus) => ({ task: { id: title, title }, subtaskStatus, latestRunStatus: null, lastActivityAt: new Date(Date.now() - 3 * 60_000).toISOString() });
/** 免打扰到一小时以后（写成今天的钟点）。 */
const quiet = { active: true, until: new Date(Date.now() + 60 * 60_000).toISOString(), mode: 'exceptions', exceptions: [], rules: [] };
const STATES = {
  idle: {},
  busy: { tasks: [task('改样式', 'running')] },
  thinking: { sessions: [{ thinking: true, waiting: false }] },
  waiting: { attention: [{ kind: 'approval' }] },
  dnd: { attention: [{ kind: 'approval' }], focus: { active: true, until: '2026-11-26T12:00:00Z', mode: 'exceptions', exceptions: [] } },
  error: { attention: [{ kind: 'unconfirmed_run' }] },
  // P4-22：状态气泡（团队动态）、悬停按钮、事件动作、反射、睡着、穿透
  status: {
    tasks: [task('改桌宠样式', 'running'), task('写文档', 'queued')],
    detail: { timeline: { entries: [], states: [{ nodeId: 'n1', owner: '开发助手', waitingOn: '开发助手', next: '改完交给测试' }] } },
    pose: 'busy',
  },
  hover: { pose: 'idle', hover: true },
  cheer: { pose: 'idle', fire: { type: 'task.status_changed', payload: { to: 'succeeded' } } },
  worried: { tasks: [task('改样式', 'running')], pose: 'busy', fire: { type: 'task.status_changed', payload: { to: 'failed' } } },
  raise: { pose: 'idle', fire: { type: 'approval.requested', payload: {} } },
  dizzy: { pose: 'idle', pokes: 4 },
  sleep: { pose: 'idle', view: { locked: true } },
  ghost: { pose: 'idle', view: { clickThrough: true }, hover: true },
  // 点开的气泡（P4-22）：只给快速对话；空闲时只有输入框，待确认的事收成一行、点开才列；不翻旧回复
  chat: { pose: 'idle', click: true },
  bubble: {
    attention: [{ kind: 'approval', taskId: 't1', runId: 'r1', title: '读图' }],
    sessions: [
      { session: { sessionId: 's1', title: 'P4 开发' }, workspaceName: 'PalDock', waiting: true, thinking: false, unread: 0, last: { body: '测试助手想读项目外的两张图做截图对比，建议放行。', at: '2026-11-26T10:00:00Z' } },
      { session: { sessionId: 's2', title: '路线图' }, workspaceName: 'PalDock', waiting: false, thinking: false, unread: 0, last: null },
    ],
    detail: { session: { sessionId: 's1', title: 'P4 开发' }, messages: [{ role: 'assistant', body: '好，我拆成两步：开发助手改样式，测试助手跑截图对比。' }] },
    click: true,
    pose: 'waiting',
  },
  // 一个项目都没有（AU-16）：会话下拉里只有个人空间的对话，发出去的话交给个人空间的协调助手
  personal: {
    sessions: [{ session: { sessionId: 'sp', title: '新对话' }, workspaceName: '个人空间', waiting: false, thinking: false, unread: 0, last: null }],
    click: true,
    pose: 'idle',
  },
  expanded: {
    attention: [{ kind: 'approval', taskId: 't1', runId: 'r1', title: '读图' }],
    sessions: [{ session: { sessionId: 's1', title: 'P4 开发' }, workspaceName: 'PalDock', waiting: true, thinking: false, unread: 0, last: { body: '测试助手想读项目外的两张图做截图对比。', at: '2026-11-26T10:00:00Z' } }],
    click: true,
    expand: true,
    pose: 'waiting',
  },
  // 助手主动要你审批：目标、原因、选项（选项带你去原处）
  approval: {
    attention: [{ kind: 'approval', taskId: 't1', runId: 'r1', title: '读图', reason: '测试助手要拿两张图做截图对比', approval: { id: 'a1', runId: 'r1', summary: '读项目外的 D:\\shots\\login.png', fingerprint: 'fp', questionId: 'q1', routeReason: null } }],
    interrupt: { type: 'delivery.interrupt', matterKey: 'question:q1', title: '协调助手在问你', body: '读 D:\\shots\\login.png？', why: '你设了免打扰，这件事只能你批', sessionId: 's1', taskId: 't1', sensitive: false, link: '#/chat?session=s1' },
    pose: 'waiting',
  },
  // 导入的静态形象（只有一张图）：被拎起时的通用倾斜
  'avatar-lifted': { pose: 'idle', view: { avatar: { id: 'x', name: '静态图', author: null, license: null, poses: { idle: 'tray/idle@2x.png', busy: 'tray/idle@2x.png', thinking: 'tray/idle@2x.png', waiting: 'tray/idle@2x.png', dnd: 'tray/idle@2x.png', error: 'tray/idle@2x.png' }, actions: {} } }, lift: 10 },
  lifted: { pose: 'idle', lift: 10 },
  // P5 第五片：看过的回复收成一行（发一句、收到回复、收起、再点开）
  history: {
    sessions: [{ session: { sessionId: 's1', title: 'P5 开发' }, workspaceName: 'PalDock', waiting: false, thinking: false, unread: 0, last: null }],
    detail: { session: { sessionId: 's1', title: 'P5 开发' }, messages: [{ role: 'assistant', body: '好，我拆成两步：先改气泡，再补用例。', createdAt: new Date(Date.now() - 5 * 60_000).toISOString() }] },
    send: '先改气泡',
    pose: 'idle',
  },
  // P5 第五片：待办这边等你看的（2 条等你确认、1 条错过的提醒）：状态行一张、气泡一张
  todos: { board: true, pose: 'idle', wait: '#status:not([hidden])' },
  'todos-bubble': { board: true, pose: 'idle', click: true, waitText: '待办：' },
  // 第四片包 5：「今天先做什么」列五条（看输入框还在不在眼前）
  today: { board: true, pose: 'idle', ask: '今天先做什么' },
  // P5 第五片：免打扰中悬停（按钮的字另写到 .txt，系统提示框截不进来）；免打扰中任务做成了，仍是戴耳机（.txt 里写当时在演的动作，应为空）
  'dnd-hover': { focus: quiet, pose: 'dnd', hover: true, note: ['[data-do="dnd"]', 'title'] },
  'dnd-cheer': { focus: quiet, pose: 'dnd', fire: { type: 'task.status_changed', payload: { to: 'succeeded' } }, note: ['#pet', 'data-action'] },
};

/** todo.board 的示例：只有等你确认和错过的提醒有内容（桌宠只数这两样）。 */
const item = (todoId, title) => ({ todoId, title });
const todayItem = (id, title, reasons) => ({ id, version: 1, title, reasons, repeatText: null, occurrenceToday: false });
const BOARD = {
  dateText: '11 月 26 日（周四）',
  today: [todayItem('d1', '交周报', ['今天截止']), todayItem('d2', '回复物业', ['标了重要']), todayItem('d3', '买牛奶', []), todayItem('d4', '约体检', ['计划今天']), todayItem('d5', '整理发票', []), todayItem('d6', '给猫买粮', [])],
  upcoming: [], parked: [], closed: [],
  confirm: [item('t1', '交房租'), item('t2', '回复物业')],
  missed: [{ todoId: 't3', title: '吃药', text: '错过 1 次', important: false, open: true }, { todoId: 't4', title: '浇花', text: '错过 2 次', important: false, open: false }],
};

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const browser = await chromium.launch();
/** 截图时顺手查的几样，不对就在最后报出来、退出码 1。 */
const failures = [];
for (const [pose, data] of Object.entries(STATES)) {
  const page = await browser.newPage({ viewport: { width: 340, height: 490 }, colorScheme: dark ? 'dark' : 'light', reducedMotion: 'reduce' });
  await page.addInitScript((d) => {
    const results = {
      'attention.list': d.attention ?? [],
      'task.list': d.tasks ?? [],
      'chat.overview': d.sessions ?? [],
      'focus.get': d.focus ?? { active: false, until: null, mode: 'exceptions', exceptions: [] },
      'chat.get': d.detail ?? { session: {}, messages: [] },
      'task.get': d.detail ?? {},
      'todo.board': d.board ?? null,
      'chat.send': {},
    };
    const noop = () => () => {};
    const view = { size: 'm', reducedMotion: 'system', avatar: null, locked: false, walk: false, sounds: false, volume: 0.5, bubbleDwell: 'auto', clickThrough: false, fullscreen: false, ...d.view };
    window.__events = [];
    window.paldock = {
      request: async (name) => ({ ok: true, value: results[name] ?? null }),
      status: async () => ({ state: 'connected', interruptedRuns: 0 }),
      onEvent: (l) => (window.__events.push(l), () => {}), onEphemeral: noop, onStatus: noop, onNavigate: noop,
      pet: {
        hit() {}, move() {}, moved() {}, menu() {}, open() {}, walk() {}, fling() {}, halt() {}, track() {}, room() {}, toggle() {},
        onSettings: (l) => (setTimeout(() => l(view), 0), () => {}),
        onInterrupt: (l) => (d.interrupt && setTimeout(() => l(d.interrupt), 300), () => {}), onSummon: noop, onCursor: noop, onWalked: noop, onLanded: noop,
      },
    };
    document.documentElement.style.background = '#9fb3c8';
  }, { ...data, board: data.board ? BOARD : undefined });
  await page.goto(`http://localhost:${port}/pet.html`);
  await page.waitForFunction((p) => document.getElementById('pet')?.dataset.pose === p, data.pose ?? (data.click ? 'waiting' : pose));
  if (data.fire) await page.evaluate((e) => window.__events.forEach((l) => l(e)), data.fire);
  if (data.pokes) for (let i = 0; i < data.pokes; i++) await page.click('#pet');
  if (data.hover) {
    await page.hover('#pet');
    await page.mouse.move(170, 380);
    await page.waitForTimeout(600);
  }
  if (data.view?.locked) await page.waitForTimeout(1100);
  if (data.fire || data.pokes) await page.waitForTimeout(150);
  if (pose === 'status') await page.waitForSelector('#status:not([hidden])');
  if (data.click) {
    await page.click('#pet');
    await page.waitForSelector('#bubble:not([hidden])');
    // 会话下拉在刷新后才填上（约 400 毫秒）：有会话的状态等选项出来再拍，不然拍到的是空下拉
    if (data.sessions?.length) await page.waitForFunction((n) => document.querySelectorAll('#quick-session option').length === n, data.sessions.length);
    if (data.expand) await page.click('.summary button');
    await page.waitForTimeout(100);
  }
  if (data.waitText) await page.waitForFunction((t) => document.getElementById('bubble-lines').textContent.includes(t), data.waitText);
  if (data.interrupt) await page.waitForSelector('.approval');
  if (data.wait) await page.waitForSelector(data.wait);
  if (data.send) {
    await page.click('#pet');
    await page.waitForFunction(() => document.querySelectorAll('#quick-session option').length > 0);
    await page.fill('#quick-text', data.send);
    await page.press('#quick-text', 'Enter');
    await page.waitForTimeout(100);
    await page.evaluate((sessionId) => window.__events.forEach((l) => l({ type: 'message.created', payload: { sessionId, role: 'assistant' } })), data.sessions[0].session.sessionId);
    await page.waitForFunction(() => document.getElementById('bubble-lines').textContent.includes('先改气泡，再补用例'));
    await page.keyboard.press('Escape');
    await page.waitForSelector('#bubble', { state: 'hidden' });
    await page.click('#pet');
    await page.waitForFunction(() => document.getElementById('bubble-lines').textContent.includes('上一条回复'));
  }
  if (data.ask) {
    await page.click('#pet');
    await page.fill('#quick-text', data.ask);
    await page.press('#quick-text', 'Enter');
    await page.waitForSelector('#bubble-today:not([hidden]) li');
    await page.waitForTimeout(100);
    // 复核 S5：列了五条，输入框也得不用滚就看得见
    const seen = await page.evaluate(() => {
      const box = document.getElementById('quick-text').getBoundingClientRect();
      const bubble = document.getElementById('bubble').getBoundingClientRect();
      return box.top >= bubble.top && box.bottom <= bubble.bottom && box.bottom <= innerHeight;
    });
    if (!seen) failures.push(`${pose}：列了「今天先做」以后输入框要滚动才看得见`);
  }
  if (data.note) await writeFile(join(out, `pet-${pose}${dark ? '-dark' : ''}.txt`), `${(await page.getAttribute(...data.note)) ?? ''}\n`);
  if (data.lift) {
    // 模拟被拎着：写上 lifted 和倾斜角（真实拖动时由页面按速度逐帧算）
    await page.evaluate((deg) => {
      const pet = document.getElementById('pet');
      pet.dataset.action = 'lifted';
      if (document.getElementById('avatar').getAttribute('src')) pet.dataset.motion = 'generic';
      pet.style.setProperty('--lean', `${deg}deg`);
    }, data.lift);
    await page.waitForTimeout(100);
  }
  await page.screenshot({ path: join(out, `pet-${pose}${dark ? '-dark' : ''}.png`) });
  await page.close();
}

// 走路的四个相位（不减少动画）：左右脚交替抬起，身体跟着起伏
const gaitPage = await browser.newPage({ viewport: { width: 340, height: 490 }, reducedMotion: 'no-preference' });
await gaitPage.addInitScript(() => {
  const noop = () => () => {};
  window.paldock = {
    request: async (name) => ({ ok: true, value: { 'attention.list': [], 'task.list': [], 'chat.overview': [], 'focus.get': { active: false } }[name] ?? null }),
    status: async () => ({ state: 'connected', interruptedRuns: 0 }),
    onEvent: noop, onEphemeral: noop, onStatus: noop, onNavigate: noop,
    pet: { hit() {}, move() {}, moved() {}, menu() {}, open() {}, walk() {}, fling() {}, halt() {}, track() {}, room() {}, toggle() {}, onSettings: noop, onInterrupt: noop, onSummon: noop, onCursor: noop, onWalked: noop, onLanded: noop },
  };
  document.documentElement.style.background = '#9fb3c8';
});
await gaitPage.goto(`http://localhost:${port}/pet.html`);
await gaitPage.waitForFunction(() => document.getElementById('pet')?.dataset.pose === 'idle');
await gaitPage.evaluate(() => (document.getElementById('pet').dataset.action = 'walk'));
for (const [i, t] of [0, 140, 280, 420].entries()) {
  await gaitPage.evaluate((ms) => document.getAnimations().forEach((a) => (a.pause(), (a.currentTime = ms))), t);
  await gaitPage.locator('#pet').screenshot({ path: join(out, `pet-gait-${i}${dark ? '-dark' : ''}.png`) });
}
await browser.close();
server.close();
console.log(`截图在 ${out}`);
if (failures.length) {
  console.error(failures.join('\n'));
  process.exitCode = 1;
}
