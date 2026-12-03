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
//      加 --no-hang 跳过「一直不回」那一项（要等满超时，AU-01② 起是 10 秒）。
//   6. 跑任务时同时制造会让页面整页重绘的持久事件（--churn 毫秒，默认 1500；0 关掉）：给协调助手发消息（它会回）、
//      建要审批的任务、把出现的审批批掉。长日志本身是临时输出事件，不触发整页重绘，只靠它量不到重绘。
//   7. 可选 --from-copy <数据目录>：把这个数据目录整份复制到临时目录，对副本运行。
//      原目录只读文件、不打开库：库和留着的 -wal 按文件拷过来（直接开原库，哪怕只读，也会在原目录建出 -shm / -wal），
//      拷过来以后 quick_check，不过就报错退出、不重试（PalDock 正在写时可能拷到一半；要准就在 PalDock 退出后跑）。
//      结果里有迁移前、迁移后各表的行数（AU-12 核对升级没丢数据）。
//      结果文件里只有耗时、条数这类数字和页面地址，不写对话或任务文本。
//      副本先迁移到当前版本（只跑迁移，不起服务），再做隔离，然后才启动：渠道全部停用（不连飞书 / Telegram，不收不发）、
//      项目路径改成临时空仓库并暂停（不派单、不碰你的仓库）、工作树路径改到不存在的位置、撤掉排定的自动确认、
//      没结束的工作树清理和 git 操作置为取消、没结束的合并置为冲突（合并没有「取消」这一状态）、排着的协调助手唤醒丢掉
//      （不然模拟协调助手会被真实对话唤醒、往副本里写消息）。迁移只落在副本上，量完删掉副本（--keep 保留）。
//      制造事件时只批本轮自己建的任务的审批，副本里原有的待批审批不碰。
//      这时本地服务的输出不打到屏幕上（里面可能有标题或正文），写到临时目录里的 app.log，随副本一起删（--keep 保留）；
//      失败时屏幕上只有错误信息。
//      另外量「消息最多的对话」「节点最多的任务」两页切进切出，记它们的 DOM 节点数和拼页面耗时。
//   8. 启动后、测量前先「什么都不做」观察 --idle-watch 秒（默认 30）：每秒事件、每秒重绘、各请求次数，看有没有持续刷新。
//   9. 空闲切页前要等页面安静（连续 400 毫秒没有重绘和请求，最多等 15 秒）；等不到时把这期间进来的条目按种类计数，
//      写进结果「空闲时仍在发生的重绘和请求」；连续 3 次等不到后改成固定等 1 秒，并在结果里注明。
//  11. 窗口被遮住、最小化或锁屏时浏览器不画帧：启动时加了不降频的参数（scripts/ux/harness.mjs）；开测前自检可见和画帧，
//      不画帧时切页只记到「内容换上」，结果开头写明；连续 3 次切页超时就停这个阶段。--no-raf 模拟不画帧（云上验证用）。
//      慢请求和事件循环阻塞由本地服务另写到临时目录的 perf.log（Windows 上它的输出到不了这里）。
//  12. 冷启动（AU-01②，最后做，要重启应用）：模型列表设成冷启动（模拟要 --cold-ms 毫秒，默认 3000；--real-models 时真实 codex），
//      一打开就停在项目页并制造持久事件，量项目页内容出来的时间、数读了几次模型列表；再重启一次，点项目页、
//      200 毫秒后点新建任务，量新建任务页内容出来的时间。
//  10. 时间预算 --budget 分钟（默认 20）：超了就不再开始后面的阶段（切页矩阵当场停），已量到的照常写结果并注明没量完。
//      每个阶段开始、每切 10 次页打一行进度（只有计数和耗时）。
//  13. 上屏比例：切页里上屏低于九成时（窗口被最小化或收起），报告开头写明上屏几次、只换了内容几次，退出码 3（真失败是 1）。
//      测量不沿用冒烟的「测试窗口不抢前台」；运行前自己设了 PALDOCK_TEST_INACTIVE_WINDOW=1 时照用，报告开头写明。
// 结果写到 <out>/au01-<label>.json（原始条目 + 汇总）和 <out>/au01-<label>.md（汇总表，可以直接贴进 findings.md）。
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveCodexCommand } from '../../packages/runtime-codex/dist/index.js';
import { harness, makeRepo, request, root, sleep, waitFor } from './harness.mjs';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback;
};
const flag = (name) => argv.includes(`--${name}`);
const inactiveWindow = process.env.PALDOCK_TEST_INACTIVE_WINDOW === '1';
/** 切页里上屏的比例低于这个数，报告开头醒目写出，退出码 3（和真失败的 1 区分）。 */
const MIN_PAINTED = 0.9;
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
const budgetMs = Number(opt('budget', 20)) * 60_000;
const idleWatch = Number(opt('idle-watch', 30));
const startedAt = Date.now();
const overBudget = () => Date.now() - startedAt > budgetMs;
const progress = (text) => {
  const s = Math.round((Date.now() - startedAt) / 1000);
  console.log(`[${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}] ${text}`);
};
/** 等安静的记录：超时次数、超时期间进来的条目（按种类计数）、是否已改成固定等 1 秒；没量完的阶段。 */
const quiet = { timeouts: 0, streak: 0, fixedWait: false, leftovers: {} };
const skipped = [];
const PAGES = ['chat', 'tasks', 'attention', 'new', 'project', 'auto', 'settings'];

