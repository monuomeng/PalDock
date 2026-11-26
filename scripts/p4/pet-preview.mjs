/**
 * P4-03 桌宠预览：不启动 Electron，用示例数据替代 preload 桥，把六种姿态各截一张图。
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
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(await readFile(file));
  } catch {
    res.writeHead(404).end();
  }
}).listen(0);
const port = server.address().port;

const task = (title, subtaskStatus) => ({ task: { id: title, title }, subtaskStatus, latestRunStatus: null, lastActivityAt: '2026-11-26T10:00:00Z' });
const STATES = {
  idle: {},
  busy: { tasks: [task('改样式', 'running')] },
  thinking: { sessions: [{ thinking: true, waiting: false }] },
  waiting: { attention: [{ kind: 'approval' }] },
  dnd: { attention: [{ kind: 'approval' }], focus: { active: true, until: '2026-11-26T12:00:00Z', mode: 'exceptions', exceptions: [] } },
  error: { attention: [{ kind: 'unconfirmed_run' }] },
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
    };
    const noop = () => () => {};
    window.paldock = {
      request: async (name) => ({ ok: true, value: results[name] ?? null }),
      status: async () => ({ state: 'connected', interruptedRuns: 0 }),
      onEvent: noop, onEphemeral: noop, onStatus: noop, onNavigate: noop,
      pet: { hit() {}, move() {}, moved() {}, menu() {}, open() {}, onSettings: noop, onInterrupt: noop, onSummon: noop },
    };
    document.documentElement.style.background = '#9fb3c8';
  }, data);
  await page.goto(`http://localhost:${port}/pet.html`);
  await page.waitForFunction((p) => document.getElementById('pet')?.dataset.pose === p, data.click ? 'waiting' : pose);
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
