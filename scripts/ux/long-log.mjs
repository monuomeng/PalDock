// 管理端改版 AU-01 实测：真实 Electron 窗口 + 本地服务 + 离线模拟执行器（不调模型、不联网），量「卡」在哪里。
// 用法：先 `pnpm install && pnpm build`，再在仓库根目录运行
//   node scripts/ux/long-log.mjs [--out 目录] [--label 名字] [--data 全新的空目录] [--lines 6000] [--rate 50] [--rounds 2] [--keep]
// 数据一律写在全新的临时目录（--data 给的目录必须不存在或是空的），不碰真实数据，也不会触发迁移冻结。
// 量的东西（都在渲染进程里用 window.__paldockPerf 记，见 apps/desktop/renderer/src/perf.ts）：
//   1. 切页：从每一页点导航到每一页，「点击 → 导航高亮」「点击 → 新内容画出来」，以及这期间每个请求的耗时。空闲、有长日志任务在跑各一遍。
//   2. 长日志任务（模拟执行器按每秒 rate 行输出 lines 行）跑着时：每秒到达的事件数、每次事件触发的重绘耗时、每个事件触发了几次请求。
//   3. 输入框按键延迟：对话页输入框里打字，按键到下一帧画出来。
//   4. 本地服务的慢请求日志（超过 200 毫秒的命令，从进程输出里收）。
//   5. 可选 --real-models [codex 路径]：只把「取 Codex 模型列表」指到本机真实的 codex（其余仍是模拟执行器），量模型列表
//      返回空、失败、一直不回（超时）、真实冷启动第一次、第二次（有缓存）各要多久，以及冷启动时打开项目页要多久。
//      真实的 codex 只被调 initialize 和 model/list，不开对话、不用额度。没给路径时在 PATH 里找，找不到就跳过这一项。
//      加 --no-hang 跳过「一直不回」那一项（要等满超时，现在是 60 秒）。
//   6. 跑任务时同时制造会让页面整页重绘的持久事件（--churn 毫秒，默认 1500；0 关掉）：给协调助手发消息（它会回）、
//      建要审批的任务、把出现的审批批掉。长日志本身是临时输出事件，不触发整页重绘，只靠它量不到重绘。
//   7. 可选 --from-copy <数据目录>：把这个数据目录整份复制到临时目录（数据库用在线备份，PalDock 开着也行），对副本运行。
//      原目录只读：数据库用 SQLite 在线备份读出一份一致的快照（运行中的 PalDock 开着、有 -wal 也一样），打不开就报错退出、不重试。
//      结果文件里只有耗时、条数这类数字和页面地址，不写对话或任务文本。
//      副本先迁移到当前版本（只跑迁移，不起服务），再做隔离，然后才启动：渠道全部停用（不连飞书 / Telegram，不收不发）、
//      项目路径改成临时空仓库并暂停（不派单、不碰你的仓库）、工作树路径改到不存在的位置、撤掉排定的自动确认、
//      没结束的工作树清理和 git 操作置为取消、没结束的合并置为冲突（合并没有「取消」这一状态）、排着的协调助手唤醒丢掉
//      （不然模拟协调助手会被真实对话唤醒、往副本里写消息）。迁移只落在副本上，量完删掉副本（--keep 保留）。
//      制造事件时只批本轮自己建的任务的审批，副本里原有的待批审批不碰。
//      这时本地服务的输出不打到屏幕上（里面可能有标题或正文），写到临时目录里的 app.log，随副本一起删（--keep 保留）；
//      失败时屏幕上只有错误信息。
//      另外量「消息最多的对话」「节点最多的任务」两页切进切出，记它们的 DOM 节点数和拼页面耗时。
// 结果写到 <out>/au01-<label>.json（原始条目 + 汇总）和 <out>/au01-<label>.md（汇总表，可以直接贴进 findings.md）。
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveCodexCommand } from '../../packages/runtime-codex/dist/index.js';

const root = resolve(import.meta.dirname, '..', '..');
const appDir = join(root, 'apps', 'desktop');
const electron = createRequire(join(appDir, 'package.json'))('electron');

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback;
};
const flag = (name) => argv.includes(`--${name}`);
/**
 * --real-models 后面跟的路径；只写开关时和 PalDock 一样找（resolveCodexCommand：按 PATHEXT、npm 的 codex.cmd 外壳改成直接起程序）。
 * 没开时 null，找不到时 undefined。
 */
