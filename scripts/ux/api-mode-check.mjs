#!/usr/bin/env node
// API 模式的核对：真正的 Claude Code + 编的 Key + 本机假服务器，不联网、不花额度。
//   node scripts/ux/api-mode-check.mjs --claude <claude 可执行文件> [--skip-app] [--out 目录]
// 查：命令和 MCP 进程读不到 Key；进程命令行里没有 Key；Key 失效、余额不足时不改用套餐；到上限就停；五任务脚本整条走通、报告里没有 Key。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fakeAnthropic } from './api-fake-server.mjs';
import { credentialVars, scanForKey, startRelay } from './api-relay.mjs';
import { askOnce } from './api-session.mjs';

const argv = process.argv.slice(2);
const opt = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const claudePath = opt('--claude', null);
if (!claudePath || !existsSync(claudePath)) (console.error('要用 --claude 指明 Claude Code 可执行文件'), process.exit(4));
const root = resolve(import.meta.dirname, '..', '..');
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'pd-apicheck-')));
const KEY = 'sk-ant-api03-check-not-a-real-key-111111';
const PLAN = 'sk-ant-oat01-check-not-a-real-login';
const MODEL = 'claude-opus-5-6';
for (const k of credentialVars(process.env)) delete process.env[k];

// 放一份编的套餐登录在家目录：隔离没做好时，它会出现在假服务器收到的请求里
const home = join(base, 'home');
mkdirSync(join(home, '.claude'), { recursive: true });
writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: PLAN, refreshToken: `${PLAN}-r`, expiresAt: 4102444800000, scopes: ['user:inference'], subscriptionType: 'max' } }));
const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = process.env.USERPROFILE = home;

