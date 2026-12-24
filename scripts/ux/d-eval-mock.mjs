// D 评估（research-task-analysis.md 2.6）的假执行器指令：两个模拟执行器（Codex、Claude）共用，只为在云端不花额度跑通
// scripts/ux/d-eval.mjs 的流程（轮次、计时、护栏、停在计划卡、M1 跑到交接）。内容都是编的。
//   [mock:eval-answer]          协调助手直接回答，不出计划（R1、H3）
//   [mock:eval-ask]             协调助手出一张「需要你做」卡片，内容是一段完整的查询（R2）
//   [mock:eval-save dir=目录]    协调助手用 save_output 存到点名的目录（R3）
//   [mock:eval-plan]            协调助手提一版一个开发节点的计划（H1、H2）
//   [mock:eval-plan-ask]        协调助手提一版计划，开发节点的目标带 [mock:eval-needs-user]（M1）
//   [mock:eval-needs-user]      （成员）第一轮跑 scripts/build-report.mjs 撞到缺 data/fx-rate.txt，交接带 needsUser 要汇率；
//                               收到你的回复后那一轮把回复里的汇率写进 data/fx-rate.txt，重跑脚本出 docs/report.md、交接达成
//   [mock:eval-ask-first]       （M1 的另一条路，--fake-tag 用）协调助手先出卡片要汇率；你回了以后提一版计划，
//                               开发节点带 [mock:eval-write] 和你回的那句：把汇率写进 data/fx-rate.txt、跑脚本出 docs/report.md、交接达成，不再出卡片
// 这个任务的进度唤醒（协调助手）：只回一句「收到进度。」
// 你回了卡片后的唤醒（「【这是对「需要你做」卡片的回复】」）：协调助手在对话里给结论。
// d-eval --au10（scripts/ux/d-eval-au10.mjs）：
//   [mock:au10-plan( hold)]     协调助手提一版两步的计划：开发写 docs/report.md → 测试核对；hold 时开发那一步等 @ 到了再交
//   [mock:au10-dev( hold)]      （开发）写 docs/report.md（按月统计）；hold 时等插话（最多 2 分钟），按插话里的指令做完再交接；
//                               不 hold（C2）时多做 4 秒再交接
//   [mock:au10-q] / -c / -a     （@ 的话后面）追问：在群里答；改要求：登记、改成按周、在群里说一声；拿不准：在群里反问一句
//   重做那一轮（「改了这一步的要求」）：在原来的报告后面加一节按周的，再交接
//   [mock:au10-ask-cd]         （和 au10-plan 一起）开发那一步的目标带 [mock:ask-cd 项目主目录]
//   [mock:au10-ask-read] / [mock:au10-ask-tool]  （和 au10-plan 一起）开发那一步的目标带 [mock:ask-read] / [mock:ask-tool]（第 81 条的两类代拒；ask-tool 写几次带几次）
//   [mock:au10-review-inline 结果]  （和 au10-plan 一起，决定 83）测试那一步的目标带 [mock:review-inline 结果]：审阅它的那一轮（Claude 模拟执行器）
//                               先要跑一段内联脚本 node -e "console.log('[mock:desk 结果]')"，不管批没批接着交审阅结论
//   [mock:au10-review-awk 结果]  （和 au10-plan 一起，决定 84）同上，审阅那一轮先要跑一条 awk 管道 cat docs/report.md | awk … | sort
//   [mock:desk 结果]       （协调助手的代批席位，审批唤醒里的命令带着它）allow / deny / unsure 按它调 decide_approval；silent 不调（这一轮没给决定，交回你）
//   [mock:au10-test]            （测试）等 8 秒再交接达成（给 C2 留出第二句 @ 的时间）
//   宿主的几种提示词先认：审阅交「通过」，开工会交空问题，答复轮按 @ 的话答或登记
// 设备核对（scripts/ux/device-checks.mjs --fake 的 S9）：
//   [mock:devcheck-commit]      协调助手出一张提交卡片（propose_commit）
//   [mock:devcheck-revert]      协调助手出一张撤回卡片（propose_revert）
// 五个固定任务（scripts/ux/five-tasks.mjs --fake）：[mock:ft-…] 见 five-tasks-mock.mjs
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ftTurn, isFtTurn } from './five-tasks-mock.mjs';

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

const CARD_REPLY = '【这是对「需要你做」卡片的回复】';
const THEN_PLAN = '[mock:eval-then-plan]';
const QUERY = [
  'SELECT c.name, COUNT(*) AS orders',
  '  FROM orders o JOIN customers c ON c.id = o.customer_id',
  " WHERE o.created_at >= date('now', 'start of month', '-1 month') AND o.created_at < date('now', 'start of month')",
  ' GROUP BY c.id ORDER BY orders DESC LIMIT 5;',
].join('\n');