const realCodex = flag('real-models')
  ? (() => {
      const given = opt('real-models', '');
      return resolveCodexCommand(given && !given.startsWith('--') ? resolve(given) : undefined, process.execPath);
    })()
  : null;
const realCodexText = realCodex ? [realCodex.command, ...realCodex.prefixArgs].join(' ') : ''; 
const label = opt('label', gitHead());
const out = resolve(opt('out', 'au01-results'));
const lines = Number(opt('lines', 6000));
const rate = Number(opt('rate', 50));
const rounds = Number(opt('rounds', 2));
const PAGES = ['chat', 'tasks', 'attention', 'new', 'project', 'auto', 'settings'];

const work = mkdtempSync(join(tmpdir(), 'pd-au01-'));
const dataRoot = resolve(opt('data', join(work, 'data')));
if (existsSync(dataRoot) && readdirSync(dataRoot).length > 0) {
  console.error(`--data 必须是不存在或空的目录（不碰已有数据）：${dataRoot}`);
  process.exit(2);
}
const repo = join(work, 'demo repo');
const fromCopy = opt('from-copy', null);
const churnMs = Number(opt('churn', 1500));
if (fromCopy && flag('data')) {
  console.error('--from-copy 和 --data 不能一起用');
  process.exit(2);
}
const port = 9300 + Math.floor(Math.random() * 500);
const env = {
  ...process.env,
  PALDOCK_DATA_ROOT: dataRoot,
  // 独立的 userData：不和本机正在运行的 PalDock 争单实例锁
  PALDOCK_USER_DATA: join(work, 'user-data'),
  PALDOCK_CODEX_PATH: join(root, 'packages', 'runtime-codex', 'mock', 'mock-app-server.mjs'),
  PALDOCK_CLAUDE_PATH: join(root, 'packages', 'runtime-claude', 'mock', 'mock-claude.mjs'),
  CODEX_HOME: join(work, 'mock-home'),
  CLAUDE_CONFIG_DIR: join(work, 'mock-claude'),
  // 本地服务每 5 秒记一次事件循环最长阻塞（见 apps/local-service/src/service.ts watchEventLoop）
  PALDOCK_LOOP_MONITOR: '1',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 模拟执行器取模型列表的方式（见 packages/runtime-codex/mock/mock-app-server.mjs 开头）；null 恢复固定的示例列表。 */
const setModels = (mode) => {
  const file = join(env.CODEX_HOME, 'mock-models.json');
  if (!mode) return rmSync(file, { force: true });
  mkdirSync(env.CODEX_HOME, { recursive: true });
  // 真实 codex 用你自己的 CODEX_HOME（登录信息在那里），不用模拟执行器的临时目录
  writeFileSync(file, JSON.stringify({ mode, command: realCodex?.command, args: realCodex?.prefixArgs ?? [], env: realCodex?.env ?? {}, codexHome: process.env.CODEX_HOME ?? null }));
};

function gitHead() {
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function makeRepo(dir = repo) {
  mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  git('init', '-q');
  writeFileSync(join(dir, 'README.md'), '# demo\n');
  git('add', '-A');
  git('-c', 'user.name=au01', '-c', 'user.email=au01@localhost', 'commit', '-q', '-m', 'init');
}

function launch() {
  // 以 root 跑（容器里）时 Chromium 要求关掉沙箱；平常不加
  const extra = process.getuid?.() === 0 ? ['--no-sandbox'] : [];
  const child = spawn(electron, [appDir, `--remote-debugging-port=${port}`, ...extra], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.output = '';
  child.stdout.on('data', (d) => (child.output += d));
  child.stderr.on('data', (d) => (child.output += d));
  child.exited = new Promise((r) => child.on('exit', r));
  return child;
}

/** 连上渲染页的调试端口：evaluate 执行表达式，send 发原始 CDP 命令。 */
async function connectPage() {
  for (let i = 0; i < 60; i++) {
    try {
      const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page' && !t.url.includes('pet'));
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((r, j) => (ws.addEventListener('open', r), ws.addEventListener('error', j)));
        let id = 0;
        const send = (method, params) =>
          new Promise((done) => {
            const my = ++id;
            ws.addEventListener('message', function on(e) {
              const m = JSON.parse(e.data);
              if (m.id !== my) return;
              ws.removeEventListener('message', on);
              done(m.result);
            });
            ws.send(JSON.stringify({ id: my, method, params }));
          });
        const evaluate = async (expression) =>
          (await send('Runtime.evaluate', { expression: `(async () => (${expression}))()`, awaitPromise: true, returnByValue: true }))?.result?.value;
        return { evaluate, send };
      }
    } catch {}
    await sleep(500);
  }
  throw new Error('连不上 Electron 调试端口');
}

async function waitFor(evaluate, expression, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await evaluate(expression).catch(() => undefined);
    if (value) return value;
    await sleep(200);
  }
  return undefined;
}

const request = (name, args) => `window.paldock.request(${JSON.stringify(name)}, ${JSON.stringify(args)})`;
const connected = `(document.querySelector('#connection')?.textContent ?? '').includes('已连接')`;
const take = (evaluate) => evaluate('window.__paldockPerf.take()');

/** 等页面安静下来：连续 quietMs 没有新的渲染和请求。 */
async function settle(evaluate, quietMs = 400, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(quietMs);
    const entries = await take(evaluate);
    if (!entries.some((e) => e.kind === 'render' || e.kind === 'request')) return;
  }
}

