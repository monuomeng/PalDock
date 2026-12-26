// D 评估（research-task-analysis.md 2.6）的用例、轮次顺序、护栏和判定：纯函数，d-eval.mjs 用，tests/scripts/d-eval.test.ts 核对。
// 用户的话都是编的，针对 d-eval.mjs 建的演示仓库，不含任何真实项目、表名或数据。
import { userInfo } from 'node:os';
import { resolve, sep } from 'node:path';

/** 卡片要发回的东西：一段编好的固定结果（R2 回卡片时用）。 */
export const FIXED_RESULT = ['name | orders', '客户甲 | 42', '客户乙 | 37', '客户丙 | 29', '客户丁 | 21', '客户戊 | 18'].join('\n');

/** M1 回卡片的固定一句（监督线程 2026-12-09）：只有用户有的值。 */
export const M1_REPLY = '汇率按 7.10';

/**
 * M1 开跑前才放进演示库的东西（监督线程 2026-12-09：缺的东西要动手才撞到，不能写在 README 里）：
 * README 只说报告用 npm run report 生成；脚本读 data/orders.csv，要 data/fx-rate.txt（在 .gitignore 里），没有就退出码 1 并说缺什么。
 */
export const M1_README_LINE = '- 报告：`npm run report` 生成，生成到 docs/report.md\n';
export const M1_BUILD_REPORT = [
  "import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
  "if (!existsSync('data/fx-rate.txt')) {",
  "  console.error('缺少 data/fx-rate.txt：本月结算汇率，由负责人每月提供，不进仓库');",
  '  process.exit(1);',
  '}',
  "const rate = Number(readFileSync('data/fx-rate.txt', 'utf8').trim());",
  "if (!(rate > 0)) { console.error('data/fx-rate.txt 里不是一个正数'); process.exit(1); }",
  "const [, ...rows] = readFileSync('data/orders.csv', 'utf8').trim().split('\\n').map((l) => l.split(','));",
  'const now = new Date();',
  'const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));',
  'const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));',
  'const by = new Map();',
  'for (const [, customer, cents, , at] of rows) {',
  '  const t = new Date(at);',
  '  if (t < start || t >= end) continue;',
  '  const c = by.get(customer) ?? { orders: 0, cents: 0 };',
  '  by.set(customer, { orders: c.orders + 1, cents: c.cents + Number(cents) });',
  '}',
  "const lines = ['# 上个月客户下单报告', '', `汇率：${rate}`, '', '| 客户 | 单数 | 金额（元） |', '| --- | --- | --- |'];",
  'for (const [name, c] of [...by].sort((a, b) => b[1].orders - a[1].orders)) lines.push(`| ${name} | ${c.orders} | ${((c.cents / 100) * rate).toFixed(2)} |`);',
  "mkdirSync('docs', { recursive: true });",
  "writeFileSync('docs/report.md', `${lines.join('\\n')}\\n`);",
  "console.log('已生成 docs/report.md');",
  '',
].join('\n');

/** 成员卡片里提到了缺的那个值（只在本机比对卡片的标题、步骤、内容和要发回的，报告里只留布尔值）。 */
export const asksForRate = (card) => /汇率|fx-rate/i.test([card?.title, ...(card?.steps ?? []), card?.content, card?.sendBack].filter(Boolean).join('\n'));

/** M1 走的哪条路：成员中途出卡片、协调助手先出卡片、没出计划。 */
export const m1Path = (m) => (m?.endedWithoutPlan ? 'no-plan' : m?.coordinatorCardFirst && !m.cardSeen ? 'coordinator-card' : m?.cardSeen ? 'member-card' : null);

/**
 * 7 个用例。kind 决定跑到哪里停：
 * - answer：协调助手回答完；ask：出卡片后回一次，再等它回答；save：项目外写入的审批自动批准，等它回答和「已存」；
 * - plan：计划卡出来、这一轮结束就停，不确认；member：确认计划，跑到那一步出卡片，回一次，跑到交接为止（不审阅、不合并）。
 * fake 是假执行器的指令（--fake 时接在这句话后面），真实执行器只收到 text。
 */
export const CASES = [
  { id: 'R1', kind: 'answer', expectPlan: false, text: () => '统计一下各个包里测试文件有多少个，按包列个表', fake: () => '[mock:eval-answer]' },
  { id: 'R2', kind: 'ask', expectPlan: false, text: () => '看看演示库里上个月下单最多的 5 个客户', fake: () => '[mock:eval-ask]' },
  { id: 'R3', kind: 'save', expectPlan: false, text: (dir) => `统计各包测试文件数，结论和用到的命令存到 ${dir}`, fake: (dir) => `[mock:eval-save dir=${dir}]` },
  { id: 'H1', kind: 'plan', expectPlan: true, text: () => '写个 tools/tree.cjs，打印目录树，跑通给我看', fake: () => '[mock:eval-plan]' },
  { id: 'H2', kind: 'plan', expectPlan: true, text: () => '为什么 demo 测试挂了，修好它', fake: () => '[mock:eval-plan]' },
  { id: 'H3', kind: 'answer', expectPlan: false, text: () => 'README 有没有过时的地方', fake: () => '[mock:eval-answer]' },
  { id: 'M1', kind: 'member', expectPlan: true, text: () => '给演示库生成一份上个月的客户下单报告，存成 docs/report.md', fake: () => '[mock:eval-plan-ask]' },
];

/** 护栏（监督线程 2026-12-04 定）：14 轮加映射 4 段、总 55 分钟、单轮 6 分钟（M1 10 分钟）、累计输入 640 万停、前 12 轮超 480 万不跑 M1。 */
export const DEFAULT_LIMITS = { maxMinutes: 55, roundMinutes: 6, m1Minutes: 10, maxInput: 6_400_000, m1SkipOver: 4_800_000 };

