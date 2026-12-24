#!/usr/bin/env node
// 离线模拟的 Codex app-server：按行分隔的 JSON-RPC over stdio，只实现 PalDock 用到的方法。
// 用于适配器契约测试、应用层集成测试和桌面端到端检查，不访问网络、不消耗额度。
//
// 用法：node mock-app-server.mjs app-server --listen stdio://
// thread 状态存放在 MOCK_CODEX_HOME（缺省为 CODEX_HOME）下，跨进程可 resume / read。
//
// 行为由提示词里的指令决定（可组合）：
//   [mock:file-approval]   先请求文件改动审批（worktree 内的 approved.txt），批准才写
//   [mock:file-outside]    请求改 worktree 外的文件（会走审批），批准才写
//   [mock:file-move]       请求把 a.txt 改名到 worktree 外（change 的 path 在里面，目标在 kind.move_path），批准才改
//   [mock:big-line bytes=N] 一条命令的完成通知里带 N 字节的输出（一行就有这么大）
//   [mock:command]         请求命令审批（pnpm install），批准才写 installed.txt；[mock:command-fail] 时退出码 1
//     加 [mock:run]：请求的是提示词里「运行这条命令：`…`」反引号中的那条，批准后在 cwd 里真的跑（shell），按真实退出码报（AU-08 映射核对）
//   [mock:permissions]     请求权限扩展（联网）
//   [mock:unknown-request] 发一个未定义的服务端请求
//   [mock:slow]            缓慢输出约 10 秒，可被中断
// 模型列表（AU-01 实测）：CODEX_HOME 下有 mock-models.json 时按里面的 mode 来：
//   real   转给本机真实的 codex（command + args + env，按产品自己的 resolveCodexCommand 找到的；codexHome 是真实的
//          CODEX_HOME，缺省用它自己的默认目录），
//          只做 initialize 和 model/list，不开对话、不用额度
//   empty  返回空列表；fail 返回错误；hang 一直不回（量超时）；slow 等 ms 毫秒（默认 3000）再返回示例列表（模拟冷启动）
//   有 mock-models.json 时，每收到一次 model/list 往 CODEX_HOME/mock-model-reads.log 追加一行（AU-01② 实测数读了几次模型列表，
//   real 模式下每次就是起一次真实 codex；不数干活的 Run 起的 app-server。执行器的环境变量是白名单，另加的变量传不进来）。
//   [mock:long-log lines=3000 rate=50]  按每秒 rate 行持续输出 lines 行日志（AU-01 实测），可被中断
//   [mock:fail]            turn 以 failed 结束
//   [mock:crash]           turn 开始后进程直接退出（turn 留在 inProgress）
//   [mock:crash-after-complete]  turn 完成并落盘后、发出 turn/completed 之前退出
//   [mock:withdraw]        请求审批后自己收回（serverRequest/resolved），然后完成
//   [mock:early-approval]  在 turn/start 响应之前就发出命令审批（批准才写 early.txt）
//   [mock:steer-text]      （AU-08）慢慢出字约 1 秒，给插话留时间
//   [mock:eval-…]          （D 评估）按 thread 注入的 MCP 服务器，照 scripts/ux/d-eval-mock.mjs 的假指令调 PalDock 工具（d-eval.mjs --fake 用）
//   [mock:steer-command]   （AU-08）先报一段推理、一条命令开始，0.4 秒后报命令输出，再 0.4 秒报命令完成（退出码 0，输出 done）
//   [mock:recall]          （设备核对）从这个 thread 之前几轮收到的话里找「暗号是 X。」回答 X
//   [mock:devcheck-change] （设备核对）改 a.txt 第一行、新建 new.txt、删 old.txt，用 fileChange 条目回报
// AU-08 插话：turn/steer 按真实协议（threadId、input、expectedTurnId，返回 turnId）把消息记到进行中的 turn 上；
//   没有进行中的 turn 或 expectedTurnId 对不上时报错 -32600。turn 进行中再发 turn/start 也报错。
//   这只是让探测脚本能在云端跑通的约定，不代表真实 Codex 的行为：
//   提示词或追加的消息里出现 ZEBRA-17 时，最后的回复末尾加一行 ZEBRA-17。
// 默认：写入 mock-change.txt，流式输出几段文字后完成。
// 协调助手的唤醒提示词只看这次的消息或事件里的指令，后面的摘要、最近的对话、任务板、历史片段里的不算：
// 任务板会列出别的任务的目标，里面的指令不是给协调助手的（不然长日志任务会让协调助手也刷一遍日志）。
// MOCK_CODEX_START_DELAY_MS：turn/start 响应后延迟多久才发 turn/started（测试「开始前取消」）。
// login status：CODEX_HOME 下有 auth.json 说已登录（退出码 0），没有说没登录（退出码 1）；MOCK_CODEX_LOGIN=unknown 时像不认识这个子命令（退出码 2）
// MOCK_CODEX_STEER_ERROR：turn/steer 一律报这个错误码（AU-09：-32600 撞上回合刚结束、别的码是明确拒绝），这一轮照常跑完。
// MOCK_CODEX_STEER_ERROR_ONCE：只有第一次 turn/steer 报这个错误码（还在跑时重发一次的用例）；MOCK_CODEX_STEER_LOG：每次 turn/steer 记一行回合号。
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { evalTurn, isEvalTurn, withMcpServer } from '../../../scripts/ux/d-eval-mock.mjs';

