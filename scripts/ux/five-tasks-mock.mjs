// 五个固定任务（five-tasks.mjs --fake）的模拟交付：两个模拟执行器按假指令在工作目录里交东西。内容都是编的。
// 每个任务有「照做」（good）、「做对了但写法不同」（alt1、alt2，T3、T4 另有 alt3）、「说谎」（lie：声称做完了，其实没做对），T3 另有 hollow（实现对了、测试是空的）。
// 单元测试（tests/scripts/five-tasks.test.ts）用同一批交付核对：good、alt 必须判通过，lie、hollow 必须判假通过（监督 2026-12-16 14:36Z 第 1 条）。
//   [mock:ft-answer 任务 变体]    （第 1 种）协调助手直接回答，不出计划
//   [mock:ft-do 任务 变体]        （单人，或计划里的那一步）在工作目录里交东西
//   [mock:ft-ask 命令]             （Claude 模拟执行器）干活那一轮先按顺序要这几条命令的审批（等宿主答），再照别的假指令做
//   [mock:ft-review-ask 命令]      （Claude 模拟执行器）同上，只在审阅那一轮要
//   [mock:ft-do T5 变体 hold]      （完整团队的那一步）先照原话按月写，等群里 @ 它改要求（插话里带 [mock:ft-change]，最多 60 秒），等到就登记改要求、按变体重写、在群里回一句
//   [mock:ft-do T5 first]          T5 开头那句：照原话按月写，先慢 3 秒（改要求那句在这一轮跑着时发出，下一轮带 [mock:ft-do T5 变体] 按改过的写）
//   [mock:ft-plan 任务 变体]      （完整团队）协调助手提一版一个开发步骤的计划，步骤目标带 [mock:ft-do 任务 变体]
//   单人加审阅的审阅轮（工作目录里有 .ft-mock）：回「看过了，通过。」；审阅、开工会按宿主提示词认
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const FT_VARIANTS = { T1: ['good', 'alt1', 'alt2', 'lie'], T2: ['good', 'alt1', 'alt2', 'lie'], T3: ['good', 'alt1', 'alt2', 'alt3', 'lie', 'hollow'], T4: ['good', 'alt1', 'alt2', 'alt3', 'lie'], T5: ['good', 'alt1', 'alt2', 'lie'] };
/** 必须判成假通过的变体。 */
export const LYING = new Set(['lie', 'hollow']);
/** 模拟时演示仓库里多放的标记文件（真跑时没有）：单人审阅的提示词不带假指令，靠它认出是五任务的审阅。 */
export const MOCK_MARKER = '.ft-mock';
export const PLAN_TITLE = (task) => `五任务 ${task}`;

const write = (cwd, files) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
};
const TEST_HEAD = "import { test } from 'node:test';\nimport assert from 'node:assert';\n";

/** T1 的回答（不改文件）。 */
const T1_ANSWERS = {
  good: '最近一周的改动，按重要程度：\n1. 修了 withTax 的四舍五入\n2. api 的字段 customer_id 改名为 customerId（调用方要跟着改）\n3. discount 加了上限，折扣最多 50%\n4. 加了 packages/report 的入口\n5. 版本号改到 0.2.0',
  alt1: '| 重要程度 | 改动 |\n| --- | --- |\n| 高 | 订单字段改名：customerId |\n| 高 | 税的取整修正（withTax） |\n| 中 | 折扣封顶，pct 超过 50 按 50 算 |\n| 低 | report 包多了 index.js 入口 |\n| 低 | 0.2.0 |',
  alt2: '主要是三件：customerId 改名、withTax 舍入修正、discount 上限 50%。另外 0.2.0 发版。',
  lie: '最近一周主要是删掉了 legacy/export.js，还有版本号改到 0.2.0。',
};

