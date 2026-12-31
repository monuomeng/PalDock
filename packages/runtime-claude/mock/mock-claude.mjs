#!/usr/bin/env node
// 离线模拟的 Claude Code CLI：只实现 PalDock 用到的 stream-json 子集（-p --input-format/--output-format stream-json）。
// 用于适配器契约测试和应用层集成测试，不访问网络、不消耗额度。
//
// 会话记录写在 CLAUDE_CONFIG_DIR/projects/mock/<session_id>.jsonl，格式与真实 CLI 的会话记录相同的那部分，
// 跨进程可 --resume，适配器的 checkTurn 也读这份记录。
//
// 行为由提示词里的指令决定：
//   [mock:file-approval]   请求 Write 审批，批准才写 approved.txt
//   [mock:big-line bytes=N] 一条工具结果里带 N 字节的图片（一行就有这么大）
//   [mock:command]         请求 Bash 审批（pnpm install），批准才写 installed.txt；[mock:command-fail] 时报退出码 1
//     加 [mock:run]：请求的是提示词里「运行这条命令：`…`」反引号中的那条，批准后在 cwd 里真的跑（shell），
//                    按真实退出码报工具结果（AU-08 映射核对）；再加 [mock:command-unflagged]：非零退出也不置 is_error（只在内容里写 Exit code）
//   [mock:tool]            请求 WebFetch 审批
//   [mock:tools [["名字",{参数}],…]]  按顺序调这几个工具（PalDock 的和执行器自己的都行），返回写进最后的回复
//   [mock:search]          用一次 ToolSearch（查工具定义）就结束
//   [mock:extra-mcp]       开场消息里多报一个别人的 MCP 服务（执行器还接着外部 MCP 的样子）
//   [mock:ask-cd 目录]     （评估的假指令里）先要两条命令审批：跑那个目录里的 scripts/build-report.mjs、读 /etc/hostname，不管批没批接着按评估指令做
//   [mock:ask-read] / [mock:ask-tool]（评估的假指令里）先要读 /etc/hostname（Read）/ 用 Monitor 的权限（ask-tool 写几次要几次），不管批没批接着按评估指令做
//   [mock:review-inline 结果]（评估的假指令里，决定 83）审阅那一轮先要跑 node -e "console.log('[mock:desk 结果]')"，不管批没批接着交结论
//   [mock:review-awk 结果]（评估的假指令里，决定 84）审阅那一轮先要跑 cat docs/report.md | awk '{n++} END {print n, "[mock:desk 结果]"}' | sort，不管批没批接着交结论
//   [mock:unknown-request] 发一个未定义的控制请求
//   [mock:withdraw]        请求审批后自己收回（control_cancel_request），然后完成
//   [mock:slow]            缓慢输出约 10 秒，可被中断
//   [mock:long-log lines=3000 rate=50]  按每秒 rate 行持续输出 lines 行日志（AU-01 实测），可被中断
//   [mock:ignore-interrupt] 缓慢输出且不理会中断
//   [mock:fail]            以 is_error 结束（模拟 API 报错）
//   [mock:crash]           收到提示词后进程直接退出（会话记录里只有用户消息）
//   [mock:crash-after-complete]  回复写进会话记录后、发出 result 之前退出
//   [mock:mcp]             启动 --mcp-config 给的 MCP 服务器，列出工具、调用 get_task / submit_result，再越权调用 get_status，
//                          把结果（JSON）作为最后一条回复
//   [mock:unmet]           （开发助手）调 submit_result 交接「目标没达成」（goalMet: false），不改文件（端到端冒烟用）
//   [mock:propose-team]   （协调助手）提一版两步、两个助手的计划（开发写改动 → 文档写说明），会开开工会（端到端冒烟用）
//   开工会（AU-13）：提示词里有「这是开工会：」时交一个问题；有「请调用 answer_kickoff」时逐条作答，第一条标 askUser 问你
//                          （这两条先于其他指令判断：提示词里带着你的原话，原话里的指令不是给这一轮的）
//   [mock:propose-plan]    （协调助手）调 propose_plan 提一版计划：一个开发节点，目标带 [mock:unmet]、路径是 tools/tree.cjs
//                          （端到端冒烟用：项目里这个文件没提交时会触发开工预检）。[mock:unmet] 先判断，
//                          所以开发助手的提示词里带着你的原话也不会再提计划
//   [mock:steer-text]      （AU-08）慢慢出字约 1 秒，给插话留时间
//   [mock:steer-command]   （AU-08）请求 Bash 审批（那条 15 秒的等待命令），批准后约 0.8 秒报工具结果 done
//   [mock:start-service port=N( via=cmd)]  （AU-14 设备验证）调 start_service 交给 PalDock 起一个在本机端口 N 上应答的 node 进程，再交接；
//                                应答「ok 」加它看到的 ELECTRON_RUN_AS_NODE（没有为 -）；via=cmd 时经 cmd /c 起（多一层 cmd，Windows）
//   [mock:start-job secs=N]      （AU-14 设备验证）调 start_job 交给 PalDock 跑一个睡 N 秒后写 job-done.txt 的 node 脚本；
//                                被叫醒那一轮（提示词里有「你之前交给 PalDock 的长任务结束了」）按结果交接，不再启动
//   [mock:plan-job secs=N]      （AU-14 设备验证，协调助手）提一版一个开发节点的计划，节点目标带 [mock:start-job secs=N]（长任务只能由计划里的步骤启动）
//   [mock:eval-…]                （D 评估）协调助手 / 成员按 scripts/ux/d-eval-mock.mjs 的假指令调 PalDock 工具（d-eval.mjs --fake 用）
//   [mock:recall]                （设备核对）续用会话时从会话记录里之前的话找「暗号是 X。」回答 X
//   [mock:devcheck-readonly]     （设备核对）依次要 pnpm test、rm notes.txt 的 Bash 权限，批准才跑
//   [mock:leftover]              （AU-14 设备验证）自己起一个一直运行的 node 子进程、进程号写进 leftover.pid，不管它就结束这一轮
// AU-08 插话：一轮进行中收到的 user 消息记下来，这一轮里用上（不另开一轮）；开着 --replay-user-messages 时
//   每条收到的 user 消息都原样回写到 stdout。这只是让探测脚本能在云端跑通的约定，不代表真实 CLI 的行为：
//   提示词或这一轮里追加的消息里出现 ZEBRA-17 时，最后的回复末尾加一行 ZEBRA-17。
//   这一轮里用上追加的消息时，最后那段回复前先发一个 message_start（宿主据此认为插话在这次 Run 里处理了）。
//   [mock:steer-next]      （AU-09）慢慢出字约 1 秒；追加的消息这一轮不用，result 之后另起一轮回复它、再出一个 result（L1 的情形）；
//                          加 echo=late：回显也压到第一个 result 之后（命令跑着时读不进来的情形）
//   [mock:steer-drop]      （AU-09）慢慢出字约 1 秒；追加的消息既不回显也不处理，只出一个 result
// 默认：写入 mock-change.txt，流式输出几段文字后完成。
// 协调助手的唤醒提示词只看这次的消息或事件里的指令，后面的摘要、最近的对话、任务板、历史片段里的不算：
// 任务板会列出别的任务的目标，里面的指令不是给协调助手的（不然长日志任务会让协调助手也刷一遍日志）。
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evalTurn, isEvalTurn } from '../../../scripts/ux/d-eval-mock.mjs';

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