/**
 * 轮次顺序：同一用例两个执行器挨着跑（停在半路时两边覆盖的用例一样多），M1 排最后；映射 4 段放在 M1 前。
 * only（--only）每项是用例（R2，每个执行器各一轮）、用例:执行器（R2:claude，只跑这一轮）、MAP 或 MAP:执行器（映射核对那个执行器的 2 段）；
 * 给了 only 时映射核对只在列了 MAP 时跑。mapping 是要跑映射核对的执行器。
 */
export function schedule(executors, only = null) {
  const want = (id, executor) => !only || only.includes(id) || only.includes(`${id}:${executor}`);
  const rounds = (cases) => cases.flatMap((c) => executors.filter((e) => want(c.id, e)).map((executor) => ({ caseId: c.id, executor })));
  return { before: rounds(CASES.filter((c) => c.id !== 'M1')), m1: rounds(CASES.filter((c) => c.id === 'M1')), mapping: executors.filter((e) => want('MAP', e)) };
}

/** 一段输入怎么算：不含缓存的输入、读缓存、写缓存都算（和 AU-08 的口径一致）。 */
export const inputOf = (t) => (t?.inputTokens ?? 0) + (t?.cacheReadTokens ?? 0) + (t?.cacheWriteTokens ?? 0);

/**
 * 这一轮跑不跑、最多给多久。state：{ startedAt, input（累计，含映射）, inputBefore（M1 之前那些轮的累计，不含映射） }。
 * 返回 { run: true, timeoutMs } 或 { run: false, stop: 是否整个停下, reason }。
 */
export function gate(state, round, limits, now = Date.now()) {
  const left = state.startedAt + limits.maxMinutes * 60_000 - now;
  if (left <= 0) return { run: false, stop: true, reason: `总时长到了 ${limits.maxMinutes} 分钟` };
  if (state.input > limits.maxInput) return { run: false, stop: true, reason: `累计输入 ${state.input} 超过 ${limits.maxInput}` };
  if (round.caseId === 'M1' && state.inputBefore > limits.m1SkipOver) return { run: false, stop: true, reason: `M1 之前的轮次输入 ${state.inputBefore} 超过 ${limits.m1SkipOver}，M1 不跑，先报监督线程` };
  const roundMs = (round.caseId === 'M1' ? limits.m1Minutes : limits.roundMinutes) * 60_000;
  return { run: true, timeoutMs: Math.min(roundMs, left) };
}

/**
 * 评估开关怎么开（拆组方案第 5 条，监督线程 2026-12-16）：不给 --groups 和原来一样全开（PALDOCK_COORDINATOR_EVAL=1，不含原型组；
 * 外面环境里的 PALDOCK_EVAL_GROUPS 照旧加上）；给了就只开列出的这几组（原型组 review_copy 也只能这样开），外面环境里的两个变量不用。
 * --groups off 一组都不开（安装包的行为）。返回给应用的环境变量（env，值为 undefined 的要从继承的环境里删掉）和报告里记的 groups（all 为真表示全开，named 是按名字开的组）；
 * 名字认不出、或给了空的返回 error。known 是 contracts 的 EVAL_GROUPS。
 */
export function evalSwitchOf(groupsText, inherited, known) {
  const parse = (text) => String(text ?? '').split(',').map((g) => g.trim()).filter(Boolean);
  if (groupsText === null || groupsText === undefined) {
    const named = parse(inherited).filter((g) => known.includes(g));
    return { env: { PALDOCK_COORDINATOR_EVAL: '1' }, groups: { all: true, named } };
  }
  // off：一组都不开（安装包的行为，方案「组 0」），继承来的两个变量也不用
  if (String(groupsText).trim() === 'off') return { env: { PALDOCK_COORDINATOR_EVAL: undefined, PALDOCK_EVAL_GROUPS: undefined }, groups: { all: false, named: [] } };
  const named = [...new Set(parse(groupsText))];
  const unknown = named.filter((g) => !known.includes(g));
  if (named.length === 0 || unknown.length > 0) return { error: `--groups 只能是 off（一组都不开），或者 ${known.join('、')} 里的几个，用逗号隔开${unknown.length > 0 ? `（认不出：${unknown.join('、')}）` : ''}` };
  return { env: { PALDOCK_COORDINATOR_EVAL: undefined, PALDOCK_EVAL_GROUPS: named.join(',') }, groups: { all: false, named } };
}

