// 真实 Electron 窗口的测试脚手架（scripts/ux 下的实测和端到端冒烟共用）：临时数据目录、离线模拟执行器、
// 起 Electron、经调试端口连上渲染页。不调模型、不联网，不碰真实数据。
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const root = resolve(import.meta.dirname, '..', '..');
const appDir = join(root, 'apps', 'desktop');
const electron = createRequire(join(appDir, 'package.json'))('electron');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 页面里调本地服务命令的表达式（返回 { ok, value } 或 { ok: false, message }）。 */
export const request = (name, args) => `window.paldock.request(${JSON.stringify(name)}, ${JSON.stringify(args)})`;

/**
 * 一套临时环境：prefix 是临时目录名前缀；dataRoot 不给时放在临时目录里；env 是额外的环境变量。
 * 数据、userData（不和本机正在运行的 PalDock 争单实例锁）、模拟执行器的会话都在 work 下。
 */
export function harness({ prefix, dataRoot, env: extra = {} }) {
  const work = mkdtempSync(join(tmpdir(), prefix));
  const data = dataRoot ?? join(work, 'data');
  const userData = join(work, 'user-data');
  /** 最近一次 launch 的进程：调试端口每次启动由系统分配，从它读。 */
  let current;
  const env = {
    ...process.env,
    PALDOCK_DATA_ROOT: data,
    PALDOCK_USER_DATA: userData,
    PALDOCK_CODEX_PATH: join(root, 'packages', 'runtime-codex', 'mock', 'mock-app-server.mjs'),
    PALDOCK_CLAUDE_PATH: join(root, 'packages', 'runtime-claude', 'mock', 'mock-claude.mjs'),
    CODEX_HOME: join(work, 'mock-home'),
    CLAUDE_CONFIG_DIR: join(work, 'mock-claude'),
    ...extra,
  };

  /**
   * 起 Electron；debug 为 false 时不开调试端口（第二个实例），也不开主进程调试端口。
   * 输出收在 child.output，退出结果在 child.exited。
   * 调试端口都写 0 由系统分配（不自己挑：他电脑上随机挑的端口撞上过别的程序占着的出站端口，devtools 起不来）：
   * 渲染页的端口从 userData 里的 DevToolsActivePort 读，主进程 --inspect 的端口从输出里「Debugger listening on」那行读。
   */
  function launch({ debug = true } = {}) {
    // 以 root 跑（容器里）时 Chromium 要求关掉沙箱；平常不加
    // 窗口被遮住、最小化时 Chromium 会降频、不画帧，测量和冒烟都会等不到（只在脚本里加，不改产品）
    const keepAwake = ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-features=CalculateNativeWinOcclusion'];
    // 上一次启动留下的端口文件先删掉，免得读到旧端口
    if (debug) rmSync(join(userData, 'DevToolsActivePort'), { force: true });
    const args = [appDir, ...keepAwake, ...(debug ? ['--remote-debugging-port=0', '--inspect=0'] : []), ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])];
    const child = spawn(electron, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    if (debug) current = child;
    child.output = '';
    child.stdout.on('data', (d) => (child.output += d));
    child.stderr.on('data', (d) => (child.output += d));
    child.exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
    return child;
  }

  /**
   * 连上主窗口（不是桌宠）的调试端口：evaluate 执行表达式，send 发原始 CDP 命令，screenshot 存 PNG。
   * 最多等 timeoutMs（默认 90 秒，连上即走）：新构建在 Windows 上第一次启动可能要过一遍安全扫描，慢得多。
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
          const send = (method, params) =>
            new Promise((done, fail) => {
              closed.catch(fail);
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
          const screenshot = async (path) => {
            const shot = await send('Page.captureScreenshot', { format: 'png' });
            if (shot?.data) writeFileSync(path, Buffer.from(shot.data, 'base64'));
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
   * 像用户点关闭按钮那样关主窗口：在主进程里调 BrowserWindow.close()，会走 'close' 事件。
   * 渲染页里的 window.close() 在 Linux 上不触发 'close' 事件，验不到产品的关窗逻辑。
   */
  async function closeMainWindow() {
    const { inspect } = ports();
    if (!inspect) throw new Error('输出里没有主进程调试端口（Debugger listening on）');
    const target = (await (await fetch(`http://127.0.0.1:${inspect}/json/list`)).json())[0];
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r, j) => (ws.addEventListener('open', r), ws.addEventListener('error', j)));
    const expression = `(() => {
      const { BrowserWindow } = process.getBuiltinModule('module').createRequire(process.cwd() + '/')('electron');
      const main = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('pet'));
      setTimeout(() => main?.close(), 50);
      return !!main;
    })()`;
    const found = await new Promise((done) => {
      ws.addEventListener('message', (e) => done(JSON.parse(e.data).result?.result?.value === true));
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    });
    ws.close();
    return found;
  }

  /** 最近一次带调试端口启动的 Electron 实际用的端口；还没写出来时是 undefined。 */
  function ports() {
    const file = join(userData, 'DevToolsActivePort');
    const devtools = existsSync(file) ? Number.parseInt(readFileSync(file, 'utf8'), 10) || undefined : undefined;
    const inspect = Number(current?.output.match(/Debugger listening on ws:\/\/127\.0\.0\.1:(\d+)\//)?.[1]) || undefined;
    return { devtools, inspect };
  }

  return { work, dataRoot: data, env, ports, launch, connectPage, closeMainWindow };
}

/** 进程还在不在。 */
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

/** 轮询表达式直到为真值；超时返回 undefined。 */
export async function waitFor(evaluate, expression, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await evaluate(expression).catch(() => undefined);
    if (value) return value;
    await sleep(200);
  }
  return undefined;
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