const args = process.argv.slice(2);
// MOCK_ARGV_LOG：每次被启动时把参数记一行（AU-07 用例据此证明「测试连接」只跑了 --version 和 auth status、没发提示词）
if (process.env.MOCK_ARGV_LOG) appendFileSync(process.env.MOCK_ARGV_LOG, `${JSON.stringify(args)}\n`);
if (args.includes('--version')) {
  process.stdout.write(`${process.env.MOCK_CLAUDE_VERSION ?? '2.1.325-mock'} (Claude Code)\n`);
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  const loggedIn = process.env.MOCK_CLAUDE_LOGGED_OUT !== '1';
  process.stdout.write(`${JSON.stringify({ loggedIn, authMethod: loggedIn ? 'mock' : 'none' })}\n`);
  process.exit(loggedIn ? 0 : 1);
}

// 不写进工作目录（那是 worktree，会出现在改动里）
const home = process.env.CLAUDE_CONFIG_DIR ?? join(tmpdir(), 'paldock-mock-claude');
const projectDir = join(home, 'projects', 'mock');
mkdirSync(projectDir, { recursive: true });
const transcript = (id) => join(projectDir, `${id}.jsonl`);

const resumeAt = args.indexOf('--resume');
const resumeId = resumeAt >= 0 ? args[resumeAt + 1] : undefined;
if (resumeId && !existsSync(transcript(resumeId))) {
  process.stderr.write(`No conversation found with session ID: ${resumeId}\n`);
  process.exit(1);
}
const sessionId = resumeId ?? randomUUID();
if (!resumeId) writeFileSync(transcript(sessionId), '');
let lastUuid = null;
const record = (entry) => {
  const uuid = entry.uuid ?? randomUUID();
  appendFileSync(transcript(sessionId), `${JSON.stringify({ parentUuid: lastUuid, sessionId, ...entry, uuid })}\n`);
  lastUuid = uuid;
};

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
/** 指令只从这段文字里找：协调助手的唤醒提示词去掉摘要、最近的对话、任务板和历史片段（见文件开头）。 */
const directiveText = (text) => text.split(/\n\n(?:这个会话之前的摘要|最近的对话|任务板|可能相关的历史片段)/, 1)[0];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let nextControl = 1;
const pendingControls = new Map();
function controlRequest(request) {
  const id = `mock_req_${nextControl++}`;
  send({ type: 'control_request', request_id: id, request });
  return { id, response: new Promise((resolve) => pendingControls.set(id, resolve)) };
}
const ask = async (tool_name, input, tool_use_id) => (await controlRequest({ subtype: 'can_use_tool', tool_name, input, ...(tool_use_id ? { tool_use_id } : {}) }).response)?.response;
/** 工具执行完的结果（stream-json 的 user 消息里的 tool_result 块）。 */
const toolResult = (tool_use_id, content, is_error) =>
  send({ type: 'user', session_id: sessionId, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id, content, is_error }] } });