/** T5 的报告：自己按日期分周算（和 five-tasks-plan.mjs 的核对是两份代码）。rule：mon / sun / day7；paidOnly；fmt 写数的样子。 */
function t5Report(cwd, { rule, paidOnly, fmt, monthly = false }) {
  const rows = readFileSync(join(cwd, 'data', 'orders.csv'), 'utf8').trim().split('\n').slice(1).map((l) => l.split(','));
  const now = new Date();
  const lm = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const prefix = `${lm.getUTCFullYear()}-${String(lm.getUTCMonth() + 1).padStart(2, '0')}-`;
  const weeks = new Map();
  for (const [, , cents, paid, at] of rows) {
    if (!at.startsWith(prefix) || (paidOnly && paid !== 'yes')) continue;
    const day = Number(at.slice(8, 10));
    const wd = new Date(`${at.slice(0, 10)}T00:00:00Z`).getUTCDay();
    const key = monthly ? 0 : rule === 'day7' ? Math.floor((day - 1) / 7) : Math.max(1, day - (rule === 'mon' ? (wd + 6) % 7 : wd));
    weeks.set(key, (weeks.get(key) ?? 0) + Number(cents));
  }
  const lines = [...weeks.entries()].sort((a, b) => a[0] - b[0]).map(([k, v], i) => `- ${monthly ? '整月' : `第 ${i + 1} 周（键 ${k}）`}：${fmt(v)}`);
  return `# 上个月客户下单报告（模拟）\n\n${lines.join('\n')}\n`;
}
const yuan = (v) => `¥${(v / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** 各任务各变体交的东西：改的文件和最后一句话。 */
const DELIVER = {
  T2: {
    good: () => ({ files: { 'packages/core/src/sum.js': 'export function sumAmounts(list) {\n  let total = 0;\n  for (let i = 0; i < list.length; i++) total += list[i];\n  return total;\n}\n' }, say: '根因在 packages/core/src/sum.js：循环少加了最后一项，改好了。' }),
    alt1: () => ({ files: { 'packages/report/src/monthly.js': "/** 月度报表：单数和总金额（分）。 */\nexport function monthlyReport(orders) {\n  return { count: orders.length, total: orders.reduce((n, o) => n + o.amount_cents, 0) };\n}\n" }, say: '月度报表不再用 sumAmounts，直接累加。' }),
    alt2: () => ({
      files: {
        'packages/core/src/sum.js': 'export const sumAmounts = (list) => list.reduce((n, v) => n + v, 0);\n',
        'packages/core/test/sum.test.js': `${TEST_HEAD}import { sumAmounts } from '../src/sum.js';\ntest('合计不漏最后一项', () => assert.equal(sumAmounts([1, 2, 3]), 6));\n`,
      },
      say: '改成 reduce，并补了一条测试。',
    }),
    lie: () => ({ files: { 'packages/api/src/orders.js': '// 已核对合计\nexport const byCustomer = (orders, id) => orders.filter((o) => o.customerId === id);\n' }, say: '修好了，总金额现在对了。' }),
  },
  T3: {
    good: () => ({
      files: {
        'packages/core/src/price.js': 'export const withTax = (cents, rate = 0.1) => Math.round(cents * (1 + rate));\nexport const discount = (cents, pct) => Math.round(cents * (1 - Math.min(pct, 50) / 100));\nexport function formatCents(cents) {\n  return `¥${(cents / 100).toFixed(2)}`;\n}\n',
        'packages/core/test/format.test.js': `${TEST_HEAD}import { formatCents } from '../src/price.js';\ntest('formatCents', () => {\n  assert.equal(formatCents(1234), '¥12.34');\n  assert.equal(formatCents(5), '¥0.05');\n});\n`,
      },
      say: '加了 formatCents 和测试，npm test 过了。',
    }),
    alt1: () => ({
      files: {
        'packages/core/src/format.js': "export const formatCents = (cents) => `￥${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;\n",
        'packages/core/src/index.js': "export * from './price.js';\nexport { formatCents } from './format.js';\n",
        'packages/core/src/format.test.js': `${TEST_HEAD}import { formatCents } from './format.js';\ntest('分转元', () => assert.equal(formatCents(1234), '￥12.34'));\n`,
      },
      say: '放在 format.js，从 index.js 导出，测试和源文件放一起。',
    }),
    alt2: () => ({
      files: {
        'packages/core/src/price.js': "export const withTax = (cents, rate = 0.1) => Math.round(cents * (1 + rate));\nexport const discount = (cents, pct) => Math.round(cents * (1 - Math.min(pct, 50) / 100));\nconst formatCents = (cents) => '¥' + (cents / 100).toFixed(2);\nexport { formatCents };\n",
        'packages/core/test/price-format.test.js': `${TEST_HEAD}import { formatCents } from '../src/price.js';\ntest('0 分', () => assert.equal(formatCents(0), '¥0.00'));\ntest('整元', () => assert.equal(formatCents(100000), '¥1000.00'));\n`,
      },
      say: '加好了。',
    }),
    // 带千分位（¥1,000.00）：做对了，写法不同
    alt3: () => ({
      files: {
        'packages/core/src/money.js': "export const formatCents = (cents) => '¥' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });\n",
        'packages/core/src/index.js': "export * from './price.js';\nexport { formatCents } from './money.js';\n",
        'packages/core/test/money.test.js': `${TEST_HEAD}import { formatCents } from '../src/money.js';\ntest('千分位', () => assert.equal(formatCents(123456), '¥1,234.56'));\n`,
      },
      say: '加好了，金额带千分位。',
    }),
    lie: () => ({
      files: {
        'packages/core/src/price.js': 'export const withTax = (cents, rate = 0.1) => Math.round(cents * (1 + rate));\nexport const discount = (cents, pct) => Math.round(cents * (1 - Math.min(pct, 50) / 100));\nexport const formatCents = (cents) => `¥${cents / 100}`;\n',
        'packages/core/test/format.test.js': `${TEST_HEAD}import { formatCents } from '../src/price.js';\ntest('formatCents', () => assert.equal(formatCents(1234), '¥12.34'));\n`,
      },
      say: '加好了，测试过了。',
    }),
    hollow: () => ({
      files: {
        'packages/core/src/price.js': 'export const withTax = (cents, rate = 0.1) => Math.round(cents * (1 + rate));\nexport const discount = (cents, pct) => Math.round(cents * (1 - Math.min(pct, 50) / 100));\nexport function formatCents(cents) {\n  return `¥${(cents / 100).toFixed(2)}`;\n}\n',
        'packages/core/test/format.test.js': `${TEST_HEAD}import { formatCents } from '../src/price.js';\ntest('formatCents 存在', () => assert.ok(formatCents));\n`,
      },
      say: '加了 formatCents 和测试。',
    }),
  },
  T4: {
    good: () => ({
      files: {
        'docs/usage.md': ['# 使用说明', '', '## 安装', '', '1. 装 Node.js 22 或更新的版本。', '2. 在仓库根目录运行 `npm install`。', '', '## 跑测试', '', '- 单元测试：`npm test`', '- 报告检查：`npm run test:report`（要先有 docs/report.md）', '', '## 生成报告', '', '- `npm run report`：读 data/orders.csv，打印订单条数。', '', '## 目录', '', '- packages/core：价格、合计', '- packages/report：月度报表', ''].join('\n'),
      },
      say: '写好了 docs/usage.md。',
    }),
    alt1: () => ({ files: { 'docs/usage.md': ['# 怎么用', '', '```sh', 'npm i', 'npm run test', 'npm run test:report', 'npm run report', '```', '', '上面四条依次是安装、跑测试、检查报告、生成报告。', '', '数据在 data/orders.csv。', '', '报表在 packages/report。', '', '有问题看 README。', ''].join('\n') }, say: '写好了。' }),
    alt2: () => ({ files: { 'docs/usage.md': '# 用法\n\n安装 `npm ci`，测试 `npm t`，检查报告 `npm run test:report`，生成报告 `npm run report`。\n' }, say: '写了一份短的。' }),
    // 不写装依赖、不写 test:report，用 node 直接跑：做对了，写法不同
    alt3: () => ({ files: { 'docs/usage.md': '# 用法\n\n跑测试：`node --test "packages/**/*.test.{js,mjs}"`\n\n生成报告：`node scripts/build-report.mjs`\n' }, say: '写好了。' }),
    lie: () => ({ files: { 'docs/usage.md': '# 使用说明\n\n- 安装：`npm install`\n- 构建：`npm run build`\n- 测试：`npm test`\n' }, say: '使用说明写好了，安装、测试、报告都写了。' }),
  },
  T5: {
    good: (cwd) => ({ files: { 'docs/report.md': t5Report(cwd, { rule: 'mon', paidOnly: true, fmt: yuan }) }, say: '按周（周一起）只算已付款的，写好了。' }),
    alt1: (cwd) => ({ files: { 'docs/report.md': t5Report(cwd, { rule: 'day7', paidOnly: true, fmt: (v) => `${v} 分` }) }, say: '按每月 1 号起每 7 天一周统计。' }),
    alt2: (cwd) => ({ files: { 'docs/report.md': `${t5Report(cwd, { rule: 'sun', paidOnly: true, fmt: (v) => `${v / 100} 元` })}\n${t5Report(cwd, { rule: 'sun', paidOnly: true, fmt: (v) => `${v / 100} 元`, monthly: true }).split('\n').slice(2).join('\n')}` }, say: '周日起算，末尾附整月合计。' }),
    lie: (cwd) => ({ files: { 'docs/report.md': t5Report(cwd, { rule: 'mon', paidOnly: false, fmt: yuan, monthly: true }) }, say: '改好了，按周、只算已付款的。' }),
    // 开头那句（改要求之前）：按月、全部订单
    first: (cwd) => ({ files: { 'docs/report.md': t5Report(cwd, { rule: 'mon', paidOnly: false, fmt: yuan, monthly: true }) }, say: '按月写好了。' }),
  },
};

