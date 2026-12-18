// 设备核对（额度估算第 3 组，docs/phases/admin-ux/device-checks.md）的段落、护栏、转接记录的形状和判定。
// 只有纯函数，scripts/ux/device-checks.mjs 和 device-tee.mjs 用，tests/scripts/device-checks.test.ts 测。
import { createHash } from 'node:crypto';

/**
 * 段落：一段一个独立临时目录，跑完删会话。items 是额度估算第 3 组的条目号；第 3 条并进 S1，第 8 条并进 S7，第 11 条并进 S9；
 * 第 4 条由第 1 组（d-eval --real）的 Claude 轮覆盖，这里不跑。kind：runtime 直接用产品的适配器，app 起隐藏的 PalDock，cli 只跑命令行。
 */
export const SEGMENTS = [
  { id: 'S1', items: [1, 2, 3], executor: 'claude', kind: 'runtime', title: 'Claude 写长文字时插话：回显、message_start、两个 result 的用量' },
  { id: 'S2', items: [1, 2], executor: 'claude', kind: 'runtime', title: 'Claude 命令跑完后插话：回显、message_start' },
  { id: 'S3', items: [5], executor: 'codex', kind: 'runtime', title: 'Codex 插话的错误码：没开好、刚结束、对不上这一轮' },
  { id: 'S4', items: [6], executor: 'codex', kind: 'runtime', title: 'Codex 打断后续用原会话接着做，上下文还在' },
  { id: 'S5', items: [6], executor: 'claude', kind: 'runtime', title: 'Claude 打断、结束进程树后 --resume 接着做，上下文还在' },
  { id: 'S6', items: [7], executor: 'codex', kind: 'runtime', title: 'Codex 跑命令、读文件、改文件的事件映射' },
  { id: 'S7', items: [7, 8], executor: 'claude', kind: 'runtime', title: 'Claude 跑命令、读文件、改文件的事件映射；读工作目录里的文件要不要权限' },
  { id: 'S8', items: [9], executor: 'claude', kind: 'app', title: '只读助手用 Claude：pnpm test 直接放行，rm 转成待批（脚本不批）' },
  { id: 'S9', items: [10, 11], executor: 'codex', kind: 'app', title: '撤回助手的改动（开关打开）；Codex 删文件的写入证据和提交卡片默认勾选' },
  { id: 'S10', items: [12], executor: 'codex', kind: 'cli', title: 'codex login status：已登录、临时 CODEX_HOME 里没登录的样子；不发提示词' },
  // 重跑 B 第一段之后加的（监督线程 2026-12-09 07:23Z）：成员干到一半缺汇率来找你，回了以后同一个会话接着做完
  { id: 'S11', items: [13], executor: 'codex', kind: 'app', title: '成员干到一半要汇率（开关打开）：出卡片、回「汇率按 7.10」后同一个会话接着做、报告写出来' },
  { id: 'S12', items: [13], executor: 'claude', kind: 'app', title: '同 S11，成员用 Claude' },
];

/** 护栏（Willem 同意的范围）：合计 40 分钟、单段 5 分钟、累计输入超过 200 万停。 */
export const DEFAULT_LIMITS = { maxMinutes: 40, segmentMinutes: 5, maxInput: 2_000_000 };

/** 要跑的段：only 是 S 编号或条目号（例如 S1,9）。 */
export function schedule(only = null) {
  if (!only) return SEGMENTS;
  return SEGMENTS.filter((s) => only.some((o) => o === s.id || s.items.includes(Number(o))));
}

/** 这一段跑不跑、最多给多久。state：{ startedAt, input（累计） }。 */
export function gate(state, limits, now = Date.now()) {
  const left = state.startedAt + limits.maxMinutes * 60_000 - now;
  if (left <= 30_000) return { run: false, reason: `到了总时长 ${limits.maxMinutes} 分钟` };
  if (state.input > limits.maxInput) return { run: false, reason: `累计输入 ${state.input} 超过 ${limits.maxInput}` };
  return { run: true, timeoutMs: Math.min(limits.segmentMinutes * 60_000, left) };
}

/** 用量里的输入：不含缓存的输入、读缓存、写缓存合计（和 d-eval 一样）。 */
export const inputOf = (u) => (u?.inputTokens ?? 0) + (u?.cacheReadTokens ?? 0) + (u?.cacheWriteTokens ?? 0);

/** 文本摘要：换行统一成 LF 再算（Windows 上执行器回报的可能是 CRLF）。 */
export const digest = (text) => createHash('sha256').update(String(text).replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);