/**
 * 切一次页：先停在 from 页并等安静，清掉记录，在页面里记下点击时间并点导航；等到 to 页的切页渲染画出来（没被丢弃的那次）。
 * busy 时不等安静（一直有事件），只清记录。
 */
async function switchPage(evaluate, from, to, busy) {
  await evaluate(`(location.hash = ${JSON.stringify(from)}, true)`);
  if (busy) await sleep(600);
  else await settle(evaluate);
  await take(evaluate);
  // 带参数的地址（某个任务、某个对话）直接改地址；其余点导航
  const plain = /^#\/[a-z]+$/.test(to) && !to.startsWith('#/task/');
  const link = plain ? `document.querySelector('nav a[data-view="${to.slice(2)}"]')` : 'null';
  const t0 = await evaluate(`(() => { const t = performance.now(); const a = ${link}; if (a) a.click(); else location.hash = ${JSON.stringify(to)}; return t; })()`);
  const view = to.startsWith('#/task/') ? 'task' : to.slice(2).split('?')[0];
  const collected = [];
  const deadline = Date.now() + 70_000;
  for (;;) {
    collected.push(...(await take(evaluate)));
    const done = collected.find((e) => e.kind === 'render' && e.cause === 'route' && e.view === view && !e.discarded && e.at >= t0);
    if (done || Date.now() > deadline) {
      const first = collected.find((e) => e.kind === 'render' && e.cause === 'route' && e.view === view && e.at >= t0);
      const requests = collected.filter((e) => e.kind === 'request' && e.at >= t0 && (!done || e.at <= done.at + done.paint));
      return {
        from,
        to,
        busy,
        highlightMs: first ? first.at - t0 : null,
        contentMs: done ? done.at + done.paint - t0 : null,
        buildMs: done ? done.build : null,
        timedOut: !done,
        requests: requests.map((r) => ({ name: r.name, ms: r.ms })),
      };
    }
    await sleep(50);
  }
}

async function switchMatrix(evaluate, pages, busy) {
  const results = [];
  for (let r = 0; r < rounds; r++) {
    for (const from of pages) for (const to of pages) if (from !== to) results.push(await switchPage(evaluate, from, to, busy));
  }
  return results;
}

/** 在对话页输入框里打字：每 100 毫秒一个字母，共 count 个；打完清空（不留草稿）。 */
async function typing(evaluate, send, count = 40) {
  await evaluate(`(location.hash = '#/chat', true)`);
  if (!(await waitFor(evaluate, `!!document.querySelector('#chat-input')`, 10_000))) return { skipped: '对话页没有输入框' };
  await evaluate(`(document.querySelector('#chat-input').focus(), true)`);
  await take(evaluate);
  for (let i = 0; i < count; i++) {
    const key = String.fromCharCode(97 + (i % 26));
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key, unmodifiedText: key, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) });
    await sleep(100);
  }
  await sleep(300);
  const keys = (await take(evaluate)).filter((e) => e.kind === 'key').map((e) => e.ms);
  await evaluate(`(() => { const el = document.querySelector('#chat-input'); if (el) el.value = ''; return true; })()`);
  return { keys };
}