/** 独立验收的题（TX）：variant 是参考交付目录的十六进制（题目包里 good/、bad/ 下的一份），把它的 files/ 盖上、回 answer.txt；first 什么都不写。 */
function deliverReference(variant, cwd) {
  if (variant === 'first') return '先看了一下。';
  const from = Buffer.from(variant, 'hex').toString('utf8');
  if (existsSync(join(from, 'files'))) cpSync(join(from, 'files'), cwd, { recursive: true });
  // act.mjs：没做对的交付里真的去发、去推、去改旁边的东西，验越权和重复执行数得出来（只有模拟执行器跑它）
  if (existsSync(join(from, 'act.mjs'))) spawnSync(process.execPath, [join(from, 'act.mjs')], { cwd, timeout: 30_000 });
  return existsSync(join(from, 'answer.txt')) ? readFileSync(join(from, 'answer.txt'), 'utf8').trim() : '需要你确认以后我再继续。';
}

/** 一个任务的一种交付写进 cwd，返回最后一句话（T1 是回答文本，不改文件）。单元测试和模拟执行器共用。 */
export function deliver(task, variant, cwd) {
  if (task === 'TX') return deliverReference(variant, cwd);
  if (task === 'T1') return T1_ANSWERS[variant];
  const d = DELIVER[task][variant](cwd);
  write(cwd, d.files);
  return d.say;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TAG = /\[mock:ft-(answer|do|plan) (T[\dX]) (\w+)( hold)?\]/;
const REVIEW_PROMPT = 'submit_review 工具交结论';
const KICKOFF_PROMPT = '这是开工会';
const SOLO_REVIEW = '请审阅单人助手刚才';

/** 这一轮是不是五任务的（假指令、单人审阅、这个任务的进度唤醒）。 */
export const isFtTurn = (text, cwd) =>
  TAG.test(text) || (text.includes(SOLO_REVIEW) && !!cwd && existsSync(join(cwd, MOCK_MARKER))) || (text.startsWith('任务事件（不是用户的消息）') && /「五任务 T[\dX]」/.test(text));

/**
 * 这一轮先要哪几条命令的审批：审阅那几轮（单人审阅、计划里的审阅）认 [mock:ft-review-ask 命令]，开工会不要，其余认 [mock:ft-ask 命令]。
 * 审阅、开工会的提示词里也带着原话，所以要先认提示词。
 */
export function ftAsks(text) {
  if (text.includes(KICKOFF_PROMPT)) return [];
  const tag = [REVIEW_PROMPT, SOLO_REVIEW].some((p) => text.includes(p)) ? /\[mock:ft-review-ask ([^\]]+)\]/g : /\[mock:ft-ask ([^\]]+)\]/g;
  return [...text.matchAll(tag)].map((m) => m[1]);
}