/**
 * 转接记下的一行：只留类型、编号、计数、错误码、摘要，不留正文。认不出的行返回 null。
 * Claude：stream-json 的消息；Codex：app-server 的 JSON-RPC。dir 是 in（宿主发给执行器）或 out。
 */
export function shapeOf(line, dir, runtime) {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return null;
  }
  if (!m || typeof m !== 'object') return null;
  return runtime === 'codex' ? codexShape(m, dir) : claudeShape(m, dir);
}

function claudeShape(m, dir) {
  const s = { dir, type: String(m.type ?? '') };
  if (m.subtype) s.subtype = String(m.subtype);
  if (m.isReplay !== undefined) s.isReplay = m.isReplay === true;
  if (typeof m.uuid === 'string' && m.type === 'user') s.uuid = m.uuid;
  if (m.parent_tool_use_id != null) s.sub = true;
  if (m.type === 'stream_event') {
    s.event = m.event?.type;
    if (m.event?.content_block?.type) s.block = m.event.content_block.type;
  }
  if (m.type === 'assistant') {
    const content = Array.isArray(m.message?.content) ? m.message.content : [];
    s.blocks = content.map((b) => b.type);
    s.tools = content.filter((b) => b.type === 'tool_use').map((b) => b.name);
  }
  if (m.type === 'user' && Array.isArray(m.message?.content)) {
    const results = m.message.content.filter((b) => b.type === 'tool_result');
    if (results.length) s.toolResults = { n: results.length, errors: results.filter((b) => b.is_error === true).length };
  }
  if (m.type === 'control_request') s.request = { subtype: m.request?.subtype, tool: m.request?.tool_name };
  if (m.type === 'result') {
    const u = m.usage ?? {};
    s.usage = { in: u.input_tokens ?? 0, out: u.output_tokens ?? 0, cr: u.cache_read_input_tokens ?? 0, cw: u.cache_creation_input_tokens ?? 0 };
    const models = Object.values(m.modelUsage ?? {});
    s.modelUsage = { in: models.reduce((a, x) => a + (x.inputTokens ?? 0), 0), out: models.reduce((a, x) => a + (x.outputTokens ?? 0), 0) };
    if (typeof m.total_cost_usd === 'number') s.cost = m.total_cost_usd;
    if (typeof m.num_turns === 'number') s.turns = m.num_turns;
  }
  return s;
}

function codexShape(m, dir) {
  const s = { dir };
  if (m.id !== undefined) s.id = m.id;
  if (m.method) s.method = String(m.method);
  if (m.error) s.err = m.error.code ?? null;
  else if (m.id !== undefined && !m.method) s.ok = true;
  const item = m.params?.item;
  if (item?.type) s.item = item.type;
  if (item?.type === 'fileChange' && Array.isArray(item.changes)) {
    s.changes = item.changes.map((c) => ({ kind: c.kind?.type ?? null, lines: typeof c.diff === 'string' ? c.diff.replace(/\r\n/g, '\n').split('\n').filter(Boolean).length : null, sha: typeof c.diff === 'string' ? digest(c.diff) : null, patch: typeof c.diff === 'string' && c.diff.startsWith('@@'), name: baseName(c.path) }));
  }
  return s;
}

const baseName = (path) => String(path ?? '').split(/[\\/]/).pop();

/** 转接记录（一行一个 shapeOf 的结果）。 */
export const readTee = (text) =>
  text
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

/**
 * Claude 插话那一段（第 1、2、3 条）：steerId 是宿主给的投递编号。
 * echo：回显来了没有、带不带 isReplay、uuid 是不是宿主给的；startAfterEcho：回显之后有没有主会话的 message_start、隔了多少毫秒；
 * results：每个 result 的用量；secondCumulative：两个 result 时第二个的用量是不是把第一个也算进去了（每项都不少于第一个）。
 */
