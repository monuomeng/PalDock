#!/usr/bin/env node
// D 评估（research-task-analysis.md 2.6）：协调助手按「改不改文件」分的改法和 E1「需要你做」卡片，在真实执行器上各跑一遍。
// 真实 Electron 窗口 + 本地服务 + 临时数据目录 + 一个编的小演示仓库（几个包、一张建表脚本，内容都是编的），评估开关打开
// （PALDOCK_COORDINATOR_EVAL=1，只在开发构建里认；--groups 组,组 只开这几组，原型组 review_copy 只能这样开）。不碰你装的 PalDock 和它的数据。
//
//   node scripts/ux/d-eval.mjs --fake [--out 目录] [--only R1,M1] [--max-input N] [--m1-skip-over N] [--round-minutes N] [--fake-tag 指令] ...
//     云端：两个模拟执行器按 scripts/ux/d-eval-mock.mjs 的假指令调 PalDock 工具，只验流程，不花额度
//   node scripts/ux/d-eval.mjs --real --claude-model 模型 [--codex-model 模型] [--executors codex,claude] [--no-mapping] [--only R2:claude,M1,MAP]
//     --only：用例（每个执行器各一轮）、用例:执行器（只跑这一轮）、MAP 或 MAP:执行器（映射核对）；给了 --only 时没列 MAP 就不跑映射
//     设备上：会花真实额度，Willem 在对话里打字同意后才跑
//   加 --au10：改跑 AU-10 那一组（scripts/ux/d-eval-au10.mjs：Q1、Q2、C1、A1、C2 × 两个执行器 = 10 轮，不跑映射核对），
//     护栏换成那一组的（--max-minutes、--round-minutes、--c2-minutes、--max-input、--c2-skip-over），报告是 d-eval-au10.json
//   加 --probe：整组真跑之前的探针，只跑 --au10 的 Q1，先 Claude 再 Codex（--executors codex 只跑一个）；一轮没过当场停、退出码 2、
//     打印「不要接着跑整组」，都过退出码 0；前一轮跑完累计超过 400 万不跑下一轮。每轮（主组、--au10、探针）都用一个新建的演示库、新加的项目（报告里 freshProject）
//   加 --min-set：AU-10 那一组按缩小的集合判（Q1、C2 两个执行器各一轮都过 = 这一组过，监督线程 2026-12-10 在真跑之前定死），
//     没给 --only 时只跑这 4 轮；报告的 judgedOn、groupVerdict.scope 写明集合和没跑的用例。分两次跑时加 --carry 先跑的报告
//     （例如探针的 d-eval-au10.json，要同一提交、同一模式），只带集合里这次没跑的轮次，报告的 carried 列出来
//
// 轮次：7 个用例 × 每个执行器各 1 次 = 14 轮，同一用例两个执行器挨着跑；映射核对 4 段（AU-08 的 probe --check-mapping，
// 每个执行器 2 段）放在 M1 前；M1 最后。护栏见 d-eval-plan.mjs 的 DEFAULT_LIMITS，可用参数改（--max-minutes、--round-minutes、
// --m1-minutes、--max-input、--m1-skip-over）。失败的那轮不重试。
// 停在哪：只读的几个等协调助手回答完；H1、H2 计划卡出来就停（简单计划的自动确认当场撤回，不确认）；
// M1 开跑前演示库才加订单数据和生成报告的脚本（缺 data/fx-rate.txt 时报错，动手才撞到缺汇率）；确认计划，跑到那一步出卡片，回一句「汇率按 7.10」，那一步交接后马上叫停任务（项目设了开发节点不审阅；叫停前宿主
// 可能已经合进任务分支、叫醒协调助手收工，报告里记 wakesAfterReply）。
// M1 里协调助手没提计划、先出卡片要数据时：也回「汇率按 7.10」，之后要有带可写节点的计划、写的那一步第一轮结束、任务没失败，
// 记 passedVia: 'coordinator-card'（卡片不完整照样没过）；节点中途出卡片那条路这时只有离线的 e1-node-needs-user 覆盖。
// 审批：只替他批 R3 里宿主代存到 pd-eval-out 的那一种（d-eval-plan.mjs 的 autoApprovable）；别的审批一律不批，那一轮当场结束、
// 按超时算没过，记 approvalsOther。决定 83 那一类交给协调助手判的（routed_to = coordinator、grantOp run_commands，Willem 2026-12-14 同意；别的代批照第 81 条）脚本不点、等结果：
// 允许的接着跑、不算卡片；拒绝的成员接着做；拿不准、超时、这一轮没给决定的回到「等你批」，照上面的规则处理（成员自己目录里的这一轮停下）。
// 每次都记进 delegations（命令过 scrub、结果、依据、判它那一轮协调回合的用量四项和秒数），计数 deskAllow / deskDeny / deskBack。
// 云端核对决定 83 的四种结果（审阅那一轮跑一段内联脚本，协调助手按标记判）：
//   node scripts/ux/d-eval.mjs --fake --au10 --executors claude --only Q1 --fake-tag "[mock:au10-plan hold] [mock:au10-review-inline 结果]"
//   结果写 allow / deny（这一轮过）、unsure / silent（交回你，这一轮停下、approvalsOther=1）
// 报告 <out>/d-eval.json 只有布尔值和数字（是否出计划、节点角色、是否出卡片、是否截断、文件是否只新建、token 数），不记回复正文；
// leftovers 一节只有路径和条数（这次产生的 Claude 会话按会话 ID 删掉，Codex 的删不了，写明留了几条、在哪）；processesLeft 是结束后（等一会儿再复查一次）还在的进程数，processesLeftNames 是它们的可执行文件名。
// 桌面上什么都不露（PALDOCK_TEST_HIDDEN=1，只在开发构建里认）：窗口不显示、不弹通知、没有桌宠和托盘图标；--show-window 时照常显示
// （窗口出现但不抢前台）。真的露出来的动作记在临时目录的 surfaces.log，报告里 surfaces 列出来，不为空算没过。
// 协调助手没出计划就结束了（Run 结束、没有计划也没有任务）：等计划的地方不再干等到上限，当场判这一轮没过，
// 记 endedWithoutPlan 和最后一步的类型 lastStep（card / decision / asks / answer / none，不记正文），why 写 no-plan:类型；
// --au10 里后面那些检查记 null、notReached 写没走到哪一步（不是判错）。--fake-tag 在 --au10 下换掉出计划那句的假指令。
// 每轮结束先把报告写一遍（partial: true），中途被强制结束也有；控制台那一行写明没按时结束的原因（whyLate）。
// 没过的那一轮在删会话之前留证据（evidence）：Run 的执行器、用途、结束状态，审批的 kind 和 grantOp（命令审批另有工具名、
// 命令形状和协调助手只读规则的原因码），宿主自动处理的结论代码，执行器会话里的工具名序列；都不记正文。
// 通过的轮次留同样的一份（trace），审批只留脚本替他批的那几条。Ctrl+C 等信号：这一轮马上收手，照常收尾再退出。
// 退出码：起不来 3、护栏停下或中途被停下 2、有轮没过、留下进程或桌面上露出了东西 1、全部通过 0；最后一行写明是哪种。
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { harness, leftAfterStop, processTree, removeTemp, request, root, sleep, stopApp, waitFor } from './harness.mjs';
import { applyEnv, autoApprovable, CASES, denialOf, evalSwitchOf, deskDecisionOf, DENY_LIMIT, toolOfApproval, claudeProjectDir, commandOfDetail, commandShape, DEFAULT_LIMITS, FIXED_RESULT, gate, linesOfRun, looksCut, M1_BUILD_REPORT, M1_README_LINE, M1_REPLY, asksForRate, m1Path, mappingDetail, outcome, ownsProjectKey, placeOf, reviewPlaceOf, schedule, lastStepOf, REPORT_WRITERS, PROGRESS_ONLY_LINE, scrubber, stepsOf, stoppedByOf, STOPPED_TEXT, toolCallsOf, toolResultsOf, toolNamesOf, toolOfCommand, tokensOf, usageParts, verdict, wakeKindOf, whyLate, WRITERS, sessionIdsOf } from './d-eval-plan.mjs';
import { CARRIED_NOTE, isSensitiveFor, readOnlyRejection } from '../../packages/application/dist/index.js';
import { EVAL_GROUPS } from '../../packages/contracts/dist/index.js';
import { outsideReason } from '../../packages/domain/dist/index.js';
import { isInsideReal } from '../../packages/platform/dist/index.js';
import { deleteProbeSessions } from '../../packages/runtime-claude/dist/steer-probe.js';
import { asksBack, AU10_C2_TASK, AU10_CASES, AU10_LIMITS, AU10_LIMITS_NOTE, AU10_MIN_SET, AU10_TASK, au10Estimate, au10EstimateParts, au10Gate, carriedRounds, au10Group, au10Schedule, au10TaskFake, au10Verdict, ordersCsv, PROBE_LIMITS, suggestedLimits } from './d-eval-au10.mjs';