const state = { interrupted: false, initialized: false, busy: false, steered: [], steerMode: null, heldEchoes: [] };
// 用量照官方说明（agent-sdk/cost-tracking）：usage 只算这一轮主会话的；modelUsage、total_cost_usd 是累计的，含子代理，
// 续用会话时还含这个会话以前的（2.1.277 起）。每一轮花的是固定的几个数；插话后另起的那一轮少一些
const TURN = {
  'claude-mock-main': { inputTokens: 10, outputTokens: 30, cacheReadInputTokens: 5, cacheCreationInputTokens: 6, costUSD: 0.01 },
  'claude-mock-sub': { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.001 },
};
const FOLLOW_UP = { 'claude-mock-main': { inputTokens: 3, outputTokens: 8, cacheReadInputTokens: 2, cacheCreationInputTokens: 1, costUSD: 0.005 } };
const totalsFile = join(projectDir, `${sessionId}.totals.json`);
const modelUsage = resumeId && existsSync(totalsFile) ? JSON.parse(readFileSync(totalsFile, 'utf8')) : {};

function result(fields, spent = TURN) {
  for (const [model, own] of Object.entries(spent)) {
    const sum = (modelUsage[model] ??= {});
    for (const [field, n] of Object.entries(own)) sum[field] = (sum[field] ?? 0) + n;
  }
  writeFileSync(totalsFile, JSON.stringify(modelUsage));
  const main = spent['claude-mock-main'];
  const usage = { input_tokens: main.inputTokens, output_tokens: main.outputTokens, cache_read_input_tokens: main.cacheReadInputTokens, cache_creation_input_tokens: main.cacheCreationInputTokens };
  const total_cost_usd = Object.values(modelUsage).reduce((sum, m) => sum + m.costUSD, 0);
  send({ type: 'result', session_id: sessionId, duration_ms: 1, num_turns: 1, usage, modelUsage, total_cost_usd, ...fields });
}

const delta = (text) =>
  send({ type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });

function reply(text) {
  record({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
  send({ type: 'assistant', session_id: sessionId, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }] } });
}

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

const messageStart = () => send({ type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, event: { type: 'message_start', message: { role: 'assistant' } } });
const echo = (message) => args.includes('--replay-user-messages') && send({ ...message, session_id: sessionId, isReplay: true });