const results = [];
const check = (name, ok, detail = '') => (results.push({ name, ok: !!ok, detail }), console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`));
/** 这台机器上所有进程的命令行。 */
const commandLines = () =>
  process.platform === 'win32'
    ? spawnSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }'], { encoding: 'utf8', maxBuffer: 1e8 }).stdout
    : spawnSync('ps', ['-eo', 'args'], { encoding: 'utf8', maxBuffer: 1e8 }).stdout;

let no = 0;
async function round({ server: serverOptions, capUsd = 1, hard = false, ...ask }) {
  const server = await fakeAnthropic(serverOptions);
  const relay = await startRelay({ key: KEY, capUsd, hard, upstream: server.url });
  const work = join(base, `round-${++no}`);
  mkdirSync(work);
  try {
    const r = await askOnce({ work, relay, prompt: '你好', model: MODEL, claudePath, ...ask });
    return { ...r, server, state: relay.state(), token: relay.token, work };
  } finally {
    await relay.close();
    await server.close();
  }
}
const noPlan = (server) => !JSON.stringify(server.seen).includes(PLAN) && server.seen.every((s) => s.bearer === null);

try {
  // 1. 命令和 MCP 进程看得到什么
  const envDump = join(base, 'mcp-env.json');
  const mcp = join(base, 'mcp.mjs');
  writeFileSync(mcp, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(envDump)}, JSON.stringify(process.env));\nprocess.stdin.resume();\n`);
  const show = join(base, 'show-env.mjs');
  writeFileSync(show, `import { readFileSync } from 'node:fs';\nlet up = '';\ntry { up = readFileSync('/proc/' + process.ppid + '/environ', 'utf8') } catch {}\nconsole.log('ENV-DUMP ' + JSON.stringify(process.env) + up);\n`);
  let lines = '';
  const a = await round({ server: { command: `node "${show.replaceAll('\\', '/')}"` }, mcpServer: { name: 'dump', command: process.execPath, args: [mcp], env: {} }, decide: () => ((lines = commandLines()), 'allow_once') });
  const told = a.server.seen.map((s) => s.results).join('');
  check('一轮对话走通', a.end.type === 'completed', `Claude Code ${a.version}`);
  check('命令真的执行了，看得到一次性口令', told.includes('ENV-DUMP') && told.includes(a.token));
  check('命令读不到 Key', told.includes('ENV-DUMP') && !told.includes(KEY));
  check('MCP 进程读不到 Key', existsSync(envDump) && !readFileSync(envDump, 'utf8').includes(KEY));
  check('进程命令行里没有 Key', lines.includes('claude') && !lines.includes(KEY), `审批 ${a.decided} 次，命令行 ${lines.length} 字${lines.split('\n').filter((l) => l.includes(KEY)).map((l) => l.slice(0, 200)).join(' | ')}`);
  check('会话目录里没有 Key', scanForKey([a.work], KEY).hits === 0, JSON.stringify(scanForKey([a.work], KEY)));
  check('发给服务器的都是 Key，没有套餐登录', a.server.seen.length >= 2 && a.server.seen.every((s) => s.apiKey === KEY) && noPlan(a.server));
  check('缓存是 1 小时，和套餐一样', a.server.seen.some((s) => s.ttl === '1h'));
  check('美元和请求数对得上', a.state.requests === a.server.seen.filter((s) => s.path.startsWith('/v1/messages')).length && a.state.usd > 0, `${a.state.requests} 个请求`);

  // 2. Key 失效、余额不足
  for (const [mode, name] of [['unauthorized', 'Key 失效'], ['credit', '余额不足']]) {
    const b = await round({ server: { mode } });
    check(`${name}：直接失败，没有改用套餐`, b.end.type === 'failed' && b.state.usd === 0 && noPlan(b.server), String(b.end.message).slice(0, 60));
  }

  // 3. 上限
  const c = await round({ server: { command: 'node --version' }, capUsd: 0.000001, decide: () => 'allow_once' });
  check('到上限：第二个请求没有发出去', c.end.type === 'failed' && c.state.refused > 0 && c.state.requests === 1);
  const d = await round({ server: {}, capUsd: 0.05, hard: true });
  check('硬上限：最坏会超的请求一个都不发', d.end.type === 'failed' && d.state.requests === 0 && d.server.seen.length === 0);
  const e = await round({ server: {}, capUsd: 1, hard: true, env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4000' } });
  check('小额调用的设置在 1 美元硬上限里发得出去', e.end.type === 'completed' && e.state.refused === 0);

  // 4. 五任务脚本整条
  if (!argv.includes('--skip-app')) {
    const run = async (name, maxUsd) => {
      const server = await fakeAnthropic({ command: 'git log --oneline -5' });
      const out = join(base, name);
      const env = { ...process.env, PATH: `${dirname(resolve(claudePath))}${delimiter}${process.env.PATH}` };
      const { spawn } = await import('node:child_process');
      const child = spawn(process.execPath, ['scripts/ux/five-tasks.mjs', '--real', '--auth', 'api', '--max-usd', maxUsd, '--api-rehearse', server.url, '--only', 'T1:solo,T1:coordinator', '--model', MODEL, '--groups', 'off', '--approvals', 'deny', '--out', out], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let text = '';
      child.stdout.on('data', (x) => (text += x));
      child.stderr.on('data', (x) => (text += x));
      const code = await new Promise((r) => child.on('exit', r));
      await server.close();
      const file = join(out, 'five-tasks-step1-group0-api.json');
      return { code, text, server, out, report: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null };
    };
    const [f, g] = await Promise.all([run('app', '1'), run('app-cap', '0.000001')]);
    const cells = f.report?.cells ?? [];
    if (!cells.length || cells.some((x) => x.verdict === 'error')) console.log(f.text.slice(-3000), JSON.stringify(cells.map((x) => [x.error, x.evidence])));
    check('五任务脚本：两格都跑到了，用量和美元都有', cells.length === 2 && cells.every((x) => x.api?.usd > 0 && x.tokens?.input > 0 && x.verdict !== 'error'), JSON.stringify(cells.map((x) => [x.task, x.mode, x.verdict, x.api?.usd, x.tokens?.input])));
    check('五任务脚本：库里的用量和中转的一致', cells.length > 0 && cells.every((x) => { const p = x.api.parts; return p.input + p.cacheRead + p.write5m + p.write1h === x.tokens.input; }), JSON.stringify(cells.map((x) => [x.api?.parts, x.tokens])));
    check('五任务脚本：报告写明 API 模式，文件里没有 Key 和口令', f.report?.auth === 'api' && f.report.api.rehearsal && f.report.api.keyScan.hits === 0 && f.report.api.keyScan.files > 0 && f.report.api.tokenInReports === 0 && !f.text.includes('sk-ant-api03'), JSON.stringify(f.report?.api?.keyScan));
    check('五任务脚本：没有用到套餐登录', f.server.seen.length > 0 && noPlan(f.server));
    check('五任务脚本：没留下进程和临时文件', f.report?.processesLeft === 0 && !f.report?.tempFilesLeft, JSON.stringify([f.report?.processesLeft, f.report?.processesLeftNames, f.report?.tempFilesLeft]));
    check('五任务脚本：到美元上限就停，后面的格子不跑，算无效', g.code === 2 && g.report?.stopKind === 'usd' && g.report.cells.length === 1, `退出码 ${g.code}，${g.report?.stopKind}`);
  }
} catch (error) {
  check('核对脚本自己没出错', false, error.stack?.slice(0, 800));
} finally {
  Object.assign(process.env, Object.fromEntries(Object.entries(realHome).filter(([, v]) => v !== undefined)));
  const out = opt('--out', null);
  if (out) mkdirSync(out, { recursive: true }), writeFileSync(join(out, 'api-mode-check.json'), JSON.stringify({ platform: process.platform, results }, null, 2));
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
const bad = results.filter((r) => !r.ok).length;
console.log(bad ? `${bad} 项没过` : `${results.length} 项都过`);
process.exitCode = bad ? 1 : 0;