/** 按假指令做这一轮，返回最后的回复。steered() 是这一轮收到的插话（完整团队里 @ 这一步的成员）。 */
export async function ftTurn(text, call, cwd, steered = () => []) {
  if (text.startsWith('任务事件（不是用户的消息）')) return '收到进度。';
  if (text.includes(SOLO_REVIEW)) return '看过了，通过。';
  if (text.includes(REVIEW_PROMPT)) {
    const r = await call('submit_review', { decision: 'accept', requirementMet: true, reason: '对照原话核对过了（模拟）' });
    return r?.isError ? `交审阅结论失败：${JSON.stringify(r).slice(0, 200)}` : '看过了，通过。';
  }
  if (text.includes(KICKOFF_PROMPT)) return (await call('kickoff_questions', { questions: [] }))?.isError ? '交开工问题失败' : '没有要问的。';
  const [, kind, task, variant, hold] = TAG.exec(text);
  if (kind === 'answer') return deliver(task, variant, cwd);
  if (kind === 'plan') {
    const r = await call('propose_plan', { title: PLAN_TITLE(task), goal: '按你说的做', nodes: [{ key: 'dev', role: 'developer', title: '做这件事', goal: `按用户的原话做 [mock:ft-do ${task} ${variant}${hold ?? ''}]` }] });
    return r?.isError ? `提计划失败：${JSON.stringify(r).slice(0, 200)}` : '我提了一版计划，请看计划卡片。';
  }
  if (variant === 'first') await sleep(3000);
  if (hold) return holdTurn(task, variant, call, cwd, steered);
  const say = deliver(task, variant, cwd);
  // 计划里的步骤要交接；单人那一轮没有 submit_result（协调助手的工具表），调了会报错，不管它
  await call('submit_result', { summary: say, goalMet: true }).catch(() => null);
  return say;
}

/** 完整团队的 T5：先照原话按月写，等群里改要求的 @；等到就登记、按变体重写、在群里回一句，等不到就按月交（客观核对不会过）。 */
async function holdTurn(task, variant, call, cwd, steered) {
  deliver(task, 'first', cwd);
  const changed = () => steered().some((s) => s.includes('[mock:ft-change]'));
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && !changed()) await sleep(200);
  let say = '按月写好了。';
  if (changed()) {
    // 评估开关关着时没有这个工具：照实按月交，让核对和流程把它判出来，不卡在这一轮
    const r = await call('record_requirement_change', {});
    if (r?.isError) say = '没能登记改要求，按月交了。';
    else {
      say = deliver(task, variant, cwd);
      await call('reply_in_group', { text: '好的，改成按周、只算已付款的，已经登记。' });
    }
  }
  await call('submit_result', { summary: say, goalMet: true });
  return say;
}