const { work, dataRoot, env, launch, connectPage, warnings } = harness({
  prefix: 'pd-au01-',
  dataRoot: flag('data') ? resolve(opt('data')) : undefined,
  // 本地服务每 5 秒记一次事件循环最长阻塞（见 apps/local-service/src/service.ts watchEventLoop）
  // 测量要窗口一直画帧：不沿用冒烟的「不抢前台」，除非这次运行前自己设了 PALDOCK_TEST_INACTIVE_WINDOW=1（报告开头会写明）
  env: { PALDOCK_LOOP_MONITOR: '1', PALDOCK_TEST_INACTIVE_WINDOW: inactiveWindow ? '1' : '0' },
});
// 慢请求和事件循环阻塞另写一份文件：Windows 上本地服务的输出到不了这里（见 apps/local-service/src/service.ts perfLog）
const perfLogFile = join(work, 'perf.log');
env.PALDOCK_PERF_LOG = perfLogFile;
// 设了模型列表方式时，模拟执行器每读一次模型列表记一行（见 packages/runtime-codex/mock/mock-app-server.mjs）：
// 只数读模型列表的，不数制造事件时协调助手干活起的 app-server
const readsLog = join(env.CODEX_HOME, 'mock-model-reads.log');
const modelReads = () => (existsSync(readsLog) ? readFileSync(readsLog, 'utf8').split('\n').filter(Boolean).length : 0);
if (existsSync(dataRoot) && readdirSync(dataRoot).length > 0) {
  console.error(`--data 必须是不存在或空的目录（不碰已有数据）：${dataRoot}`);
  process.exit(2);
}
const repo = join(work, 'demo repo');
const fromCopy = opt('from-copy', null);
const churnMs = Number(opt('churn', 1500));
const coldMs = Number(opt('cold-ms', 3000));
if (fromCopy && flag('data')) {
  console.error('--from-copy 和 --data 不能一起用');
  process.exit(2);
}
/** 模拟执行器取模型列表的方式（见 packages/runtime-codex/mock/mock-app-server.mjs 开头）；null 恢复固定的示例列表。 */
const setModels = (mode) => {
  const file = join(env.CODEX_HOME, 'mock-models.json');
  if (!mode) return rmSync(file, { force: true });
  mkdirSync(env.CODEX_HOME, { recursive: true });
  // 真实 codex 用你自己的 CODEX_HOME（登录信息在那里），不用模拟执行器的临时目录
  writeFileSync(file, JSON.stringify({ mode, ms: coldMs, command: realCodex?.command, args: realCodex?.prefixArgs ?? [], env: realCodex?.env ?? {}, codexHome: process.env.CODEX_HOME ?? null }));
};

