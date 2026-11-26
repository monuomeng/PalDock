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
};

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const browser = await chromium.launch();
for (const [pose, data] of Object.entries(STATES)) {
  const page = await browser.newPage({ viewport: { width: 320, height: 420 }, colorScheme: dark ? 'dark' : 'light', reducedMotion: 'reduce' });
  await page.addInitScript((d) => {
    const results = {
      'attention.list': d.attention ?? [],
      'task.list': d.tasks ?? [],
      'chat.overview': d.sessions ?? [],
      'focus.get': d.focus ?? { active: false, until: null, mode: 'exceptions', exceptions: [] },
    };
    const noop = () => () => {};
    window.paldock = {
      request: async (name) => ({ ok: true, value: results[name] ?? null }),
      status: async () => ({ state: 'connected', interruptedRuns: 0 }),
      onEvent: noop, onEphemeral: noop, onStatus: noop, onNavigate: noop,
      pet: { hit() {}, move() {}, moved() {}, menu() {}, open() {}, onSettings: noop },
    };
    document.documentElement.style.background = '#9fb3c8';
  }, data);
  await page.goto(`http://localhost:${port}/pet.html`);
  await page.waitForFunction((p) => document.getElementById('pet')?.dataset.pose === p, pose);
  await page.screenshot({ path: join(out, `pet-${pose}${dark ? '-dark' : ''}.png`) });
  await page.close();
}
await browser.close();
server.close();
console.log(`截图在 ${out}`);