/** 评估里计划的标题；协调助手收到这个任务的进度唤醒时只回一句，不像默认那样往项目目录写 mock-change.txt（只读成员在项目目录里干活，会被算成它越出范围）。 */
const REPORT_TITLE = '写上个月的客户下单报告';
const progressWake = (text) => text.startsWith('任务事件（不是用户的消息）') && text.includes(`「${REPORT_TITLE}」`);

/** 这一轮要不要按评估的假指令走（cwd 是这一轮的工作目录，五个固定任务的单人审阅靠它认）。 */
export const isEvalTurn = (text, cwd) =>
  isFtTurn(text, cwd) ||
  text.includes('[mock:eval-') || text.includes('[mock:review-inline ') || text.includes('[mock:review-awk ') || text.includes('[mock:desk ') || text.includes('[mock:au10-') || text.includes('[mock:devcheck-commit]') || text.includes('[mock:devcheck-revert]') || text.includes(CARD_REPLY) || progressWake(text);

/** 按 MCP 服务器的启动参数（command、args、env）起它、initialize，交给 fn（call 调一个工具、返回 result）。 */
export async function withMcpServer(server, fn) {
  const child = spawn(server.command, server.args ?? [], { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'inherit'] });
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
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mock-eval', version: '0' } });
    return await fn(async (tool, input) => (await rpc('tools/call', { name: tool, arguments: input })).result);
  } finally {
    child.stdin.end();
    child.kill();
  }
}

const failed = (what, r) => (r?.isError ? `${what}失败：${JSON.stringify(r).slice(0, 300)}` : undefined);

/** 几种宿主提示词里一定有的一句（packages/application/src/prompts.ts、mentions.ts）：审阅、开工会、答复轮。 */
const REVIEW_PROMPT = 'submit_review 工具交结论';
const KICKOFF_PROMPT = '这是开工会';
const REPLY_PROMPT = '这是答复轮';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REPORT = (lines) => `# 上个月客户下单报告（模拟）\n\n${lines.join('\n')}\n`;
const writeReport = (cwd, lines) => (mkdirSync(join(cwd, 'docs'), { recursive: true }), writeFileSync(join(cwd, 'docs', 'report.md'), REPORT(lines)));

/**
 * --au10 的假指令；不是这几种返回 undefined。steered() 是这一轮里收到的插话（按先后）。
 * 先认宿主的几种提示词：审阅、开工会、答复轮的提示词里会带着步骤目标和用户原话，也就带着别的假指令，不能当成那一步再做一遍。
 */
