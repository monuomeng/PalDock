// 真实 Electron 窗口的测试脚手架（scripts/ux 下的实测和端到端冒烟共用）：临时数据目录、离线模拟执行器、
// 起 Electron、经调试端口连上渲染页。不调模型、不联网，不碰真实数据。
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

export const root = resolve(import.meta.dirname, '..', '..');
const appDir = join(root, 'apps', 'desktop');
/**
 * 起哪个程序：默认是开发用的 Electron 加上 apps/desktop；设了 PALDOCK_APP_EXECUTABLE 时直接起打包好的应用
 * （例如 PalDock.app/Contents/MacOS/PalDock），不再带 appDir。只给测试脚本用，产品代码不认这个变量。
 */
const packaged = process.env.PALDOCK_APP_EXECUTABLE;
const devElectron = () => createRequire(join(appDir, 'package.json'))('electron');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 页面里调本地服务命令的表达式（返回 { ok, value } 或 { ok: false, message }）。 */
export const request = (name, args) => `window.paldock.request(${JSON.stringify(name)}, ${JSON.stringify(args)})`;

/**
 * 一套临时环境：prefix 是临时目录名前缀；dataRoot 不给时放在临时目录里；env 是额外的环境变量。
 * 数据、userData（不和本机正在运行的 PalDock 争单实例锁）、模拟执行器的会话都在 work 下。
 */
