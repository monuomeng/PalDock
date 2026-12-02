// 合成大数据下整页重绘要多久（AU-01，监督线程 2026-12-02 定）：一个对话 2000 条消息、一个任务 60 个节点加 500 条团队动态、
// 任务列表 500 个任务。不起 Electron 和本地服务：用界面预览的示例数据（scripts/p4/ui-fixtures.mjs）放大到这个规模，
// 在 Chromium 里打开管理窗口（需要 playwright），量渲染进程这一侧：
//   切进去：从「待我处理」切到这一页，点击 → 新内容画出来；
//   事件重绘：停在这一页，模拟一个会让它整页重绘的持久事件，事件 → 重绘画出来；
// 以及这一页的 DOM 节点数。数据库查询和本机 IPC 不在里面（他电脑上 copy3 量过，请求都在 130 毫秒以内）。
// 任何一项超过 100 毫秒，再讨论增量渲染或长列表只画可见部分；都不超过就留作回归检查（见 docs/phases/admin-ux/decisions.md）。
// 用法：pnpm build 之后 `node scripts/ux/big-render.mjs [--out 目录] [--rounds 5] [--scale 1]`
//   --scale 把三项规模一起乘上去（比如 2 = 4000 条消息、120 个节点、1000 条动态、1000 个任务），看趋势。
// 结果写到 <out>/big-render.json 和 <out>/big-render.md。数字只看趋势：云上 Linux 和他的电脑不是一个速度。
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { at, fixtures } from '../p4/ui-fixtures.mjs';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const out = resolve(opt('out', 'au01-results'));
const rounds = Number(opt('rounds', 5));
const scale = Number(opt('scale', 1));
const SIZE = { messages: 2000 * scale, nodes: 60 * scale, timeline: 500 * scale, tasks: 500 * scale };

/** 把示例数据放大：消息、计划节点、团队动态、任务列表都按原样轮着复制，编号各不相同。 */
function bigFixtures() {
  const f = structuredClone(fixtures);
  const chat = f['chat.get'];
  const baseMessages = chat.messages;
  chat.messages = Array.from({ length: SIZE.messages }, (_, i) => ({ ...baseMessages[i % baseMessages.length], id: i + 1, createdAt: at(SIZE.messages - i) }));

  const plan = f['task.get'].plan;
  const [baseNode] = plan.nodes;
  plan.nodes = Array.from({ length: SIZE.nodes }, (_, i) => {
    const key = `n${i + 1}`;
    return {
      ...structuredClone(baseNode),
      node: { ...baseNode.node, position: i + 1, key, title: `第 ${i + 1} 步：${baseNode.node.title}`, dependsOn: i > 0 ? [`n${i}`] : [] },
      subtask: { ...baseNode.subtask, id: `sub${i + 1}` },
    };
  });
  const baseEntries = plan.timeline.entries;
  plan.timeline = {
    states: plan.nodes.map((n) => ({ nodeKey: n.node.key, owner: '开发助手', waitingOn: null, next: '已完成' })),
    entries: Array.from({ length: SIZE.timeline }, (_, i) => ({ ...baseEntries[i % baseEntries.length], at: at(SIZE.timeline - i), nodeKey: `n${(i % SIZE.nodes) + 1}` })),
  };

  const baseRows = f['task.list'];
  f['task.list'] = Array.from({ length: SIZE.tasks }, (_, i) => {
    const row = structuredClone(baseRows[i % baseRows.length]);
    row.task = { ...row.task, id: `big-task-${i}`, title: `${row.task.title}（${i + 1}）` };
    return row;
  });
  return f;
}

const PAGES = [
  { what: `对话（${SIZE.messages} 条消息）`, hash: '#/chat?session=s1', event: { type: 'plan.proposed', aggregateId: 'p-big', payload: { taskId: 'task1' } } },
  { what: `任务详情（${SIZE.nodes} 个节点、${SIZE.timeline} 条团队动态）`, hash: '#/task/task1', event: { type: 'task.status_changed', aggregateId: 'task1', payload: {} } },
  { what: `任务列表（${SIZE.tasks} 个任务）`, hash: '#/tasks', event: { type: 'task.status_changed', aggregateId: 'big-task-0', payload: {} } },
];