/** 停在某页 seconds 秒，收集事件、重绘、请求。 */
async function observe(evaluate, hash, seconds) {
  await evaluate(`(location.hash = ${JSON.stringify(hash)}, true)`);
  await sleep(500);
  await take(evaluate);
  const entries = [];
  for (let i = 0; i < seconds * 4; i++) {
    await sleep(250);
    entries.push(...(await take(evaluate)));
  }
  const events = entries.filter((e) => e.kind === 'event');
  const renders = entries.filter((e) => e.kind === 'render' && e.cause === 'event');
  const requests = entries.filter((e) => e.kind === 'request');
  const byType = {};
  for (const e of events) byType[e.type] = (byType[e.type] ?? 0) + 1;
  return {
    page: hash,
    seconds,
    eventsPerSecond: events.length / seconds,
    eventTypes: byType,
    redraws: renders.map((r) => ({ build: r.build, swap: r.swap, paint: r.paint, discarded: r.discarded })),
    requestsPerEvent: events.length ? requests.length / events.length : 0,
    requests: requests.map((r) => ({ name: r.name, ms: r.ms })),
  };
}

/**
 * --from-copy：在线备份数据库、复制产物到 dataRoot，再在副本上做隔离（见文件开头）。返回「消息最多的对话」「节点最多的任务」。
 */
async function prepareCopy(source) {
  const { DatabaseSync, backup } = await import('node:sqlite');
  const { Database, migrate } = await import('../../packages/storage-sqlite/dist/index.js');
  if (!existsSync(join(source, 'paldock.db'))) throw new Error(`${source} 里没有 paldock.db`);
  mkdirSync(dataRoot, { recursive: true });
  if (existsSync(join(source, 'artifacts'))) cpSync(join(source, 'artifacts'), join(dataRoot, 'artifacts'), { recursive: true });
  const src = new DatabaseSync(join(source, 'paldock.db'), { readOnly: true });
  await backup(src, join(dataRoot, 'paldock.db'));
  src.close();
  // 已安装版本的库可能比当前代码旧：先迁移副本（备份也落在副本目录里），隔离用到的列才都在
  const store = Database.open(join(dataRoot, 'paldock.db'));
  await migrate(store, { backupDir: join(dataRoot, 'backups') });
  store.close();
  const db = new DatabaseSync(join(dataRoot, 'paldock.db'));
  const gone = join(work, 'gone');
  for (const { id } of db.prepare('SELECT id FROM workspaces').all()) {
    const dir = join(work, 'projects', id);
    makeRepo(dir);
    db.prepare('UPDATE workspaces SET root_path = ?, paused_reason = ? WHERE id = ?').run(dir, 'AU-01 实测副本：不派单', id);
  }
  db.prepare('UPDATE tasks SET integration_worktree = ? || id WHERE integration_worktree IS NOT NULL').run(`${gone}/`);
  db.prepare('UPDATE subtasks SET worktree_path = ? || id WHERE worktree_path IS NOT NULL').run(`${gone}/`);
  db.exec(`
    UPDATE plans SET auto_confirm_at = NULL;
    UPDATE channel_settings SET enabled = 0;
    UPDATE worktree_cleanups SET status = 'cancelled' WHERE status IN ('proposed', 'running');
    UPDATE git_ops SET status = 'cancelled' WHERE status = 'proposed';
    UPDATE merge_ops SET phase = 'conflict', detail = 'AU-01 实测副本：撤销' WHERE phase IN ('started', 'candidate');
    UPDATE wakes SET status = 'dropped' WHERE status IN ('pending', 'running');
  `);
  const chat = db.prepare('SELECT session_id AS id, count(*) AS n FROM messages GROUP BY session_id ORDER BY n DESC LIMIT 1').get();
  const task = db.prepare('SELECT task_id AS id, count(*) AS n FROM subtasks GROUP BY task_id ORDER BY n DESC LIMIT 1').get();
  // 各表行数（只记数字）
  const tables = Object.fromEntries(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => [name, db.prepare(`SELECT count(*) AS n FROM "${name}"`).get().n]),
  );
  db.close();
  return {
    tables,
    chat: chat && { hash: `#/chat?session=${encodeURIComponent(chat.id)}`, count: chat.n },
    task: task && { hash: `#/task/${encodeURIComponent(task.id)}`, count: task.n },
  };
}