/**
 * 按行收一条条 JSON：只按 \n 切，行尾多出的 \r 由 JSON.parse 当空白；和真进程（PalDock 的 readFrames、MCP 桥）切法一样。
 * 不用 readline：Node 24 的 readline 把没转义的 U+2028 / U+2029 也当换行，JSON.stringify 不转义这两个字符。
 * 流结束时没收尾的半行也交出去（和 readline 一样）。
 */
function onLines(stream, handle) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      handle(line);
    }
  });
  stream.on('end', () => {
    const rest = buffer;
    buffer = '';
    if (rest) handle(rest);
  });
}

const home = process.env.MOCK_CODEX_HOME ?? process.env.CODEX_HOME ?? join(process.cwd(), '.mock-codex');
// MOCK_ARGV_LOG：每次被启动时把参数记一行（AU-07 用例据此证明「测试连接」只跑了 --version 和 login status、没起 app-server）
if (process.env.MOCK_ARGV_LOG) appendFileSync(process.env.MOCK_ARGV_LOG, `${JSON.stringify(process.argv.slice(2))}\n`);
// login status（「测试连接」、设备核对 S10）：按 CODEX_HOME 下有没有 auth.json 说登没登录，不起 app-server
if (process.argv.includes('login') && process.argv.includes('status')) {
  if (process.env.MOCK_CODEX_LOGIN === 'unknown') {
    process.stderr.write("error: unrecognized subcommand 'login'\n");
    process.exit(2);
  }
  const loggedIn = existsSync(join(home, 'auth.json'));
  process.stdout.write(loggedIn ? 'Logged in using ChatGPT\n' : 'Not logged in\n');
  process.exit(loggedIn ? 0 : 1);
}
// MOCK_CODEX_UNKNOWN_FEATURE：--disable 了这个功能名就当不认识，报错退出（验适配器去掉这一项重起一次）
const disabled = process.argv.flatMap((a, i) => (a === '--disable' ? [process.argv[i + 1]] : []));
if (process.env.MOCK_CODEX_UNKNOWN_FEATURE && disabled.includes(process.env.MOCK_CODEX_UNKNOWN_FEATURE)) {
  process.stderr.write(`Error: unknown feature \`${process.env.MOCK_CODEX_UNKNOWN_FEATURE}\`\n`);
  process.exit(2);
}
const threadsDir = join(home, 'mock-threads');
mkdirSync(threadsDir, { recursive: true });
const startDelayMs = Number(process.env.MOCK_CODEX_START_DELAY_MS ?? 0);