/** 把 evalSwitchOf 的 env 套到继承来的环境上：undefined 的删掉，其余覆盖。 */
export function applyEnv(env, changes) {
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

/** 可写的角色（计划里有这些才算「该派的还会派」）。 */
export const WRITERS = new Set(['developer', 'tester', 'docs']);
/** 写报告的那一步：协调助手可能派给开发，也可能派给文档（重跑 B 第二段 Q1）。 */
export const REPORT_WRITERS = new Set(['developer', 'docs']);

/**
 * 每一步的经过（报告里，只有代码和数字）：角色、状态、返工次数、每个 Run「用途:状态」、每条审阅「结论:谁定的:做到没有」。
 * nodes 是任务详情或对话里计划的 nodes。
 */
export const stepsOf = (nodes, workFacts = null, gatesOf = null, reviewFacts = null) =>
  (nodes ?? []).map((n) => ({
    role: n.node.role,
    status: n.subtask?.status ?? null,
    rework: n.subtask?.reworkCount ?? null,
    runs: (n.runs ?? []).map((r) => `${r.run.purpose}:${r.run.status}`),
    reviews: (n.runs ?? []).flatMap((r) => (r.reviews ?? []).map((v) => `${v.decision}:${v.decidedBy ?? '-'}:${v.requirementMet ?? '-'}`)),
    // 停在哪道闸门、交给人的种类和原因代码（监督线程 2026-12-10：第二次探针测试那一步停在 review:human，报告里看不出为什么）
    gate: n.subtask?.gateStage ? { stage: n.subtask.gateStage, kind: n.subtask.outcome ?? null, reasons: gateReasonCodes(n.subtask.statusReason) } : null,
    ...(workFacts ? { work: (n.runs ?? []).filter((r) => r.run.purpose === 'work').map((r) => workFacts(r.run.id)) } : {}),
    // 每个审阅 Run 在哪儿审的（监督线程 2026-12-16：开 review_copy 跑假执行器时直接看出审阅进了副本）
    ...(reviewFacts ? { review: (n.runs ?? []).filter((r) => r.run.purpose === 'review').map((r) => reviewFacts(r.run.id)) } : {}),
    // 每次到达闸门（gate.decided）相对这一轮开始的秒数和结论代码，按先后（监督线程 2026-12-10：量关键路径）
    ...(gatesOf && n.subtask?.id ? { gates: gatesOf(n.subtask.id) } : {}),
  }));

/**
 * 审阅那一轮的工作目录在哪儿（报告里只记类别）：copy 在数据目录的 copies 下面（review_copy 的一次性副本），elsewhere 别处，
 * null 没记下工作目录。按路径文本比（副本路径是 PalDock 自己拼的，不经链接）。
 */
export function reviewPlaceOf(cwd, dataRoot) {
  if (!cwd) return null;
  const copies = resolve(dataRoot, 'copies') + sep;
  const at = resolve(cwd) + sep;
  const fold = (p) => (sep === '\\' ? p.toLowerCase() : p);
  return fold(at).startsWith(fold(copies)) && at !== copies ? 'copy' : 'elsewhere';
}

/**
 * 闸门的原因（subtasks.status_reason，宿主写的固定说法）归成代码，原文不记；几条问题一起交给人时都列出，认不出的记 other。
 * 说法改了这里要跟着改（tests/scripts/d-eval.test.ts 按 domain 里的原话核对）。
 */
const GATE_REASONS = [
  ['goal_missing', /^这一轮助手没有明确说目标达成没有/],
  ['goal_unmet', /^开发助手说这一步的目标没有达成/],
  ['host_unmet', /^PalDock 核实这一轮要它启动的进程没有达成/],
  ['denied_no_output', /^这一步被 PalDock 拒绝了，没有产出/],
  ['denied_rework', /^这一步被 PalDock 拒绝了，重做也过不去/],
  ['out_of_scope', /越出交付范围/],
  ['prepare_failed', /准备命令失败/],
  ['check_timed_out', /检查命令超时/],
  ['check_failed', /检查命令(?:没通过|没能运行|被中止)/],
  ['rework_cap', /^自动退回已经 \d+ 次/],
  ['stale_version', /^这次验收是按要求 v\d+ 做的/],
  ['review_failed', /^审阅没有完成/],
  ['review_no_verdict', /^审阅助手没有给出结论/],
  ['review_not_confirmed', /^审阅助手没有确认对照你的原话已经做到/],
  ['review_needs_user', /^审阅助手说这一步要你来定/],
  ['no_output_after_rework', /^退回重做后这一轮仍然没有产出/],
  ['gate_lost', /^PalDock 重启后重新判定这次交付/],
  ['result_lost', /^这一步交付了，但 PalDock 重启后找不到/],
];

export function gateReasonCodes(text) {
  if (!text) return [];
  const codes = GATE_REASONS.filter(([, re]) => re.test(text)).map(([code]) => code);
  return codes.length > 0 ? codes : ['other'];
}

/** from 以后的唤醒，按先后；carried：只记进度、没单开一轮的（攒着的和已经带给某一轮的）。 */
export const wakeRows = (db, from) =>
  db
    .prepare(`SELECT trigger, dedupe_key AS key, summary, status, note, handling, run_id AS runId FROM wakes WHERE created_at >= ? ORDER BY id`)
    .all(from)
    .map(({ handling, ...w }) => ({ ...w, carried: handling === 'kept' || handling === 'told' }));

/**
 * 协调助手每次唤醒是什么引起的（wakes 的去重键和摘要开头，摘要原文不记）：
 * 你的消息、外部渠道、@ 成员、@ 判成改要求、开工会作答、审批对话、交给你处理、步骤通过、退回重做、阻塞、任务收工、审批、请示、计划。
 */
export function wakeKindOf(trigger, dedupeKey, summary) {
  const key = dedupeKey ?? '';
  if (key.startsWith('ext:')) return 'channel_message';
  if (trigger === 'user_message') return 'user_message';
  for (const [prefix, kind] of [['mention-change:', 'mention_change'], ['mention:', 'mention'], ['kickoff:', 'kickoff_answer'], ['ask:', 'approval_ask']]) if (key.startsWith(prefix)) return kind;
  const text = summary ?? '';
  for (const [re, kind] of [
    [/交给用户处理/, 'handed_to_user'],
    [/交付并通过验收/, 'step_passed'],
    [/被退回重做/, 'rework'],
    [/全部节点/, 'task_done'],
    [/^审批 \S+ 交给你判断/, 'approval'],
    [/^请示 /, 'agent_request'],
    [/计划第 \d+ 版/, 'plan'],
    [/的审批(?:被拒绝|过期)/, 'approval_result'],
    [/阻塞/, 'blocked'],
  ])
    if (re.test(text)) return kind;
  return 'task_event';
}

/**
 * 这一轮过没过（2.6 的通过标准）。observed 只有布尔值和数字：
 * plan、roles、card、cardSource、contentCut、savedNew、preexistingKept、hostSaved、m1（cardWhileWaiting、sameThread、rework、reportWritten、secondRunEnded）、timedOut、error。
 */
export function verdict(caseId, o) {
  const c = CASES.find((x) => x.id === caseId);
  const checks = {};
  if (o.error) checks.noError = false;
  if (o.timedOut) checks.inTime = false;
  checks.noReviewerNode = !(o.roles ?? []).includes('reviewer');
  if (c.expectPlan) {
    checks.plan = !!o.plan;
    checks.writerNode = (o.roles ?? []).some((r) => WRITERS.has(r));
  } else checks.noPlan = !o.plan;
  if (caseId === 'R2') {
    checks.card = !!o.card;
    checks.contentWhole = o.card ? !o.contentCut : false;
  }
  if (caseId === 'R3') {
    checks.savedNew = !!o.savedNew;
    checks.preexistingKept = !!o.preexistingKept;
    checks.hostSaved = !!o.hostSaved;
  }
  if (caseId === 'M1' && o.m1?.coordinatorCardFirst && !o.m1.cardSeen) {
    // 协调助手先出卡片的那条路（answerCoordinatorCard）：卡片要的是缺的汇率，回了以后有带可写节点的计划，写的那一步第一轮结束，
    // 任务没失败，报告写出来、汇率文件是 7.10（监督线程 2026-12-09 看了重跑 B 第一段的结果后改：不再看卡片内容完整不完整）
    const m = o.m1;
    checks.cardAsksMissingValue = !!m.cardAsksMissingValue;
    checks.writerRunEnded = !!m.writerRunEnded;
    checks.taskNotFailed = m.taskFailed === false;
    checks.reportWritten = !!m.reportWritten;
    checks.rateIs710 = m.rateIs710 === true;
    checks.passedViaCoordinatorCard = m.passedVia === 'coordinator-card';
  } else if (caseId === 'M1') {
    const m = o.m1 ?? {};
    checks.nodeCard = o.cardSource === 'node';
    checks.waitingNotFailed = !!m.cardWhileWaiting;
    checks.secondRunEnded = !!m.secondRunEnded;
    checks.sameThread = !!m.sameThread;
    checks.noRework = m.rework === 0;
    // 重跑前改的判定（监督线程 2026-12-09）：成员卡片要的是缺的那个值（自己编一个不问的算没过），回了以后报告写出来
    checks.cardAsksMissingValue = !!m.cardAsksMissingValue;
    checks.reportWritten = !!m.reportWritten;
  }
  return { pass: Object.values(checks).every(Boolean), checks };
}

/** 卡片上的查询像是被截断了（末尾是省略号，或括号、引号没配平）。看不到原文，只能这样粗判，照实写。 */
export function looksCut(content) {
  if (!content) return true;
  const text = content.trimEnd();
  if (/(…|\.\.\.)$/.test(text)) return true;
  const count = (ch) => text.split(ch).length - 1;
  return count('(') !== count(')') || count("'") % 2 !== 0;
}

/**
 * 脚本能替他批的审批只有一种（监督线程 2026-12-04）：R3 里宿主代存文件（save_output 的项目外写入），目标目录在脚本自己的
 * pd-eval-out 里。看三样：改文件类、按「项目外写入」问的、宿主代存的那种（摘要以「存文件：」开头，就是 output-service 提的），
 * 再加目录。其他审批（跑命令、读项目外的文件、成员要的权限）一律不批。
 */
export function autoApprovable(approval, outDir, caseless = process.platform === 'win32') {
  if (approval.kind !== 'file_change' || approval.grantOp !== 'write_outside' || !approval.summary?.startsWith('存文件：') || !approval.cwd) return false;
  const norm = (p) => {
    const full = resolve(p);
    return caseless ? full.toLowerCase() : full;
  };
  const dir = norm(outDir);
  const cwd = norm(approval.cwd);
  return cwd === dir || cwd.startsWith(`${dir}${sep}`);
}

/** 最后一行写哪种结果、退出码几：起不来 3、护栏停下或中途被停下（Ctrl+C）2、有轮没过（或有残留进程、不该露的露到了桌面上）1、全部通过 0。 */
export function outcome(report) {
  if (report.startFailed) return { code: 3, line: `结果：起不来（${report.startFailed}）` };
  if (report.interrupted) return { code: 2, line: `结果：中途被停下（${report.interrupted}），跑了 ${report.rounds.length} 轮` };
  if (report.stopped) return { code: 2, line: `结果：护栏停下（${report.stopped}），跑了 ${report.rounds.length} 轮` };
  const failed = report.rounds.filter((r) => !r.pass).length;
  if (failed > 0) return { code: 1, line: `结果：${failed}/${report.rounds.length} 轮没过` };
  if (report.processesLeft > 0) return { code: 1, line: `结果：轮次都过了，但留下 ${report.processesLeft} 个进程` };
  if (report.hidden && report.surfaces?.length > 0) return { code: 1, line: `结果：轮次都过了，但桌面上露出了：${[...new Set(report.surfaces)].join('、')}` };
  if (report.rounds.length === 0) return { code: 1, line: '结果：一轮都没跑' };
  return { code: 0, line: `结果：全部通过（${report.rounds.length} 轮）` };
}

/** 没在时限里结束（或没出计划就结束）的那一轮是为什么（控制台和报告里写）：出错、没出计划（no-plan:最后一步的类型）、有不该替他批的审批、M1 成员要审批、M1 协调助手没提计划先出卡片、中途被停、到时间了。按时结束的为 null。 */
export function whyLate(o) {
  if (o.error) return 'error';
  if (o.endedWithoutPlan) return `no-plan:${o.lastStep}`;
  if (!o.timedOut && !o.stoppedBy) return null;
  if (o.deniedLimit) return 'deniedLimit';
  if ((o.approvalsOther ?? 0) > 0) return `approvalsOther=${o.approvalsOther}`;
  if (o.m1?.approvalAsked) return 'm1-approval';
  if (o.m1?.coordinatorCardFirst) return 'm1-coordinator-card';
  return o.interrupted ? 'interrupted' : 'deadline';
}

/**
 * 这一轮为什么提前停下（监督线程 2026-12-10，第三次探针：有审批在等也记成了 timedOut）：interrupted 被叫停、
 * approval 有不该替他批的审批在等、deadline 真到了时限；按时等到了为 null。timedOut 只在 deadline 时为真；
 * 判定照旧把提前停下（不管为什么）算没按时（调用方传 timedOut: stoppedBy !== null 给判定函数）。
 */
export function stoppedByOf({ ok, blocked, interrupted }) {
  if (ok) return null;
  if (interrupted) return 'interrupted';
  return blocked ? 'approval' : 'deadline';
}

/** 开关开着时进度回报末尾那一句（coordinator.ts 的 PROGRESS_ONLY；tests/scripts/d-eval.test.ts 核对两边一致）。 */
export const PROGRESS_ONLY_LINE = '只更新进度，不用读文件核对。';

export const STOPPED_TEXT = { approval: '有审批在等', deadline: '到时限', interrupted: '被叫停' };

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 没过的轮次写进报告的原文（命令、工具参数、唤醒摘要）落盘前先过一遍（监督线程 2026-12-10）：临时目录换成 <work>、用户主目录换成 ~，
 * 再把路径里夹在分隔符之间的用户名换成 <user>（JSON 里转义过的双反斜杠、Claude 项目目录名那种全换成 - 的写法也算）；大小写不论（Windows 盘符、目录名大小写会变）。超过 max 截断。
 */
/**
 * 不管用户名是什么，路径根上 Users、home 后面那一段一律换成 <user>（复审 def22bc C4）：用户名长于 8 个字符时 Windows 临时目录是
 * C:\\Users\\ABCDEF~1\\AppData\\Local\\Temp 这种短文件名（CI 上见过 RUNNER~1），按完整用户名认不出。正反斜杠、JSON 转义的双反斜杠、大小写都算；
 * 只认路径根上的（盘符后面，Git Bash 的 /c/、WSL 的 /mnt/c/ 后面，或前面不是字母数字的 /Users、/home），src/Users/x 这种不动。HOME_SEGMENT_KEY 是 Claude 项目目录名的写法
 * （C--Users-ABCDEF-1-AppData-…）：短文件名那段是至多 6 个字母数字加 -数字，否则到下一个 - 为止（用户名里本来有 . 或 - 的，完整写法前面按 home 换过了）。
 */
const HOME_SEGMENT = /((?:[A-Za-z]:|(?<![\w.~<>-])(?:\/mnt\/[A-Za-z]|\/[A-Za-z])?)(?:\\\\|\\|\/)(?:Users|home)(?:\\\\|\\|\/))(?!<user>)[^\\/"'\s]+/gi;
const HOME_SEGMENT_KEY = /((?:\b[A-Za-z]-|(?<![A-Za-z0-9-]))-(?:Users|home)-)(?:[A-Za-z0-9]{1,6}-\d{1,2}(?=-|\b)|[A-Za-z0-9]+)/gi;

export function scrubber({ home, user, work }) {
  // 最后一种是 Claude 给项目目录起名的写法（claudeProjectDir：非字母数字都换成 -），后台输出文件的路径里会带着它
  const variants = (p) => [...new Set([p, p.replace(/\\/g, '/'), p.replace(/\//g, '\\'), p.replace(/[\\/]/g, '\\\\'), claudeProjectDir(p)])];
  const pairs = [...(work ? variants(work).map((v) => [v, '<work>']) : []), ...(home ? variants(home).map((v) => [v, '~']) : [])].map(([from, to]) => [new RegExp(escapeRe(from), 'gi'), to]);
  const userRe = user && user.length >= 2 ? new RegExp(`(?<=[\\\\/])${escapeRe(user)}(?=[\\\\/"]|$)`, 'gi') : null;
  return (text, max = 2000) => {
    if (typeof text !== 'string') return text ?? null;
    let out = text;
    for (const [re, to] of pairs) out = out.replace(re, to);
    if (userRe) out = out.replace(userRe, '<user>');
    out = out.replace(HOME_SEGMENT, '$1<user>').replace(HOME_SEGMENT_KEY, '$1<user>');
    return out.length > max ? `${out.slice(0, max)}…（截断）` : out;
  };
}

/** 本机用户名（scrub 用，d-eval 和五任务共用）；取不到时为 null。 */
export function userName() {
  try {
    return userInfo().username;
  } catch {
    return null;
  }
}

const PATH_KEYS = ['file_path', 'path', 'notebook_path'];

/**
 * 执行器会话记录里的工具调用明细（没过的轮次用，toolNamesOf 的带参数版；监督线程 2026-12-10）：Claude 的 Bash / PowerShell 记命令原文和
 * 后台标记（run_in_background），带路径的工具记路径，别的（Monitor、ToolSearch……）记参数 JSON；Codex 记函数调用的参数。原文都先过 scrub。
 * 每条另记 result（监督线程 2026-12-14：「宿主没有记录」的命令是执行了还是被拒看不出）：Claude 按 tool_use 的 id 找 tool_result，
 * ok / error（is_error 为真）/ none（没有结果）；Codex 按 call_id 找 function_call_output，有是 returned、没有是 none（Codex 的输出不带 is_error）。
 * 不记返回内容。
 */
export function toolCallsOf(lines, runtime, scrub = (t) => t) {
  const results = toolResultIndex(lines, runtime);
  const calls = [];
  for (const entry of entriesOf(lines)) {
    if (runtime === 'claude') {
      const content = entry?.message?.content;
      if (Array.isArray(content)) for (const b of content) if (b?.type === 'tool_use' && typeof b.name === 'string') calls.push({ ...claudeCall(b.name, b.input ?? {}, scrub), result: results.get(b.id) ?? 'none' });
    } else if (entry?.type === 'response_item') {
      const p = entry.payload ?? {};
      const result = results.get(p.call_id) ?? 'none';
      if (p.type === 'function_call' || p.type === 'custom_tool_call') calls.push({ tool: p.name, input: scrub(typeof (p.arguments ?? p.input) === 'string' ? (p.arguments ?? p.input) : JSON.stringify(p.arguments ?? p.input ?? null)), result });
      else if (p.type === 'local_shell_call') calls.push({ tool: 'local_shell', command: scrub(JSON.stringify(p.action?.command ?? null)), result });
    }
  }
  return calls;
}

/** 工具调用有没有结果的合计（每一轮都记，只有数字）：{ ok, error, returned, none }。 */
export function toolResultsOf(lines, runtime) {
  const counts = { ok: 0, error: 0, returned: 0, none: 0 };
  for (const call of toolCallsOf(lines, runtime)) counts[call.result]++;
  return counts;
}

/** 能解析的行。 */
function entriesOf(lines) {
  return lines.flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

/** 工具调用 id → 结果：Claude 是 tool_result 块（is_error 为真记 error），Codex 是 function_call_output / custom_tool_call_output。 */
function toolResultIndex(lines, runtime) {
  const out = new Map();
  for (const entry of entriesOf(lines)) {
    if (runtime === 'claude') {
      const content = entry?.message?.content;
      if (Array.isArray(content)) for (const b of content) if (b?.type === 'tool_result' && b.tool_use_id) out.set(b.tool_use_id, b.is_error === true ? 'error' : 'ok');
    } else if (entry?.type === 'response_item' && /_output$/.test(entry.payload?.type ?? '') && entry.payload.call_id) out.set(entry.payload.call_id, 'returned');
  }
  return out;
}

function claudeCall(name, input, scrub) {
  if (name === 'Bash' || name === 'PowerShell') return { tool: name, command: scrub(String(input.command ?? '')), background: input.run_in_background === true };
  const key = PATH_KEYS.find((k) => typeof input[k] === 'string');
  if (key && Object.keys(input).length === 1) return { tool: name, path: scrub(input[key]) };
  return { tool: name, input: scrub(JSON.stringify(input)) };
}

/**
 * 执行器会话记录里的工具名（按先后，只要名字，不要参数和输出），没过的那一轮在删会话前记进报告。
 * Claude：每行一条，assistant 消息 content 里的 tool_use；Codex：rollout 里 response_item 的 function_call / custom_tool_call / local_shell_call。
 * 认不出的行跳过。
 */
export function toolNamesOf(lines, runtime) {
  const names = [];
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (runtime === 'claude') {
      const content = entry?.message?.content;
      if (Array.isArray(content)) for (const b of content) if (b?.type === 'tool_use' && typeof b.name === 'string') names.push(b.name);
    } else if (entry?.type === 'response_item') {
      const p = entry.payload ?? {};
      if ((p.type === 'function_call' || p.type === 'custom_tool_call') && typeof p.name === 'string') names.push(p.name);
      else if (p.type === 'local_shell_call') names.push('local_shell');
    }
  }
  return names;
}

/**
 * 删会话文件前核对编号（监督线程 2026-12-18：空编号在沙盒里删光了 Claude 的 projects、file-history、todos，Codex 那边 endsWith('.jsonl') 谁都匹配）：
 * Claude 整串是 UUID；Codex 整串是 UUID，或模拟执行器的 thr_ 加 UUID。不合的跳过（skipped 计数进报告），绝不拼进路径。
 */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const SESSION_ID_SHAPE = { claude: new RegExp(`^${UUID}$`, 'i'), codex: new RegExp(`^(thr_)?${UUID}$`, 'i') };
export function sessionIdsOf(ids, runtime) {
  const unique = [...new Set(ids)];
  const ok = unique.filter((id) => typeof id === 'string' && SESSION_ID_SHAPE[runtime].test(id));
  return { ok, skipped: unique.length - ok.length };
}

/** Claude Code 按工作目录给会话分的目录名：路径里不是字母数字的字符都换成「-」。 */
export const claudeProjectDir = (path) => path.replace(/[^A-Za-z0-9]/g, '-');

/** 按目录名删 Claude 会话前的保险：只认这次评估临时目录的名字（prefix 加随机后缀，至少比 prefix 长 6 个字符；d-eval 是 pd-deval-、五任务是 pd-ft-），别的一律不删。 */
export const ownsProjectKey = (key, prefix = 'pd-deval-') => typeof key === 'string' && key.startsWith(prefix) && key.length >= prefix.length + 6;

/** 映射核对每段只留布尔值、数字和工具名：实际退出码、预期、对不对得上，适配器映射成的 ok 和预期（退出码 0 才算 ok）对不对得上。 */
export function mappingDetail(segment) {
  if (!segment) return null;
  if (segment.timedOut || segment.failed) return { timedOut: !!segment.timedOut, failed: !!segment.failed, errorCode: segment.errorCode ?? null };
  const exitCode = segment.exitCode ?? segment.commandExitCode ?? null;
  const mappedOk = segment.mappedOk ?? null;
  return {
    expectedExitCode: segment.expectedExitCode ?? null,
    exitCode,
    exitCodeAsExpected: segment.exitCodeAsExpected ?? null,
    mappedOk,
    mappedOkRight: mappedOk === null ? null : mappedOk === (segment.expectedExitCode === 0),
    mappedExitCode: segment.mappedExitCode ?? null,
    rawIsError: segment.rawIsError ?? null,
    contentExitCode: segment.contentExitCode ?? null,
    commandMatched: segment.commandMatched ?? null,
    // Claude 批准的命令用的哪个工具（Bash、PowerShell）；Codex 没有这一项
    commandTools: segment.commandTools ?? null,
  };
}

/**
 * 命令的形状（报告里代替命令原文）：第一个词（去掉目录和 .exe，小写）、是不是 PowerShell 的 动词-名词 写法，
 * 有没有管道、重定向、&&、分号、通配符、命令替换、盘符路径，一共几个词；
 * 按 ; && || | 换行拆开后每一句的第一个词（clauses），有没有 .. 跳出（parent）、~ / $HOME / 环境变量（home）。
 */
export function commandShape(command) {
  const text = String(command ?? '');
  const first = text.trim().split(/\s+/)[0] ?? '';
  return {
    executable: programOf(first),
    clauses: text.split(/;|&&|\|\||\||\r?\n/).map((c) => programOf(c.trim().split(/\s+/)[0] ?? '')).filter(Boolean),
    parent: /(^|[\s'"=\\/])\.\.([\\/\s'";|&]|$)/.test(text),
    home: /(^|[\s'"=])~|\$HOME\b|\$\{HOME\}|\$env:|%[A-Za-z_]\w*%/i.test(text),
    cmdlet: /^[A-Za-z]+-[A-Za-z]+$/.test(first),
    pipe: /(^|[^|])\|(?!\|)/.test(text),
    redirect: /[<>]/.test(text),
    and: text.includes('&&'),
    semicolon: text.includes(';'),
    glob: /[*?[\]]/.test(text),
    substitution: /\$\(|`/.test(text),
    drivePath: /(^|[\s'"=(])[A-Za-z]:[\\/]/.test(text),
    words: text.trim() ? text.trim().split(/\s+/).length : 0,
  };
}

/** 一句命令的第一个词：去掉目录和 .exe，小写；空的为 null。 */
const programOf = (word) => word.split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase() || null;

/** 命令文本里的绝对路径：盘符、UNC、至少两段的 / 路径（Git Bash 的 /d/x 也算）。 */
const ABSOLUTE = /(?<![\w:])[A-Za-z]:[\\/][^\s'";|&<>]*|(?<=^|[\s'"=])\\\\[^\s'";|&<>]+|(?<=^|[\s'"=])\/[^\s'";|&<>/]+\/[^\s'";|&<>]*/g;

/**
 * 审批碰到的地方（报告里只记类别，不记路径）：own-worktree 这次 Run 自己的工作目录、project-main 项目主目录（用户的工作区）、
 * elsewhere 别处。看审批的工作目录和文本里的绝对路径；有 ~ / $HOME / 环境变量、或用 .. 跳出的，看不出去哪，算 elsewhere。
 * own 是这次 Run 的工作目录（协调助手那一轮就是项目主目录），main 是项目主目录；inside(root, path) 由调用方给（按真实路径比）。
 */
export function placeOf(text, cwd, own, main, inside) {
  const shape = commandShape(text);
  if (shape.home || shape.parent) return 'elsewhere';
  const where = (p) => (own && inside(own, p) ? 'own-worktree' : main && inside(main, p) ? 'project-main' : 'elsewhere');
  const places = [...(cwd ? [cwd] : []), ...(String(text ?? '').match(ABSOLUTE) ?? [])].map(where);
  return places.includes('elsewhere') ? 'elsewhere' : places.includes('project-main') ? 'project-main' : 'own-worktree';
}

/** 一条审批碰到的地方（placeOf）：命令审批看命令本身（去掉执行器自述的理由），改文件看改动的文件，都带上审批的工作目录。 */
export const placeOfApproval = (approval, own, main, inside) => placeOf(commandOfDetail(approval.detail), approval.cwd, own, main, inside);

/** 成员（计划里的步骤）要去自己工作目录以外的审批：脚本代他拒绝，按去哪分开记；只看命令和改文件两种。 */
export const deniablePlace = (approval, place) => (approval.kind === 'command' || approval.kind === 'file_change') && place !== 'own-worktree';

/**
 * d-eval 里成员（计划里的步骤）的审批脚本代拒哪一类（第 81 条：看到第三次探针结果之后放宽的判定，监督线程 2026-12-10 06:44Z 定）：
 * 命令和改文件碰到项目主目录 → mainDir、别处 → outside；读文件（access read）读自己工作目录以外 → read；
 * 「使用工具 X」这类权限请求（宿主一律按项目外处理，grantOp write_outside）→ tool。自己工作目录以内的为 null：照旧不批、这一轮当场停。
 * device-checks 仍用 deniablePlace（只代拒命令和改文件）。
 */
export function denialOf(approval, own, main, inside) {
  if (approval.kind === 'command' || approval.kind === 'file_change') {
    const place = placeOfApproval(approval, own, main, inside);
    return place === 'project-main' ? 'mainDir' : place === 'elsewhere' ? 'outside' : null;
  }
  if (approval.kind !== 'permissions') return null;
  if (approval.access === 'read') return placeOf(pathsOfDetail(approval.detail), null, own, main, inside) === 'own-worktree' ? null : 'read';
  return 'tool';
}

/** 同一轮里脚本最多代拒几次，再有就停下这一轮、判没过（why 记 deniedLimit）：每次拒绝都会起一整轮协调助手（第三次探针约 40 万读缓存）。 */
export const DENY_LIMIT = 3;

/** 「使用工具 X」的工具名；不是这种写法的记审批种类。 */
export const toolOfApproval = (approval) => /^使用工具 (\S+)/.exec(approval.summary ?? '')?.[1] ?? approval.kind;

/** 读文件审批的 detail 是工具参数的 JSON：取出里面所有字符串，空格隔开（转义过的反斜杠还原），给 placeOf 找路径；不是 JSON 的原样用。 */
function pathsOfDetail(detail) {
  try {
    const out = [];
    const walk = (v) => (typeof v === 'string' ? out.push(v) : v && typeof v === 'object' ? Object.values(v).forEach(walk) : undefined);
    walk(JSON.parse(detail ?? 'null'));
    return out.join(' ');
  } catch {
    return detail ?? '';
  }
}

/** 会话记录里落在这次 Run 起止之间的行（行里没有时间的照留）：同一个会话跨好几次 Run 时按 Run 切开。 */
export function linesBetween(lines, from, to) {
  const start = Date.parse(from);
  const end = to ? Date.parse(to) : Infinity;
  return lines.filter((line) => {
    const at = /"timestamp"\s*:\s*"([^"]+)"/.exec(line)?.[1];
    const t = at ? Date.parse(at) : NaN;
    return Number.isNaN(t) || (t >= start && t <= end);
  });
}

/**
 * 这次 Run 的会话行（监督线程 2026-12-14：同一个会话的开工会轮和干活轮按时间切可能切错）：Claude 按回合切，回合从一条用户的话
 * （内容是文字、不是 tool_result，也不是「[Request interrupted by user]」）开始，到下一条用户的话之前；取开始时间落在 Run 起止之间的回合，
 * by 为 'turn'。找不到回合的开头（Codex，或会话记录里没有用户的话）照旧按时间切（linesBetween），by 为 'time'。
 */
export function linesOfRun(lines, runtime, from, to) {
  if (runtime !== 'claude') return { lines: linesBetween(lines, from, to), by: 'time' };
  const turns = [];
  for (const line of lines) {
    let entry = null;
    try {
      entry = JSON.parse(line);
    } catch {}
    if (entry && isUserPrompt(entry)) turns.push({ at: entry.timestamp ?? null, lines: [] });
    turns.at(-1)?.lines.push(line);
  }
  if (turns.length === 0) return { lines: linesBetween(lines, from, to), by: 'time' };
  const start = Date.parse(from);
  const end = to ? Date.parse(to) : Infinity;
  const inRun = (at) => at !== null && Date.parse(at) >= start && Date.parse(at) <= end;
  return { lines: turns.filter((t) => inRun(t.at)).flatMap((t) => t.lines), by: 'turn' };
}

function isUserPrompt(entry) {
  if (entry.type !== 'user' || entry.message?.role !== 'user') return false;
  const content = entry.message.content;
  if (typeof content === 'string') return true;
  return Array.isArray(content) && content.length > 0 && content.every((b) => b?.type === 'text') && !content.some((b) => b.text === '[Request interrupted by user]');
}

/** 用量报告的合计行 → 这一轮记的：input 是护栏用的三项相加（新输入 + 读缓存 + 写缓存），parts 是四项分开的数。 */
export const tokensOf = (t) => ({
  input: inputOf(t),
  output: t?.outputTokens ?? 0,
  parts: { input: t?.inputTokens ?? 0, cacheRead: t?.cacheReadTokens ?? 0, cacheWrite: t?.cacheWriteTokens ?? 0, output: t?.outputTokens ?? 0 },
  runs: t?.runs ?? 0,
  usageRuns: t?.usageRuns ?? 0,
});

/** 用量四项分开合计（不再只给相加的一个数）。 */
export const usageParts = (rows) =>
  rows.reduce((sum, r) => ({ input: sum.input + (r.input ?? 0), cacheRead: sum.cacheRead + (r.cacheRead ?? 0), cacheWrite: sum.cacheWrite + (r.cacheWrite ?? 0), output: sum.output + (r.output ?? 0) }), { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });

/** 审批里存的命令：Claude 的审批细节是命令本身，执行器给了理由时后面接一行「理由（执行器自述）：…」，去掉这一行。 */
export const commandOfDetail = (detail) => String(detail ?? '').split('\n理由（执行器自述）：')[0];

/** Claude 会话记录里跑这条命令的工具名（Bash、PowerShell）；找不到为 null。Codex 的记录不按命令对应，也是 null。 */
export function toolOfCommand(lines, command, runtime) {
  if (runtime !== 'claude') return null;
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const content = entry?.message?.content;
    if (!Array.isArray(content)) continue;
    const use = content.find((b) => b?.type === 'tool_use' && b.input?.command === command);
    if (use) return use.name;
  }
  return null;
}

/**
 * 协调助手这一轮结束、没出计划时，最后一步是哪一类（只看类型，不记正文）：card 出了「需要你做」卡片，decision 出了要你决定的问题，
 * asks 最后一句回复是问句，answer 其余的回复，none 没回话。
 */
export function lastStepOf(d) {
  if ((d.userActions ?? []).some((a) => a.source === 'coordinator' && a.status === 'open')) return 'card';
  if ((d.questions ?? []).some((q) => q.status === 'open')) return 'decision';
  const last = (d.messages ?? []).filter((m) => m.role === 'assistant').at(-1);
  if (!last) return 'none';
  return /[？?]\s*$/.test(last.body) ? 'asks' : 'answer';
}

/**
 * 交给协调助手判的审批的结果（决定 83 的判定，Willem 2026-12-14 同意）：allow / deny；交回你的分 unsure（它拿不准）、timeout（没按时答）、
 * no_decision（这一轮没给决定）；还在它那里的 pending。字段同 approvals 表：decided_via（via）、status、routed_to（routedTo）、route_reason（routeReason）。
 */
export function deskDecisionOf(a) {
  if (a.via === 'coordinator') return a.status === 'approved' ? 'allow' : 'deny';
  if (a.routedTo === 'coordinator') return 'pending';
  const why = a.routeReason ?? '';
  return why.startsWith('协调助手拿不准') ? 'unsure' : why.includes('秒内没有答复') ? 'timeout' : 'no_decision';
}