function gitHead() {
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

const connected = `(document.querySelector('#connection')?.textContent ?? '').includes('已连接')`;
const take = (evaluate) => evaluate('window.__paldockPerf.take()');

/** 实测日志行：优先读 perf.log（各平台都有），没有时退回进程输出。 */
const perfLines = () => (existsSync(perfLogFile) ? readFileSync(perfLogFile, 'utf8') : app?.output ?? '').split('\n');

/** 条目的计数键：重绘按原因和页面，请求按命令名，事件按类型。 */
const entryKey = (e) => (e.kind === 'render' ? `重绘 ${e.cause} ${e.view}` : e.kind === 'request' ? `请求 ${e.name}` : e.kind === 'event' ? `事件 ${e.type}` : e.kind);
const countBy = (entries, into = {}) => {
  for (const e of entries) into[entryKey(e)] = (into[entryKey(e)] ?? 0) + 1;
  return into;
};

/**
 * 等页面安静下来：连续 quietMs 没有新的渲染和请求，最多等 timeoutMs。等不到时记下这期间进来的条目；
 * 连续 3 次等不到后改成固定等 1 秒（真实数据下可能一直有刷新，每次等满 15 秒会把时间耗光）。
 */
async function settle(evaluate, quietMs = 400, timeoutMs = 15_000) {
  if (quiet.fixedWait) {
    await sleep(1000);
    return;
  }
  const deadline = Date.now() + timeoutMs;
  const seen = [];
  while (Date.now() < deadline) {
    await sleep(quietMs);
    const entries = await take(evaluate);
    if (!entries.some((e) => e.kind === 'render' || e.kind === 'request')) {
      quiet.streak = 0;
      return;
    }
    seen.push(...entries);
  }
  quiet.timeouts++;
  countBy(seen, quiet.leftovers);
  if (++quiet.streak >= 3) {
    quiet.fixedWait = true;
    progress('连续 3 次等不到页面安静，后面的空闲切页改成固定等 1 秒');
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
  return { from, to, busy, ...(await awaitRoute(evaluate, to, t0)) };
}

/** 等 to 页的切页渲染画出来（没被丢弃的那次，点击时间 t0 之后）；最多等 70 秒。 */
async function awaitRoute(evaluate, to, t0) {
  const view = to.startsWith('#/task/') ? 'task' : to.slice(2).split('?')[0];
  const collected = [];
  const deadline = Date.now() + 70_000;
  for (;;) {
    collected.push(...(await take(evaluate)));
    // 切页那次渲染可能被期间事件触发的重画顶掉（跑任务时「待我处理」最常见），这时由那次重画把页面画出来：也算画好，记下来
    const done =
      collected.find((e) => e.kind === 'render' && e.cause === 'route' && e.view === view && !e.discarded && e.at >= t0) ??
      collected.find((e) => e.kind === 'render' && e.view === view && !e.discarded && e.at >= t0);
    if (done || Date.now() > deadline) {
      const first = collected.find((e) => e.kind === 'render' && e.cause === 'route' && e.view === view && e.at >= t0);
      const requests = collected.filter((e) => e.kind === 'request' && e.at >= t0 && (!done || e.at <= done.at + done.paint));
      return {
        highlightMs: first ? first.at - t0 : null,
        contentMs: done ? done.at + done.paint - t0 : null,
        buildMs: done ? done.build : null,
        timedOut: !done,
        byEvent: done ? done.cause !== 'route' : false,
        // 窗口不可见时等不到下一帧：只算到内容换上（perf.ts nextPaint）
        painted: done ? done.painted !== false : null,
        requests: requests.map((r) => ({ name: r.name, ms: r.ms })),
      };
    }
    await sleep(50);
  }
}

/** 点导航里的某一页，返回页面里的点击时间。 */
const clickNav = (evaluate, view) => evaluate(`(() => { const t = performance.now(); document.querySelector('nav a[data-view="${view}"]').click(); return t; })()`);

/** 每对页面切 rounds 次；超出时间预算就当场停，记进 skipped。 */
async function switchMatrix(evaluate, pages, busy) {
  const results = [];
  const total = rounds * pages.length * (pages.length - 1);
  let timeoutStreak = 0;
  const t0 = Date.now();
  for (let r = 0; r < rounds; r++) {
    for (const from of pages) {
      for (const to of pages) {
        if (from === to) continue;
        if (overBudget()) {
          skipped.push(`${busy ? '跑任务时' : '空闲时'}切页只量了 ${results.length} / ${total} 次（超出时间预算）`);
          return results;
        }
        const one = await switchPage(evaluate, from, to, busy);
        results.push(one);
        timeoutStreak = one.timedOut ? timeoutStreak + 1 : 0;
        if (timeoutStreak >= 3) {
          skipped.push(`${busy ? '跑任务时' : '空闲时'}切页连续 3 次超时，停在 ${results.length} / ${total} 次`);
          return results;
        }
        if (results.length % 10 === 0) progress(`${busy ? '跑任务时' : '空闲时'}切页 ${results.length} / ${total}，用时 ${Math.round((Date.now() - t0) / 1000)} 秒`);
      }
    }
  }
  return results;
}

/** 什么都不做观察 seconds 秒：每秒事件、每秒重绘、各条目计数。 */
async function idleBaseline(evaluate, seconds) {
  await take(evaluate);
  const entries = [];
  for (let i = 0; i < seconds * 2; i++) {
    await sleep(500);
    entries.push(...(await take(evaluate)));
  }
  return {
    seconds,
    eventsPerSecond: entries.filter((e) => e.kind === 'event').length / seconds,
    redrawsPerSecond: entries.filter((e) => e.kind === 'render').length / seconds,
    counts: countBy(entries),
  };
}

/** 一个阶段：超出时间预算时不开始，记进 skipped。 */
async function phase(name, run) {
  if (overBudget()) {
    skipped.push(`${name}（超出时间预算，没量）`);
    return null;
  }
  progress(name);
  return run();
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
  const { DatabaseSync } = await import('node:sqlite');
  const { Database, migrate } = await import('../../packages/storage-sqlite/dist/index.js');
  const { openCopy } = await import('./au12-check.mjs');
  if (!existsSync(join(source, 'paldock.db'))) throw new Error(`${source} 里没有 paldock.db`);
  mkdirSync(dataRoot, { recursive: true });
  if (existsSync(join(source, 'artifacts'))) cpSync(join(source, 'artifacts'), join(dataRoot, 'artifacts'), { recursive: true });
  // 原目录只拷文件、不打开库（只读连接也会在原目录建 -shm / -wal）；拷过来的那份合并掉 -wal，副本目录里只剩一个库文件
  const { db: copy, sidecars } = openCopy(source, dataRoot);
  copy.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  copy.close();
  // 各表行数（只记数字）：迁移前、迁移后各记一次，AU-12 用来核对升级没丢数据
  const countTables = (db) =>
    Object.fromEntries(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => [name, db.prepare(`SELECT count(*) AS n FROM "${name}"`).get().n]),
    );
  const versionOf = (db) => db.prepare("SELECT max(version) AS v FROM schema_migrations").get()?.v ?? 0;
  const fresh = new DatabaseSync(join(dataRoot, 'paldock.db'), { readOnly: true });
  const before = { version: versionOf(fresh), tables: countTables(fresh) };
  fresh.close();
  // 已安装版本的库可能比当前代码旧：先迁移副本（备份也落在副本目录里），隔离用到的列才都在
  const store = Database.open(join(dataRoot, 'paldock.db'));
  await migrate(store, { backupDir: join(dataRoot, 'backups') });
  store.close();
  const db = new DatabaseSync(join(dataRoot, 'paldock.db'));
  // 迁移后、隔离前的行数（隔离只改列，不增删行）
  const migrated = { version: versionOf(db), tables: countTables(db) };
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
  db.close();
  return {
    tables: migrated.tables,
    upgrade: { before, after: migrated, maybeRunning: sidecars },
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

/**
 * 冷启动（AU-01②）：每个场景都重启一次应用，模型列表设成冷启动（模拟要 --cold-ms 毫秒，默认 3000；--real-models 时是真实的 codex）。
 * ① 一打开就停在项目页，同时制造持久事件，等模型列表读到：量项目页内容出来的时间，数这期间读了几次模型列表；
 * ② 点项目页，200 毫秒后点新建任务：量新建任务页内容出来的时间。
 */
async function measureCold() {
  const relaunch = async () => {
    app.kill();
    await Promise.race([app.exited, sleep(15_000)]);
    setModels(realCodex ? 'real' : 'slow');
    // 启动时就会预先读模型列表（AU-01②），从启动前开始数
    const before = modelReads();
    app = launch();
    const page = await connectPage();
    if (!(await waitFor(page.evaluate, `${connected} && !!window.__paldockPerf`, 60_000))) throw new Error('重启后没连上本地服务');
    await take(page.evaluate);
    return { ...page, before };
  };
  const loaded = `!!document.querySelector('.model-lists[data-loaded]')`;

  const stay = await relaunch();
  const t0 = await clickNav(stay.evaluate, 'project');
  const stopChurn = startChurn(stay.evaluate);
  const page = await awaitRoute(stay.evaluate, '#/project', t0);
  const listed = await waitFor(stay.evaluate, loaded, 70_000);
  await stopChurn();
  const stayResult = { contentMs: page.contentMs, painted: page.painted, timedOut: page.timedOut, modelsLoaded: Boolean(listed), modelReads: modelReads() - stay.before };

  const hop = await relaunch();
  await clickNav(hop.evaluate, 'project');
  await sleep(200);
  const t1 = await clickNav(hop.evaluate, 'new');
  const next = await awaitRoute(hop.evaluate, '#/new', t1);
  await waitFor(hop.evaluate, loaded, 70_000);
  const hopResult = { contentMs: next.contentMs, painted: next.painted, timedOut: next.timedOut, modelReads: modelReads() - hop.before };
  return { coldMs: realCodex ? null : coldMs, real: Boolean(realCodex), stay: stayResult, hop: hopResult };
}

/** 直接请求一次 Codex 模型列表，记耗时和结果。 */
const modelsOnce = (evaluate, what, refresh = false) =>
  evaluate(`(async () => { const t = performance.now(); const r = await window.paldock.request('agent.models', { executor: 'codex', refresh: ${refresh} }); return { what: ${JSON.stringify(what)}, ms: performance.now() - t, ok: r.ok, count: r.ok ? r.value.length : null, error: r.ok ? null : r.message }; })()`);

/**
 * 模型列表（--real-models）：先量空、失败、一直不回（每种第 1 次「重新读取」，第 2 次看有没有缓存），
 * 最后真实冷启动：清掉缓存后从对话页切到项目页，再直接请求一次（等那次读完），再切一次项目页。
 */
async function measureModels(evaluate) {
  const calls = [];
  const pages = [];
  /** 记下这一步期间读了几次模型列表（服务端每个请求各记一条慢请求，共用同一次读取的请求只算一次读）。 */
  const counted = async (run) => {
    const before = modelReads();
    const row = await run();
    return { ...row, reads: modelReads() - before };
  };
  for (const mode of ['empty', 'fail']) {
    setModels(mode);
    // 第 1 次「重新读取」清掉缓存（AU-01② 起没读到的也缓存 1 分钟），第 2 次看有没有缓存
    calls.push(await counted(() => modelsOnce(evaluate, `${mode}（第 1 次，清缓存）`, true)), await counted(() => modelsOnce(evaluate, `${mode}（第 2 次）`)));
  }
  if (!flag('no-hang')) {
    setModels('hang');
    calls.push(await counted(() => modelsOnce(evaluate, 'hang（一直不回，等超时）', true)));
  }
  setModels('real');
  // 清掉缓存后马上切页（不等清缓存那个请求）：项目页要么等模型列表（AU-01② 之前），要么先出内容
  const before = modelReads();
  await evaluate(`(window.paldock.request('agent.models', { executor: 'codex', refresh: true }), true)`);
  pages.push({ what: '真实冷启动：清缓存后马上切到项目页', ...(await switchPage(evaluate, '#/chat', '#/project', false)) });
  calls.push(await counted(() => modelsOnce(evaluate, '真实：紧接着再请求一次（和清缓存那次共用同一次读取，等它读完）')));
  pages.push({ what: '真实有缓存：切到项目页', ...(await switchPage(evaluate, '#/chat', '#/project', false)) });
  return { codex: realCodexText, calls, pages, realReads: modelReads() - before };
}

const stats = (values) => {
  const v = values.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  if (v.length === 0) return { n: 0 };
  const q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
  return { n: v.length, p50: q(0.5), p95: q(0.95), max: v[v.length - 1] };
};
/** 内容出来的耗时：上屏的；有没上屏的（只换了内容）另写在后面。 */
const fmtContent = (row) => (row.swapped.n ? `${fmt(row.content)}；只换了内容 ${fmt(row.swapped)}` : fmt(row.content));
const fmt = (s) => (s.n ? `${s.p50.toFixed(0)} / ${s.p95.toFixed(0)} / ${s.max.toFixed(0)}（${s.n}）` : '—');

function summarize(result) {
  const pageRows = (switches) => {
    const rows = {};
    for (const s of switches) (rows[s.to] ??= []).push(s);
    return Object.entries(rows).map(([to, list]) => ({
      to,
      highlight: stats(list.map((s) => s.highlightMs)),
      content: stats(list.filter((s) => s.painted).map((s) => s.contentMs)),
      swapped: stats(list.filter((s) => s.painted === false).map((s) => s.contentMs)),
      timedOut: list.filter((s) => s.timedOut).length,
      byEvent: list.filter((s) => s.byEvent).length,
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

/** 每页每次切过去的内容耗时（上屏或只换了内容），从小到大。 */
const rawByPage = (switches) => {
  const rows = {};
  for (const sw of switches) if (typeof sw.contentMs === 'number') (rows[sw.to] ??= []).push(sw.contentMs);
  return Object.entries(rows).map(([to, ms]) => [to, ms.sort((a, b) => a - b).map((x) => x.toFixed(0))]);
};
/** 条目计数 → 表格行（按次数从多到少）。 */
const coldCell = (r) => (r.timedOut ? '超时' : `${r.contentMs.toFixed(0)}${r.painted === false ? '（只换了内容）' : ''}`);
const countTable = (counts) =>
  Object.keys(counts).length === 0 ? ['（没有）', ''] : ['| 条目 | 次数 |', '|---|---|', ...Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, n]) => `| ${k} | ${n} |`), ''];

/** 切页里上屏了几次、只换了内容几次（空闲和跑任务合起来，超时的不算）。 */
const paintedOf = (result) => {
  const all = [...result.idle.switches, ...result.busy.switches].filter((s) => !s.timedOut);
  const painted = all.filter((s) => s.painted !== false).length;
  return { total: all.length, painted, swapped: all.length - painted, low: all.length > 0 && painted / all.length < MIN_PAINTED };
};

function markdown(result, summary) {
  const paint = paintedOf(result);
  const lines = [
    `## AU-01 实测：${result.label}（${result.platform}，${result.at}）`,
    '',
    ...(result.skipped.length ? ['**没量完**：' + result.skipped.join('；'), ''] : []),
    ...(paint.low
      ? [`**切页上屏只有 ${paint.painted} / ${paint.total} 次（只换了内容 ${paint.swapped} 次）**：测量期间窗口多半被最小化或收起了，这份报告的切页数字不能和别的报告比。窗口保持可见（被别的窗口挡住没关系）再测一次。`, '']
      : []),
    ...(result.inactiveWindow ? ['**测试窗口以不抢前台的方式出现（运行前设了 PALDOCK_TEST_INACTIVE_WINDOW=1）**：不能和别的报告比上屏数，先看上面有没有上屏比例的提示。', ''] : []),
    ...(result.paintCheck.raf && result.paintCheck.visibility === 'visible' ? [] : [`**${[result.paintCheck.visibility === 'visible' ? '' : `窗口不可见（${result.paintCheck.visibility}）`, result.paintCheck.raf ? '' : '1 秒内没有画帧'].filter(Boolean).join('，')}，以下切页没有上屏时间**，「只换了内容」是内容换进页面的时间。`, '']),
    `${result.fromCopy ? '数据：真实数据目录的副本（已隔离）。' : '数据：全新的空数据。'}长日志任务：${result.lines} 行，每秒 ${result.rate} 行；跑任务时每 ${result.churnMs || '—'} 毫秒制造一次持久事件（消息 / 建任务 / 批审批轮流）；每对页面切 ${result.rounds} 次。数值为 p50 / p95 / 最大（样本数），单位毫秒。`,
    '',
    ...(result.baseline
      ? [
          `### 启动后什么都不做（${result.baseline.seconds} 秒）`,
          '',
          `每秒事件 ${result.baseline.eventsPerSecond.toFixed(1)}，每秒重绘 ${result.baseline.redrawsPerSecond.toFixed(1)}。`,
          '',
          ...countTable(result.baseline.counts),
        ]
      : []),
    '### 空闲时仍在发生的重绘和请求（切页前等不到安静时记下）',
    '',
    result.quiet.timeouts
      ? `等不到安静 ${result.quiet.timeouts} 次${result.quiet.fixedWait ? '；连续 3 次后，后面的空闲切页改成固定等 1 秒（这部分「空闲」数据可能混有刷新）' : ''}。这期间进来的条目：`
      : '（每次都等到了安静）',
    '',
    ...(result.quiet.timeouts ? countTable(result.quiet.leftovers) : []),
    '### 切页（点击 → 新内容画出来）',
    '',
    '| 切到 | 空闲：高亮 | 空闲：内容 | 跑任务时：高亮 | 跑任务时：内容 | 超时（空闲 / 跑任务） |',
    '|---|---|---|---|---|---|',
    ...summary.idlePages.map((row) => {
      const busy = summary.busyPages.find((b) => b.to === row.to);
      return `| ${row.to} | ${fmt(row.highlight)} | ${fmtContent(row)} | ${busy ? fmt(busy.highlight) : '—'} | ${busy ? fmtContent(busy) : '—'} | ${row.timedOut} / ${busy?.timedOut ?? 0}（由事件重画画出 ${row.byEvent} / ${busy?.byEvent ?? 0} 次） |`;
    }),
    ...summary.busyPages.filter((b) => !summary.idlePages.some((r) => r.to === b.to)).map((b) => `| ${b.to} | — | — | ${fmt(b.highlight)} | ${fmtContent(b)} | — / ${b.timedOut} |`),
    '',
    '每页每次的内容耗时（从小到大，判断 p95 是一次抖动还是一直慢；样本少时 p95 就是最大值）：',
    '',
    ...[['空闲', result.idle.switches], ['跑任务时', result.busy.switches]].flatMap(([when, list]) => rawByPage(list).map(([to, ms]) => `- ${when} · ${to}：${ms.join('、')}`)),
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
          '| 情况 | 耗时 | 结果 | 这一步读了几次 |',
          '|---|---|---|---|',
          ...result.models.calls.map((c) => `| ${c.what} | ${c.ms.toFixed(0)} | ${c.ok ? `${c.count} 个模型${c.count === 0 ? '（失败也记成空）' : ''}` : `失败：${c.error}`} | ${c.reads} |`),
          ...result.models.pages.map((p) => `| ${p.what} | ${p.contentMs === null ? '超时' : p.contentMs.toFixed(0)} | 其中 agent.models ${p.requests.filter((r) => r.name === 'agent.models').map((r) => r.ms.toFixed(0)).join(' / ') || '—'} | |`),
          '',
          `真实 codex 这几步一共读了 ${result.models.realReads} 次模型列表。慢请求日志按请求记：共用同一次读取的几个请求各记一条。`,
          '',
        ]
      : realCodex === undefined
        ? ['### Codex 模型列表', '', '给了 --real-models，但没找到 codex，跳过。', '']
        : []),
    ...(result.cold
      ? [
          `### 冷启动（每个场景重启一次应用；模型列表${result.cold.real ? '用真实 codex' : `模拟要 ${result.cold.coldMs} 毫秒`}）`,
          '',
          '| 场景 | 内容画出来 | 这期间读了几次模型列表（real 时即起了几次真实 codex） |',
          '|---|---|---|',
          `| 一打开就停在项目页（同时制造持久事件，等到模型列表读完${result.cold.stay.modelsLoaded ? '' : '；没等到'}） | ${coldCell(result.cold.stay)} | ${result.cold.stay.modelReads} |`,
          `| 点项目页，200 毫秒后点新建任务（量新建任务页） | ${coldCell(result.cold.hop)} | ${result.cold.hop.modelReads} |`,
          '',
        ]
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
    ...(result.upgrade
      ? [
          `### 数据副本各表行数（迁移前第 ${result.upgrade.before.version} 版 → 迁移后第 ${result.upgrade.after.version} 版）`,
          '',
          result.upgrade.maybeRunning
            ? '拷的时候原目录里有 paldock.db-wal 或 -shm：PalDock 可能开着，这份快照不一定精确（要准就在 PalDock 退出后再跑一次）。'
            : '拷的时候原目录里没有 -wal / -shm：PalDock 没开着，快照是精确的。',
          '',
          '| 表 | 迁移前 | 迁移后 |',
          '|---|---|---|',
          ...Object.entries(result.upgrade.after.tables).map(([t, n]) => `| ${t} | ${result.upgrade.before.tables[t] ?? '（新表）'} | ${n} |`),
          ...Object.keys(result.upgrade.before.tables).filter((t) => !(t in result.upgrade.after.tables)).map((t) => `| ${t} | ${result.upgrade.before.tables[t]} | （迁移后没有这张表） |`),
          '',
        ]
      : result.tables
        ? ['### 数据副本各表行数', '', '| 表 | 行数 |', '|---|---|', ...Object.entries(result.tables).map(([t, n]) => `| ${t} | ${n} |`), '']
        : []),
    '### 本地服务慢请求日志（> 200 毫秒）',
    '',
    ...(result.slowCommands.length ? result.slowCommands.map((l) => `- ${l}`) : ['（没有）']),
    '',
  ];
  return lines.join('\n');
}

let app = null;
let failed = false;
// 切页上屏比例太低（窗口被最小化或收起）：量完了但数字不能比，退出码 3
let lowPaint = false;
try {
  makeRepo(repo);
  // 副本的准备也在 try 里：中途出错同样走 finally 删副本
  const big = fromCopy ? await prepareCopy(resolve(fromCopy)) : null;
  app = launch();
  let { evaluate, send } = await connectPage();
  if (!(await waitFor(evaluate, connected, 60_000))) throw new Error('本地服务没连上');
  // 打开计时（perf.ts 在页面加载时读这个开关），重新加载页面
  await evaluate(`(localStorage.setItem('paldock.perf', '1'), true)`);
  // --no-raf（云上验证用）：让页面的 requestAnimationFrame 永远不触发，模拟窗口被遮住、最小化时不画帧
  if (flag('no-raf')) await send('Page.enable'), await send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.requestAnimationFrame = () => 0;' });
  await send('Page.reload', { ignoreCache: true });
  await sleep(1500);
  ({ evaluate, send } = await connectPage());
  if (!(await waitFor(evaluate, `${connected} && !!window.__paldockPerf`, 60_000))) {
    throw new Error(`计时没打开：${await evaluate(`[location.href, localStorage.getItem('paldock.perf'), typeof window.__paldockPerf, document.querySelector('#connection')?.textContent].join(' | ')`)}`);
  }

  // 自检：窗口可见、浏览器在画帧。不画帧时切页只能记到「内容换上」，结果开头写明
  const paintCheck = await evaluate(`new Promise((done) => { const t = setTimeout(() => done({ visibility: document.visibilityState, raf: false }), 1000); requestAnimationFrame(() => { clearTimeout(t); done({ visibility: document.visibilityState, raf: true }); }); })`);
  progress(`窗口${paintCheck.visibility === 'visible' ? '可见' : `不可见（${paintCheck.visibility}）`}，${paintCheck.raf ? '在画帧' : '1 秒内没有画帧：以下切页没有上屏时间，只有内容换上的时间'}`);

  // 什么都不做先看一会儿：真实数据下有没有持续的刷新
  const baseline = idleWatch > 0 ? await phase(`什么都不做观察 ${idleWatch} 秒`, () => idleBaseline(evaluate, idleWatch)) : null;

  // 建一个普通任务，让项目和对话存在（模拟执行器很快做完）
  const warm = await evaluate(`${request('task.create', { rootPath: repo, goal: '热身任务', idempotencyKey: 'au01-warm-0001' })}.then((r) => r.ok ? r.value.task.id : r.message)`);
  progress(`热身任务：${warm}`);
  await sleep(3000);

  // 模型列表要有项目（项目页才会去取）；AU-01② 起启动时就预取，所以每种情况先「重新读取」清掉缓存
  let models = null;
  if (realCodex) models = await phase(`量 Codex 模型列表（真实 codex：${realCodexText}，只调 model/list）`, () => measureModels(evaluate));
  else if (realCodex === undefined) progress('给了 --real-models，但没找到 codex，跳过这一项');

  const hashes = PAGES.map((p) => `#/${p}`);
  const idle = { switches: (await phase('空闲时切页', () => switchMatrix(evaluate, hashes, false))) ?? [], typing: (await phase('空闲时打字', () => typing(evaluate, send))) ?? {} };

  const busy = { observe: [], typing: {}, switches: [] };
  let bigPages = null;
  await phase(`开长日志任务（${lines} 行，每秒 ${rate} 行）`, async () => {
    const taskId = await evaluate(
      `${request('task.create', { rootPath: repo, goal: `[mock:long-log lines=${lines} rate=${rate}] 长日志任务`, idempotencyKey: `au01-long-${Date.now()}` })}.then((r) => r.ok ? r.value.task.id : null)`,
    );
    if (!taskId) throw new Error('长日志任务没建起来');
    await sleep(2000);
    const taskHash = `#/task/${encodeURIComponent(taskId)}`;
    const stopChurn = startChurn(evaluate);
    for (const [hash, seconds] of [[taskHash, 10], ['#/tasks', 5], ['#/chat', 5], ['#/attention', 5]]) {
      const o = await phase(`跑任务时停在 ${hash.startsWith('#/task/') ? '任务详情' : hash}`, () => observe(evaluate, hash, seconds));
      if (o) busy.observe.push(o);
    }
    busy.typing = (await phase('跑任务时打字', () => typing(evaluate, send))) ?? {};
    busy.switches = (await phase('跑任务时切页', () => switchMatrix(evaluate, [...hashes, taskHash], true))) ?? [];
    await stopChurn();
  });
  if (big) bigPages = await phase('大页面切进切出', () => measureBig(evaluate, big));
  // 最后几秒还有没有输出：没有说明日志早就输出完了，后面一部分「跑任务时」的数据其实是空闲的
  await take(evaluate);
  await sleep(1500);
  if (busy.switches.length && !(await take(evaluate)).some((e) => e.kind === 'event' && e.type === 'run.output_delta')) progress('提醒：切页测完前长日志已经输出完了，可以加大 --lines');
  // 要重启应用，放在最后
  const cold = await phase(`冷启动（重启应用，模型列表${realCodex ? '用真实 codex' : `模拟要 ${coldMs} 毫秒`}）`, measureCold);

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
    cold,
    churnMs,
    fromCopy: Boolean(fromCopy),
    bigPages,
    slowCommands: perfLines().filter((l) => l.includes('slow command')).map((l) => l.trim()),
    loopDelay: perfLines().flatMap((l) => {
      const m = /loop delay max (\d+)ms p99 (\d+)ms/.exec(l);
      return m ? [{ max: Number(m[1]), p99: Number(m[2]) }] : [];
    }),
    tables: big?.tables ?? null,
    upgrade: big?.upgrade ?? null,
    baseline,
    paintCheck,
    inactiveWindow,
    quiet,
    skipped,
    // CDP 命令超时这类（harness.mjs）：不算失败，报告里看得见
    warnings,
  };
  const summary = summarize(result);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `au01-${label}.json`), JSON.stringify({ ...result, summary }, null, 2));
  writeFileSync(join(out, `au01-${label}.md`), markdown(result, summary));
  console.log(`结果：${join(out, `au01-${label}.md`)}`);
  const paint = paintedOf(result);
  if (paint.low) {
    lowPaint = true;
    console.log(`切页上屏只有 ${paint.painted} / ${paint.total} 次（只换了内容 ${paint.swapped} 次）：窗口多半被最小化或收起了，切页数字不能和别的报告比；退出码 3`);
  }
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
process.exit(failed ? 1 : lowPaint ? 3 : 0);