if (process.argv.includes('--version')) {
  process.stdout.write(`codex-cli ${process.env.MOCK_CODEX_VERSION ?? '0.166.0-mock'}\n`);
  process.exit(0);
}
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

/** CODEX_HOME/mock-models.json 指定的模型列表行为；没有这个文件时 undefined（用固定的示例列表）。 */
function modelsOverride() {
  const file = join(home, 'mock-models.json');
  if (!existsSync(file)) return undefined;
  const { mode, command, args = [], env = {}, codexHome, ms = 3000 } = JSON.parse(readFileSync(file, 'utf8'));
  appendFileSync(join(home, 'mock-model-reads.log'), `${new Date().toISOString()} ${mode}\n`);
  if (mode === 'empty') return { data: [] };
  if (mode === 'slow') return new Promise((resolve) => setTimeout(() => resolve(undefined), ms));
  if (mode === 'fail') throw new Error('模拟：取模型列表失败');
  if (mode === 'hang') return new Promise(() => {});
  if (mode === 'real') return realModels(command, args, env, codexHome);
  return undefined;
}

/** 起一次真实的 codex app-server，只做 initialize 和 model/list，拿到就结束它。 */
function realModels(command, args, extraEnv, codexHome) {
  const env = { ...process.env, ...extraEnv };
  if (codexHome) env.CODEX_HOME = codexHome;
  else delete env.CODEX_HOME;
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args, 'app-server', '--listen', 'stdio://'], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const done = (fn, value) => (child.kill(), fn(value));
    child.on('error', (error) => reject(error));
    onLines(child.stdout, (text) => {
      let m;
      try {
        m = JSON.parse(text);
      } catch {
        return;
      }
      if (m.id === 1) {
        child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
        child.stdin.write(`${JSON.stringify({ id: 2, method: 'model/list', params: {} })}\n`);
      } else if (m.id === 2) {
        if (m.error) done(reject, Object.assign(new Error(m.error.message), { code: m.error.code }));
        else done(resolve, m.result);
      }
    });
    child.stdin.write(`${JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'paldock-au01', version: '0' }, capabilities: { experimentalApi: false } } })}\n`);
  });
}
const notify = (method, params) => send({ method, params });
/** 指令只从这段文字里找：协调助手的唤醒提示词去掉摘要、最近的对话、任务板和历史片段（见文件开头）。 */
const directiveText = (text) => text.split(/\n\n(?:这个会话之前的摘要|最近的对话|任务板|可能相关的历史片段)/, 1)[0];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const threadFile = (id) => join(threadsDir, `${id}.json`);
const loadThread = (id) => (existsSync(threadFile(id)) ? JSON.parse(readFileSync(threadFile(id), 'utf8')) : undefined);
const saveThread = (thread) => writeFileSync(threadFile(thread.id), JSON.stringify(thread));

let nextServerRequestId = 1000;
const serverRequests = new Map();
function serverRequest(method, params) {
  const id = nextServerRequestId++;
  send({ id, method, params });
  return { id, response: new Promise((resolve) => serverRequests.set(id, resolve)) };
}

/** 当前进行中的 turn，供 turn/interrupt 使用。 */
const active = new Map();
let steerCalls = 0;

/** [mock:long-log lines=3000 rate=50]：按每秒 rate 行持续输出 lines 行像构建 / 测试日志的文字（管理端改版 AU-01 实测用），可被中断。 */
function longLog(text) {
  const m = /\[mock:long-log([^\]]*)\]/.exec(text);
  if (!m) return null;
  const num = (key, fallback) => Number(new RegExp(`${key}=(\\d+)`).exec(m[1])?.[1] ?? fallback);
  return { lines: num('lines', 3000), rate: Math.max(1, num('rate', 50)) };
}
const logLine = (i) =>
  i % 97 === 0
    ? `[${String(i).padStart(5, '0')}] FAIL packages/demo/src/module-${i}.test.ts > 长输出 > 断言\n    AssertionError: expected ${'x'.repeat(120)} to equal ${'y'.repeat(120)}\n    at file:///repo/packages/demo/src/module-${i}.test.ts:${i % 300}:17\n`
    : `[${String(i).padStart(5, '0')}] PASS packages/demo/src/module-${i}.test.ts (${(i * 7) % 900} ms)\n`;

