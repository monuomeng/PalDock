/**
 * P4-03 / P4-22 桌宠预览：不启动 Electron，用示例数据替代 preload 桥，把六种姿态、状态气泡、悬停按钮和几个动作各截一张图。
 * 用法：pnpm build 之后 `node scripts/p4/pet-preview.mjs <输出目录> [dark]`（需要 playwright）。
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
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
  // 点开的气泡：在问你的对话、待处理、免打扰、最新回复
  bubble: {
    attention: [{ kind: 'approval', taskId: 't1', runId: 'r1', title: '读图' }],
    sessions: [
      { session: { sessionId: 's1', title: 'P4 开发' }, workspaceName: 'PalDock', waiting: true, thinking: false, unread: 0, last: { body: '测试助手想读项目外的两张图做截图对比，建议放行。', at: '2026-11-26T10:00:00Z' } },
      { session: { sessionId: 's2', title: '路线图' }, workspaceName: 'PalDock', waiting: false, thinking: false, unread: 0, last: null },
    ],
    detail: { session: { sessionId: 's1', title: 'P4 开发' }, messages: [{ role: 'assistant', body: '好，我拆成两个节点：开发助手改样式，测试助手跑截图对比。' }] },
    click: true,
  },
};

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const browser = await chromium.launch();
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
    };
    const noop = () => () => {};
    const view = { size: 'm', reducedMotion: 'system', avatar: null, locked: false, walk: false, sounds: false, volume: 0.5, bubbleDwell: 'auto', clickThrough: false, fullscreen: false, ...d.view };
    window.__events = [];
    window.paldock = {
      request: async (name) => ({ ok: true, value: results[name] ?? null }),
      status: async () => ({ state: 'connected', interruptedRuns: 0 }),
      onEvent: (l) => (window.__events.push(l), () => {}), onEphemeral: noop, onStatus: noop, onNavigate: noop,
      pet: {
        hit() {}, move() {}, moved() {}, menu() {}, open() {}, walk() {}, fling() {}, halt() {}, track() {}, toggle() {},
        onSettings: (l) => (setTimeout(() => l(view), 0), () => {}),
        onInterrupt: noop, onSummon: noop, onCursor: noop, onWalked: noop, onLanded: noop,
      },
    };
    document.documentElement.style.background = '#9fb3c8';
  }, data);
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
    await page.waitForSelector('.reply');
  }
  await page.screenshot({ path: join(out, `pet-${pose}${dark ? '-dark' : ''}.png`) });
  await page.close();
}
await browser.close();
server.close();
console.log(`截图在 ${out}`);