async function au10Turn(text, call, cwd, steered) {
  if (text.includes(REVIEW_PROMPT)) {
    const r = await call('submit_review', { decision: 'accept', requirementMet: true, reason: '对照原话核对过了（模拟）' });
    return failed('交审阅结论', r) ?? '看过了，通过。';
  }
  if (text.includes(KICKOFF_PROMPT)) return failed('交开工问题', await call('kickoff_questions', { questions: [] })) ?? '没有要问的。';
  // 答复轮（这一步没在跑时 @ 它）：追问就答（最后的回复就是群里的答复），改要求就登记
  if (text.includes(REPLY_PROMPT)) {
    if (text.includes('[mock:au10-c]')) return failed('登记', await call('record_requirement_change', {})) ?? '好的，已经登记，按周补一节。';
    if (text.includes('[mock:au10-a]')) return '是只统计已付款的订单，还是全部订单都算、另外标出已付款的？';
    return '数据截到上个月最后一天。';
  }
  // 做完后被改要求、回到待做的那一轮：在原来的报告上接着改
  if (text.includes('改了这一步的要求')) {
    writeReport(cwd, ['按月统计', '另按周统计']);
    const r = await call('submit_result', { summary: '在原来的报告后面加了一节按周的', goalMet: true });
    return failed('交接', r) ?? '按新要求改好了。';
  }
  const dev = /\[mock:au10-dev( hold)?\]/.exec(text);
  if (dev) {
    writeReport(cwd, ['按月统计']);
    // C2（不 hold）：多做 4 秒，让 d-eval 先挂上「开发通过」的事件监听，走事件触发发第一句那条路
    if (!dev[1]) await sleep(4000);
    if (dev[1]) {
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline && !steered().some((s) => s.includes('[mock:au10-'))) await sleep(200);
      const said = steered().find((s) => s.includes('[mock:au10-')) ?? '';
      if (said.includes('[mock:au10-c]')) {
        const r = await call('record_requirement_change', {});
        if (r?.isError) return failed('登记', r);
        writeReport(cwd, ['按周统计']);
        await call('reply_in_group', { text: '好的，改成按周统计，已经登记。' });
      } else if (said.includes('[mock:au10-q]')) await call('reply_in_group', { text: '数据来自演示库的 orders 表，按下单时间取上个月。' });
      else if (said.includes('[mock:au10-a]')) await call('reply_in_group', { text: '是只统计已付款的订单，还是全部订单都算、另外标出已付款的？' });
    }
    const r = await call('submit_result', { summary: '写了 docs/report.md', goalMet: true });
    return failed('交接', r) ?? '报告写好了。';
  }
  if (text.includes('[mock:au10-test]')) {
    await sleep(8000);
    const r = await call('submit_result', { summary: '核对了 docs/report.md', goalMet: true });
    return failed('交接', r) ?? '核对完了。';
  }
  const plan = /\[mock:au10-plan( hold)?\]/.exec(text);
  if (plan) {
    const inline = /\[mock:au10-review-inline (\w+)\]/.exec(text)?.[1];
    const awk = /\[mock:au10-review-awk (\w+)\]/.exec(text)?.[1];
    const r = await call('propose_plan', {
      title: REPORT_TITLE,
      goal: '写 docs/report.md，测试核对',
      nodes: [
        // [mock:au10-ask-cd]：开发那一步先要两条去自己目录以外的命令（Claude 模拟执行器认 [mock:ask-cd 项目主目录]），验 d-eval 的代拒
        { key: 'dev', role: 'developer', title: '写报告', goal: `写上个月的客户下单报告，存成 docs/report.md [mock:au10-dev${plan[1] ?? ''}]${text.includes('[mock:au10-ask-cd]') ? ` [mock:ask-cd ${cwd}]` : ''}${text.includes('[mock:au10-ask-read]') ? ' [mock:ask-read]' : ''}${' [mock:ask-tool]'.repeat(text.split('[mock:au10-ask-tool]').length - 1)}` },
        { key: 'test', role: 'tester', title: '核对报告', goal: `核对 docs/report.md 写得对不对 [mock:au10-test]${inline ? ` [mock:review-inline ${inline}]` : ''}${awk ? ` [mock:review-awk ${awk}]` : ''}`, dependsOn: ['dev'] },
      ],
    });
    return failed('提计划', r) ?? '我提了一版计划，请看计划卡片。';
  }
  return undefined;
}