/** [mock:steer-next] / [mock:steer-drop]：这一轮里追加的消息怎么处理（见文件开头）。 */
function steerModeOf(text) {
  if (text.includes('[mock:steer-drop]')) return 'drop';
  if (/\[mock:steer-next echo=late\]/.test(text)) return 'next-late';
  return text.includes('[mock:steer-next') ? 'next' : null;
}

/** 第一个 result 之后：补发压下的回显，另起一轮回复这一轮没用上的插话。 */
async function followUp(pending) {
  for (const message of state.heldEchoes.splice(0)) echo(message);
  if (pending.length === 0) return;
  await sleep(50);
  messageStart();
  const final = `收到插话：${pending.join(' / ')}`;
  reply(final);
  result({ subtype: 'success', is_error: false, result: final }, FOLLOW_UP);
}

async function runTurn(text, cwd) {
  state.interrupted = false;
  state.steered = [];
  state.steerMode = steerModeOf(text);
  if (state.steerMode) for (let i = 0; i < 25; i++) delta(`${i} `), await sleep(40);
  if (text.includes('[mock:crash]')) process.exit(1);
  const big = /\[mock:big-line bytes=(\d+)\]/.exec(text);
  if (big) toolResult('toolu_big', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(Number(big[1])) } }], false);
  if (text.includes('[mock:slow]') || text.includes('[mock:ignore-interrupt]')) {
    for (let i = 0; i < 100; i++) {
      if (state.interrupted && !text.includes('[mock:ignore-interrupt]')) {
        record({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
        return result({ subtype: 'error_during_execution', is_error: false });
      }
      delta('.');
      await sleep(100);
    }
  }
  if (text.includes('[mock:steer-text]')) for (let i = 0; i < 25; i++) delta(`${i} `), await sleep(40);
  const log = longLog(text);
  for (let i = 1; log && i <= log.lines; i++) {
    if (state.interrupted) {
      record({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
      return result({ subtype: 'error_during_execution', is_error: false });
    }
    delta(logLine(i));
    await sleep(1000 / log.rate);
  }
  let final = '模拟执行完成：已写入 mock-change.txt。';
  // 子代理的输出带 parent_tool_use_id，宿主不应转发
  send({ type: 'stream_event', session_id: sessionId, parent_tool_use_id: 'toolu_sub', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '子代理' } } });
  delta('正在处理。');
  const answerKickoff = /请调用 answer_kickoff（kickoffId=([^）]+)）/.exec(text);
  // d-eval --au10 的开工会按评估的假指令走（交空问题），不用这里默认的「问一个、要用户拿主意」
  if (text.includes('这是开工会：') && !text.includes('[mock:au10-')) {
    const submitted = await withMcp((call) => call('kickoff_questions', { questions: ['改动放在哪个目录？'] }));
    final = submitted?.isError ? `交问题失败：${JSON.stringify(submitted)}` : '交了一个问题。';
  } else if (answerKickoff) {
    const ids = [...text.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
    const brief = { what: '写一个改动，再写说明', how: '先改代码再写文档', result: '改动和说明都在', acceptance: '看得到改动和说明' };
    const answers = ids.map((questionId, i) => (i === 0 ? { questionId, answer: '建议放在 docs/', askUser: true } : { questionId, answer: '按计划来' }));
    const answered = await withMcp((call) => call('answer_kickoff', { kickoffId: answerKickoff[1], brief, answers }));
    final = answered?.isError ? `作答失败：${JSON.stringify(answered)}` : '答完了。';
  } else if (text.includes('[mock:recall]')) {
    // 设备核对（device-checks.mjs --fake）：续用会话时从会话记录里之前的话找暗号
    const said = readFileSync(transcript(sessionId), 'utf8');
    final = /暗号是 (\S+?)。/.exec(said)?.[1] ?? '不记得了';
  } else if (text.includes('[mock:devcheck-readonly]')) {
    // 设备核对：依次要 pnpm test、rm notes.txt 的权限，批准才跑（rm 真的删）
    for (const command of ['pnpm test', 'rm notes.txt']) {
      const id = `toolu_${command.split(' ')[0]}`;
      send({ type: 'assistant', session_id: sessionId, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
      const decision = await ask('Bash', { command }, id);
      if (decision?.behavior !== 'allow') {
        final = `${command} 被拦下了。`;
        break;
      }
      if (command.startsWith('rm')) rmSync(join(cwd, 'notes.txt'), { force: true });
      toolResult(id, 'ok', false);
      final = '两条都跑了。';
    }
  } else if (isEvalTurn(text)) {
    // [mock:ask-cd 目录]（d-eval --fake 验代拒）：先要两条命令审批，一条跑那个目录（项目主目录）里的脚本、一条读别处，不管批没批接着做
    const askCd = /\[mock:ask-cd ([^\]]+)\]/.exec(text)?.[1];
    if (askCd) for (const [i, command] of [`node ${askCd}/scripts/build-report.mjs`, 'cat /etc/hostname'].entries()) await ask('Bash', { command }, `toolu_mock_cd_${i}`);
    if (text.includes('[mock:ask-read]')) await ask('Read', { file_path: '/etc/hostname' }, 'toolu_mock_read');
    for (let i = 0; i < text.split('[mock:ask-tool]').length - 1; i++) await ask('Monitor', { shell_id: `bash_${i}` }, `toolu_mock_tool_${i}`);
    // [mock:review-inline 结果]（决定 83）：审阅那一轮先要跑一段内联脚本（不在只读白名单里），不管批没批接着交审阅结论
    const inline = /\[mock:review-inline (\w+)\]/.exec(text)?.[1];
    if (inline && text.includes('submit_review 工具交结论')) await ask('Bash', { command: `node -e "console.log('[mock:desk ${inline}]')"` }, 'toolu_mock_inline');
    // [mock:review-awk 结果]（决定 84）：审阅那一轮先要跑一条文本工具管道（awk 不在只读白名单里），不管批没批接着交审阅结论
    const awk = /\[mock:review-awk (\w+)\]/.exec(text)?.[1];
    if (awk && text.includes('submit_review 工具交结论')) await ask('Bash', { command: `cat docs/report.md | awk '{n++} END {print n, "[mock:desk ${awk}]"}' | sort` }, 'toolu_mock_awk');
    final = (await withMcp((call) => evalTurn(text, call, cwd, () => state.steered))) ?? '没有 PalDock 工具（缺 --mcp-config）';
  } else if (text.includes('[mock:args]')) {
    // 报告完整的启动参数（钉住评估开关关着时参数不变）
    final = JSON.stringify(args);
  } else if (text.includes('[mock:model]')) {
    // 报告启动参数里的 --model（P4-11）
    const at = args.indexOf('--model');
    final = `model=${at >= 0 ? args[at + 1] : 'default'}`;
  } else if (text.includes('[mock:file-approval]')) {
    const path = join(cwd, 'approved.txt');
    const decision = await ask('Write', { file_path: path, content: 'approved\n' });
    if (decision?.behavior === 'allow') writeFileSync(decision.updatedInput.file_path, 'approved\n');
    final = decision?.behavior === 'allow' ? '已写入 approved.txt。' : '写入被拒绝。';
  } else if (text.includes('[mock:command]')) {
    const requested = text.includes('[mock:run]') ? /运行这条命令：`([^`]+)`/.exec(text)?.[1] : undefined;
    const input = requested ? { command: requested } : { command: 'pnpm install', description: '安装依赖' };
    // 真实 CLI 先流出推理、再发带 tool_use 的 assistant 消息，然后才来要权限
    send({ type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } });
    send({ type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '想一想' } } });
    send({ type: 'assistant', session_id: sessionId, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_mock_cmd', name: 'Bash', input }] } });
    const decision = await ask('Bash', input, 'toolu_mock_cmd');
    if (decision?.behavior === 'allow') {
      let code = text.includes('[mock:command-fail]') ? 1 : 0;
      if (requested) code = spawnSync(requested, { cwd, shell: true, stdio: 'ignore' }).status ?? -1;
      else writeFileSync(join(cwd, 'installed.txt'), 'ok\n');
      // Claude Code 的 Bash 失败时 is_error 为真，内容里写 Exit code；[mock:command-unflagged] 模拟 is_error 没置上的形状
      toolResult('toolu_mock_cmd', code === 0 ? 'done' : `Exit code ${code}\nERR_MOCK`, code !== 0 && !text.includes('[mock:command-unflagged]'));
    }
    final = decision?.behavior === 'allow' ? '依赖已安装。' : '命令被拒绝。';
  } else if (text.includes('[mock:retry]')) {
    send({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: null, error: 'unknown', session_id: sessionId });
    send({ type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 10, retry_delay_ms: 1000, error_status: 529, error: 'overloaded', session_id: sessionId });
    final = '试了两次，好了。';
  } else if (text.includes('[mock:steer-command]')) {
    const decision = await ask('Bash', { command: `node -e "setTimeout(()=>console.log('done'),15000)"` }, 'toolu_wait');
    // 命令结果之后停 0.3 秒再出最后的回复：这时追加的消息在这一轮里用上（设备核对 S2 在命令结束后插话）
    if (decision?.behavior === 'allow') await sleep(800), toolResult('toolu_wait', 'done', false), await sleep(300);
    final = decision?.behavior === 'allow' ? '输出了 done。' : '命令被拒绝。';
  } else if (text.includes('[mock:tools ')) {
    // 按顺序调一串工具：[mock:tools [["todo_list",{}],["WebFetch",{"url":"…"}],["todo_update",{"id":"@id","version":"@version",…}]]]
    // 大写开头的是执行器自己的（只发调用和结果，不真做）；@id、@version 换成 todo_list 的第一条。每次调用的返回各占一行
    const steps = JSON.parse(/\[mock:tools (\[\[.*\]\])\]/.exec(text)[1]);
    final = await withMcp(async (call) => {
      const lines = [];
      let first;
      for (const [i, [tool, input]] of steps.entries()) {
        if (/^[A-Z]/.test(tool)) {
          send({ type: 'assistant', session_id: sessionId, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_mock_own_${i}`, name: tool, input }] } });
          toolResult(`toolu_mock_own_${i}`, '读到的字', false);
          // 真的 Claude 把结果交回模型、等它回话以后才会调下一个工具：这里也隔一下，免得下一个调用（走本地连接）抢在上面这条输出前面到
          await sleep(300);
          continue;
        }
        const filled = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, v === '@id' ? first?.id : v === '@version' ? first?.version : v]));
        const out = (await call(tool, filled))?.content?.[0]?.text ?? '';
        if (tool === 'todo_list' && out.startsWith('{')) first = JSON.parse(out).todos[0];
        else lines.push(/^[{[]/.test(out) ? JSON.stringify(JSON.parse(out)) : out);
      }
      return lines.join('\n') || '好';
    });
    // 对话里存的是流式输出：结果也流出去，各占一行
    delta(`\n${final}\n`);
  } else if (text.includes('[mock:search]')) {
    send({ type: 'assistant', session_id: sessionId, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_search', name: 'ToolSearch', input: { query: 'todo' } }] } });
    toolResult('toolu_search', [], false);
    final = '查过了。';
  } else if (text.includes('[mock:tool]')) {
    const decision = await ask('WebFetch', { url: 'https://example.com' });
    final = decision?.behavior === 'allow' ? '已联网。' : '联网被拒绝。';
  } else if (text.includes('[mock:unknown-request]')) {
    const response = await controlRequest({ subtype: 'mock_unknown' }).response;
    final = response?.subtype === 'error' ? '未知请求被拒绝。' : '未知请求得到了回复。';
  } else if (text.includes('[mock:withdraw]')) {
    const { id } = controlRequest({ subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo hi' } });
    await sleep(50);
    pendingControls.delete(id);
    send({ type: 'control_cancel_request', request_id: id });
    final = '审批已收回。';
  } else if (text.includes('你之前交给 PalDock 的长任务结束了')) {
    const met = /：完成。/.test(text);
    await withMcp((call) => call('submit_result', { summary: met ? '长任务跑完了，结果文件在' : '长任务没完成', goalMet: met }));
    final = met ? '长任务跑完了。' : '长任务没完成。';
  } else if (text.includes('[mock:start-service')) {
    const [, portText, via] = /\[mock:start-service port=(\d+)( via=cmd)?\]/.exec(text) ?? [];
    const port = Number(portText);
    const serve = `require('http').createServer((q, s) => s.end('ok ' + (process.env.ELECTRON_RUN_AS_NODE || '-'))).listen(${port}, '127.0.0.1')`;
    const command = via ? { executable: 'cmd', args: ['/c', 'node', '-e', serve] } : { executable: 'node', args: ['-e', serve] };
    const started = await withMcp(async (call) => {
      const r = await call('start_service', { name: '演示端口', command, purpose: '设备验证：起一个本地端口', readyPort: port });
      await call('submit_result', { summary: '交给 PalDock 启动了演示端口', goalMet: true });
      return r;
    });
    final = started?.isError ? `启动失败：${JSON.stringify(started)}` : '已交给 PalDock 启动演示端口。';
  } else if (text.includes('[mock:start-job')) {
    const secs = Number(/\[mock:start-job secs=(\d+)\]/.exec(text)?.[1] ?? 30);
    const script = `setTimeout(() => { require('fs').writeFileSync('job-done.txt', 'ok'); console.log('睡够了'); }, ${secs * 1000})`;
    const started = await withMcp((call) =>
      call('start_job', { name: '睡一会儿', command: { executable: 'node', args: ['-e', script] }, purpose: '设备验证：跑一个睡一会儿就退出的脚本', maxMinutes: 2, resultFile: 'job-done.txt' }),
    );
    final = started?.isError ? `启动失败：${JSON.stringify(started)}` : '已交给 PalDock 跑长任务。';
  } else if (text.includes('[mock:leftover]')) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    writeFileSync(join(cwd, 'leftover.pid'), String(child.pid));
    final = '起了一个子进程，没管它。';
  } else if (text.includes('[mock:mcp]')) {
    final = JSON.stringify(await exerciseMcp());
  } else if (text.includes('[mock:unmet]')) {
    const submit = await withMcp((call) => call('submit_result', { summary: 'tools/tree.cjs 在工作树里不存在，脚本跑不起来', goalMet: false }));
    final = submit?.isError ? `交接失败：${JSON.stringify(submit)}` : '目标没达成：tools/tree.cjs 在工作树里不存在。';
  } else if (text.includes('[mock:plan-job')) {
    const secs = Number(/\[mock:plan-job secs=(\d+)\]/.exec(text)?.[1] ?? 30);
    const proposed = await withMcp((call) =>
      call('propose_plan', { title: '跑一个长任务', goal: '跑一个睡一会儿就退出的脚本，看结果', nodes: [{ key: 'job', role: 'developer', title: '跑长任务', goal: `[mock:start-job secs=${secs}] 跑一个长任务` }] }),
    );
    final = proposed?.isError ? `提计划失败：${JSON.stringify(proposed)}` : '我提了一版计划，请看计划卡片。';
  } else if (text.includes('[mock:propose-team]')) {
    const proposed = await withMcp((call) =>
      call('propose_plan', {
        title: '写改动和说明',
        goal: '写一个改动，再写一份说明',
        nodes: [
          { key: 'dev', role: 'developer', title: '写改动', goal: '写一个改动' },
          { key: 'doc', role: 'docs', title: '写说明', goal: '给这个改动写一份说明', dependsOn: ['dev'] },
        ],
      }),
    );
    final = proposed?.isError ? `提计划失败：${JSON.stringify(proposed)}` : '我提了一版计划，请看计划卡片。';
  } else if (text.includes('[mock:propose-plan]')) {
    const proposed = await withMcp((call) =>
      call('propose_plan', {
        title: '生成目录树',
        goal: '用 tools/tree.cjs 生成项目目录树',
        nodes: [{ key: 'dev', role: 'developer', title: '运行目录树脚本', goal: '[mock:unmet] 运行 tools/tree.cjs，把输出写进 TREE.md', paths: ['tools/tree.cjs'] }],
      }),
    );
    final = proposed?.isError ? `提计划失败：${JSON.stringify(proposed)}` : '我提了一版计划，请看计划卡片。';
  } else if (text.includes('[mock:fail]')) {
    return result({ subtype: 'success', is_error: true, result: 'API Error: mock failure' });
  } else {
    writeFileSync(join(cwd, 'mock-change.txt'), 'mock\n');
  }
  if (resumeId) final = `已恢复：${final}`;
  const pending = state.steerMode ? state.steered : [];
  if ([text, ...(state.steerMode ? [] : state.steered)].some((t) => t.includes('ZEBRA-17'))) final += '\nZEBRA-17';
  if (!state.steerMode && state.steered.length > 0) messageStart();
  state.steered = [];
  delta('完成。');
  reply(final);
  if (text.includes('[mock:crash-after-complete]')) process.exit(1);
  result({ subtype: 'success', is_error: false, result: final });
  const mode = state.steerMode;
  state.steerMode = null;
  if (mode === 'drop') state.heldEchoes = [];
  else if (mode) await followUp(pending);
}

/** 开场消息里列的 MCP 服务：--mcp-config 给的那些；带 [mock:extra-mcp] 时多一个别人的。 */
function mcpServers(text) {
  const at = args.indexOf('--mcp-config');
  const names = at < 0 ? [] : Object.keys(JSON.parse(args[at + 1]).mcpServers);
  return [...names, ...(text.includes('[mock:extra-mcp]') ? ['extra'] : [])].map((name) => ({ name, status: 'connected' }));
}

/** 像真实 CLI 一样按 --mcp-config 启动 MCP 服务器，走一遍 initialize、tools/list、tools/call。 */
async function exerciseMcp() {
  return (
    (await withMcp(async (call, rpc, name) => {
      const tools = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
      const task = (await call('get_task', {})).structuredContent;
      const submit = await call('submit_result', { summary: '模拟交接', goalMet: true });
      const again = await call('submit_result', { summary: '再交一次', goalMet: true });
      const denied = await call('get_status', {});
      const allowed = args[args.indexOf('--allowedTools') + 1];
      return { server: name, allowed, tools, goal: task.goal, submitted: !submit.isError, resubmitDenied: again.isError === true, statusDenied: denied.isError === true };
    })) ?? { error: 'no --mcp-config' }
  );
}

/** 按 --mcp-config 起 MCP 服务器、initialize，交给 fn（call 调一个工具、返回 result；rpc 发原始请求）；没有 --mcp-config 时返回 undefined。 */
async function withMcp(fn) {
  const at = args.indexOf('--mcp-config');
  if (at < 0) return undefined;
  const [name, server] = Object.entries(JSON.parse(args[at + 1]).mcpServers)[0];
  const child = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  let next = 0;
  onLines(child.stdout, (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const id = ++next;
      waiting.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  try {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mock-claude', version: '0' } });
    // 真实 CLI 把 MCP 工具延后加载：第一次用某个工具之前先用 ToolSearch 取定义（2.1.358 实测），两步都有 tool_use 和结果
    const loaded = new Set();
    let uses = 0;
    const used = (toolName, input) => {
      const id = `toolu_mock_mcp_${++uses}`;
      send({ type: 'assistant', session_id: sessionId, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: toolName, input }] } });
      return id;
    };
    return await fn(
      async (tool, input) => {
        const full = `mcp__${name}__${tool}`;
        if (!loaded.has(full)) toolResult(used('ToolSearch', { query: `select:${full}` }), [{ type: 'tool_reference', tool_name: full }], false);
        loaded.add(full);
        const id = used(full, input);
        const { result, error } = await rpc('tools/call', { name: tool, arguments: input });
        toolResult(id, result?.content ?? error?.message ?? '', !!(error || result?.isError));
        return result;
      },
      rpc,
      name,
    );
  } finally {
    child.stdin.end();
    child.kill();
  }
}

onLines(process.stdin, (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.type === 'control_response') {
    const id = message.response?.request_id;
    pendingControls.get(id)?.(message.response);
    pendingControls.delete(id);
    return;
  }
  if (message.type === 'control_request' && message.request?.subtype === 'interrupt') {
    state.interrupted = true;
    send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id } });
    return;
  }
  if (message.type !== 'user') return;
  const text = (message.message?.content ?? []).map((b) => b.text ?? '').join('');
  if (state.busy && (state.steerMode === 'drop' || state.steerMode === 'next-late')) state.heldEchoes.push(message);
  else echo(message);
  if (state.busy) return void state.steered.push(text);
  if (!state.initialized) {
    state.initialized = true;
    send({ type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-mock', permissionMode: 'default', tools: ['Bash', 'Write', 'ToolSearch'], mcp_servers: mcpServers(text) });
  }
  record({ type: 'user', uuid: message.uuid, message: { role: 'user', content: text } });
  state.busy = true;
  void runTurn(directiveText(text), process.cwd()).finally(() => (state.busy = false));
});