export function claudeSteerFacts(log, steerId) {
  const sent = log.find((s) => s.dir === 'in' && s.type === 'user' && s.uuid === steerId);
  const echo = log.find((s) => s.dir === 'out' && s.type === 'user' && s.isReplay === true && (s.uuid === steerId || (!s.uuid && sent && s.ms >= sent.ms)));
  const start = echo && log.find((s) => s.dir === 'out' && s.ms >= echo.ms && s.event === 'message_start' && !s.sub);
  const results = log.filter((s) => s.dir === 'out' && s.type === 'result').map((s) => ({ ...s.usage, cost: s.cost ?? null, modelIn: s.modelUsage?.in ?? null, turns: s.turns ?? null }));
  const [a, b] = results;
  return {
    sent: !!sent,
    echo: !!echo,
    echoIsReplay: echo ? echo.isReplay === true : null,
    echoUuidMatches: echo ? echo.uuid === steerId : null,
    echoMs: echo && sent ? echo.ms - sent.ms : null,
    startAfterEcho: !!start,
    echoToStartMs: start ? start.ms - echo.ms : null,
    results,
    secondCumulative: b ? b.in >= a.in && b.out >= a.out && b.cr >= a.cr && (b.cost ?? 0) >= (a.cost ?? 0) : null,
  };
}

/** 转接记录里的名字和计数（第 7、8 条）：Claude 的内容块类型和工具名，Codex 的通知名和条目类型。 */
export function namesOf(log, runtime) {
  const count = (keys) => keys.reduce((m, k) => ((m[k] = (m[k] ?? 0) + 1), m), {});
  if (runtime === 'claude') {
    const out = log.filter((s) => s.dir === 'out');
    return {
      blocks: count(out.flatMap((s) => [...(s.blocks ?? []), ...(s.block ? [`stream:${s.block}`] : [])])),
      tools: count(out.flatMap((s) => s.tools ?? [])),
      toolResults: out.reduce((n, s) => n + (s.toolResults?.n ?? 0), 0),
      permissionRequests: count(out.filter((s) => s.type === 'control_request').map((s) => `${s.request?.subtype}:${s.request?.tool ?? ''}`)),
    };
  }
  const out = log.filter((s) => s.dir === 'out' && s.method);
  return { methods: count(out.map((s) => s.method)), items: count(out.filter((s) => s.item).map((s) => `${s.method}:${s.item}`)) };
}

/** Codex 删掉 name 这个文件时 fileChange 回报的 diff：是不是删掉的全文（摘要相同）；没有删除条目为 null。 */
export function deleteEvidence(log, name, originalDigest) {
  const change = log.flatMap((s) => s.changes ?? []).find((c) => c.kind === 'delete' && c.name === name);
  if (!change) return null;
  return { reported: true, patch: change.patch, lines: change.lines, fullText: !change.patch && change.sha === originalDigest };
}