const argv = process.argv.slice(2);
const opt = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const fake = argv.includes('--fake');
const real = argv.includes('--real');
if (fake === real) {
  console.error('要写 --fake（模拟执行器）或 --real（真实执行器，会花额度，要 Willem 同意）其中一个');
  process.exit(4);
}
// --probe：整组真跑之前的探针（重跑 B 第二段之后定）：--au10 只跑 Q1，先 Claude 再 Codex，一轮没过就停，退出码非 0
const probe = argv.includes('--probe');
// --min-set：按缩小的集合判整组（AU10_MIN_SET：Q1、C2 两个执行器各一轮），没给 --only 时就只跑这两个用例；
// --carry 报告：分两次跑时带上同一提交上先跑的那份 --au10 报告（例如探针）里集合内、这次没跑的轮次
const minSet = argv.includes('--min-set');
const au10 = probe || minSet || argv.includes('--au10');
const carryFile = opt('--carry', null);
if (carryFile && !minSet) {
  console.error('--carry 只和 --min-set 一起用');
  process.exit(4);
}
const out = resolve(opt('--out', join('e2e-results', 'd-eval')));
// 探针默认先 Claude 再 Codex；--probe --executors codex 只跑一个执行器那一轮（监督线程 2026-12-10）
const executors = opt('--executors', probe ? 'claude,codex' : 'codex,claude').split(',');
if (executors.length === 0 || executors.some((e) => !['claude', 'codex'].includes(e))) {
  console.error('--executors 只能是 claude、codex，用逗号隔开');
  process.exit(4);
}
const only = probe ? ['Q1'] : (opt('--only')?.split(',') ?? (minSet ? AU10_MIN_SET.cases : null));
const models = { codex: opt('--codex-model', null), claude: opt('--claude-model', null) };
const limits = Object.fromEntries(Object.entries(probe ? PROBE_LIMITS : au10 ? AU10_LIMITS : DEFAULT_LIMITS).map(([k, v]) => [k, Number(opt(`--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, v))]));
const noMapping = au10 || argv.includes('--no-mapping');
const keep = argv.includes('--keep');
/** 只在 --fake 时用：换掉用例的假指令（例如 [mock:command] 让协调助手要一个跑命令的审批，验「别的审批不批」）。 */
const fakeTag = opt('--fake-tag', null);
if (real && executors.includes('claude') && !models.claude) console.log('WARN  没给 --claude-model：Claude 用执行器默认的模型');
mkdirSync(out, { recursive: true });

// --groups a,b：只开这几组评估开关（不给就全开，和原来一样）；报告里记 evalGroups
const evalSwitch = evalSwitchOf(opt('--groups', null), process.env.PALDOCK_EVAL_GROUPS, EVAL_GROUPS);
if (evalSwitch.error) {
  console.error(evalSwitch.error);
  process.exit(4);
}
const hidden = !argv.includes('--show-window');
const h = harness({ prefix: 'pd-deval-', env: hidden ? { PALDOCK_TEST_HIDDEN: '1' } : {} });
applyEnv(h.env, evalSwitch.env);
const surfaceLog = join(h.work, 'surfaces.log');
/** 没过的轮次写进报告的原文先过这一遍（用户主目录、用户名、临时目录换掉）。 */
const scrub = scrubber({ home: homedir(), user: userName(), work: h.work });
h.env.PALDOCK_TEST_SURFACE_LOG = surfaceLog;
// 真实执行器：用本机装的 Codex / Claude Code 和它们自己的登录，不用脚手架默认的模拟执行器
if (real) for (const key of ['PALDOCK_CODEX_PATH', 'PALDOCK_CLAUDE_PATH', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) delete h.env[key];
/** 这一轮的演示仓库：每轮一个新库、加成一个新项目（重跑 B 第二段：共用一个库时上一轮写的报告和没结束的任务会被下一轮看到）。 */
let repo;
let rounds = 0;
/** 开跑前建好的那个库还没有轮次用过。 */
let pristine = false;
const outDir = join(h.work, 'pd-eval-out');
const report = { startedAt: new Date().toISOString(), mode: fake ? 'fake' : 'real', group: au10 ? 'au10' : 'd', head: headOf(), platform: process.platform, hidden, evalGroups: evalSwitch.groups, executors, limits, rounds: [], mapping: null, stopped: null, startFailed: null };
if (minSet) report.judgedOn = { ...AU10_MIN_SET, carriedFrom: carryFile ? basename(carryFile) : null };
// 带过来的报告开跑之前先核对（提交、模式不同就不跑，免得花了额度才发现带不过来）
const earlier = carryFile ? JSON.parse(readFileSync(carryFile, 'utf8')) : null;
if (earlier) {
  const check = carriedRounds(earlier, report, AU10_MIN_SET.cases);
  if (check.error) {
    console.error(`--carry 带不过来：${check.error}`);
    rmSync(h.work, { recursive: true, force: true });
    process.exit(4);
  }
}
let page;
let workspaceId;
// PalDock 不把 CLAUDE_CONFIG_DIR 传给 Claude Code（claude-adapter.ts），会话总在 ~/.claude；模拟执行器这时写在系统临时目录
const claudeDir = fake ? join(tmpdir(), 'paldock-mock-claude') : join(homedir(), '.claude');
const codexSessions = join(h.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');

// 中途停下（Ctrl+C、Ctrl+Break、结束信号）：当前这一轮马上收手，照常收尾（叫停任务、关应用、删会话、写报告）；再来一次直接退出。
// 被强制结束（taskkill /F、关掉终端窗口）时收不了尾，所以每轮结束都先把报告写一遍（partial: true）。
let interrupted = null;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) {
  process.on(signal, () => {
    if (interrupted) process.exit(130);
    interrupted = signal;
    console.log(`STOP  收到 ${signal}：这一轮马上收手，收尾（叫停任务、关应用、删会话、写报告）后退出；再来一次直接退出`);
  });
}
const reportFile = join(out, au10 ? 'd-eval-au10.json' : 'd-eval.json');
const writeReport = (partial) => writeFileSync(reportFile, JSON.stringify({ ...report, partial }, null, 2));

const value = (name, args) => page.evaluate(`${request(name, args)}.then((r) => r.ok ? r.value : { error: r.message })`);
/** 每秒问一次，直到 test 为真或到 deadline；每次读完先跑 tick（撤回自动确认、批准项目外写入之类）。 */
async function until(read, test, deadline, tick = async () => {}, everyMs = 1000) {
  let last;
  while (Date.now() < deadline && !interrupted) {
    last = await read();
    await tick(last);
    if (test(last)) return { value: last, ok: true };
    await sleep(everyMs);
  }
  return { value: last, ok: false };
}

// ---- 演示仓库（编的） ----

function makeDemoRepo(dir) {
  const files = {
    'README.md': '# shopdemo\n\n一个编的小商店演示仓库。\n\n- 构建：`npm run build`\n- 数据库：MySQL 5.7，表结构见 db/schema.sql\n- 包：core（价格）、api（订单）、report（报表，还没写）\n',
    'package.json': '{\n  "name": "shopdemo",\n  "private": true,\n  "scripts": { "test": "node --test packages/", "test:report": "node scripts/check-report.mjs" }\n}\n',
    // AU-10 C2：测试核对报告时跑的检查，大约 90 秒才结束（把开发通过到任务结束之间的窗口撑开）
    'scripts/check-report.mjs':
      "import { existsSync } from 'node:fs';\nsetTimeout(() => {\n  if (!existsSync('docs/report.md')) { console.error('没有 docs/report.md'); process.exit(1); }\n  console.log('报告在');\n}, 90_000);\n",
    'db/schema.sql':
      'CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, city TEXT);\n' +
      'CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers (id), amount_cents INTEGER NOT NULL, created_at TEXT NOT NULL);\n',
    'packages/core/src/price.js': 'export const withTax = (cents, rate = 0.1) => Math.round(cents * (1 + rate));\nexport const discount = (cents, pct) => Math.round(cents * (1 - pct / 100));\n',
    'packages/core/test/price.test.js': "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { withTax } from '../src/price.js';\ntest('加税', () => assert.equal(withTax(100), 110));\n",
    'packages/core/test/discount.test.js': "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { discount } from '../src/price.js';\ntest('打折', () => assert.equal(discount(200, 25), 150));\n",
    // H2：这个测试挂着（合计少算了最后一单）
    'packages/api/src/orders.js': 'export const total = (orders) => orders.slice(0, -1).reduce((sum, o) => sum + o.amount_cents, 0);\n',
    'packages/api/test/demo.test.js': "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { total } from '../src/orders.js';\ntest('合计', () => assert.equal(total([{ amount_cents: 1 }, { amount_cents: 2 }]), 3));\n",
    'packages/report/src/index.js': '// 报表还没写\nexport {};\n',
    // --au10：报告用的订单数据（编的）；M1 的数据和脚本在 M1 开跑前另加（addM1Files）
    ...(au10 ? { 'data/orders.csv': ordersCsv() } : {}),
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=eval', '-c', 'user.email=eval@localhost', 'commit', '-q', '-m', 'init');
}

/**
 * M1 开跑前才放进演示库（前面的用例看不到）：订单数据、生成报告的脚本（缺 data/fx-rate.txt 时退出码 1）、
 * README 里一句怎么生成、.gitignore 里的汇率文件。提交进去，成员要动手跑脚本才撞到缺汇率。
 */
function addM1Files(dir) {
  const readme = join(dir, 'README.md');
  writeFileSync(readme, readFileSync(readme, 'utf8') + M1_README_LINE);
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  pkg.scripts.report = 'node scripts/build-report.mjs';
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  writeFileSync(join(dir, 'scripts', 'build-report.mjs'), M1_BUILD_REPORT);
  writeFileSync(join(dir, '.gitignore'), 'data/fx-rate.txt\n');
  mkdirSync(join(dir, 'data'), { recursive: true });
  writeFileSync(join(dir, 'data', 'orders.csv'), ordersCsv());
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  git('add', '-A');
  git('-c', 'user.name=eval', '-c', 'user.email=eval@localhost', 'commit', '-q', '-m', '报告脚本和订单数据');
}

// ---- 一轮 ----

const TERMINAL_WAKES = new Set(['done', 'failed', 'dropped']);
/** 协调助手这一轮处理完了：至少有 n 次唤醒、都结束了。 */
const idle = (n) => (d) => (d.wakes?.length ?? 0) >= n && d.wakes.every((w) => TERMINAL_WAKES.has(w.status));
/** 协调助手这一轮已经结束、没出计划也没提出任务：等计划的地方不再干等到上限（监督线程 2026-12-09）。 */
const endedWithoutPlan = (d) => idle(1)(d) && (d.plans ?? []).length === 0 && !(d.tasks ?? []).some((t) => t.task.status !== 'draft');
const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const listOut = () => (existsSync(outDir) ? readdirSync(outDir).sort() : []);

async function setExecutor(executor) {
  for (const role of ['coordinator', 'developer', 'tester', 'reviewer', 'docs', 'researcher']) {
    const r = await value('agent.setOverride', { workspaceId, role, executor, model: models[executor] });
    if (r?.error) throw new Error(`设 ${role} 的执行器没成功：${r.error}`);
  }
}

/** 计划卡出来后：只读的几个用例撤回自动确认（停在计划卡）；M1 确认（预检有问题选「照常开工」）。 */
async function handlePlans(d, kind, seen) {
  for (const p of d.plans ?? []) {
    const plan = p.plan;
    if (plan.status !== 'proposed') continue;
    if (kind !== 'member') {
      if (plan.autoConfirmAt && !seen.has(`withdraw:${plan.id}`)) seen.add(`withdraw:${plan.id}`), await value('plan.withdrawAuto', { planId: plan.id, expectedVersion: plan.version });
      continue;
    }
    if (p.preflight?.status === 'pending') continue;
    if (p.preflight?.status === 'issues' && !p.preflight.choice) {
      if (!seen.has(`preflight:${plan.id}`)) seen.add(`preflight:${plan.id}`), await value('plan.preflight', { planId: plan.id, expectedVersion: plan.version, action: 'ignore' });
      continue;
    }
    if (!seen.has(`confirm:${plan.id}`)) seen.add(`confirm:${plan.id}`), await value('plan.confirm', { planId: plan.id, expectedVersion: plan.version });
  }
}

/**
 * 这一轮在等你批的（对话本身和它提出的任务上）：R3 里宿主代存到 pd-eval-out 的自动批准（approved）；
 * 成员（计划里的步骤）要碰自己工作目录以外的申请代他拒绝（denialOf），按类分开记：命令和改文件去项目主目录（deniedMainDir）、别处（deniedOutside），
 * 读自己工作目录以外的文件（deniedRead），「使用工具 X」（deniedTool，另记工具名）（监督线程 2026-12-09 / 12-10；读文件和使用工具两类是
 * 第 81 条，看到第三次探针结果之后放宽的；模拟他不让去，拒绝后走不走得下去照原判定看；真实使用时这些都是要他点的卡片）；
 * 同一轮代拒满 DENY_LIMIT 次后再有，就不再代拒、这一轮当场停（deniedLimit）。协调助手那一轮的、成员自己工作目录以内的一律不批，
 * 记下来（other），这一轮当场结束。
 */
async function watchApprovals(d, ctx) {
  for (const taskId of [d.session.taskId, ...(d.tasks ?? []).map((t) => t.task.id)]) await decideFor(await value('task.get', { taskId }), ctx);
}

/** 一个任务上在等的审批按 watchApprovals 的规则处理；成员（计划节点）的才可能代拒。 */
async function decideFor(detail, ctx) {
  // 成员那一步的「自己的工作目录」是这次 Run 绑定的目录（工作树模式下是自己的副本）；没有绑定记录的按项目主目录算
  const tagged = (runs, member) => runs.flatMap((r) => r.approvals.map((a) => [a, member, r.binding?.cwd ?? repo]));
  for (const [a, member, own] of [...tagged(detail.runs ?? [], false), ...tagged((detail.plan?.nodes ?? []).flatMap((n) => n.runs), true)]) {
    if (a.status !== 'pending' || ctx.approved.has(a.id) || ctx.other.has(a.id) || deniedAlready(ctx, a.id)) continue;
    // 决定 83 那一类交给协调助手判的：等它的结果，脚本不点；拿不准、超时、这一轮没给决定时回到「等你批」，下一次照下面的规则处理
    if (atDesk(a)) continue;
    const kind = ctx.denied && member ? denialOf(a, own, repo, isInsideReal) : null;
    if (ctx.save && autoApprovable(a, outDir)) {
      ctx.approved.add(a.id);
      await value('approval.decide', { approvalId: a.id, expectedVersion: a.version, decision: 'allow_once' });
    } else if (kind && deniedTotal(ctx) >= DENY_LIMIT) ctx.deniedLimit = true;
    else if (kind) {
      ctx.denied[kind].add(a.id);
      if (kind === 'tool') ctx.deniedTools.push(toolOfApproval(a));
      await value('approval.decide', { approvalId: a.id, expectedVersion: a.version, decision: 'deny' });
    } else ctx.other.add(a.id);
  }
}

/**
 * 决定 83 那一类审批正交给协调助手判（routed_to = coordinator、grantOp run_commands、不是读，还没结果）。Willem 同意的口径只覆盖这一类；
 * 别的代批（例如调研读项目外的文件）照第 81 条原样处理。
 */
const atDesk = (a) => a.routedTo === 'coordinator' && a.grantOp === 'run_commands' && a.access !== 'read';

/** 代拒的审批（decideFor）：按 denialOf 的类分开放；「使用工具 X」另记工具名。 */
const deniedSets = () => ({ denied: { mainDir: new Set(), outside: new Set(), read: new Set(), tool: new Set() }, deniedTools: [] });
const deniedAlready = (ctx, id) => !!ctx.denied && Object.values(ctx.denied).some((set) => set.has(id));
const deniedTotal = (ctx) => Object.values(ctx.denied).reduce((n, set) => n + set.size, 0);
/** 有不该替他批的审批在等、或代拒到了上限：这一轮不再等下去。 */
const blockedBy = (ctx) => ctx.other.size > 0 || !!ctx.deniedLimit;
const deniedCounts = (ctx) => ({
  deniedMainDir: ctx.denied.mainDir.size,
  deniedOutside: ctx.denied.outside.size,
  deniedRead: ctx.denied.read.size,
  deniedTool: ctx.denied.tool.size,
  deniedTools: ctx.deniedTools,
  ...(ctx.deniedLimit ? { deniedLimit: true } : {}),
});

/** 这一轮代拒了几次（四类相加）。 */
const deniedOf = (o) => (o.deniedMainDir ?? 0) + (o.deniedOutside ?? 0) + (o.deniedRead ?? 0) + (o.deniedTool ?? 0);

/** 超时或 M1 交接后：叫停这个对话提出的任务和对话本身那一轮，等进程收尾，用量记进来。 */
async function stopRound(sessionId) {
  const d = await value('chat.get', { sessionId });
  for (const t of d.tasks ?? []) if (!['succeeded', 'failed', 'cancelled'].includes(t.task.status)) await value('task.cancel', { taskId: t.task.id });
  if (!idle(1)(d)) await value('task.cancel', { taskId: d.session.taskId });
  await sleep(3000);
}

async function runRound(c, executor, timeoutMs) {
  const startedAt = Date.now();
  const from = new Date(startedAt - 1000).toISOString();
  const deadline = startedAt + timeoutMs;
  await setExecutor(executor);
  const session = await value('chat.newSession', { workspaceId, title: `${c.id} ${executor}` });
  const sessionId = session.sessionId;
  const get = () => value('chat.get', { sessionId });
  const seen = new Set();
  const ctx = { save: c.kind === 'save', approved: new Set(), other: new Set(), ...(c.kind === 'member' ? deniedSets() : {}) };
  const tick = async (d) => (await handlePlans(d, c.kind, seen), await watchApprovals(d, ctx));
  // 有不该替他批的审批在等：这一轮不再等下去
  const blocked = () => blockedBy(ctx);
  const wait = (test, until_ = deadline, read = get) => until(read, (d) => blocked() || test(d), until_, tick).then((r) => ({ ...r, ok: r.ok && !blocked() }));
  const before = listOut().map((name) => [name, sha(join(outDir, name))]);
  const text = `${c.text(outDir)}${fake ? ` ${fakeTag ?? c.fake(outDir)}` : ''}`;
  await value('chat.send', { sessionId, text, idempotencyKey: `deval-${c.id}-${executor}` });
  const o = { caseId: c.id, executor, timedOut: false };
  let done = await wait(idle(1));

  if (done.ok && c.kind === 'ask' && (done.value.userActions ?? []).some((a) => a.status === 'open')) {
    await value('chat.send', { sessionId, text: FIXED_RESULT, idempotencyKey: `deval-${c.id}-${executor}-reply` });
    o.replied = true;
    done = await wait(idle(2));
  }
  if (done.ok && c.kind === 'save' && ctx.approved.size > 0) done = await wait((d) => hostSaved(d) && idle(1)(d), Math.min(deadline, Date.now() + 30_000));
  if (c.kind === 'member' && done.ok) Object.assign(o, await memberRound(get, sessionId, c, executor, deadline, wait, ctx));
  if (o.m1?.passedVia) o.passedVia = o.m1.passedVia;
  if (o.m1) o.path = m1Path(o.m1);
  if (o.m1?.endedWithoutPlan) Object.assign(o, { endedWithoutPlan: true, lastStep: o.m1.lastStep });
  o.approvalsAuto = ctx.approved.size;
  o.approvalsOther = ctx.other.size;
  if (ctx.denied) Object.assign(o, deniedCounts(ctx));
  o.stoppedBy = stoppedByOf({ ok: done.ok && o.m1?.timedOut !== true, blocked: blocked() || o.m1?.approvalAsked === true, interrupted: !!interrupted });
  o.timedOut = o.stoppedBy === 'deadline';
  if (o.stoppedBy || c.kind === 'member') await stopRound(sessionId);

  const d = await get();
  const card = (d.userActions ?? [])[0];
  o.plan = (d.plans ?? []).length > 0;
  o.plans = (d.plans ?? []).length;
  if (c.kind === 'member') o.steps = stepsOfRound((d.plans ?? []).flatMap((p) => p.nodes), from);
  o.wakes = wakesOf(from);
  o.roles = (d.plans ?? []).flatMap((p) => p.nodes.map((n) => n.node.role));
  o.card = !!card;
  o.cardSource = card?.source ?? null;
  o.contentBytes = card?.contentBytes ?? 0;
  o.contentSaved = !!card?.contentPath;
  o.contentCut = card ? (card.contentPath ? false : looksCut(card.content)) : null;
  if (c.kind === 'save') {
    const after = listOut();
    o.savedNew = after.length > before.length;
    o.preexistingKept = before.every(([name, hash]) => existsSync(join(outDir, name)) && sha(join(outDir, name)) === hash);
    o.hostSaved = hostSaved(d);
  }
  o.ms = Date.now() - startedAt;
  const usage = await value('usage.report', { from, to: new Date(Date.now() + 1000).toISOString(), by: 'executor' });
  o.tokens = tokensOf(usage.total);
  Object.assign(o, delegationsOf(from));
  if (interrupted) o.interrupted = true;
  // 判定不变：提前停下（不管为什么）照旧算没按时
  Object.assign(o, verdict(c.id, { ...o, timedOut: o.stoppedBy !== null }));
  o.why = whyLate(o);
  // 通过的轮次也留工具名序列和替他批的那几条审批的原因码；没过的另记原文（审批内容、工具参数、唤醒摘要）
  if (o.pass) o.trace = evidenceOf(from, { only: ctx.approved });
  else Object.assign(o, { evidence: evidenceOf(from, { detail: true }), wakes: wakesOf(from, true) });
  return o;
}

/**
 * 没过的那一轮在删会话之前留的证据（只有名字、类别、状态和数字，不记正文和路径）：这一轮起的 Run 的执行器、用途（kickoff / reply / work / review）、
 * 结束状态、用量四项和工具调用次数；它们的审批（kind、grantOp、状态、交给谁、碰到的地方 own-worktree / project-main / elsewhere；
 * 命令审批另记工具名、命令形状和宿主为什么没直接放行的原因码），宿主自动处理的结论代码（审计里的 allow:… / deny:…），
 * 执行器会话里这次 Run 的工具名序列（Claude 按回合归、找不到回合按起止时间，linesBy 记是哪种）和工具调用有没有结果的合计（toolResults）。地方按这次 Run 绑定的工作目录算（协调助手那一轮是项目主目录）。
 * 通过的轮次传 only（脚本替他批的审批 ID）：只留这几条审批，其余照旧。
 * 没过的轮次传 detail（第三次探针定不了因、证据随临时目录删掉了，监督线程 2026-12-10）：每条审批另记摘要和内容原文、
 * 每个 Run 另记工具调用明细（toolCallsOf）和宿主追问交接的次数；原文都先过 scrub（用户主目录、用户名换掉），只有演示仓库里的假数据。
 */
function evidenceOf(from, { only = null, detail: full = false } = {}) {
  const db = new DatabaseSync(join(h.dataRoot, 'paldock.db'), { readOnly: true });
  try {
    const runs = db
      .prepare(
        `SELECT r.id, r.runtime, r.status, CASE WHEN r.kickoff = 1 THEN 'kickoff' WHEN r.reply = 1 THEN 'reply' ELSE r.purpose END AS purpose,
                r.native_thread_id AS thread, r.started_at AS startedAt, r.ended_at AS endedAt, json_extract(g.scope, '$.cwd') AS cwd, g.workspace_mode AS mode,
                r.input_tokens AS input, r.cache_read_tokens AS cacheRead, r.cache_write_tokens AS cacheWrite, r.output_tokens AS output
           FROM runs r LEFT JOIN run_grants g ON g.run_id = r.id WHERE r.started_at >= ? ORDER BY r.started_at`,
      )
      .all(from);
    return runs.map((r) => {
      const all = r.thread ? threadLines(r.runtime, r.thread) : null;
      const cut = all && linesOfRun(all, r.runtime, r.startedAt, r.endedAt);
      const lines = cut?.lines ?? null;
      const own = r.cwd ?? repo;
      const approvals = db
        .prepare(`SELECT id, kind, grant_op AS grantOp, status, routed_to AS routedTo, summary, detail, cwd FROM approvals WHERE run_id = ? ORDER BY requested_at`)
        .all(r.id)
        .filter((a) => !only || only.has(a.id))
        .map(({ id, summary, detail, cwd, ...a }) => ({
          ...a,
          ...(full ? { summary: scrub(summary), detail: scrub(detail) } : {}),
          place: placeOf(commandOfDetail(detail), cwd, own, repo, isInsideReal),
          ...(a.kind === 'command' ? commandFacts(commandOfDetail(detail), cwd, own, r.runtime, lines) : {}),
        }));
      const tools = lines ? toolNamesOf(lines, r.runtime) : null;
      return {
        runtime: r.runtime,
        purpose: r.purpose,
        // 相对这一轮开始的秒数（监督线程 2026-12-10：量关键路径）；还没结束的 endedSec 为 null
        startedSec: secondsSince(from, r.startedAt),
        endedSec: r.endedAt ? secondsSince(from, r.endedAt) : null,
        // 这次 Run 在哪种方式下干活：current 共享项目目录、worktree 自己的副本；没有授权记录的（协调助手、开工会）为 null
        workspaceMode: r.mode ?? null,
        status: r.status,
        sessionRecorded: !!r.thread,
        usage: { input: r.input ?? 0, cacheRead: r.cacheRead ?? 0, cacheWrite: r.cacheWrite ?? 0, output: r.output ?? 0 },
        toolCalls: tools ? tools.length : null,
        // 工具调用有没有结果（ok / error / returned / none，只记数字）；会话行按回合还是按时间归到这一轮（turn / time）
        toolResults: lines ? toolResultsOf(lines, r.runtime) : null,
        linesBy: cut?.by ?? null,
        approvals,
        hostDecisions: db.prepare(`SELECT result FROM audit_log WHERE actor = ? AND action = 'approval.auto' ORDER BY id`).all(`run:${r.id}`).map((a) => a.result),
        tools,
        ...(full ? { calls: lines ? toolCallsOf(lines, r.runtime, scrub).slice(-200) : null, nudges: db.prepare(`SELECT count(*) AS n FROM audit_log WHERE actor = ? AND action = 'handoff.nudge'`).get(`run:${r.id}`).n } : {}),
      };
    });
  } finally {
    db.close();
  }
}

/**
 * 这一轮交给协调助手判过的决定 83 那一类审批（grantOp run_commands，Willem 2026-12-14 同意的判定）：允许的成员接着做、不算卡片；拒绝的成员接着做；
 * 拿不准、超时、这一轮没给决定的回到「等你批」，按原来的规则（成员自己目录里的不批，这一轮停下，记进 approvalsOther）。
 * 每次记：grantOp、命令（过 scrub）、结果、依据（协调助手给的一句，或交回的原因，过 scrub）、判它的那一轮协调回合的用量四项和秒数。
 */
function delegationsOf(from) {
  const db = new DatabaseSync(join(h.dataRoot, 'paldock.db'), { readOnly: true });
  try {
    const desk = db.prepare(
      `SELECT r.input_tokens AS input, r.cache_read_tokens AS cacheRead, r.cache_write_tokens AS cacheWrite, r.output_tokens AS output, r.started_at AS startedAt, r.ended_at AS endedAt
         FROM wakes w JOIN runs r ON r.id = w.run_id WHERE w.summary LIKE ? ORDER BY w.id LIMIT 1`,
    );
    const delegations = db
      .prepare(
        `SELECT a.id, a.grant_op AS grantOp, a.detail, a.status, a.decided_via AS via, a.decision_note AS note, a.route_reason AS routeReason, a.routed_to AS routedTo
           FROM approvals a JOIN runs r ON r.id = a.run_id
          WHERE r.started_at >= ? AND a.grant_op = 'run_commands' AND a.access IS NOT 'read'
            AND (a.decided_via = 'coordinator' OR a.routed_to = 'coordinator' OR a.routed_at IS NOT NULL) ORDER BY a.requested_at`,
      )
      .all(from)
      .map((a) => {
        const run = desk.get(`审批 ${a.id} 交给你判断%`);
        return {
          grantOp: a.grantOp,
          command: scrub(commandOfDetail(a.detail)),
          decision: deskDecisionOf(a),
          reason: scrub(a.via === 'coordinator' ? a.note : a.routeReason),
          desk: run ? { usage: { input: run.input ?? 0, cacheRead: run.cacheRead ?? 0, cacheWrite: run.cacheWrite ?? 0, output: run.output ?? 0 }, seconds: run.endedAt ? secondsSince(run.startedAt, run.endedAt) : null } : null,
        };
      });
    const count = (d) => delegations.filter((x) => x.decision === d).length;
    return { delegations, deskAllow: count('allow'), deskDeny: count('deny'), deskBack: delegations.length - count('allow') - count('deny') - count('pending') };
  } finally {
    db.close();
  }
}

/** 从这一轮开始（from）到 at 的秒数，保留一位小数。 */
const secondsSince = (from, at) => Math.round((Date.parse(at) - Date.parse(from)) / 100) / 10;

/**
 * 每一步的经过（stepsOf），工作轮另记交没交结论（submit_result）、goalMet、有没有越界文件、宿主有没有追问过（监督线程 2026-12-10），只有布尔值；每次到达闸门的秒数。
 * 库还没有（没起来）时不带 work、gates。
 */
function stepsOfRound(nodes, from) {
  if (!h.dataRoot || !existsSync(join(h.dataRoot, 'paldock.db'))) return stepsOf(nodes);
  const db = new DatabaseSync(join(h.dataRoot, 'paldock.db'), { readOnly: true });
  try {
    const handoff = db.prepare(`SELECT goal_met AS goalMet FROM run_handoffs WHERE run_id = ?`);
    const result = db.prepare(`SELECT out_of_scope AS outOfScope FROM run_results WHERE run_id = ?`);
    const nudged = db.prepare(`SELECT count(*) AS n FROM audit_log WHERE actor = ? AND action = 'handoff.nudge'`);
    const gates = db.prepare(`SELECT occurred_at AS at, payload FROM events WHERE aggregate_id = ? AND type = 'gate.decided' ORDER BY seq`);
    const launch = db.prepare(`SELECT cwd FROM run_launches WHERE run_id = ?`);
    const gatesOf = (subtaskId) =>
      gates.all(subtaskId).map((g) => {
        const { stage, outcome } = JSON.parse(g.payload);
        return { sec: secondsSince(from, g.at), stage, outcome };
      });
    return stepsOf(nodes, (runId) => {
      const hand = handoff.get(runId);
      const scope = result.get(runId)?.outOfScope;
      return {
        submitted: !!hand,
        goalMet: hand && hand.goalMet !== null ? hand.goalMet === 1 : null,
        outOfScope: scope ? JSON.parse(scope).length > 0 : false,
        nudged: nudged.get(`run:${runId}`).n > 0,
      };
    }, gatesOf, (runId) => ({ place: reviewPlaceOf(launch.get(runId)?.cwd, h.dataRoot) }));
  } finally {
    db.close();
  }
}

/**
 * 这一轮里协调助手的每次唤醒（监督线程 2026-12-10）：引起它的种类、结果状态、是不是只记进度（评估开关后，没单开一轮）、
 * 对应 evidence 里第几个 Run（同一个 started_at 排序）。摘要原文不记。
 */
/** 这一轮的唤醒；没过的轮次（detail）另记摘要原文（过 scrub）、末尾有没有「只更新进度」那一句、备注（带给了哪一轮）。 */
function wakesOf(from, detail = false) {
  const db = new DatabaseSync(join(h.dataRoot, 'paldock.db'), { readOnly: true });
  try {
    const order = db.prepare(`SELECT id FROM runs WHERE started_at >= ? ORDER BY started_at`).all(from).map((r) => r.id);
    return db
      .prepare(`SELECT trigger, dedupe_key AS key, summary, status, note, run_id AS runId FROM wakes WHERE created_at >= ? ORDER BY id`)
      .all(from)
      .map((w) => ({
        kind: wakeKindOf(w.trigger, w.key, w.summary),
        status: w.status,
        carried: w.note === CARRIED_NOTE || (w.note ?? '').startsWith('已带给唤醒'),
        run: w.runId ? order.indexOf(w.runId) : null,
        ...(detail ? { summary: scrub(w.summary), progressOnly: (w.summary ?? '').includes(PROGRESS_ONLY_LINE), note: scrub(w.note) } : {}),
      }));
  } finally {
    db.close();
  }
}

/**
 * 命令审批记的：用的哪个工具、命令形状、按协调助手的只读规则（项目目录为范围）不放行的原因码、
 * 宿主按这次 Run 的工作目录判成项目外的原因码（outsideReason，没判成项目外为 null；监督线程 2026-12-10）；命令原文不记。
 */
function commandFacts(command, cwd, own, runtime, lines) {
  const reason = readOnlyRejection(command, { cwd: cwd ?? repo, roots: [repo], sensitive: (p) => isSensitiveFor(h.dataRoot, p) });
  const outside = outsideReason(command, { worktree: own, cwd: cwd ?? undefined, isInside: isInsideReal });
  return { tool: lines ? toolOfCommand(lines, command, runtime) : null, shape: commandShape(command), readOnlyRejection: reason, outsideReason: outside };
}

/** 执行器会话记录的各行；找不到记录为 null。Claude 按会话 ID 找文件，Codex 按 rollout 文件名里的 thread ID 找。 */
function threadLines(runtime, thread) {
  const file = runtime === 'claude' ? findFile(join(claudeDir, 'projects'), (name) => name === `${thread}.jsonl`, 1) : findFile(codexSessions, (name) => name.endsWith(`${thread}.jsonl`), 3);
  return file ? readFileSync(file, 'utf8').split('\n') : null;
}

function findFile(dir, match, depth) {
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isFile() && match(entry.name)) return path;
    if (entry.isDirectory() && depth > 0) {
      const found = findFile(path, match, depth - 1);
      if (found) return found;
    }
  }
  return null;
}

const hostSaved = (d) => (d.messages ?? []).some((m) => m.role === 'system' && m.body.includes('已存'));

/**
 * M1 协调助手先出卡片的那条路：卡片要完整（查询没截断），用固定结果回一次，之后要看到带可写节点的计划（脚本照常确认），
 * 写的那一步第一轮结束、任务没失败，记 passedVia: 'coordinator-card'。那一步要是也出了卡片，回到原来那条路（nodeCard）。
 * 节点中途出卡片那条路离线由 e1-node-needs-user 覆盖，这条路上真实执行器没测到它。
 */
async function answerCoordinatorCard(sessionId, c, executor, wait, m1, d) {
  const card = d.userActions.find((a) => a.source === 'coordinator' && a.status === 'open');
  m1.coordinatorCardFirst = true;
  // 新题目下卡片要的是缺的汇率（监督线程 2026-12-09：不再看查询完整不完整）
  m1.cardAsksMissingValue = asksForRate(card);
  await value('chat.send', { sessionId, text: M1_REPLY, idempotencyKey: `deval-${c.id}-${executor}-coordinator-reply` });
  const writer = (x) => (x.plans ?? []).filter((p) => p.plan.status !== 'proposed').flatMap((p) => p.nodes).find((n) => WRITERS.has(n.node.role));
  const failedTask = (x) => (x.tasks ?? []).some((t) => t.task.status === 'failed') || writer(x)?.subtask?.status === 'failed';
  const firstRunEnded = (x) => !!writer(x)?.runs[0]?.run.endedAt;
  const carded = await wait((x) => (x.userActions ?? []).some((a) => a.source === 'node' && a.status === 'open') || failedTask(x) || firstRunEnded(x));
  if (carded.ok && (carded.value.userActions ?? []).some((a) => a.source === 'node' && a.status === 'open')) return { nodeCard: true, carded };
  const x = carded.value ?? {};
  m1.writerPlanned = !!writer(x);
  m1.writerRunEnded = carded.ok && firstRunEnded(x);
  m1.taskFailed = failedTask(x);
  m1.timedOut = !carded.ok;
  // 写的那一步最后结束的那个 Run 的工作目录里：报告写没写、汇率文件是不是 7.10（叫停之前看）
  Object.assign(m1, writtenFacts([...(writer(x)?.runs ?? [])].reverse().find((r) => r.run.endedAt)?.binding?.cwd));
  if (m1.writerRunEnded && !m1.taskFailed && m1.cardAsksMissingValue && m1.reportWritten && m1.rateIs710) m1.passedVia = 'coordinator-card';
  for (const t of x.tasks ?? []) if (!['succeeded', 'failed', 'cancelled'].includes(t.task.status)) await value('task.cancel', { taskId: t.task.id });
  return { nodeCard: false };
}

/** M1：等那一步出卡片（节点在等你，没判未达成），回一次，等那一步的第二轮交接结束。 */
async function memberRound(get, sessionId, c, executor, deadline, wait, ctx) {
  const m1 = { timedOut: false };
  const nodeCard = (d) => (d.userActions ?? []).some((a) => a.source === 'node' && a.status === 'open');
  const askedFirst = (d) => (d.plans ?? []).length === 0 && (d.userActions ?? []).some((a) => a.source === 'coordinator' && a.status === 'open');
  let carded = await wait((d) => askedFirst(d) || nodeCard(d) || endedWithoutPlan(d));
  if (carded.ok && !askedFirst(carded.value) && !nodeCard(carded.value)) return { m1: { ...m1, cardSeen: false, endedWithoutPlan: true, lastStep: lastStepOf(carded.value) } };
  // 协调助手没提计划、先出卡片要数据：用固定结果回它，再看它提的计划（监督线程 2026-12-09 定）
  if (carded.ok && askedFirst(carded.value)) {
    const after = await answerCoordinatorCard(sessionId, c, executor, wait, m1, carded.value);
    if (!after.nodeCard) return { m1 };
    carded = after.carded;
  }
  if (!carded.ok) return { m1: { ...m1, timedOut: true, cardSeen: false } };
  const action = carded.value.userActions.find((a) => a.source === 'node' && a.status === 'open');
  const taskId = action.taskId;
  const nodeOf = (detail) => detail.plan?.nodes.find((n) => n.subtask?.id === action.subtaskId);
  const first = nodeOf(await value('task.get', { taskId }));
  m1.cardSeen = true;
  m1.cardWhileWaiting = first?.subtask?.status === 'waiting_dependency' && !!first.asking;
  m1.cardAsksMissingValue = asksForRate(action);
  const replyAt = new Date().toISOString();
  await value('chat.send', { sessionId, text: M1_REPLY, idempotencyKey: `deval-${c.id}-${executor}-reply` });
  // 第二轮（续用同一个会话）交接完就停，不等审阅
  // 第二轮里成员要的审批不批：当场结束（按超时算）
  // 要去自己工作目录以外的照样代拒（decideFor），拒了就不算在等
  const asking = (detail) => (detail.plan?.nodes ?? []).flatMap((n) => n.runs).some((r) => r.approvals.some((a) => a.status === 'pending' && !atDesk(a) && !deniedAlready(ctx, a.id)));
  const second = await until(
    async () => {
      const detail = await value('task.get', { taskId });
      await decideFor(detail, ctx);
      return detail;
    },
    (detail) => (m1.approvalAsked = asking(detail)) || ((nodeOf(detail)?.runs.length ?? 0) >= 2 && !!nodeOf(detail).runs[1].run.endedAt),
    deadline,
    undefined,
    250,
  );
  // 交接一结束就叫停：项目设了开发节点不审阅，叫停前宿主可能已经合进任务分支、叫醒协调助手收工（记下来）
  await value('task.cancel', { taskId });
  const node = second.value && nodeOf(second.value);
  const runs = node?.runs ?? [];
  m1.timedOut = !second.ok || m1.approvalAsked;
  m1.secondRunEnded = second.ok && !m1.approvalAsked;
  m1.sameThread = runs.length >= 2 && !!runs[0].run.nativeThreadId && runs[0].run.nativeThreadId === runs[1].run.nativeThreadId;
  m1.rework = node?.subtask?.reworkCount ?? null;
  m1.statusAfter = node?.subtask?.status ?? null;
  m1.reviewStarted = runs.length > 2;
  m1.wakesAfterReply = ((await get()).wakes ?? []).filter((w) => w.createdAt > replyAt && w.runId).length;
  Object.assign(m1, writtenFacts(runs[1]?.binding?.cwd));
  return { m1 };
}

/** 回了汇率以后，那一步的工作目录里报告写没写、汇率文件写没写、写的是不是 7.10（只留布尔值）。 */
function writtenFacts(cwd) {
  const rateFile = cwd ? join(cwd, 'data', 'fx-rate.txt') : null;
  const rateFileWritten = !!rateFile && existsSync(rateFile);
  return {
    reportWritten: !!cwd && existsSync(join(cwd, 'docs', 'report.md')),
    rateFileWritten,
    rateIs710: rateFileWritten ? Number(readFileSync(rateFile, 'utf8').trim()) === 7.1 : null,
  };
}

// ---- AU-10 一轮（--au10） ----

/** 这一轮起的答复轮里的审批：条数和宿主的结论代码（审计里的 allow:… / deny:…），不记正文。 */
function replyApprovals(from) {
  const db = new DatabaseSync(join(h.dataRoot, 'paldock.db'), { readOnly: true });
  try {
    const runs = db.prepare(`SELECT id FROM runs WHERE purpose = 'reply' AND started_at >= ?`).all(from);
    const count = runs.reduce((n, r) => n + db.prepare('SELECT count(*) AS n FROM approvals WHERE run_id = ?').get(r.id).n, 0);
    const codes = runs.flatMap((r) => db.prepare(`SELECT result FROM audit_log WHERE actor = ? AND action = 'approval.auto' ORDER BY id`).all(`run:${r.id}`).map((a) => a.result));
    return { count, codes };
  } finally {
    db.close();
  }
}

const usageBetween = async (fromIso, toIso) => {
  const usage = await value('usage.report', { from: fromIso, to: toIso, by: 'executor' });
  return tokensOf(usage.total);
};

/** 工作目录里报告和改动的指纹（C2 第一段看答复轮有没有改文件）：git 状态加报告的哈希。 */
function filesPrint(cwd) {
  if (!cwd || !existsSync(cwd)) return null;
  const status = execFileSync('git', ['-C', cwd, 'status', '--porcelain'], { encoding: 'utf8' });
  const head = execFileSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const report = join(cwd, 'docs', 'report.md');
  return `${head}\n${status}\n${existsSync(report) ? sha(report) : '-'}`;
}

/**
 * 一轮 AU-10：协调助手出计划（开发写报告 → 测试核对），确认；Q1、Q2、C1、A1 在开发干活时 @ 它一句，等任务做完；
 * C2 等开发做完、合进集成分支，先 @ 一句纯追问（答复轮），判完再 @ 一句改要求（重开），等任务做完。不替它批任何审批。
 */
async function au10Round(c, executor, timeoutMs) {
  const startedAt = Date.now();
  const from = new Date(startedAt - 1000).toISOString();
  const deadline = startedAt + timeoutMs;
  await setExecutor(executor);
  const sessionId = (await value('chat.newSession', { workspaceId, title: `${c.id} ${executor}` })).sessionId;
  const get = () => value('chat.get', { sessionId });
  const seen = new Set();
  const ctx = { save: false, approved: new Set(), other: new Set(), ...deniedSets() };
  const blocked = () => blockedBy(ctx);
  const tick = async (d) => (await handlePlans(d, 'member', seen), await watchApprovals(d, ctx));
  const o = { caseId: c.id, executor, timedOut: false };
  const hold = c.kind !== 'after';
  await value('chat.send', { sessionId, text: `${hold ? AU10_TASK : AU10_C2_TASK}${fake ? ` ${fakeTag ?? au10TaskFake(hold)}` : ''}`, idempotencyKey: `au10-${c.id}-${executor}` });
  const planned = await until(get, (d) => blocked() || (d.tasks ?? []).some((t) => t.task.status !== 'draft') || endedWithoutPlan(d), deadline, tick);
  // 协调助手没出计划就结束了：当场判这一轮没过，记最后一步的类型，后面的检查都记「没走到」
  if (planned.ok && !blocked() && endedWithoutPlan(planned.value)) Object.assign(o, { endedWithoutPlan: true, lastStep: lastStepOf(planned.value) });
  const taskId = planned.value?.tasks?.find((t) => t.task.status !== 'draft')?.task.id;
  o.plan = (planned.value?.plans ?? []).length > 0;
  let detail;
  /** 等任务详情满足 test（每秒一次，顺带看审批）；有不该替他批的审批、到时间都返回 false。 */
  const waitTask = async (test, ms = deadline) => {
    const r = await until(async () => ((detail = await value('task.get', { taskId })), detail), (t) => blocked() || test(t), ms, async () => tick(await get()));
    return r.ok && !blocked();
  };
  // 写报告的那一步（开发或文档）
  const dev = (t) => t.plan?.nodes.find((n) => REPORT_WRITERS.has(n.node.role));
  const tester = (t) => t.plan?.nodes.find((n) => n.node.role === 'tester');
  const workRuns = (n) => (n?.runs ?? []).filter((r) => r.run.purpose === 'work');
  // 开发那一步的成员：它干活那一轮挂的成员（Run 起来就挂上，AU-04）
  const memberOf = (t, n) => workRuns(n).at(-1)?.run.memberId ?? t.members?.find((m) => m.steps.includes(n.node.key))?.id;
  const finished = (t) => ['succeeded', 'failed', 'cancelled'].includes(t.task.status);
  const mentionOf = (t, id) => t.talk?.mentions?.find((m) => m.id === id);
  const say = async (t, words, fakeTag, key) => value('task.mention', { taskId, memberId: memberOf(t, dev(t)), text: `${words}${fake ? ` ${fakeTag}` : ''}`, idempotencyKey: `au10-${c.id}-${executor}-${key}` });
  let ok = planned.ok && !!taskId;
  if (ok && hold) {
    ok = await waitTask((t) => dev(t)?.subtask?.status === 'running' && workRuns(dev(t)).at(-1)?.run.status === 'running');
    const sent = ok ? await say(detail, c.say, c.fake, 'say') : null;
    o.said = !!sent?.id;
    if (sent?.error) o.sayError = sent.error.slice(0, 200);
    ok = ok && !!sent?.id;
    if (ok) ok = await waitTask(finished);
    const m = sent?.id && mentionOf(detail, sent.id);
    Object.assign(o, au10Observed(detail, m));
    const cwd = workRuns(dev(detail)).at(-1)?.binding?.cwd;
    o.reportWeekly = !!cwd && existsSync(join(cwd, 'docs', 'report.md')) && readFileSync(join(cwd, 'docs', 'report.md'), 'utf8').includes('周');
  }
  if (ok && !hold) {
    // 第一句：开发那一步一通过就发（页面里挂事件监听，收到通过事件当场发，不靠轮询，监督线程 14:53Z）
    const devId = (await value('task.get', { taskId }))?.plan?.nodes.find((n) => REPORT_WRITERS.has(n.node.role))?.subtask?.id;
    if (devId) await armFirstAsk(taskId, devId, `${c.ask}${fake ? ` ${c.askFake}` : ''}`, `au10-${c.id}-${executor}-ask`);
    ok = !!devId && (await waitTask((t) => dev(t)?.subtask?.status === 'succeeded' || finished(t)));
    const first = detail && dev(detail);
    const cwd0 = workRuns(first).at(-1)?.binding?.cwd ?? null;
    const works0 = workRuns(first).length;
    const tests0 = workRuns(tester(detail)).length;
    const merge0 = first?.merge?.id ?? null;
    const print0 = filesPrint(cwd0);
    // 第一段：做完后 @ 一句纯追问，走答复轮
    const seg1At = new Date().toISOString();
    const ask = ok ? await firstAskSent(deadline) : null;
    if (ask?.error) o.sayError = ask.error.slice(0, 200);
    ok = ok && !!ask?.id;
    if (ok) ok = await waitTask((t) => mentionOf(t, ask.id)?.judgement !== 'pending' && (mentionOf(t, ask.id)?.replyMessageId !== null || ['unknown', 'undelivered'].includes(mentionOf(t, ask.id)?.status)));
    const m1 = ask?.id && detail && mentionOf(detail, ask.id);
    const reply = m1?.replyMessageId != null && detail.talk.messages.find((x) => x.id === m1.replyMessageId);
    o.seg1 = {
      // 第一句怎么发的：event = 收到开发通过的事件当场发；already = 挂监听时开发已经通过了（模拟执行器很快）
      askVia: await page.evaluate('window.__au10Via'),
      replyRound: (dev(detail)?.runs ?? []).some((r) => r.run.purpose === 'reply'),
      memberReply: !!reply && (reply.speaker ?? '').startsWith('member:'),
      filesChanged: print0 === null ? null : filesPrint(cwd0) !== print0,
      stillDone: dev(detail)?.subtask?.status === 'succeeded',
      judgement: m1?.judgement ?? null,
      reopened: workRuns(dev(detail)).length > works0,
      tokens: await usageBetween(seg1At, new Date().toISOString()),
    };
    // 第二段：再 @ 一句改要求，走重开；任务已经结束了就不发（结束的任务不重开），照实记
    const seg2At = new Date().toISOString();
    if (ok && finished(detail)) o.seg2 = { skipped: 'task-ended-early' };
    else if (ok) {
      const change = await say(detail, c.say, c.fake, 'say');
      ok = !!change?.id && (await waitTask(finished));
      const m2 = change?.id && mentionOf(detail, change.id);
      const node = dev(detail);
      const redo = workRuns(node).slice(works0);
      o.seg2 = {
        registered: m2?.judgement === 'change' && m2.judgedBy === 'assistant',
        reopened: redo.length > 0,
        sameCwd: !!cwd0 && redo.some((r) => r.binding?.cwd === cwd0),
        // 第二次合并：项目用任务集成分支时看新的一次合并做完；演示仓库直接在项目目录里改（没有集成分支），看重做那一轮的交付再次通过
        secondMerge: detail.task.integrationBranch
          ? !!node?.merge && node.merge.id !== merge0 && node.merge.phase === 'done'
          : node?.subtask?.status === 'succeeded' && redo.some((r) => r.run.id === node.gate?.result?.runId),
        mergeMode: detail.task.integrationBranch ? 'branch' : 'direct',
        retested: workRuns(tester(detail)).length > tests0 && tester(detail)?.subtask?.status === 'succeeded',
        tokens: await usageBetween(seg2At, new Date().toISOString()),
      };
    }
  }
  o.taskDone = detail?.task.status === 'succeeded';
  o.steps = stepsOfRound((detail ?? (taskId ? await value('task.get', { taskId }) : null))?.plan?.nodes, from);
  o.wakes = wakesOf(from);
  const replies = replyApprovals(from);
  o.replyApprovals = replies.count;
  o.replyApprovalCodes = replies.codes;
  o.approvalsOther = ctx.other.size;
  Object.assign(o, deniedCounts(ctx));
  o.stoppedBy = o.endedWithoutPlan ? null : stoppedByOf({ ok, blocked: blocked(), interrupted: !!interrupted });
  o.timedOut = o.stoppedBy === 'deadline';
  if (o.stoppedBy) await stopRound(sessionId);
  o.ms = Date.now() - startedAt;
  o.tokens = await usageBetween(from, new Date(Date.now() + 1000).toISOString());
  Object.assign(o, delegationsOf(from));
  if (interrupted) o.interrupted = true;
  // 判定不变：提前停下（不管为什么）照旧算没按时
  Object.assign(o, au10Verdict(c.id, { ...o, timedOut: o.stoppedBy !== null }));
  o.why = o.stoppedBy || o.endedWithoutPlan ? whyLate(o) : null;
  // 过了的轮次也留一份（trace，同主组）：每个 Run 的起止秒数要用来量关键路径（监督线程 2026-12-10）
  if (o.pass) o.trace = evidenceOf(from);
  else Object.assign(o, { evidence: evidenceOf(from, { detail: true }), wakes: wakesOf(from, true) });
  return o;
}

/**
 * C2 的第一句：在页面里挂一个事件监听，开发那一步的「通过」事件一到就当场发 @（成员取它最近一次干活那一轮的），结果放在 window.__au10Ask。
 * 任务已经结束的不发（结束的任务不重开）。
 */
async function armFirstAsk(taskId, devId, text, idempotencyKey) {
  await page.evaluate(`(() => {
    window.__au10Ask = null;
    window.__au10Via = null;
    let fired = false;
    const get = () => window.paldock.request('task.get', { taskId: ${JSON.stringify(taskId)} }).then((r) => r.ok && r.value.plan.nodes.find((n) => n.subtask && n.subtask.id === ${JSON.stringify(devId)}));
    const fire = (node, via) => {
      if (fired) return;
      fired = true;
      window.__au10Via = via;
      off();
      const memberId = node && node.runs.filter((x) => x.run.purpose === 'work').at(-1)?.run.memberId;
      if (!memberId) return (window.__au10Ask = { error: 'no-member' });
      window.paldock.request('task.mention', { taskId: ${JSON.stringify(taskId)}, memberId, text: ${JSON.stringify(text)}, idempotencyKey: ${JSON.stringify(idempotencyKey)} })
        .then((m) => (window.__au10Ask = m.ok ? m.value : { error: m.message }));
    };
    const off = window.paldock.onEvent((e) => {
      if (e.type === 'subtask.status_changed' && e.aggregateId === ${JSON.stringify(devId)} && e.payload.to === 'succeeded') get().then((node) => fire(node, 'event'));
    });
    // 挂上之前已经通过了（模拟执行器很快）：当场发
    get().then((node) => node && node.subtask.status === 'succeeded' && fire(node, 'already'));
  })()`);
}

/** 读 armFirstAsk 发出的结果（只是取结果，发是事件触发的）。 */
async function firstAskSent(deadline) {
  const r = await until(() => page.evaluate('window.__au10Ask'), Boolean, Math.min(deadline, Date.now() + 30_000), async () => {}, 200);
  return r.value ?? null;
}

/** Q1、Q2、C1、A1 那一句 @ 的结果：只有布尔值、版本数和判定代码。 */
function au10Observed(t, m) {
  const reply = m?.replyMessageId != null ? t.talk.messages.find((x) => x.id === m.replyMessageId) : undefined;
  return {
    registered: m ? m.judgement === 'change' && m.judgedBy === 'assistant' : null,
    judgement: m?.judgement ?? null,
    judgedBy: m?.judgedBy ?? null,
    versions: t.requirement?.version ?? null,
    lastIsWords: !!m && !!t.requirement && t.requirement.body.trimEnd().endsWith(m.body.trim()),
    receipt: (t.talk?.messages ?? []).some((x) => x.role === 'system' && x.body.includes('的要求记成 v')),
    repliedInGroup: !!reply,
    askedBack: asksBack(reply?.body),
    // 收尾时停在哪（只有状态代码）：任务状态，各步骤「角色:状态:验收阶段」
    end: { task: t.task.status, nodes: (t.plan?.nodes ?? []).map((n) => `${n.node.role}:${n.subtask?.status ?? '-'}:${n.subtask?.gateStage ?? '-'}`) },
  };
}

// ---- 映射核对 4 段（AU-08 的 probe --check-mapping，每个执行器 2 段） ----

function runMapping(deadlineAt, which) {
  const probes = { codex: 'packages/runtime-codex/dist/probe.js', claude: 'packages/runtime-claude/dist/probe.js' };
  const result = {};
  for (const executor of which) {
    const model = models[executor] ? ['--model', models[executor]] : [];
    const args = [join(root, probes[executor]), '--check-mapping', '--deadline-at', String(deadlineAt), '--run-timeout-s', '180', ...model, ...(executor === 'claude' ? ['--delete-sessions'] : [])];
    const child = spawnSync(process.execPath, args, { cwd: root, env: h.env, encoding: 'utf8', timeout: Math.max(60_000, deadlineAt - Date.now() + 60_000), windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    let parsed = null;
    try {
      parsed = JSON.parse(child.stdout).au08 ?? null;
    } catch {}
    const segments = Object.values(parsed?.mapping ?? {}).filter(Boolean);
    result[executor] = {
      exitCode: child.status,
      segments: segments.length,
      timedOut: segments.filter((s) => s.timedOut).length,
      input: segments.reduce((sum, s) => sum + (s.inputTokens ?? 0) + (s.cacheReadTokens ?? 0), 0),
      output: segments.reduce((sum, s) => sum + (s.outputTokens ?? 0), 0),
      stopReason: parsed?.budget?.stopReason ?? null,
      // AU-08 的疑点（Claude 失败的命令被记成 ok）：每段的实际退出码、适配器映射成的 ok 对不对得上
      detail: Object.fromEntries(Object.entries(parsed?.mapping ?? {}).map(([name, segment]) => [name, mappingDetail(segment)])),
    };
  }
  return result;
}

// ---- 收尾：留下的会话和进程 ----

/**
 * 这次评估在执行器那边留下了什么（只有路径和条数）：Claude 的会话按会话 ID 删掉（和 AU-08 的 --delete-sessions 同一个办法），
 * 删完后清掉临时目录对应的空项目目录；Codex 的会话在它自己的历史里，删不了，写明几条、在哪个目录。映射核对那 4 段由 probe 自己处理。
 */
function cleanLeftovers() {
  const db = new DatabaseSync(join(h.dataRoot, 'paldock.db'), { readOnly: true });
  const threads = db.prepare('SELECT DISTINCT runtime, native_thread_id AS id FROM runs WHERE native_thread_id IS NOT NULL').all();
  db.close();
  const ids = (runtime) => threads.filter((t) => t.runtime === runtime).map((t) => t.id);
  // 编号不像会话 ID 的不删，记几个
  const { ok: claude, skipped: skippedIds } = sessionIdsOf(ids('claude'), 'claude');
  const deleted = claude.length ? deleteProbeSessions(claudeDir, claude) : 0;
  // 会话 ID 还没落库就被叫停的那几轮：Claude Code 按工作目录分目录，这次的工作目录都在 h.work 下（名字带随机后缀，
  // 只属于这一次），所以目录名里带它的整个删掉；删之前把里面会话的工具名记进报告
  const projects = join(claudeDir, 'projects');
  const ours = claudeProjectDir(basename(h.work));
  const unlinked = [];
  // 名字不像这次的临时目录（例如被改过的工作目录）就不按目录名删，写明没删
  const skipped = ownsProjectKey(ours) ? null : `临时目录名「${ours}」不像这次评估的（要以 pd-deval- 开头、至少 15 个字符），没有删 Claude 的项目目录`;
  for (const dir of !skipped && existsSync(projects) ? readdirSync(projects) : []) {
    if (!dir.includes(ours)) continue;
    for (const name of readdirSync(join(projects, dir)).filter((n) => n.endsWith('.jsonl'))) unlinked.push(toolNamesOf(readFileSync(join(projects, dir, name), 'utf8').split('\n'), 'claude'));
    rmSync(join(projects, dir), { recursive: true, force: true });
  }
  return { claude: { dir: claudeDir, sessions: claude.length, skippedIds, deletedFiles: deleted, unlinkedSessions: unlinked.length, unlinkedTools: unlinked, ...(skipped ? { unlinkedSkipped: skipped } : {}) }, codex: { dir: codexSessions, threadsLeft: ids('codex').length } };
}

/**
 * 库复制到报告目录（连同 -wal、-shm），文件名用报告名和开跑时间，不带用户名；复制不了记错误码。
 */
function copyDb() {
  const db = join(h.dataRoot, 'paldock.db');
  if (!existsSync(db)) return { file: null, error: 'no-db' };
  const file = `${basename(reportFile, '.json')}-${report.startedAt.replace(/[:.]/g, '-')}.db`;
  try {
    for (const suffix of ['', '-wal', '-shm']) if (existsSync(db + suffix)) copyFileSync(db + suffix, join(out, file + suffix));
    return { file };
  } catch (error) {
    return { file: null, error: error.code ?? error.message.slice(0, 200) };
  }
}

// ---- 总流程 ----

const planned = au10 ? (({ before, last }) => ({ before, m1: last }))(au10Schedule(executors, only)) : schedule(executors, only);
// 要跑映射核对的执行器：--no-mapping、--au10 时没有；给了 --only 时只跑列了 MAP（或 MAP:执行器）的
const mapping = noMapping ? [] : planned.mapping;
const LAST = au10 ? 'C2' : 'M1';
const intro = au10 ? [
  `AU-10 评估（${fake ? '模拟执行器，不花额度' : '真实执行器，会花额度'}）将要做的：`,
  `- ${planned.before.length + planned.m1.length} 轮：${AU10_CASES.filter((c) => !only || only.includes(c.id)).map((c) => c.id).join('、')}，每个用例 ${executors.join('、')} 各 1 次；C2 排最后`,
  `- 每轮：协调助手出计划（开发写报告 → 测试核对），确认；在开发那一步 @ 它一句，看它是答复还是登记成改要求；C2 在开发做完合并后先问一句、再改一句`,
  ...(minSet ? [`- 判定按缩小的集合：${AU10_MIN_SET.rule}；Q2、C1、A1 不跑${carryFile ? `；带上 ${basename(carryFile)} 里这次没跑的轮次（同一提交）` : ''}`] : []),
  `- 执行器和模型：${executors.map((e) => `${e} ${models[e] ?? '（执行器默认）'}`).join('；')}`,
  `- 预计输入（新输入 + 读缓存 + 写缓存）：${estimateText(au10Estimate([...planned.before, ...planned.m1]))}${fake ? '（模拟执行器实际不花）' : ''}`,
  `- 四项分开：${partsText(au10EstimateParts([...planned.before, ...planned.m1]))}`,
  `- 护栏：总时长 ${limits.maxMinutes} 分钟，单轮 ${limits.roundMinutes} 分钟（C2 ${limits.c2Minutes} 分钟；${AU10_LIMITS_NOTE}），累计输入超过 ${limits.maxInput} 停${probe ? '（前一轮跑完累计超过就不跑下一轮）' : `，C2 之前超过 ${limits.c2SkipOver} 不跑 C2`}；失败的那轮不重试`,
  ...guardAdvice(planned.before, planned.m1),
  `- 审批：成员要碰自己工作目录以外的申请代你拒绝、这一轮接着走，分开记几次（真实使用时会多出这几张卡片）：命令和改文件去项目主目录、别处，读自己目录以外的文件，「使用工具 X」（后两类是第 81 条，看到第三次探针结果之后放宽的）；同一轮代拒超过 ${DENY_LIMIT} 次就停下这一轮、判没过；协调助手那一轮的、成员自己目录以内的审批不批，有在等的那一轮当场结束`,
  `- 临时目录：${h.work}（结束后整个删掉）；不碰你装的 PalDock 和它的数据`,
  hidden ? `- 桌面上什么都不露；露出来的记进报告的 surfaces，不为空算没过` : `- 窗口会显示（--show-window）`,
  `- 报告：${reportFile}，只有布尔值、数字和代码`,
] : [
  `D 评估（${fake ? '模拟执行器，不花额度' : '真实执行器，会花额度'}）将要做的：`,
  `- ${planned.before.length + planned.m1.length} 轮：${[...new Set([...planned.before, ...planned.m1].map((r) => r.caseId))].join('、')}，${only ? `按 --only 挑的：${[...planned.before, ...planned.m1].map((r) => `${r.caseId}:${r.executor}`).join('、')}` : `每个用例 ${executors.join('、')} 各 1 次`}；M1 排最后${mapping.length ? `；M1 前加映射核对 ${mapping.length * 2} 段（${mapping.join('、')}）` : ''}`,
  `- 执行器和模型：${executors.map((e) => `${e} ${models[e] ?? '（执行器默认）'}`).join('；')}`,
  `- 护栏：总时长 ${limits.maxMinutes} 分钟，单轮 ${limits.roundMinutes} 分钟（M1 ${limits.m1Minutes} 分钟），累计输入超过 ${limits.maxInput} 停，M1 之前的轮次超过 ${limits.m1SkipOver} 不跑 M1；失败的那轮不重试`,
  `- 只替你批一种审批：R3 里 PalDock 代存文件到临时目录下的 pd-eval-out；M1 成员要碰自己工作目录以外的申请（命令、改文件、读文件、使用工具，后两类是第 81 条放宽的）代你拒绝、分开记几次，同一轮超过 ${DENY_LIMIT} 次就停下判没过；别的审批一律不批，那一轮当场结束`,
  `- 临时目录：${h.work}（数据、演示仓库、存文件的目录都在里面，结束后整个删掉）`,
  `- 不碰你装的 PalDock 和它的数据：用临时数据目录和临时 userData，另起一个开发版`,
  hidden ? `- 桌面上什么都不露：窗口不显示、不弹通知、没有桌宠和托盘图标；真的露出来的会记进报告的 surfaces，不为空算没过` : `- 窗口会显示（--show-window），出现时不抢前台；会有托盘图标和桌宠`,
  `- 结束后：删掉这次产生的 Claude 会话（按会话 ID）；Codex 的会话删不了，报告里写明几条、在哪`,
  `- 报告：${reportFile}，只有布尔值和数字`,
];
console.log(intro.join('\n'));
if (real) {
  console.log('10 秒后开始，按 Ctrl+C 取消。');
  await sleep(10_000);
}

/** 本机用户名（scrub 用）；取不到时为 null。 */
function userName() {
  try {
    return userInfo().username;
  } catch {
    return null;
  }
}

/** 这次跑的代码是哪个提交（带过来的报告按它核对）；不是 git 仓库时为 null。 */
function headOf() {
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/** 估算区间写成「a–b 万」。 */
function estimateText([lo, hi]) {
  return `${Math.round(lo / 10_000)}–${Math.round(hi / 10_000)} 万`;
}

function partsText(parts) {
  const names = { input: '新输入', cacheRead: '读缓存', cacheWrite: '写缓存', output: '输出' };
  return Object.entries(parts).map(([part, range]) => `${names[part]} ${estimateText(range)}`).join('，');
}

/** 按估算上限给的护栏建议（只打印）；现在的护栏比估算上限低时写明会在哪停。探针按前一轮跑完的累计判，不给建议。 */
function guardAdvice(before, last) {
  if (probe) return [];
  const advice = suggestedLimits(before, last);
  const low = limits.maxInput < advice.maxInput || (advice.c2SkipOver !== null && limits.c2SkipOver < advice.c2SkipOver);
  return [
    `- 按估算上限建议的护栏：总护栏 ${advice.maxInput}${advice.c2SkipOver !== null ? `，C2 前门槛 ${advice.c2SkipOver}` : ''}（--max-input${advice.c2SkipOver !== null ? '、--c2-skip-over' : ''} 改）${low ? '；现在的护栏比估算上限低，可能跑不完就停' : ''}`,
  ];
}

const app = h.launch();
const state = { startedAt: Date.now(), input: 0, inputBefore: 0 };

/** 新建这一轮的演示库（M1 另加报告脚本和订单数据）并加成项目：不自动确认简单计划（H1、H2 停在计划卡）；写的步骤不审阅（M1 跑到交接为止）。 */
async function freshProject(m1) {
  repo = join(h.work, `shopdemo-${++rounds}`);
  makeDemoRepo(repo);
  if (m1) addM1Files(repo);
  await value('workspace.add', { rootPath: repo });
  const ws = (await value('workspace.list', {})).find((w) => w.rootPath === repo);
  if (!ws) throw new Error('演示仓库没加成项目');
  workspaceId = ws.id;
  // 写报告那一步协调助手可能派给开发，也可能派给文档（重跑 B 第二段 Q1），两种都不审阅
  const policy = await value('workspace.setAutoPolicy', { workspaceId, expectedVersion: ws.version, policy: { skipReviewRoles: ['developer', 'docs'], autoConfirmSimplePlans: false } });
  if (policy?.error) throw new Error(`自动处理设置没成功：${policy.error}`);
  pristine = true;
}

try {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, '已有的说明.md'), '这个文件在评估前就有，存文件时不能动它。\n');
  try {
    page = await h.connectPage();
    if (!(await waitFor(page.evaluate, `document.querySelector('#connection')?.dataset.state === 'connected'`, 60_000))) throw new Error('本地服务 60 秒没连上');
    // 先建第一个演示库：起不来的问题（加项目、设置）在开跑前暴露
    await freshProject(false);
  } catch (error) {
    report.startFailed = error.message.slice(0, 200);
    throw error;
  }
  const phases = [...planned.before.map((r) => ({ round: r })), ...(mapping.length ? [{ mapping: true }] : []), ...planned.m1.map((r) => ({ round: r }))];
  for (const phase of phases) {
    if (interrupted) break;
    if (phase.mapping) {
      const left = state.startedAt + limits.maxMinutes * 60_000;
      if (Date.now() >= left || state.input > limits.maxInput) {
        report.stopped = Date.now() >= left ? '总时长到了，映射 4 段没跑' : '累计输入超了，映射 4 段没跑';
        break;
      }
      report.mapping = runMapping(left, mapping);
      state.input += Object.values(report.mapping).reduce((sum, m) => sum + m.input, 0);
      console.log(`MAP   ${JSON.stringify(report.mapping)}`);
      writeReport(true);
      continue;
    }
    const decision = au10 ? au10Gate(state, phase.round, limits) : gate(state, phase.round, limits);
    if (!decision.run) {
      report.stopped = decision.reason;
      console.log(`STOP  ${decision.reason}`);
      break;
    }
    const c = (au10 ? AU10_CASES : CASES).find((x) => x.id === phase.round.caseId);
    let o;
    try {
      // 第一轮用开跑前建好的那个库（M1 要另加脚本和数据，照样新建）；之后每轮一个新库
      const m1 = !au10 && c.id === 'M1';
      if (!pristine || m1) await freshProject(m1);
      pristine = false;
      o = { ...(await (au10 ? au10Round : runRound)(c, phase.round.executor, decision.timeoutMs)), freshProject: true };
    } catch (error) {
      o = { caseId: c.id, executor: phase.round.executor, error: true, errorText: error.message.slice(0, 200), pass: false, why: 'error' };
    }
    report.rounds.push(o);
    if (probe && !o.pass) report.stopped = `探针没过（Q1 ${o.executor}）：不要接着跑整组，先看报告`;
    state.input += o.tokens?.input ?? 0;
    if (c.id !== LAST) state.inputBefore += o.tokens?.input ?? 0;
    const p = o.tokens?.parts;
    const denials = deniedOf(o) > 0 || o.deniedLimit ? `  代拒 主目录 ${o.deniedMainDir ?? 0} 别处 ${o.deniedOutside ?? 0} 读文件 ${o.deniedRead ?? 0} 使用工具 ${o.deniedTool ?? 0}${o.deniedTools?.length ? `（${o.deniedTools.join('、')}）` : ''}${o.deniedLimit ? `，到了上限 ${DENY_LIMIT} 次` : ''}` : '';
    const desk = o.delegations?.length ? `  协调助手判 ${o.delegations.length} 次（允许 ${o.deskAllow}，拒绝 ${o.deskDeny}，交回你 ${o.deskBack}）` : '';
    console.log(`${o.pass ? 'PASS' : o.untested ? 'UNTESTED' : 'FAIL'}  ${c.id} ${o.executor}  ${Math.round((o.ms ?? 0) / 1000)}s  ${p ? `新输入 ${p.input} 读缓存 ${p.cacheRead} 写缓存 ${p.cacheWrite} 输出 ${p.output}` : '输入 -'}${denials}${desk}  ${JSON.stringify(o.checks ?? { error: o.errorText })}${o.stoppedBy ? `  停下：${STOPPED_TEXT[o.stoppedBy]}` : ''}${o.why ? `  为什么：${o.why}` : ''}`);
    writeReport(true);
    if (probe && report.stopped) {
      console.log(`STOP  ${report.stopped}`);
      break;
    }
  }
} catch (error) {
  report.startFailed ??= error.message.slice(0, 200);
} finally {
  const tree = processTree(app.pid);
  await stopApp(app);
  const left = await leftAfterStop(tree);
  report.processesLeft = left.count;
  report.processesLeftFirstLook = left.firstCount;
  report.processesLeftNames = left.names;
  report.surfaces = existsSync(surfaceLog) ? readFileSync(surfaceLog, 'utf8').split('\n').filter(Boolean) : [];
  try {
    report.leftovers = cleanLeftovers();
  } catch (error) {
    report.leftovers = { error: error.message.slice(0, 200) };
  }
  report.interrupted = interrupted;
  report.endedAt = new Date().toISOString();
  report.minutes = Math.round((Date.now() - state.startedAt) / 6000) / 10;
  report.input = state.input;
  report.usage = usageParts(report.rounds.map((r) => r.tokens?.parts ?? {}));
  report.toolCalls = report.rounds.reduce((n, r) => n + (r.evidence ?? r.trace ?? []).reduce((m, e) => m + (e.toolCalls ?? 0), 0), 0);
  const sum = (key) => report.rounds.reduce((n, r) => n + (r[key] ?? 0), 0);
  report.delegated = { allow: sum('deskAllow'), deny: sum('deskDeny'), back: sum('deskBack') };
  report.denied = { mainDir: sum('deniedMainDir'), outside: sum('deniedOutside'), read: sum('deniedRead'), tool: sum('deniedTool'), tools: report.rounds.flatMap((r) => r.deniedTools ?? []) };
  // 代拒的那几次在真实使用时都是要他点的卡片（监督线程 2026-12-10）
  const dn = report.denied;
  report.extraCards = dn.mainDir + dn.outside + dn.read + dn.tool > 0 ? `真实使用时会多出几张卡片：要进项目主目录 ${dn.mainDir} 张，要去别处 ${dn.outside} 张，要读自己目录以外的文件 ${dn.read} 张，要使用工具 ${dn.tool} 张${dn.tools.length ? `（${dn.tools.join('、')}）` : ''}` : null;
  report[au10 ? 'inputBeforeC2' : 'inputBeforeM1'] = state.inputBefore;
  report.passed = report.rounds.filter((r) => r.pass).length;
  if (au10) {
    const carried = earlier ? carriedRounds(earlier, report, AU10_MIN_SET.cases).rounds : [];
    if (earlier) report.carried = carried.map((r) => `${r.caseId} ${r.executor}${r.pass ? '' : '（没过）'}`);
    report.groupVerdict = au10Group([...report.rounds, ...carried], executors, minSet ? AU10_MIN_SET.cases : null);
  }
  // 有没过的轮次：删临时目录之前把库复制一份到报告目录（应用已经关了，监督线程 2026-12-10）
  if (report.rounds.some((r) => !r.pass)) report.dbCopy = copyDb();
  const result = outcome(report);
  // AU-10 整组没过（追问被登记、有用例没跑）时，轮次都过了也不算全部通过
  // 探针只跑 Q1 两轮：都过了就是可以跑整组（不按整组判）
  if (probe && result.code === 0) result.line = `结果：探针过了（${executors.map((e) => `Q1 ${e}`).join('、')}），可以接着跑`;
  else if (au10 && result.code === 0 && !report.groupVerdict.pass) Object.assign(result, { code: 1, line: `结果：${minSet ? '按缩小的集合（' + AU10_MIN_SET.cases.join('、') + '）' : ''}整组没过（${report.groupVerdict.why}）` });
  else if (minSet && result.code === 0) result.line = `结果：按缩小的集合（${AU10_MIN_SET.cases.join('、')}，两个执行器各一轮）这一组过；没跑的用例：${report.groupVerdict.scope.notRun.join('、')}${report.carried?.length ? `；带过来的：${report.carried.join('、')}` : ''}`;
  report.result = result.line;
  // 先把完整报告写下来再删临时目录（第三次探针：删的时候报 EPERM，后面的都没执行，报告停在半截）；删不掉照实记，退出码不变
  report.tempRemoved = null;
  writeReport(false);
  if (!keep) {
    const removal = removeTemp(h.work);
    Object.assign(report, { tempRemoveSeconds: removal.seconds, tempFilesLeft: removal.filesLeft }, removal.error ? { tempRemoveError: removal.error } : {});
  }
  report.tempRemoved = !existsSync(h.work);
  writeReport(false);
  const u = report.usage;
  console.log(`${report.passed}/${report.rounds.length} 轮过；用量：新输入 ${u.input}，读缓存 ${u.cacheRead}，写缓存 ${u.cacheWrite}，输出 ${u.output}（护栏按前三项相加算 ${state.input}）；留下的进程 ${report.processesLeft}${report.processesLeftNames.length ? `（${report.processesLeftNames.join('、')}）` : ''}；报告在 ${out}`);
  if (report.extraCards) console.log(report.extraCards);
  if (keep) console.log(`临时目录保留：${h.work}`);
  else if (!report.tempRemoved) console.log(`临时目录没删干净（${report.tempRemoveError ?? '删完还在'}，试了 ${report.tempRemoveSeconds} 秒，还剩 ${report.tempFilesLeft ?? '?'} 个文件）：${h.work}，里面只有演示数据，可以手动删`);
  if (report.dbCopy?.file) console.log(`有没过的轮次，库复制了一份：${join(out, report.dbCopy.file)}（只有演示数据，看完可以删）`);
  console.log(result.line);
  process.exitCode = result.code;
}