export function harness({ prefix, dataRoot, env: extra = {} }) {
  // 用真实路径：GitHub 的 Windows 机器上临时目录是短文件名（RUNNER~1），宿主记的是长的，按路径找项目会对不上
  const work = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const data = dataRoot ?? join(work, 'data');
  const userData = join(work, 'user-data');
  /** 最近一次 launch 的进程：调试端口每次启动由系统分配，从它读。 */
  let current;
  const env = {
    ...process.env,
    PALDOCK_DATA_ROOT: data,
    PALDOCK_USER_DATA: userData,
    // 在你正用着的电脑上跑时，测试窗口出现不抢前台（只在开发构建里认，apps/desktop/src/main.ts）
    PALDOCK_TEST_INACTIVE_WINDOW: '1',
    PALDOCK_CODEX_PATH: join(root, 'packages', 'runtime-codex', 'mock', 'mock-app-server.mjs'),
    PALDOCK_CLAUDE_PATH: join(root, 'packages', 'runtime-claude', 'mock', 'mock-claude.mjs'),
    CODEX_HOME: join(work, 'mock-home'),
    CLAUDE_CONFIG_DIR: join(work, 'mock-claude'),
    ...extra,
  };

  /**
   * 起 Electron，args 是另外带的启动参数，exe 是另外指定的打包版（装好的那一份）；debug 为 false 时不开调试端口（第二个实例），也不开主进程调试端口。
   * 输出收在 child.output，退出结果在 child.exited。
   * 调试端口都写 0 由系统分配（不自己挑：他电脑上随机挑的端口撞上过别的程序占着的出站端口，devtools 起不来）：
   * 渲染页的端口从 userData 里的 DevToolsActivePort 读，主进程 --inspect 的端口从输出里「Debugger listening on」那行读。
   */
  function launch({ debug = true, args: more = [], exe = packaged } = {}) {
    // 以 root 跑（容器里）时 Chromium 要求关掉沙箱；平常不加
    // 窗口被遮住、最小化时 Chromium 会降频、不画帧，测量和冒烟都会等不到（只在脚本里加，不改产品）
    const keepAwake = ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-features=CalculateNativeWinOcclusion'];
    // 上一次启动留下的端口文件先删掉，免得读到旧端口
    if (debug) rmSync(join(userData, 'DevToolsActivePort'), { force: true });
    const args = [...(exe ? [] : [appDir]), ...keepAwake, ...(debug ? ['--remote-debugging-port=0', '--inspect=0'] : []), ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), ...more];
    const child = spawn(exe ?? devElectron(), args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    if (debug) current = child;
    child.output = '';
    child.stdout.on('data', (d) => (child.output += d));
    child.stderr.on('data', (d) => (child.output += d));
    child.exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
    return child;
  }

  /** 截图超时这类不算失败、但报告里要看得见的事（哪张图、当时窗口什么状态）；脚本自己决定写进报告。 */
  const warnings = [];

  /**
   * 连上主窗口（不是桌宠）的调试端口：evaluate 执行表达式，send 发原始 CDP 命令，screenshot 存 PNG。
   * 最多等 timeoutMs（默认 90 秒，连上即走）：新构建在 Windows 上第一次启动可能要过一遍安全扫描，慢得多。
   * 每个命令都有超时（send 默认 30 秒，evaluate 120 秒）：一个命令不返回不会把整次检查挂住，超时抛出带方法名的错误。
   * 截图超时不算失败：记进 warnings（带页面可见状态和窗口状态，判断是不是被最小化了），返回 false。
   */
  async function connectPage({ timeoutMs = 90_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const { devtools } = ports();
        if (!devtools) throw new Error('还没有端口');
        const page = (await (await fetch(`http://127.0.0.1:${devtools}/json`)).json()).find((t) => t.type === 'page' && !t.url.includes('pet'));
        if (page) {
          const ws = new WebSocket(page.webSocketDebuggerUrl);
          await new Promise((r, j) => (ws.addEventListener('open', r), ws.addEventListener('error', j)));
          let id = 0;
          // 页面关了（关窗口、重载）时连接断开：还在等的命令一律失败，不挂住
          const closed = new Promise((_, fail) => ws.addEventListener('close', () => fail(new Error('调试连接已断开'))));
          closed.catch(() => {});
          const send = (method, params, timeout = 30_000) =>
            new Promise((done, fail) => {
              closed.catch(fail);
              const my = ++id;
              const on = (e) => {
                const m = JSON.parse(e.data);
                if (m.id !== my) return;
                clearTimeout(timer);
                ws.removeEventListener('message', on);
                done(m.result);
              };
              const timer = setTimeout(() => {
                ws.removeEventListener('message', on);
                fail(new Error(`CDP ${method} ${Math.round(timeout / 1000)} 秒没返回`));
              }, timeout);
              ws.addEventListener('message', on);
              ws.send(JSON.stringify({ id: my, method, params }));
            });
          const evaluate = async (expression) =>
            (await send('Runtime.evaluate', { expression: `(async () => (${expression}))()`, awaitPromise: true, returnByValue: true }, 120_000))?.result?.value;
          /** 当时页面看不看得见、窗口是不是最小化：各自 5 秒拿不到就写拿不到。 */
          const windowState = async () => {
            const visibility = await send('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true }, 5_000).then((r) => r?.result?.value, (e) => `拿不到（${e.message}）`);
            const windowState = await mainWindowState();
            return { visibility, windowState };
          };
          const screenshot = async (path) => {
            try {
              const shot = await send('Page.captureScreenshot', { format: 'png' });
              if (shot?.data) writeFileSync(path, Buffer.from(shot.data, 'base64'));
              return true;
            } catch (error) {
              const warning = { kind: 'screenshot', path, error: error.message, ...(await windowState()) };
              warnings.push(warning);
              console.log(`WARN  截图没拿到：${basename(path)}（${warning.error}；页面 ${warning.visibility}，窗口 ${warning.windowState}）`);
              return false;
            }
          };
          return { evaluate, send, screenshot };
        }
      } catch {}
      await sleep(500);
    }
    const { devtools } = ports();
    throw new Error(`${Math.round(timeoutMs / 1000)} 秒内连不上 Electron 调试端口${devtools ? ` ${devtools}` : '（还没有写出 DevToolsActivePort）'}`);
  }

  /**
   * 在 Electron 主进程里对主窗口（不是桌宠）执行一段代码（body 里用 main 指主窗口），返回结果；5 秒没回就算失败。
   * Electron 没有实现 Browser.getWindowForTarget 这类浏览器级命令，窗口状态只能从主进程问。
   */
  async function mainWindowEval(body) {
    const { inspect } = ports();
    if (!inspect) throw new Error('输出里没有主进程调试端口（Debugger listening on）');
    const target = (await (await fetch(`http://127.0.0.1:${inspect}/json/list`)).json())[0];
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    try {
      await new Promise((r, j) => (ws.addEventListener('open', r), ws.addEventListener('error', j)));
      const expression = `(() => {
        const { BrowserWindow } = process.getBuiltinModule('module').createRequire(process.cwd() + '/')('electron');
        const main = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('pet'));
        ${body}
      })()`;
      return await new Promise((done, fail) => {
        const timer = setTimeout(() => fail(new Error('主进程 5 秒没回')), 5_000);
        ws.addEventListener('message', (e) => {
          clearTimeout(timer);
          done(JSON.parse(e.data).result?.result?.value);
        });
        ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
      });
    } finally {
      ws.close();
    }
  }

  /**
   * 像用户点关闭按钮那样关主窗口：在主进程里调 BrowserWindow.close()，会走 'close' 事件。
   * 渲染页里的 window.close() 在 Linux 上不触发 'close' 事件，验不到产品的关窗逻辑。
   */
  async function closeMainWindow() {
    return (await mainWindowEval('setTimeout(() => main?.close(), 50); return !!main;')) === true;
  }

  /** 主窗口此刻的状态：最小化、可见、在前台（截图超时时记下，判断是不是窗口被收起来了）。 */
  const mainWindowState = () =>
    mainWindowEval('return main ? { minimized: main.isMinimized(), visible: main.isVisible(), focused: main.isFocused() } : null;').then(
      (state) => (state ? JSON.stringify(state) : '没有主窗口'),
      (error) => `拿不到（${error.message}）`,
    );

  /** 最近一次带调试端口启动的 Electron 实际用的端口；还没写出来时是 undefined。 */
  function ports() {
    const file = join(userData, 'DevToolsActivePort');
    const devtools = existsSync(file) ? Number.parseInt(readFileSync(file, 'utf8'), 10) || undefined : undefined;
    const inspect = Number(current?.output.match(/Debugger listening on ws:\/\/127\.0\.0\.1:(\d+)\//)?.[1]) || undefined;
    return { devtools, inspect };
  }

  return { work, dataRoot: data, env, ports, launch, connectPage, closeMainWindow, mainWindowEval, mainWindowState, warnings };
}

/** 进程还在不在。 */
/** 这个进程带起来的整棵进程树：[{ pid, name }]，name 只有可执行文件名（不带路径和参数）。看不了进程表时为空。 */
export function processTree(pid) {
  let rows;
  try {
    rows =
      process.platform === 'win32'
        ? JSON.parse(execFileSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress'], { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 })).map((p) => [p.ProcessId, p.ParentProcessId, p.Name])
        : execFileSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8' }).trim().split('\n').map((line) => line.trim().split(/\s+/)).map(([child, parent, ...name]) => [Number(child), Number(parent), name.join(' ')]);
  } catch {
    return [];
  }
  const names = new Map(rows.map(([child, , name]) => [child, String(name ?? '').split(/[\\/]/).pop()]));
  const tree = new Set([pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [child, parent] of rows) if (tree.has(parent) && !tree.has(child)) tree.add(child), (grew = true);
  }
  tree.delete(pid);
  return [...tree].map((child) => ({ pid: child, name: names.get(child) || null }));
}

/**
 * 应用结束后进程树里还活着的：先等 firstMs 看一次，还有的再等 recheckMs 复查一次（子进程收尾慢的不算留下）。
 * 返回 { count（复查后）, firstCount（第一次看到的）, names（复查后还在的可执行文件名，去重排序） }。
 */
export async function leftAfterStop(tree, firstMs = 3000, recheckMs = 7000) {
  await sleep(firstMs);
  const first = tree.filter((p) => alive(p.pid));
  if (first.length > 0) await sleep(recheckMs);
  const left = first.filter((p) => alive(p.pid));
  return { count: left.length, firstCount: first.length, names: [...new Set(left.map((p) => p.name ?? '?'))].sort() };
}

export function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * 结束应用和它带起来的进程（本地服务、执行器）：Windows 上按进程树结束（只结束 Electron 主进程时子进程不一定跟着退）；
 * 其余平台先 SIGTERM（会正常收尾），10 秒不退再 SIGKILL。
 */
/**
 * 收尾删临时目录（2026-12-11 监督线程定，第三、第五次探针 Windows 上都报 EPERM，剩下的是 Electron 的缓存文件，推测是刚退出的子进程还占着）：
 * 最多重试 10 次、每次多等 500 毫秒（线性，最多约 27 秒）；删不掉不抛，记下来。返回删掉没有、用了几秒、还剩几个文件、错误码。
 */
export function removeTemp(dir) {
  const started = Date.now();
  let error = null;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch (e) {
    error = e.code ?? e.message.slice(0, 200);
  }
  const removed = !existsSync(dir);
  return { removed, seconds: Math.round((Date.now() - started) / 100) / 10, filesLeft: removed ? 0 : countFiles(dir), error };
}

function countFiles(dir) {
  try {
    return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;
  } catch {
    return null;
  }
}

export async function stopApp(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {}
  } else child.kill('SIGTERM');
  const exited = await Promise.race([child.exited.then(() => true), sleep(10_000).then(() => false)]);
  if (!exited) {
    child.kill('SIGKILL');
    await Promise.race([child.exited, sleep(2_000)]);
  }
}

/**
 * 最近一次 waitFor 的经过（冒烟没过时当场留证据用）：等了多久、轮询几次、最慢的一次 evaluate 多久、
 * 有几次单次超过 5 秒（页面卡住或窗口被收起时 evaluate 会拖很久）、几次报错。
 */
export const lastWait = { expression: '', ms: 0, polls: 0, slowestEvalMs: 0, slowEvals: 0, errors: 0, endedAt: 0 };

/** 轮询表达式直到为真值；超时返回 undefined。单次 evaluate 卡住超过 5 秒时当场打一行，经过记在 lastWait。 */
export async function waitFor(evaluate, expression, timeoutMs = 20_000) {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  Object.assign(lastWait, { expression: expression.slice(0, 200), ms: 0, polls: 0, slowestEvalMs: 0, slowEvals: 0, errors: 0, endedAt: 0 });
  const done = (value) => (Object.assign(lastWait, { ms: Date.now() - startedAt, endedAt: Date.now() }), value);
  while (Date.now() < deadline) {
    const at = Date.now();
    const value = await evaluate(expression).catch(() => (lastWait.errors++, undefined));
    const took = Date.now() - at;
    lastWait.polls++;
    lastWait.slowestEvalMs = Math.max(lastWait.slowestEvalMs, took);
    if (took > 5_000) {
      lastWait.slowEvals++;
      console.log(`WARN  一次 evaluate 用了 ${Math.round(took / 100) / 10} 秒（${expression.slice(0, 80)}）`);
    }
    if (value) return done(value);
    await sleep(200);
  }
  return done(undefined);
}

/** 建一个有一次提交的 git 仓库（项目目录）。 */
export function makeRepo(dir) {
  mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  git('init', '-q');
  writeFileSync(join(dir, 'README.md'), '# demo\n');
  git('add', '-A');
  git('-c', 'user.name=ux', '-c', 'user.email=ux@localhost', 'commit', '-q', '-m', 'init');
}