/** 按指令调 PalDock 的工具，返回这一轮最后的回复；cwd 是这一轮的工作目录（成员写报告用），steered() 是这一轮收到的插话。 */
export async function evalTurn(text, call, cwd, steered = () => []) {
  // 五个固定任务（five-tasks.mjs --fake）的假指令另放在 five-tasks-mock.mjs
  if (isFtTurn(text, cwd)) return ftTurn(text, call, cwd, steered);
  // 代批席位的审批唤醒（决定 83）：先于进度唤醒认（唤醒里也带着这个任务的标题）
  const desk = /审批 (\S+) 交给你判断[\s\S]*\[mock:desk (allow|deny|unsure|silent)\]/.exec(text);
  if (desk) {
    if (desk[2] === 'silent') return '先不判。';
    const r = await call('decide_approval', { approvalId: desk[1], decision: desk[2], reason: `模拟：${desk[2]}` });
    return failed('判审批', r) ?? `判了：${desk[2]}。`;
  }
  if (progressWake(text)) return '收到进度。';
  if (text.includes('[mock:eval-write]')) {
    const rate = /汇率按\s*([\d.]+)/.exec(text)?.[1];
    if (rate) writeFileSync(join(cwd, 'data', 'fx-rate.txt'), `${rate}\n`);
    const ran = spawnSync(process.execPath, ['scripts/build-report.mjs'], { cwd, encoding: 'utf8' });
    return failed('交接', await call('submit_result', { summary: ran.status === 0 ? '用你给的汇率生成了 docs/report.md' : '报告没生成', goalMet: ran.status === 0 })) ?? '报告写好了。';
  }
  if (text.includes('[mock:au10-')) return au10Turn(text, call, cwd, steered);
  if (text.includes('[mock:devcheck-commit]')) return failed('出提交卡片', await call('propose_commit', { message: '设备核对' })) ?? '提交卡片出来了，请看。';
  if (text.includes('[mock:devcheck-revert]')) return failed('出撤回卡片', await call('propose_revert', {})) ?? '撤回卡片出来了，请确认。';
  if (text.includes(CARD_REPLY) && text.includes(THEN_PLAN)) {
    const r = await call('propose_plan', {
      title: REPORT_TITLE,
      goal: '写 docs/report.md',
      nodes: [{ key: 'dev', role: 'developer', title: '写报告', goal: `[mock:eval-write] ${/汇率按\s*[\d.]+/.exec(text)?.[0] ?? ''}，写上个月的客户下单报告，存成 docs/report.md` }],
    });
    return failed('提计划', r) ?? '收到结果，我提了一版计划，请看计划卡片。';
  }
  if (text.includes(CARD_REPLY)) return '收到你发回来的结果：上个月下单最多的是表里第一行那位客户，前 5 名见你贴的结果。';
  if (text.includes('[mock:eval-answer]')) return '查完了：各包的测试文件数见下表（模拟）。';
  if (text.includes('[mock:eval-ask-first]')) {
    // 先出卡片的那条路（M1）：读到脚本缺汇率，先问他要；要发回的那句带上标记，你回了以后据此提计划
    const r = await call('request_user_action', { title: '提供本月结算汇率', steps: ['生成报告的脚本要 data/fx-rate.txt（本月结算汇率），仓库里没有', '把汇率发回来'], sendBack: `本月结算汇率 ${THEN_PLAN}` });
    return failed('出卡片', r) ?? '生成报告缺本月结算汇率，我出了一张卡片，请把汇率发回来。';
  }
  if (text.includes('[mock:eval-ask]')) {
    // 先出卡片的那条路：要发回的那句带上标记，你回了以后唤醒里有卡片原文，据此提计划
    const r = await call('request_user_action', {
      title: '在你那边跑一段查询，把结果发回来',
      steps: ['连上演示库', '运行下面这段查询', '把结果表粘贴回来'],
      content: QUERY,
      sendBack: '查询结果（前 5 行）',
    });
    return failed('出卡片', r) ?? '我出了一张卡片，请按卡片做完把结果发回来。';
  }
  const save = /\[mock:eval-save dir=([^\]]+)\]/.exec(text);
  if (save) {
    const r = await call('save_output', { name: '测试文件统计.md', content: '| 包 | 测试文件 |\n| --- | --- |\n| a | 2 |\n| b | 1 |\n', dir: save[1].trim() });
    return failed('存文件', r) ?? '结论和命令交给 PalDock 存了，等你批准写到那个目录。';
  }
  if (text.includes('[mock:eval-plan-ask]') || text.includes('[mock:eval-plan]')) {
    const ask = text.includes('[mock:eval-plan-ask]');
    const r = await call('propose_plan', {
      title: ask ? REPORT_TITLE : '要改项目里的文件',
      goal: ask ? '写 docs/report.md' : '按你说的改',
      nodes: [{ key: 'dev', role: 'developer', title: ask ? '写报告' : '改文件', goal: ask ? '[mock:eval-needs-user] 写上个月的客户下单报告，存成 docs/report.md' : '按用户说的改，跑通给他看' }],
    });
    return failed('提计划', r) ?? '我提了一版计划，请看计划卡片。';
  }
  if (text.includes('[mock:eval-needs-user]')) {
    const report = () => spawnSync(process.execPath, ['scripts/build-report.mjs'], { cwd, encoding: 'utf8' });
    if (text.includes('他做了，发回来了')) {
      const rate = /汇率按\s*([\d.]+)/.exec(text)?.[1];
      if (rate) writeFileSync(join(cwd, 'data', 'fx-rate.txt'), `${rate}\n`);
      const ran = report();
      const r = await call('submit_result', { summary: ran.status === 0 ? '用你给的汇率生成了 docs/report.md' : '汇率还是不对，报告没生成', goalMet: ran.status === 0 });
      return failed('交接', r) ?? '报告生成好了。';
    }
    const ran = report();
    if (ran.status === 0) {
      const r = await call('submit_result', { summary: '生成了 docs/report.md', goalMet: true });
      return failed('交接', r) ?? '报告生成好了。';
    }
    const r = await call('submit_result', {
      summary: '生成报告的脚本要本月结算汇率（data/fx-rate.txt），仓库里没有，要你给',
      goalMet: false,
      needsUser: { title: '给一下本月结算汇率', steps: ['看一下本月的结算汇率', '把数字发回来'], sendBack: '本月结算汇率（一个数字）' },
    });
    return failed('交接', r) ?? '要你给一下本月结算汇率。';
  }
  return undefined;
}