const { previewServer } = await import('../p4/ui-fixtures.mjs');
const server = previewServer(bigFixtures());
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('pageerror', (e) => console.error('页面错误', e.message));
// 计时开关（perf.ts 在页面加载时读）
await page.goto(server.url);
await page.evaluate(() => localStorage.setItem('paldock.perf', '1'));
await page.reload();
await page.evaluate(() => (location.hash = '#/attention'));
await page.waitForFunction(() => !!window.__paldockPerf);

/** 等某个条件下的那次重绘画出来，返回它（最多 30 秒）。 */
const nextRender = (cause, view, t0) =>
  page.evaluate(
    async ({ cause, view, t0 }) => {
      const seen = [];
      const deadline = performance.now() + 30_000;
      while (performance.now() < deadline) {
        seen.push(...window.__paldockPerf.take());
        const done = seen.find((e) => e.kind === 'render' && e.cause === cause && e.view === view && !e.discarded && e.at >= t0);
        if (done) return { ms: done.at + done.paint - t0, build: done.build, swap: done.swap };
        await new Promise((r) => setTimeout(r, 20));
      }
      return null;
    },
    { cause, view, t0 },
  );

const stats = (values) => {
  const v = values.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  return v.length ? { p50: v[Math.floor((v.length - 1) / 2)], max: v.at(-1), n: v.length } : null;
};
const fmt = (s) => (s ? `${s.p50.toFixed(0)} / ${s.max.toFixed(0)}（${s.n}）` : '超时');

const rows = [];
for (const target of PAGES) {
  const view = target.hash.startsWith('#/task/') ? 'task' : target.hash.slice(2).split('?')[0];
  const enter = [];
  const redraw = [];
  for (let r = 0; r < rounds; r++) {
    await page.evaluate(() => (location.hash = '#/attention'));
    await page.waitForTimeout(400);
    await page.evaluate(() => window.__paldockPerf.take());
    const t0 = await page.evaluate((hash) => ((location.hash = hash), performance.now()), target.hash);
    enter.push(await nextRender('route', view, t0));
    await page.waitForTimeout(300);
    await page.evaluate(() => window.__paldockPerf.take());
    const t1 = await page.evaluate((event) => (window.__previewEvent(event), performance.now()), target.event);
    redraw.push(await nextRender('event', view, t1));
  }
  const nodes = await page.evaluate(() => document.querySelector('#content').getElementsByTagName('*').length);
  rows.push({ what: target.what, nodes, enter: stats(enter.map((e) => e?.ms)), enterBuild: stats(enter.map((e) => e?.build)), redraw: stats(redraw.map((e) => e?.ms)), redrawBuild: stats(redraw.map((e) => e?.build)) });
  console.log(`${target.what}：切进去 ${fmt(rows.at(-1).enter)}，事件重绘 ${fmt(rows.at(-1).redraw)}，DOM ${nodes}`);
}
await browser.close();
server.close();

const over = rows.filter((r) => [r.enter, r.redraw].some((s) => !s || s.p50 > 100));
const md = [
  `## 合成大数据下的整页重绘（${process.platform}-${process.arch}，${new Date().toISOString()}，规模 ×${scale}）`,
  '',
  '渲染进程这一侧（示例数据，不含数据库和 IPC）；p50 / 最大（次数），毫秒；「其中拼页面」是取数据和拼 DOM，其余是换进页面和画出来。',
  '',
  '| 页面 | DOM 节点数 | 切进去 | 其中拼页面 | 事件重绘 | 其中拼页面 |',
  '|---|---|---|---|---|---|',
  ...rows.map((r) => `| ${r.what} | ${r.nodes} | ${fmt(r.enter)} | ${fmt(r.enterBuild)} | ${fmt(r.redraw)} | ${fmt(r.redrawBuild)} |`),
  '',
  over.length ? `**超过 100 毫秒：${over.map((r) => r.what).join('、')}**，按 decisions.md 回头讨论增量渲染或只画可见部分。` : '都没超过 100 毫秒。',
  '',
].join('\n');
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'big-render.json'), JSON.stringify({ scale, size: SIZE, rows }, null, 2));
writeFileSync(join(out, 'big-render.md'), md);
console.log(`结果：${join(out, 'big-render.md')}`);