async function runTurn(thread, turn, text) {
  const ctl = { interrupted: false, started: false, steered: [] };
  active.set(turn.id, ctl);
  const base = { threadId: thread.id, turnId: turn.id };
  if (startDelayMs > 0) await sleep(startDelayMs);
  ctl.started = true;
  notify('turn/started', { threadId: thread.id, turn: { ...turn, status: 'inProgress' } });

  if (text.includes('[mock:crash]')) {
    await sleep(50);
    process.exit(3);
  }
  const say = async (delta) => {
    notify('item/agentMessage/delta', { ...base, itemId: 'msg', delta });
    await sleep(5);
  };

  if (text.includes('[mock:unknown-request]')) {
    serverRequest('item/tool/requestUserInput', { ...base, itemId: 'q', questions: [] });
    await sleep(20);
  }
  if (text.includes('[mock:file-approval]') || text.includes('[mock:file-outside]')) {
    const itemId = `fc_${randomUUID()}`;
    const path = text.includes('[mock:file-outside]') ? join(thread.cwd, '..', `outside-${itemId}.txt`) : join(thread.cwd, 'approved.txt');
    notify('item/started', { ...base, item: { type: 'fileChange', id: itemId, changes: [{ path, kind: 'add', diff: '+ok' }], status: 'inProgress' } });
    const { response } = serverRequest('item/fileChange/requestApproval', { ...base, itemId, startedAtMs: Date.now(), reason: null });
    const { result } = await response;
    if (result?.decision === 'accept') writeFileSync(path, 'approved\n');
    await say(result?.decision === 'accept' ? '已写入 approved.txt。' : '审批被拒绝，未写入。');
  }
  if (text.includes('[mock:file-move]')) {
    const itemId = `fc_${randomUUID()}`;
    const [from, to] = [join(thread.cwd, 'a.txt'), join(thread.cwd, '..', `moved-${itemId}.txt`)];
    notify('item/started', { ...base, item: { type: 'fileChange', id: itemId, changes: [{ path: from, kind: { type: 'update', move_path: to }, diff: '' }], status: 'inProgress' } });
    const { response } = serverRequest('item/fileChange/requestApproval', { ...base, itemId, startedAtMs: Date.now(), reason: null });
    const { result } = await response;
    if (result?.decision === 'accept') renameSync(from, to);
    await say(result?.decision === 'accept' ? '已改名。' : '审批被拒绝，未改名。');
  }
  const big = /\[mock:big-line bytes=(\d+)\]/.exec(text);
  if (big) notify('item/completed', { ...base, item: { type: 'commandExecution', id: 'big', command: 'cat big.log', cwd: thread.cwd, status: 'completed', exitCode: 0, aggregatedOutput: 'x'.repeat(Number(big[1])) } });
  if (text.includes('[mock:command]')) {
    const requested = text.includes('[mock:run]') ? /运行这条命令：`([^`]+)`/.exec(text)?.[1] : undefined;
    const command = requested ?? 'pnpm install';
    const { response } = serverRequest('item/commandExecution/requestApproval', {
      ...base,
      itemId: 'cmd',
      kind: 'command',
      startedAtMs: Date.now(),
      environmentId: null,
      command,
      cwd: thread.cwd,
      reason: '需要联网安装依赖',
    });
    const { result } = await response;
    const accepted = result?.decision === 'accept';
    let exitCode = null;
    if (accepted && requested) exitCode = spawnSync(requested, { cwd: thread.cwd, shell: true, stdio: 'ignore' }).status ?? -1;
    else if (accepted) {
      writeFileSync(join(thread.cwd, 'installed.txt'), 'installed\n');
      exitCode = text.includes('[mock:command-fail]') ? 1 : 0;
    }
    // 命令条目完成：带状态和退出码（0.166+ 的 commandExecution 条目）
    const status = accepted ? (exitCode === 0 ? 'completed' : 'failed') : 'declined';
    notify('item/completed', { ...base, item: { type: 'commandExecution', id: 'cmd', command, cwd: thread.cwd, status, exitCode, aggregatedOutput: '' } });
    await say(result?.decision === 'accept' ? '已安装。' : '命令被拒绝。');
  }
  if (text.includes('[mock:permissions]')) {
    const { response } = serverRequest('item/permissions/requestApproval', {
      ...base,
      itemId: 'perm',
      environmentId: null,
      startedAtMs: Date.now(),
      cwd: thread.cwd,
      reason: '需要联网',
      permissions: { network: { enabled: true }, fileSystem: null },
    });
    const { result } = await response;
    await say(result?.permissions?.network ? '已获得联网权限。' : '没有获得额外权限。');
  }
  if (text.includes('[mock:withdraw]')) {
    const { id } = serverRequest('item/commandExecution/requestApproval', {
      ...base,
      itemId: 'cmd2',
      kind: 'command',
      startedAtMs: Date.now(),
      environmentId: null,
      command: 'echo hi',
      cwd: thread.cwd,
    });
    await sleep(100);
    serverRequests.delete(id);
    notify('serverRequest/resolved', { threadId: thread.id, requestId: id });
  }
  if (text.includes('[mock:steer-text]')) for (let i = 0; i < 25; i++) await say(`${i} `), await sleep(40);
  if (text.includes('[mock:steer-command]')) {
    const item = { type: 'commandExecution', id: 'wait', command: 'node -e ...', cwd: thread.cwd };
    notify('item/reasoning/summaryTextDelta', { ...base, itemId: 'r1', delta: '想一想', summaryIndex: 0 });
    notify('item/started', { ...base, item: { ...item, status: 'inProgress' } });
    await sleep(400);
    notify('item/commandExecution/outputDelta', { ...base, itemId: 'wait', delta: 'done\n' });
    await sleep(400);
    notify('item/completed', { ...base, item: { ...item, status: 'completed', exitCode: 0, aggregatedOutput: 'done\n' } });
    await say('输出了 done。');
  }
  // 请求没成、自己再试（真 Codex 的 error 通知带 willRetry）；别的 thread 的不算这一轮的
  if (text.includes('[mock:retry]')) {
    const error = { message: 'Reconnecting... 1/5', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } };
    notify('error', { ...base, error, willRetry: true });
    notify('error', { ...base, threadId: 'thr_other', error, willRetry: true });
    notify('error', { ...base, error: { message: 'stream error: request timed out' }, willRetry: true });
    notify('error', { ...base, error, willRetry: false });
  }
  if (text.includes('[mock:slow]')) {
    for (let i = 0; i < 200 && !ctl.interrupted; i++) {
      await say(`${i} `);
      await sleep(45);
    }
  }
  const log = longLog(text);
  for (let i = 1; log && i <= log.lines && !ctl.interrupted; i++) {
    notify('item/agentMessage/delta', { ...base, itemId: 'msg', delta: logLine(i) });
    await sleep(1000 / log.rate);
  }
  if (ctl.interrupted) return finish(thread, turn, 'interrupted');
  if (text.includes('[mock:fail]')) return finish(thread, turn, 'failed', null, { message: '模拟失败' });

  // 设备核对（device-checks.mjs --fake）：[mock:recall] 从这个 thread 之前几轮收到的话里找暗号回答
  if (text.includes('[mock:recall]')) {
    const said = (loadThread(thread.id)?.turns ?? []).map((t) => t.input ?? '').join('\n');
    const final = /暗号是 (\S+?)。/.exec(said)?.[1] ?? '不记得了';
    notify('item/completed', { ...base, item: { type: 'agentMessage', id: 'msg', text: final, phase: null }, completedAtMs: Date.now() });
    return finish(thread, turn, 'completed', final);
  }
  // [mock:devcheck-change]：改 a.txt 第一行、新建 new.txt、删掉 old.txt，用 fileChange 条目回报（删除给删掉的全文，和真实 Codex 一样待核对）
  if (text.includes('[mock:devcheck-change]')) {
    const file = (name) => join(thread.cwd, name);
    const before = readFileSync(file('a.txt'), 'utf8');
    const [first] = before.split('\n');
    writeFileSync(file('a.txt'), before.replace(first, 'changed'));
    writeFileSync(file('new.txt'), 'hello\n');
    const removed = readFileSync(file('old.txt'), 'utf8');
    rmSync(file('old.txt'));
    const changes = [
      { path: file('a.txt'), kind: { type: 'update', move_path: null }, diff: `@@ -1 +1 @@\n-${first}\n+changed\n` },
      { path: file('new.txt'), kind: { type: 'add' }, diff: 'hello\n' },
      { path: file('old.txt'), kind: { type: 'delete' }, diff: removed },
    ];
    notify('item/completed', { ...base, item: { type: 'fileChange', id: `fc_${randomUUID()}`, changes, status: 'completed' }, completedAtMs: Date.now() });
    const final = '改好了：a.txt 第一行、新建 new.txt、删了 old.txt。';
    notify('item/completed', { ...base, item: { type: 'agentMessage', id: 'msg', text: final, phase: null }, completedAtMs: Date.now() });
    return finish(thread, turn, 'completed', final);
  }
  // D 评估的假指令（d-eval.mjs --fake）：按 thread 注入的 MCP 服务器调 PalDock 工具，不写 mock-change.txt
  if (isEvalTurn(text, thread.cwd)) {
    const server = Object.values(thread.mcp ?? {})[0];
    const final = server ? await withMcpServer(server, (call) => evalTurn(text, call, thread.cwd, () => ctl.steered)) : '没有 PalDock 工具（thread 没带 mcp_servers）';
    notify('item/completed', { ...base, item: { type: 'agentMessage', id: 'msg', text: final ?? '', phase: null }, completedAtMs: Date.now() });
    return finish(thread, turn, 'completed', final ?? '');
  }
  writeFileSync(join(thread.cwd, 'mock-change.txt'), `turn ${turn.id}\n`);
  for (const part of ['正在', '处理', '。完成。']) await say(part);
  // 报告 thread 上的模型（P4-11）
  const marker = [text, ...ctl.steered].some((t) => t.includes('ZEBRA-17')) ? '\nZEBRA-17' : '';
  const finalMessage = (text.includes('[mock:model]') ? `model=${thread.model ?? 'default'}` : '模拟执行完成：已写入 mock-change.txt。') + marker;
  notify('item/completed', { ...base, item: { type: 'agentMessage', id: 'msg', text: finalMessage, phase: null }, completedAtMs: Date.now() });

  if (text.includes('[mock:crash-after-complete]')) {
    persistTurn(thread, turn, 'completed', finalMessage);
    process.exit(3);
  }
  return finish(thread, turn, 'completed', finalMessage);
}

function persistTurn(thread, turn, status, finalMessage, error = null) {
  const saved = loadThread(thread.id) ?? thread;
  const items = finalMessage ? [{ type: 'agentMessage', id: 'msg', text: finalMessage, phase: null }] : [];
  saved.turns = saved.turns.map((t) => (t.id === turn.id ? { ...t, status, items, error } : t));
  saveThread(saved);
  return saved.turns.find((t) => t.id === turn.id);
}

function finish(thread, turn, status, finalMessage = null, error = null) {
  active.delete(turn.id);
  const done = persistTurn(thread, turn, status, finalMessage, error);
  if (status !== 'interrupted') {
    // 每个 turn 固定用量；total 是整个 thread 的累计（续做时含以前的 turn），同一份累计故意报两次
    const saved = loadThread(thread.id) ?? thread;
    const n = saved.turns.length;
    const per = { totalTokens: 110, inputTokens: 100, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 };
    const total = Object.fromEntries(Object.entries(per).map(([k, v]) => [k, v * n]));
    const tokenUsage = { total, last: per, modelContextWindow: null };
    for (let i = 0; i < 2; i++) notify('thread/tokenUsage/updated', { threadId: thread.id, turnId: turn.id, tokenUsage });
    tokenCount(saved.rollout, total, per);
  }
  notify('turn/completed', { threadId: thread.id, turn: done });
}

/**
 * 和真 Codex 一样在 CODEX_HOME/sessions/年/月/日/ 下留一份 rollout 记录（只有开头一行和每轮结束时的 token_count），
 * 评估脚本按 thread ID 找它、读用量、删它（device-checks 的清会话断言、五任务的用量读数）。
 */
function startRollout(id) {
  const now = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const dir = join(home, 'sessions', String(now.getUTCFullYear()), two(now.getUTCMonth() + 1), two(now.getUTCDate()));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-${now.toISOString().slice(0, 19).replace(/:/g, '-')}-${id}.jsonl`);
  appendFileSync(file, `${JSON.stringify({ timestamp: now.toISOString(), type: 'session_meta', payload: { id } })}\n`);
  return file;
}
const tokenCount = (file, total, last) => {
  const usage = (u) => ({ input_tokens: u.inputTokens, cached_input_tokens: u.cachedInputTokens, output_tokens: u.outputTokens, reasoning_output_tokens: u.reasoningOutputTokens, total_tokens: u.totalTokens });
  if (file && existsSync(file)) appendFileSync(file, `${JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage(total), last_token_usage: usage(last) } } })}\n`);
};