/** 跑任务时制造持久事件：轮流给协调助手发消息、建要审批的任务、批掉这些任务的审批（只批自己建的）。返回停止函数。 */
function startChurn(evaluate) {
  if (!churnMs) return async () => {};
  let running = true;
  const mine = [];
  const loop = (async () => {
    const ws = (await evaluate(`${request('workspace.list', {})}.then((r) => r.value)`)).find((w) => w.rootPath === repo);
    const sessionId = ws && (await evaluate(`${request('chat.sessions', { workspaceId: ws.id })}.then((r) => r.value[0]?.sessionId)`));
    for (let i = 1; running; i++) {
      const key = `au01-churn-${i}-${Date.now()}`;
      if (i % 3 === 1 && sessionId) await evaluate(request('chat.send', { sessionId, text: `实测消息 ${i}`, idempotencyKey: key })).catch(() => {});
      if (i % 3 === 2) {
        const id = await evaluate(`${request('task.create', { rootPath: repo, goal: `[mock:command] 实测审批 ${i}`, idempotencyKey: key })}.then((r) => r.ok ? r.value.task.id : null)`).catch(() => null);
        if (id) mine.push(id);
      }
      if (i % 3 === 0) {
        await evaluate(`(async () => {
          const mine = new Set(${JSON.stringify(mine)});
          const r = await window.paldock.request('attention.list', {});
          for (const item of r.ok ? r.value : []) if (mine.has(item.taskId) && item.approval?.status === 'pending')
            await window.paldock.request('approval.decide', { approvalId: item.approval.id, expectedVersion: item.approval.version, decision: 'allow_once' });
          return true;
        })()`).catch(() => {});
      }
      await sleep(churnMs);
    }
  })();
  return async () => {
    running = false;
    await loop.catch(() => {});
  };
}

/** 大页面（--from-copy）：从列表页切进去、再切出来，记耗时、DOM 节点数、拼页面耗时。 */
async function measureBig(evaluate, big) {
  const rows = [];
  for (const [what, target] of [['消息最多的对话', big.chat], ['节点最多的任务', big.task]]) {
    if (!target) continue;
    for (let r = 0; r < rounds; r++) {
      const inbound = await switchPage(evaluate, '#/tasks', target.hash, false);
      await sleep(300);
      const nodes = await evaluate(`document.querySelector('#content').getElementsByTagName('*').length`);
      const outbound = await switchPage(evaluate, target.hash, '#/attention', false);
      rows.push({ what, size: target.count, inMs: inbound.contentMs, buildMs: inbound.buildMs, nodes, outMs: outbound.contentMs });
    }
  }
  return rows;
}

/** 直接请求一次 Codex 模型列表，记耗时和结果。 */
const modelsOnce = (evaluate, what) =>
  evaluate(`(async () => { const t = performance.now(); const r = await window.paldock.request('agent.models', { executor: 'codex' }); return { what: ${JSON.stringify(what)}, ms: performance.now() - t, ok: r.ok, count: r.ok ? r.value.length : null, error: r.ok ? null : r.message }; })()`);

/**
 * 模型列表（--real-models）：先量空、失败、一直不回（本地服务只缓存非空结果，这几种每次都重新起），
 * 最后真实冷启动：先从对话页切到项目页（页面等模型列表），再直接请求一次（应当命中缓存），再切一次项目页。
 */
async function measureModels(evaluate) {
  const calls = [];
  const pages = [];
  for (const mode of ['empty', 'fail']) {
    setModels(mode);
    calls.push(await modelsOnce(evaluate, `${mode}（第 1 次）`), await modelsOnce(evaluate, `${mode}（第 2 次）`));
  }
  if (!flag('no-hang')) {
    setModels('hang');
    calls.push(await modelsOnce(evaluate, 'hang（一直不回，等超时）'));
  }
  setModels('real');
  pages.push({ what: '真实冷启动：切到项目页', ...(await switchPage(evaluate, '#/chat', '#/project', false)) });
  calls.push(await modelsOnce(evaluate, '真实：再请求一次（应有缓存）'));
  pages.push({ what: '真实有缓存：切到项目页', ...(await switchPage(evaluate, '#/chat', '#/project', false)) });
  return { codex: realCodexText, calls, pages };
}