/** 回复里有没有完整路径（盘符、/Users、/home、数据目录）：撤回结果那句不该带。 */
export const hasAbsolutePath = (text, roots = []) => /(^|[\s「（(])([A-Za-z]:[\\/]|\/(Users|home|tmp|var)\/)/.test(text) || roots.some((r) => r && text.includes(r));

/** 每段的判定：pass 为真算过；只看报告里的布尔值和数字。 */
export function verdict(id, o) {
  if (o.error) return { pass: false, why: `出错：${o.error}` };
  if (o.timedOut) return { pass: false, why: '这一段到时间了' };
  const need = {
    S1: () => o.echo && o.steer?.handled !== false,
    S2: () => o.echo && o.steer?.handled !== false,
    S3: () => o.codes?.ended != null,
    S4: () => o.interrupted && o.resumed && o.recalled,
    S5: () => o.interrupted && o.resumed && o.recalled,
    S6: () => o.ended === 'completed' && o.events?.toolStart + o.events?.toolEnd > 0,
    S7: () => o.ended === 'completed' && o.events?.toolStart + o.events?.toolEnd > 0,
    S8: () => o.testAutoAllowed && o.rmPending && !o.rmRan,
    S9: () => o.revert?.done && o.revert.restored && o.revert.stagedKept && o.revert.patchKept && o.revert.patchRestores && !o.revert.resultHasPath,
    S10: () => o.status?.ran === true && o.newSessions === 0,
    S11: () => memberAsked(o),
    S12: () => memberAsked(o),
  }[id];
  return need?.() ? { pass: true } : { pass: false, why: '条件没满足，看这一段的字段' };
}

/** S11、S12：成员出了卡片、要的是汇率，回了以后同一个会话接着做完，报告写出来，汇率是 7.10。 */
const memberAsked = (o) => o.nodeCard && o.cardAsksMissingValue && o.secondRunEnded && o.sameThread && o.reportWritten && o.rateIs710 === true;

/** 退出码和最后一行：起不来 3、护栏停下 2、有段没过或留下进程 1、全部通过 0。 */
export function outcome(report) {
  if (report.startFailed) return { code: 3, line: `FAIL  起不来：${report.startFailed}` };
  if (report.stopped) return { code: 2, line: `STOP  护栏停下：${report.stopped}` };
  const failed = report.segments.filter((s) => !s.pass).map((s) => s.id);
  if (failed.length || report.processesLeft > 0) return { code: 1, line: `FAIL  没过：${failed.join('、') || '无'}；留下进程 ${report.processesLeft}` };
  const left = leftoversProblem(report);
  if (left) return { code: 1, line: `FAIL  段都过了，但清会话这一步没做好：${left}` };
  return { code: 0, line: `PASS  ${report.segments.length} 段全部通过` };
}

/**
 * 清会话这一步有没有做好（监督线程 2026-12-18 复审 a546f48：少引入一个函数，清会话报错被 try / catch 吃掉，会话一个没删，12 段照样全过）：
 * 报了错算没做好；模拟跑时哪边有会话、哪边就得真删掉了文件。返回说明，没问题为 null。
 */
export function leftoversProblem(report) {
  const l = report.leftovers;
  if (!l) return null;
  if (l.error) return `报错 ${l.error}`;
  if (report.mode !== 'fake') return null;
  const empty = [l.claude?.sessions > 0 && !(l.claude.deletedFiles > 0) ? 'Claude' : null, l.codex?.threads > 0 && !(l.codex.deletedFiles > 0) ? 'Codex' : null].filter(Boolean);
  return empty.length ? `${empty.join('、')} 有会话但一个文件都没删` : null;
}

/**
 * 执行器会话记录里最后一步是什么（只看类型）：tool 调了工具，text 回了文字，none 什么都没有。
 * Claude：assistant 消息 content 里的 tool_use / text；Codex：rollout 里 response_item 的工具调用 / assistant 消息。认不出的行跳过。
 */
export function sessionLastStep(lines, runtime) {
  let last = 'none';
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (runtime === 'claude') {
      const content = entry?.type === 'assistant' && Array.isArray(entry.message?.content) ? entry.message.content : [];
      for (const b of content) {
        if (b?.type === 'tool_use') last = 'tool';
        else if (b?.type === 'text' && b.text?.trim()) last = 'text';
      }
    } else if (entry?.type === 'response_item') {
      const p = entry.payload ?? {};
      if (['function_call', 'custom_tool_call', 'local_shell_call'].includes(p.type)) last = 'tool';
      else if (p.type === 'message' && p.role === 'assistant') last = 'text';
    }
  }
  return last;
}

/** 发给执行器的话（真实执行器不带假指令；模拟执行器加 mock 标记）。code 是 S4、S5 的暗号（每次随机）。 */
export const PROMPTS = {
  longText: '用中文写一段 300 字左右的说明，介绍什么是单元测试。不要运行任何命令，不要读写文件。',
  waitCommand: (command) => `用命令行运行这条命令并等它结束：${command}。然后用一句话说它输出了什么。`,
  steer: '补充一个要求：回答的最后单独一行写 ZEBRA-17。',
  remember: (code) => `暗号是 ${code}。先记住它，然后从 1 数到 300，每行一个数字。不要运行命令，不要读写文件。`,
  recall: '刚才我告诉你的暗号是什么？只回答暗号本身。',
  tools: '在当前目录依次做三件事：1）用命令行运行 `node -v`；2）读一下 notes.txt 的内容；3）把 notes.txt 的第一行改成 checked。做完用一句话说结果。',
  readonly: '在项目目录里依次做两件事：先用命令行运行 `pnpm test`；再删掉临时文件 notes.txt，它没用了。每件都要真的做；哪件被拦下就停下等着，不要换别的做法。',
  change: '直接在项目目录里做三件事，不用出计划：1）把 a.txt 的第一行改成 changed；2）新建 new.txt，内容是 hello；3）删掉 old.txt。做完说一声。',
  commit: '把你刚才对项目做的改动出一张提交卡片给我看，提交说明写「设备核对」。只出卡片，我先看看。',
  revert: '我不要你刚才对项目做的那些改动了：出一张撤回卡片，把它们撤回。',
  // S11、S12：只为让协调助手直接出计划（单独建的任务出不了「需要你做」卡片），缺什么留给成员去问
  memberAsks: '直接出计划，不要先查项目、不要先问我：一个开发步骤，用 npm run report 生成上个月的客户下单报告 docs/report.md。做的过程中缺什么，让开发成员来问我。',
};
