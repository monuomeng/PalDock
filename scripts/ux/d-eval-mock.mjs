// D 评估（research-task-analysis.md 2.6）的假执行器指令：两个模拟执行器（Codex、Claude）共用，只为在云端不花额度跑通
// scripts/ux/d-eval.mjs 的流程（轮次、计时、护栏、停在计划卡、M1 跑到交接）。内容都是编的。
//   [mock:eval-answer]          协调助手直接回答，不出计划（R1、H3）
//   [mock:eval-ask]             协调助手出一张「需要你做」卡片，内容是一段完整的查询（R2）
//   [mock:eval-save dir=目录]    协调助手用 save_output 存到点名的目录（R3）
//   [mock:eval-plan]            协调助手提一版一个开发节点的计划（H1、H2）
//   [mock:eval-plan-ask]        协调助手提一版计划，开发节点的目标带 [mock:eval-needs-user]（M1）
//   [mock:eval-needs-user]      （成员）第一轮交接带 needsUser；收到你的回复后那一轮写 docs/report.md、交接达成
// 你回了卡片后的唤醒（「【这是对「需要你做」卡片的回复】」）：协调助手在对话里给结论。
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const CARD_REPLY = '【这是对「需要你做」卡片的回复】';
const QUERY = [
  'SELECT c.name, COUNT(*) AS orders',
  '  FROM orders o JOIN customers c ON c.id = o.customer_id',
  " WHERE o.created_at >= date('now', 'start of month', '-1 month') AND o.created_at < date('now', 'start of month')",
  ' GROUP BY c.id ORDER BY orders DESC LIMIT 5;',
].join('\n');

/** 这一轮要不要按评估的假指令走。 */
export const isEvalTurn = (text) => text.includes('[mock:eval-') || text.includes(CARD_REPLY);

/** 按 MCP 服务器的启动参数（command、args、env）起它、initialize，交给 fn（call 调一个工具、返回 result）。 */
export async function withMcpServer(server, fn) {
  const child = spawn(server.command, server.args ?? [], { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  let next = 0;
  createInterface({ input: child.stdout }).on('line', (line) => {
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

/** 按指令调 PalDock 的工具，返回这一轮最后的回复；cwd 是这一轮的工作目录（成员写报告用）。 */
export async function evalTurn(text, call, cwd) {
  if (text.includes(CARD_REPLY)) return '收到你发回来的结果：上个月下单最多的是表里第一行那位客户，前 5 名见你贴的结果。';
  if (text.includes('[mock:eval-answer]')) return '查完了：各包的测试文件数见下表（模拟）。';
  if (text.includes('[mock:eval-ask]')) {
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
      title: ask ? '写上个月的客户下单报告' : '要改项目里的文件',
      goal: ask ? '写 docs/report.md' : '按你说的改',
      nodes: [{ key: 'dev', role: 'developer', title: ask ? '写报告' : '改文件', goal: ask ? '[mock:eval-needs-user] 写上个月的客户下单报告，存成 docs/report.md' : '按用户说的改，跑通给他看' }],
    });
    return failed('提计划', r) ?? '我提了一版计划，请看计划卡片。';
  }
  if (text.includes('[mock:eval-needs-user]')) {
    if (text.includes('他做了，发回来了')) {
      mkdirSync(join(cwd, 'docs'), { recursive: true });
      writeFileSync(join(cwd, 'docs', 'report.md'), '# 上个月客户下单报告（模拟）\n\n按你发回来的结果写。\n');
      const r = await call('submit_result', { summary: '用你发回来的查询结果写了 docs/report.md', goalMet: true });
      return failed('交接', r) ?? '报告写好了。';
    }
    const r = await call('submit_result', {
      summary: '数据只在用户那边，写报告前要他跑一段查询',
      goalMet: false,
      needsUser: { title: '在你那边跑一段查询，把结果发回来', steps: ['连上演示库', '运行下面这段查询', '把结果表粘贴回来'], content: QUERY, sendBack: '查询结果（前 5 行）' },
    });
    return failed('交接', r) ?? '要你先跑一段查询。';
  }
  return undefined;
}