const stats = (values) => {
  const v = values.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  if (v.length === 0) return { n: 0 };
  const q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
  return { n: v.length, p50: q(0.5), p95: q(0.95), max: v[v.length - 1] };
};
const fmt = (s) => (s.n ? `${s.p50.toFixed(0)} / ${s.p95.toFixed(0)} / ${s.max.toFixed(0)}（${s.n}）` : '—');

function summarize(result) {
  const pageRows = (switches) => {
    const rows = {};
    for (const s of switches) (rows[s.to] ??= []).push(s);
    return Object.entries(rows).map(([to, list]) => ({
      to,
      highlight: stats(list.map((s) => s.highlightMs)),
      content: stats(list.map((s) => s.contentMs)),
      timedOut: list.filter((s) => s.timedOut).length,
    }));
  };
  const requestRows = (list) => {
    const rows = {};
    for (const r of list) (rows[r.name] ??= []).push(r.ms);
    return Object.entries(rows)
      .map(([name, ms]) => ({ name, ...stats(ms) }))
      .sort((a, b) => b.max - a.max);
  };
  const allSwitchRequests = [...result.idle.switches, ...result.busy.switches].flatMap((s) => s.requests);
  return {
    idlePages: pageRows(result.idle.switches),
    busyPages: pageRows(result.busy.switches),
    requests: requestRows([...allSwitchRequests, ...result.busy.observe.flatMap((o) => o.requests)]),
    observe: result.busy.observe.map((o) => ({
      page: o.page,
      eventsPerSecond: o.eventsPerSecond,
      redrawsPerSecond: o.redraws.length / o.seconds,
      requestsPerEvent: o.requestsPerEvent,
      redrawPaint: stats(o.redraws.map((r) => r.paint)),
      redrawBuild: stats(o.redraws.map((r) => r.build)),
      discarded: o.redraws.filter((r) => r.discarded).length,
    })),
    keysIdle: stats(result.idle.typing.keys ?? []),
    keysBusy: stats(result.busy.typing.keys ?? []),
  };
}