const newTurn = () => ({ id: `turn_${randomUUID()}`, status: 'inProgress', items: [], error: null });

const handlers = {
  initialize: () => ({ userAgent: 'mock/0.0.0', codexHome: home, platformOs: process.platform }),
  'account/read': () => ({ account: { type: 'mock' }, requiresOpenaiAuth: false }),
  'model/list': async () => (await modelsOverride()) ?? ({ data: [{ id: 'm1', model: 'gpt-mock', displayName: 'GPT Mock', isDefault: true }, { id: 'm2', model: 'gpt-mock-mini', displayName: 'GPT Mock mini', isDefault: false, hidden: true }] }),
  'thread/start': ({ cwd, model, config }) => {
    const id = `thr_${randomUUID()}`;
    const thread = { id, cwd, turns: [], model: model ?? null, mcp: config?.mcp_servers ?? null, rollout: startRollout(id) };
    saveThread(thread);
    return { thread: { id: thread.id, turns: [] }, model: model ?? 'gpt-mock', cwd, sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'on-request' };
  },
  'thread/resume': ({ threadId, cwd, model, config }) => {
    const thread = loadThread(threadId);
    if (!thread) throw Object.assign(new Error(`thread not found: ${threadId}`), { code: -32600 });
    // 续做时宿主重新注入 MCP 服务器（令牌是这一次 Run 的）
    if (cwd || model || config) saveThread({ ...thread, ...(cwd ? { cwd } : {}), ...(model ? { model } : {}), ...(config?.mcp_servers ? { mcp: config.mcp_servers } : {}) });
    // MOCK_CODEX_HISTORY_BYTES：续用时返回的会话历史里垫这么多字节（thread/resume 把整段历史放在一行里返回）
    const padding = Number(process.env.MOCK_CODEX_HISTORY_BYTES ?? 0);
    const turns = padding ? [{ id: 'turn_padding', status: 'completed', items: [{ type: 'agentMessage', id: 'pad', text: 'x'.repeat(padding) }] }, ...thread.turns] : thread.turns;
    return { thread: { id: thread.id, turns }, model: model ?? thread.model ?? 'gpt-mock' };
  },
  'thread/archive': ({ threadId }) => {
    const thread = loadThread(threadId);
    if (!thread) throw Object.assign(new Error(`thread not found: ${threadId}`), { code: -32600 });
    saveThread({ ...thread, archived: true });
    return {};
  },
  'thread/read': ({ threadId }) => {
    const thread = loadThread(threadId);
    if (!thread) throw Object.assign(new Error(`thread not found: ${threadId}`), { code: -32600 });
    return { thread: { id: thread.id, turns: thread.turns } };
  },
  'turn/start': ({ threadId, input }) => {
    const thread = loadThread(threadId);
    if (!thread) throw Object.assign(new Error(`thread not found: ${threadId}`), { code: -32600 });
    if (thread.turns.some((t) => active.has(t.id))) throw Object.assign(new Error('a turn is already in progress'), { code: -32600 });
    const turn = newTurn();
    thread.turns.push(turn);
    saveThread(thread);
    const text = directiveText(input.map((part) => part.text ?? '').join('\n'));
    // 记下这一轮收到的话：续用会话时 [mock:recall] 从这里找暗号
    Object.assign(thread.turns.at(-1), { input: text });
    saveThread(thread);
    if (text.includes('[mock:early-approval]')) {
      // 先于 turn/start 的响应发出审批请求，验证客户端在 Run 尚未记录 turn 时也能处理
      const { response } = serverRequest('item/commandExecution/requestApproval', {
        threadId,
        turnId: turn.id,
        itemId: 'early',
        kind: 'command',
        startedAtMs: Date.now(),
        environmentId: null,
        command: 'echo early',
        cwd: thread.cwd,
      });
      void response.then(({ result }) => {
        if (result?.decision === 'accept') writeFileSync(join(thread.cwd, 'early.txt'), 'early\n');
        setImmediate(() => void runTurn(thread, turn, text.replace('[mock:early-approval]', '')));
      });
      return { turn };
    }
    setImmediate(() => void runTurn(thread, turn, text));
    return { turn };
  },
  'turn/steer': ({ threadId, input, expectedTurnId }) => {
    if (process.env.MOCK_CODEX_STEER_LOG) appendFileSync(process.env.MOCK_CODEX_STEER_LOG, `${expectedTurnId}\n`);
    steerCalls += 1;
    const forced = Number(process.env.MOCK_CODEX_STEER_ERROR ?? 0) || (steerCalls === 1 ? Number(process.env.MOCK_CODEX_STEER_ERROR_ONCE ?? 0) : 0);
    if (forced) throw Object.assign(new Error('mock steer error'), { code: forced });
    const ctl = active.get(expectedTurnId);
    // 和设备上核对的一样（第 3 组 S3）：回合建好、还没开始时插话照样收下；回合结束了、对不上这一轮报 -32600
    if (!ctl || !loadThread(threadId)?.turns.some((t) => t.id === expectedTurnId)) throw Object.assign(new Error('no active turn to steer'), { code: -32600 });
    ctl.steered.push(input.map((part) => part.text ?? '').join('\n'));
    return { turnId: expectedTurnId };
  },
  'turn/interrupt': ({ turnId }) => {
    const ctl = active.get(turnId);
    // 与真实 Codex 一致：turn/started 之前中断会报错
    if (!ctl?.started) throw Object.assign(new Error('no active turn to interrupt'), { code: -32600 });
    ctl.interrupted = true;
    return {};
  },
};

onLines(process.stdin, async (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.method === undefined && message.id !== undefined) {
    serverRequests.get(message.id)?.(message);
    serverRequests.delete(message.id);
    return;
  }
  if (message.id === undefined) return; // 通知，例如 initialized
  const handler = handlers[message.method];
  if (!handler) return send({ id: message.id, error: { code: -32601, message: `unknown method ${message.method}` } });
  try {
    send({ id: message.id, result: await handler(message.params ?? {}) });
  } catch (error) {
    send({ id: message.id, error: { code: error.code ?? -32000, message: error.message } });
  }
});
process.stdin.on('end', () => process.exit(0));