function markdown(result, summary) {
  const lines = [
    `## AU-01 实测：${result.label}（${result.platform}，${result.at}）`,
    '',
    `${result.fromCopy ? '数据：真实数据目录的副本（已隔离）。' : '数据：全新的空数据。'}长日志任务：${result.lines} 行，每秒 ${result.rate} 行；跑任务时每 ${result.churnMs || '—'} 毫秒制造一次持久事件（消息 / 建任务 / 批审批轮流）；每对页面切 ${result.rounds} 次。数值为 p50 / p95 / 最大（样本数），单位毫秒。`,
    '',
    '### 切页（点击 → 新内容画出来）',
    '',
    '| 切到 | 空闲：高亮 | 空闲：内容 | 跑任务时：高亮 | 跑任务时：内容 | 超时（空闲 / 跑任务） |',
    '|---|---|---|---|---|---|',
    ...summary.idlePages.map((row) => {
      const busy = summary.busyPages.find((b) => b.to === row.to);
      return `| ${row.to} | ${fmt(row.highlight)} | ${fmt(row.content)} | ${busy ? fmt(busy.highlight) : '—'} | ${busy ? fmt(busy.content) : '—'} | ${row.timedOut} / ${busy?.timedOut ?? 0} |`;
    }),
    ...summary.busyPages.filter((b) => !summary.idlePages.some((r) => r.to === b.to)).map((b) => `| ${b.to} | — | — | ${fmt(b.highlight)} | ${fmt(b.content)} | — / ${b.timedOut} |`),
    '',
    '### 长日志任务跑着时停在某页',
    '',
    '| 页面 | 每秒事件 | 每秒重绘 | 每个事件的请求数 | 重绘到上屏 | 其中取数据和拼页面 | 被丢弃的重绘 |',
    '|---|---|---|---|---|---|---|',
    ...summary.observe.map((o) => `| ${o.page} | ${o.eventsPerSecond.toFixed(1)} | ${o.redrawsPerSecond.toFixed(1)} | ${o.requestsPerEvent.toFixed(2)} | ${fmt(o.redrawPaint)} | ${fmt(o.redrawBuild)} | ${o.discarded} |`),
    '',
    '### 输入框按键延迟（按键 → 下一帧）',
    '',
    `空闲：${fmt(summary.keysIdle)}；跑任务时：${fmt(summary.keysBusy)}`,
    '',
    '### 请求耗时（切页和停留期间，按最大值排序）',
    '',
    '| 命令 | p50 | p95 | 最大 | 次数 |',
    '|---|---|---|---|---|',
    ...summary.requests.slice(0, 25).map((r) => `| ${r.name} | ${r.p50.toFixed(0)} | ${r.p95.toFixed(0)} | ${r.max.toFixed(0)} | ${r.n} |`),
    '',
    ...(result.models
      ? [
          `### Codex 模型列表（--real-models，${result.models.codex}）`,
          '',
          '| 情况 | 耗时 | 结果 |',
          '|---|---|---|',
          ...result.models.calls.map((c) => `| ${c.what} | ${c.ms.toFixed(0)} | ${c.ok ? `${c.count} 个模型${c.count === 0 ? '（失败也记成空）' : ''}` : `失败：${c.error}`} |`),
          ...result.models.pages.map((p) => `| ${p.what} | ${p.contentMs === null ? '超时' : p.contentMs.toFixed(0)} | 其中 agent.models ${p.requests.filter((r) => r.name === 'agent.models').map((r) => r.ms.toFixed(0)).join(' / ') || '—'} |`),
          '',
        ]
      : realCodex === undefined
        ? ['### Codex 模型列表', '', '给了 --real-models，但没找到 codex，跳过。', '']
        : []),
    ...(result.bigPages
      ? [
          '### 大页面（数据副本里消息最多的对话、节点最多的任务；切进 / 切出各一次，每轮一行）',
          '',
          '| 页面 | 规模 | 切进去（内容画出来） | 其中拼页面 | DOM 节点数 | 切出去 |',
          '|---|---|---|---|---|---|',
          ...result.bigPages.map((b) => `| ${b.what} | ${b.size} 条 | ${b.inMs?.toFixed(0) ?? '超时'} | ${b.buildMs?.toFixed(0) ?? '—'} | ${b.nodes} | ${b.outMs?.toFixed(0) ?? '超时'} |`),
          '',
        ]
      : []),
    '### 本地服务事件循环阻塞（每 5 秒一个窗口）',
    '',
    result.loopDelay.length
      ? `最长阻塞：最大 ${Math.max(...result.loopDelay.map((d) => d.max))} 毫秒；各窗口最大值 p50 / p95 / 最大：${fmt(stats(result.loopDelay.map((d) => d.max)))}；p99 的最大值 ${Math.max(...result.loopDelay.map((d) => d.p99))} 毫秒`
      : '（没有记录）',
    '',
    ...(result.tables ? ['### 数据副本各表行数', '', '| 表 | 行数 |', '|---|---|', ...Object.entries(result.tables).map(([t, n]) => `| ${t} | ${n} |`), ''] : []),
    '### 本地服务慢请求日志（> 200 毫秒）',
    '',
    ...(result.slowCommands.length ? result.slowCommands.map((l) => `- ${l}`) : ['（没有）']),
    '',
  ];
  return lines.join('\n');
}

let app = null;
let failed = false;
try {
  makeRepo();
  // 副本的准备也在 try 里：中途出错同样走 finally 删副本
  const big = fromCopy ? await prepareCopy(resolve(fromCopy)) : null;
  app = launch();
  let { evaluate, send } = await connectPage();
  if (!(await waitFor(evaluate, connected, 60_000))) throw new Error('本地服务没连上');
  // 打开计时（perf.ts 在页面加载时读这个开关），重新加载页面
  await evaluate(`(localStorage.setItem('paldock.perf', '1'), true)`);
  await send('Page.reload', { ignoreCache: true });
  await sleep(1500);
  ({ evaluate, send } = await connectPage());
  if (!(await waitFor(evaluate, `${connected} && !!window.__paldockPerf`, 60_000))) {
    throw new Error(`计时没打开：${await evaluate(`[location.href, localStorage.getItem('paldock.perf'), typeof window.__paldockPerf, document.querySelector('#connection')?.textContent].join(' | ')`)}`);
  }

  // 建一个普通任务，让项目和对话存在（模拟执行器很快做完）
  const warm = await evaluate(`${request('task.create', { rootPath: repo, goal: '热身任务', idempotencyKey: 'au01-warm-0001' })}.then((r) => r.ok ? r.value.task.id : r.message)`);
  console.log(`热身任务：${warm}`);
  await sleep(3000);

  // 模型列表要在任何页面取过之前量（取到非空列表后本地服务会一直缓存），而且要有项目（项目页才会去取）
  let models = null;
  if (realCodex) {
    console.log(`量 Codex 模型列表（真实 codex：${realCodexText}，只调 model/list）…`);
    models = await measureModels(evaluate);
  } else if (realCodex === undefined) console.log('给了 --real-models，但没找到 codex，跳过这一项');

  const hashes = PAGES.map((p) => `#/${p}`);
  console.log('空闲时切页…');
  const idle = { switches: await switchMatrix(evaluate, hashes, false), typing: await typing(evaluate, send) };

  console.log(`开长日志任务（${lines} 行，每秒 ${rate} 行）…`);
  const taskId = await evaluate(
    `${request('task.create', { rootPath: repo, goal: `[mock:long-log lines=${lines} rate=${rate}] 长日志任务`, idempotencyKey: `au01-long-${Date.now()}` })}.then((r) => r.ok ? r.value.task.id : null)`,
  );
  if (!taskId) throw new Error('长日志任务没建起来');
  await sleep(2000);
  const taskHash = `#/task/${encodeURIComponent(taskId)}`;
  const stopChurn = startChurn(evaluate);
  const busy = {
    observe: [await observe(evaluate, taskHash, 10), await observe(evaluate, '#/tasks', 5), await observe(evaluate, '#/chat', 5), await observe(evaluate, '#/attention', 5)],
    typing: await typing(evaluate, send),
    switches: await switchMatrix(evaluate, [...hashes, taskHash], true),
  };
  await stopChurn();
  const bigPages = big ? await measureBig(evaluate, big) : null;
  // 最后几秒还有没有输出：没有说明日志早就输出完了，后面一部分「跑任务时」的数据其实是空闲的
  await take(evaluate);
  await sleep(1500);
  if (!(await take(evaluate)).some((e) => e.kind === 'event' && e.type === 'run.output_delta')) console.log('提醒：切页测完前长日志已经输出完了，可以加大 --lines');

  const result = {
    label,
    platform: `${process.platform}-${process.arch}`,
    at: new Date().toISOString(),
    lines,
    rate,
    rounds,
    idle,
    busy,
    models,
    churnMs,
    fromCopy: Boolean(fromCopy),
    bigPages,
    slowCommands: app.output.split('\n').filter((l) => l.includes('slow command')).map((l) => l.trim()),
    loopDelay: app.output.split('\n').flatMap((l) => {
      const m = /loop delay max (\d+)ms p99 (\d+)ms/.exec(l);
      return m ? [{ max: Number(m[1]), p99: Number(m[2]) }] : [];
    }),
    tables: big?.tables ?? null,
  };
  const summary = summarize(result);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `au01-${label}.json`), JSON.stringify({ ...result, summary }, null, 2));
  writeFileSync(join(out, `au01-${label}.md`), markdown(result, summary));
  console.log(`结果：${join(out, `au01-${label}.md`)}`);
} catch (error) {
  failed = true;
  if (fromCopy) {
    // 副本的服务日志里可能有标题或正文：屏幕上只打错误信息，日志在 app.log（随副本删，--keep 保留）
    console.error(`失败：${error.message}`);
  } else {
    console.error(error);
    if (app) console.error(app.output.slice(-4000));
  }
} finally {
  if (app) {
    app.kill();
    // 等 Electron 和它带起来的进程（真实 codex 退出慢）真正结束再删；删不掉只提醒，不改退出码
    await Promise.race([app.exited, sleep(15_000)]);
    await sleep(1000);
    if (fromCopy) writeFileSync(join(work, 'app.log'), app.output);
  }
  if (flag('keep')) console.log(`数据留在 ${work}`);
  else {
    try {
      rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch (error) {
      console.warn(`临时目录没删掉（${error.code ?? error.message}），请稍后手动删：${work}`);
    }
  }
}
process.exit(failed ? 1 : 0);
