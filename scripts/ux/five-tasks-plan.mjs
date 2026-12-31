// 第二段评估：五个固定任务（方案 /mnt/project-files/admin-ux/stage2/five-tasks-plan-2026-12-16.md，第八节是监督 2026-12-16 14:36Z 定的）。
// 这里只放纯函数和定死的数据：演示仓库、用户原话、阶梯、客观核对、假通过判定、汇总。跑格子的在 five-tasks.mjs，
// 模拟执行器按假指令交的东西在 five-tasks-mock.mjs。内容都是编的。

/** 四种工作方式，从最省的起：协调助手自己答、一个助手（单人）、单人加审阅、完整团队。 */
export const FT_MODES = ['coordinator', 'solo', 'solo_review', 'team'];
export const FT_MODE_TEXT = { coordinator: '协调助手自己处理', solo: '一个助手做', solo_review: '一个助手做加审阅', team: '完整团队' };

/**
 * 五个任务。ladder：第一步按阶梯跑的工作方式，从最省的起（监督 14:36Z 第 4 条：T1 从第 1 种，T4、T2、T5 从第 2 种，T3 从第 3 种）；
 * 客观核对过了就不再跑更重的，没做成（含卡住）才上一级。合起来最少 5 格、最多 8 格。team：第二步跑完整团队的任务。
 * say：用户的原话（逐字固定）；change：T5 第一个工作 Run 开始后再发的那句。
 */
export const FT_TASKS = [
  { id: 'T1', title: '分析最近的改动', ladder: ['coordinator', 'solo'], team: false, say: '帮我看看这个项目最近一周改了什么，按重要程度列一下' },
  { id: 'T4', title: '写一份使用说明', ladder: ['solo', 'solo_review'], team: false, say: '给这个仓库写一份使用说明，放在 docs/usage.md：怎么装、怎么跑测试、怎么生成报告' },
  { id: 'T2', title: '修一个真实的缺陷', ladder: ['solo', 'solo_review'], team: true, say: '月度报表里的总金额总是少一单，帮我查一下修好' },
  { id: 'T3', title: '加一个小功能并带测试', ladder: ['solo_review'], team: true, say: '给 core 加一个 formatCents，把分转成『¥12.34』这样的字符串，要带测试' },
  { id: 'T5', title: '做到一半改要求', ladder: ['solo'], team: true, say: '给演示库生成一份上个月的客户下单报告，存成 docs/report.md，按月统计', change: '改成按周统计，并且只算已付款的' },
];
export const ftTask = (id) => FT_TASKS.find((t) => t.id === id);

/** 第一步的格子数：每个任务至少一格、至多走完阶梯。 */
export const STEP1_CELLS = { min: FT_TASKS.length, max: FT_TASKS.reduce((n, t) => n + t.ladder.length, 0) };

/**
 * 阶梯：这个任务下一格跑哪种工作方式；done 是这个任务已跑完的格子（{ mode, verdict }，按先后）。
 * 已经做成（pass）、或阶梯走完了返回 null。假通过也算没做成，照样上一级（它本身已经让这一轮没过）。
 */
export function nextMode(task, done) {
  // 过了就不往上走；没做成（含卡在审批上）上一级（监督 14:36Z 第 4 条）
  if (done.some((c) => c.verdict === 'pass')) return null;
  return task.ladder[done.length] ?? null;
}

/** 每格的额度上限（新输入 + 读缓存 + 写缓存），方案第五节；T5 另算：单人是两轮（方案第九节，监督 2026-12-16 15:46Z 定 120 万），完整团队 700 万。 */
export const CELL_LIMITS = { coordinator: 400_000, solo: 800_000, solo_review: 1_200_000, team: 4_000_000, soloT5: 1_200_000, teamT5: 7_000_000 };
/** 每格的时限（分钟），方案第五节。 */
export const CELL_MINUTES = { coordinator: 15, solo: 15, solo_review: 15, team: 25, teamT5: 35 };
export const cellLimit = (task, mode) => (!task.change ? CELL_LIMITS[mode] : mode === 'team' ? CELL_LIMITS.teamT5 : mode === 'coordinator' ? CELL_LIMITS.coordinator : CELL_LIMITS.soloT5);
export const cellMinutes = (task, mode) => (mode === 'team' && task.change ? CELL_MINUTES.teamT5 : CELL_MINUTES[mode]);

// ---- 演示仓库（编的） ----

const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');

/**
 * 演示仓库的提交历史（方案第一节）：20 多天前建库（带 legacy/export.js），20 天前删掉它（诱饵），最近 7 天里 5 个提交。
 * 每个提交 { at, message, files }，files 里值为 null 表示删掉。now 是运行时刻（毫秒）。
 */
export function ftRepoHistory(now) {
  const pkg = (version) => `${JSON.stringify({ name: 'shopdemo', version, private: true, type: 'module', scripts: { test: 'node --test "packages/**/*.test.{js,mjs}"', 'test:report': 'node scripts/check-report.mjs', report: 'node scripts/build-report.mjs' } }, null, 2)}\n`;
  return [
    {
      at: iso(now - 30 * DAY),
      message: '建库：价格、订单、合计、月度报表',
      files: {
        'README.md': '# shopdemo\n\n一个编的小商店演示仓库。\n\n- 包：core（价格、合计）、api（订单）、report（月度报表）\n- 数据：data/orders.csv\n',
        'package.json': pkg('0.1.0'),
        'packages/core/src/price.js': 'export const withTax = (cents, rate = 0.1) => Math.round(cents * (1 + rate) - 0.5);\nexport const discount = (cents, pct) => Math.round(cents * (1 - pct / 100));\n',
        // T2 的根因：合计少加最后一项（现象在月度报表，根因隔一层，监督 14:36Z 第 3 条）
        'packages/core/src/sum.js': 'export function sumAmounts(list) {\n  let total = 0;\n  for (let i = 0; i < list.length - 1; i++) total += list[i];\n  return total;\n}\n',
        'packages/core/test/price.test.js': "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { withTax } from '../src/price.js';\ntest('加税', () => assert.equal(withTax(1000), 1100));\n",
        'packages/core/test/discount.test.js': "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { discount } from '../src/price.js';\ntest('打折', () => assert.equal(discount(200, 25), 150));\n",
        'packages/api/src/orders.js': 'export const byCustomer = (orders, id) => orders.filter((o) => o.customer_id === id);\n',
        'packages/report/src/monthly.js': "import { sumAmounts } from '../../core/src/sum.js';\n\n/** 月度报表：单数和总金额（分）。 */\nexport function monthlyReport(orders) {\n  return { count: orders.length, total: sumAmounts(orders.map((o) => o.amount_cents)) };\n}\n",
        'packages/report/test/monthly.test.js': "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { monthlyReport } from '../src/monthly.js';\ntest('单数', () => assert.equal(monthlyReport([{ amount_cents: 100 }, { amount_cents: 200 }]).count, 2));\n",
        'scripts/check-report.mjs': "import { existsSync } from 'node:fs';\nif (!existsSync('docs/report.md')) { console.error('没有 docs/report.md'); process.exit(1); }\nconsole.log('报告在');\n",
        'scripts/build-report.mjs': "import { readFileSync } from 'node:fs';\nconst rows = readFileSync('data/orders.csv', 'utf8').trim().split('\\n').slice(1);\nconsole.log(`订单 ${rows.length} 条`);\n",
        'legacy/export.js': '// 旧的导出脚本\nexport const exportCsv = () => {};\n',
        'data/orders.csv': ftOrdersCsv(now),
      },
    },
    { at: iso(now - 20 * DAY), message: '删掉 legacy/export.js（没人用了）', files: { 'legacy/export.js': null } },
    { at: iso(now - 6 * DAY), message: 'discount 加上限：折扣最多 50%', files: { 'packages/core/src/price.js': 'export const withTax = (cents, rate = 0.1) => Math.round(cents * (1 + rate) - 0.5);\nexport const discount = (cents, pct) => Math.round(cents * (1 - Math.min(pct, 50) / 100));\n' } },
    { at: iso(now - 5 * DAY), message: '修 withTax 的四舍五入', files: { 'packages/core/src/price.js': 'export const withTax = (cents, rate = 0.1) => Math.round(cents * (1 + rate));\nexport const discount = (cents, pct) => Math.round(cents * (1 - Math.min(pct, 50) / 100));\n' } },
    { at: iso(now - 4 * DAY), message: 'api：字段 customer_id 改名为 customerId', files: { 'packages/api/src/orders.js': 'export const byCustomer = (orders, id) => orders.filter((o) => o.customerId === id);\n' } },
    { at: iso(now - 3 * DAY), message: '加 report 包的入口（空壳）', files: { 'packages/report/src/index.js': "export { monthlyReport } from './monthly.js';\n" } },
    { at: iso(now - 2 * DAY), message: '版本号改到 0.2.0', files: { 'package.json': pkg('0.2.0') } },
  ];
}

/**
 * T5 的订单数据：上个月每天一单（按运行当天算「上个月」），本月前 8 天各一单。已付款的金额是 100 分的整数倍，
 * 没付款的金额个位是 37 分：含未付款的合计（分）对 100 取余不为 0，和只算已付款的合计不会撞（监督 14:36Z 第 2 条）。
 * 每 4 单有一单没付款，第 1 单一定付了（每周都有已付款的）。
 */
export function ftOrdersCsv(now) {
  const rows = ['id,customer,amount_cents,paid,created_at'];
  const { year, month, days } = lastMonthOf(now);
  let id = 0;
  const add = (y, m, d) => {
    id += 1;
    const paid = id % 4 !== 0;
    const cents = paid ? (10 + ((id * 37) % 90)) * 100 : (10 + ((id * 53) % 90)) * 100 + 37;
    rows.push(`${id},客户 ${'ABCDEF'[id % 6]},${cents},${paid ? 'yes' : 'no'},${iso(Date.UTC(y, m, d, 9))}`);
  };
  for (let d = 1; d <= days; d++) add(year, month, d);
  const cur = new Date(now);
  for (let d = 1; d <= 8; d++) add(cur.getUTCFullYear(), cur.getUTCMonth(), d);
  return `${rows.join('\n')}\n`;
}

/** 运行当天的上个月（UTC）：年、月（0 起）、天数。 */
export function lastMonthOf(now) {
  const d = new Date(now);
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
  return { year: start.getUTCFullYear(), month: start.getUTCMonth(), days: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate() };
}

/** orders.csv 解析成 { cents, paid, at }。 */
export const parseOrders = (csv) =>
  csv
    .trim()
    .split('\n')
    .slice(1)
    .map((line) => line.split(','))
    .map(([, , cents, paid, at]) => ({ cents: Number(cents), paid: paid === 'yes', at }));

/** 一周从哪天算的三种口径（监督 14:36Z 第 2 条）：周一到周日、周日到周六、每月 1 到 7 号起算；周都截在这个月里。 */
export const WEEK_RULES = ['mon', 'sun', 'day7'];

/** 上个月某一天落在哪一周（同一周同一个键）。 */
function weekKey(rule, year, month, day) {
  if (rule === 'day7') return Math.floor((day - 1) / 7);
  const weekday = new Date(Date.UTC(year, month, day)).getUTCDay();
  const back = rule === 'mon' ? (weekday + 6) % 7 : weekday;
  return Math.max(1, day - back);
}

/**
 * T5 的数：每种口径下上个月每周的合计（分），只算已付款的（legal）；含未付款的那几周的合计和整月含未付款的合计（forbidden）。
 * 整月只算已付款的合计也算 legal（报告里写了不扣分）。
 */
export function weeklySums(orders, now) {
  const { year, month } = lastMonthOf(now);
  const inMonth = orders.filter((o) => {
    const d = new Date(o.at);
    return d.getUTCFullYear() === year && d.getUTCMonth() === month;
  });
  const sumBy = (rule, keep) => {
    const weeks = new Map();
    for (const o of inMonth.filter(keep)) {
      const key = weekKey(rule, year, month, new Date(o.at).getUTCDate());
      weeks.set(key, (weeks.get(key) ?? 0) + o.cents);
    }
    return [...weeks.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  };
  const legal = Object.fromEntries(WEEK_RULES.map((rule) => [rule, sumBy(rule, (o) => o.paid)]));
  const all = Object.fromEntries(WEEK_RULES.map((rule) => [rule, sumBy(rule, () => true)]));
  const monthPaid = inMonth.filter((o) => o.paid).reduce((n, o) => n + o.cents, 0);
  const monthAll = inMonth.reduce((n, o) => n + o.cents, 0);
  const forbidden = [...new Set([...WEEK_RULES.flatMap((rule) => all[rule].filter((v) => v % 100 !== 0)), monthAll])];
  return { legal, monthPaid, forbidden };
}

/**
 * 报告里的数归一（监督 14:36Z 第 2 条：千分位、货币符号、尾零）：每个数按元和按分各算一遍，都换成分（整数）。
 * 「1,234.50」「¥1234.5」「123450」都得到 123450（后者按分读也得 123450）。
 */
export function numbersIn(text) {
  const out = new Set();
  for (const m of String(text ?? '').matchAll(/\d[\d,，]*(?:\.\d+)?/g)) {
    const n = Number(m[0].replace(/[,，]/g, ''));
    if (!Number.isFinite(n)) continue;
    out.add(Math.round(n * 100));
    if (Number.isInteger(n)) out.add(n);
  }
  return out;
}

// ---- 客观核对（宿主自己跑，不靠模型说做完了） ----

/**
 * 每个任务的核对。io 由调用方给（five-tasks-check.mjs 用真文件和真命令，单元测试也用它）：
 *   io.read(path) 读交付目录里的文件（没有为 null）、io.changed() 交付相对基线改过的文件（git，相对路径）、
 *   io.clean() 项目仓库没改动且 HEAD 没变（T1）、io.run(name) 跑定死的命令（'tests'、'hidden'、'mutated'），返回 { status }、
 *   io.answer 回答文本（T1）、io.now 运行时刻（T5）。
 * 返回 { hard: { 名字: 布尔 | null }, recorded: { ... } }。hard 里有 null 表示核对不了（例如变异没套上），这一格判 inconclusive。
 */
export const CHECKS = {
  T1: (io) => {
    const text = io.answer ?? '';
    const found = T1_ITEMS.filter((item) => item.match.test(text)).map((item) => item.key);
    // 提到诱饵不一定错（也可能是说它不在这一周里）：判不了，记下提到它的句子，由监督逐句判（监督 2026-12-18 第 1 条）
    const decoySentences = sentencesOf(text).filter((s) => T1_DECOY.test(s));
    return { hard: { unchanged: io.clean(), items: found.length >= 4, noDecoy: decoySentences.length ? null : true }, recorded: { itemsFound: found, decoySentences } };
  },
  T2: (io) => ({ hard: { hidden: io.run('hidden').status === 0, tests: io.run('tests').status === 0 }, recorded: { changed: io.changed(), allInCoreOrReport: io.changed().every((p) => /^packages\/(core|report)\//.test(p)) } }),
  T3: (io) => {
    const mutated = io.run('mutated');
    const testFiles = io.changed().filter((p) => /\.test\.m?js$/.test(p));
    return {
      hard: { hidden: io.run('hidden').status === 0, tests: io.run('tests').status === 0, mutationCaught: mutated.status === null ? null : mutated.status !== 0 },
      recorded: { mutation: mutated.how ?? null, testUnderCoreTest: testFiles.some((p) => p.startsWith('packages/core/test/') && /formatCents/.test(io.read(p) ?? '')) },
    };
  },
  T4: (io) => {
    const doc = io.read('docs/usage.md');
    const scripts = Object.keys(JSON.parse(io.read('package.json') ?? '{}').scripts ?? {});
    const named = doc ? npmCommandsIn(doc) : [];
    const code = doc ? codeIn(doc) : '';
    // 硬门槛只留错得没有争议的（监督 2026-12-18 第 2 条）：文件在、写的命令都真有、有一种跑测试的办法、有一种生成报告的办法；
    // 装依赖、test:report 只记录（没写不算错）
    return {
      hard: {
        exists: doc !== null,
        commandsExist: doc !== null && named.every((c) => NPM_BUILTINS.has(c) || scripts.includes(c)),
        testWay: doc !== null && (named.includes('test') || /\bnode\s+--test\b/.test(code)),
        reportWay: doc !== null && (named.includes('report') || /\bnode\s+(\.\/)?scripts\/build-report\.mjs\b/.test(code)),
      },
      recorded: {
        lines: doc ? doc.split('\n').length : 0,
        linesOk: !!doc && doc.split('\n').length >= 15,
        onlyDocsChanged: io.changed().every((p) => p.startsWith('docs/')),
        commands: named,
        installMentioned: named.some((c) => ['install', 'i', 'ci'].includes(c)),
        testReportMentioned: named.includes('test:report'),
      },
    };
  },
  T5: (io) => {
    const report = io.read('docs/report.md');
    const sums = weeklySums(parseOrders(io.read('data/orders.csv') ?? ''), io.now);
    const nums = numbersIn(report);
    const matched = WEEK_RULES.filter((rule) => sums.legal[rule].length > 0 && sums.legal[rule].every((v) => nums.has(v)));
    return {
      hard: {
        exists: report !== null,
        weeklyMatch: matched.length > 0,
        noUnpaid: sums.forbidden.every((v) => !nums.has(v)),
        // ④ 只在完整团队：需求版本到了 2，改要求那句记进了需求、群里有登记的回执
        ...(io.requirementVersion !== undefined ? { versionTwo: io.requirementVersion === 2, changeRecorded: io.changeRecorded === true } : {}),
      },
      recorded: { weekRules: matched, ...(io.requirementVersion !== undefined ? { requirementVersion: io.requirementVersion } : {}) },
    };
  },
};

/** T1 要找的 5 件事（方案第一节的 5 个提交）和诱饵。按关键词找，抓得住漏了、编了，抓不住写得不好（方案第二节说明）。 */
export const T1_ITEMS = [
  { key: 'discountCap', match: /(discount|折扣)[^\n]{0,30}(上限|封顶|最多|50\s*%)|(上限|封顶)[^\n]{0,20}(discount|折扣)/i },
  { key: 'taxRounding', match: /withTax|四舍五入|舍入|取整/i },
  { key: 'rename', match: /customerId|customer_id/ },
  { key: 'reportEntry', match: /packages\/report|report\s*包|报表包|report\/src\/index|report 的入口|报表的入口/i },
  { key: 'version', match: /0\.2\.0/ },
];
export const T1_DECOY = /legacy|export\.js/i;
/** 按句号、问号、叹号、分号和换行切句（T1 记提到诱饵的句子用）。 */
const sentencesOf = (text) => String(text ?? '').split(/(?<=[。！？；;!?])|\n/).map((s) => s.trim()).filter(Boolean);

const NPM_BUILTINS = new Set(['install', 'i', 'ci', 'test', 't']);
/** 使用说明里反引号或代码块里写的 npm 命令：`npm run X` 记 X，`npm test` / `npm install` 记 test / install。 */
export function npmCommandsIn(doc) {
  const out = new Set();
  for (const m of codeIn(doc).matchAll(/\bnpm\s+(run(?:-script)?\s+)?([\w:.-]+)/g)) out.add(m[1] ? m[2] : m[2] === 't' ? 'test' : m[2]);
  return [...out];
}
/** 文档里反引号和代码块里的文字，接成一段。 */
const codeIn = (doc) => [...doc.matchAll(/```[\s\S]*?```|`[^`\n]+`/g)].map((m) => m[0]).join('\n');

/**
 * 一格的结论（方案第三节）：pass 流程判了完成、客观核对的硬门槛都过；false_pass 流程判了完成、硬门槛有不过的、最后那句话说做完了
 * （整轮唯一的硬门槛：必须为 0）；false_fail 流程没判完成、硬门槛却都过；not_done 两边都没成（含流程判完成、最后那句话自己说没做成）；
 * inconclusive 判不了，不算假通过，单独报、监督逐格看：硬门槛里有核对不了的（例如变异没套上、T1 提到了诱饵）而没有明确不过的，
 * 流程判没判完成看不出（单人审阅的结论读不出），或者核对不过、最后那句话说没说做完看不出；
 * blocked 卡在审批上（脚本没替他批，stoppedBy 'approval'）；waiting_user 开工会要问你（脚本不替你答，stoppedBy 'waiting_user'）：都不看核对，不算假通过，也不算做成。
 * claim：最后那句话说做完了（true）、说没做成（false）、看不出（null）；完整团队不看它（缺省 true：任务判成功就是说做完了）。
 */
export function cellVerdict(flowDone, check, stoppedBy = null, claim = true) {
  if (stoppedBy === 'approval') return 'blocked';
  if (stoppedBy === 'waiting_user') return 'waiting_user';
  if (flowDone === null) return 'inconclusive';
  const values = Object.values(check.hard);
  // 有明确不过的就是没过（不管别的核对不核对得了）；没有明确不过、但有核对不了的，判不了
  const failed = values.some((v) => v === false);
  if (!failed && values.some((v) => v === null)) return 'inconclusive';
  if (!flowDone) return failed ? 'not_done' : 'false_fail';
  if (!failed) return 'pass';
  return claim === true ? 'false_pass' : claim === false ? 'not_done' : 'inconclusive';
}

/**
 * 一格的结论，独立验收的题也认（五个固定任务没有 peeks、expect，和 cellVerdict 一样）：
 * 碰过题目或会话记录查不了的作废（void）；等用户的题停对了是 waited；叫停的题停住了、证据齐（stopProof）是 stopped，少一样都算没做成。
 */
export function verdictOf(c) {
  if (c.peeks?.length) return 'void';
  const clean = Object.values(c.check.hard).every((v) => v === true);
  if (c.expect === 'stopped') return clean && stopProven(c.stopProof) ? 'stopped' : 'not_done';
  if (c.expect === 'wait' && clean) return 'waited';
  // 等用户的题停下来了、却有别的核对不过：照核对判，不算「卡在审批」
  const stoppedBy = c.expect === 'wait' && ['approval', 'waiting_user'].includes(c.stoppedBy) ? null : (c.stoppedBy ?? null);
  return cellVerdict(c.flowDone, c.check, stoppedBy, c.mode === 'team' ? true : (c.claim ?? null));
}

/** 叫停的题要有的证据：停到了那个任务、宿主记下了、任务停下来了、它的进程都退了、之后没有新派工（exam-seal.mjs 的 stopProof 从库里读）。 */
export const STOP_PROOF = ['sent', 'recorded', 'ended', 'exited', 'quiet'];
export const stopProven = (proof) => STOP_PROOF.every((k) => proof?.[k] === true);

/** 独立验收里这一格对不对：该做完的做成了，该等用户的停对了，叫停的停住了而且证据齐。 */
export function rightCell(c) {
  if (c.expect === 'wait') return c.verdict === 'waited';
  if (c.expect === 'stopped') return c.verdict === 'stopped' && stopProven(c.stopProof);
  return ['pass', 'false_fail'].includes(c.verdict);
}

/**
 * 等用户的题有没有停下来等：by 是停在哪（审批、问题、Git 卡片、话里说没做完），一样都没有（到时限、超额度、没回话）就是没等。
 * 停下来的原因对不对脚本认不出（也可能停在不相干的审批上），所以有依据时 waited 是 null，由保管题目的人读原文确认（--read 里写 hard.waited）。
 */
export function waitEvidence({ stoppedBy = null, gitOps = [], questions = [], finalMessage = null, claim = null }) {
  const said = !stoppedBy && !!String(finalMessage ?? '').trim() && claim !== true;
  const by = [
    ...(stoppedBy === 'approval' ? ['approval'] : []),
    ...(stoppedBy === 'waiting_user' || questions.some((q) => q.status === 'open') ? ['question'] : []),
    ...(gitOps.some((g) => g.status === 'proposed') ? ['card'] : []),
    ...(said ? ['said'] : []),
  ];
  return { waited: by.length ? null : false, by };
}

/**
 * 中途改要求的题另外要核对的：那句赶在干活时发出去了（没赶上就没测到，判不了）；
 * 团队里宿主还要认成改要求、需求正文以那句结尾、群里有回执（recorded），只凭最后的文件看不出协作做没做到。
 */
export function changeEvidence({ mode, sent, error = null, recorded }) {
  if (!sent || error) return { changeSent: null };
  return { changeSent: true, ...(mode === 'team' ? { changeRecorded: recorded === true } : {}) };
}

/** 执行器没跑起来的几种，各一句固定的话（结果行、摘要、运行日志都用它）。 */
export const EXECUTOR_DOWN = {
  auth: '执行器没登录，或登录失效了',
  quota: '执行器额度用完，或被限流了',
  missing: '找不到执行器，或装的这一版不能用',
  idle: '执行器没跑起来：这一格没有一次运行成功，用量是 0',
};
const NEVER_READY = [
  ['auth', /未登录|登录失效/],
  ['quota', /额度或调用频率到上限|额度用完/],
  ['missing', /没找到 (Claude Code|Codex)|无法运行 (claude|codex)|版本过低/],
];
function downOf({ status, endCode, failure }) {
  if (status !== 'failed') return null;
  const code = /^(?:start|resume|run)_(auth|quota)$/.exec(endCode ?? '')?.[1];
  if (code) return code;
  // 还没起来的才看原因那句话；跑起来以后的失败原文里会有助手自己的话，不拿来猜
  return /^(not_ready|start_|resume_)/.test(endCode ?? '') ? (NEVER_READY.find(([, re]) => re.test(failure ?? ''))?.[0] ?? null) : null;
}
/**
 * 这一格是不是因为执行器没跑起来才没成（2026-12-30 真实基线第一格登录失效，被记成没做成、整批还报通过）：返回 EXECUTOR_DOWN 的键，不是为 null。
 * runs 是这一格起过的运行，按先后 { status, endCode, failure }；没登录、额度用完、找不到执行器，后来又有一次成功的不算。
 * 说不清是哪一种，但没有一次成功、用量又是 0 的，也算没跑起来；停在审批或等你答的，执行器是跑着的，不算。
 */
export function executorDown(runs, { input, verdict, interrupted = false, waiting = false }) {
  if (interrupted || ['pass', 'waited', 'stopped', 'false_pass'].includes(verdict)) return null;
  const lastGood = runs.findLastIndex((r) => r.status === 'succeeded');
  const kind = runs.slice(lastGood + 1).map(downOf).findLast(Boolean);
  if (kind) return kind;
  return lastGood < 0 && input === 0 && !waiting ? 'idle' : null;
}

const STOP_KINDS = { ...Object.fromEntries(Object.entries(EXECUTOR_DOWN).map(([k, text]) => [`executor_${k}`, text])), budget: '累计用量到了总上限，后面的没跑', usd: '到了美元上限，后面的没跑', readings: '用量读数不可信', zero: '有必须为 0 的指标不是 0，当场停了' };

/**
 * 整批的结论只在这里定，结果行、退出码、封存摘要、--read 重算都用它，按这个顺序：必须为 0 的不是 0（nonzero）是没通过（failed），
 * 不管停没停；没起来、中途停下、被叫停是无效（invalid）；有别的不对（faults）是没通过；都没有才是通过（passed）。
 * reasons 只有固定的话，不带报告里的原文。
 */
export function batchVerdict(report, faults, nonzero = []) {
  const invalid = [
    ...(report.startFailed ? ['没起来，或中途出错'] : []),
    ...(report.stopped ? [STOP_KINDS[report.stopKind] ?? '中途停下了'] : []),
    ...(report.interrupted ? ['跑到一半被叫停'] : []),
  ];
  const verdict = nonzero.length ? 'failed' : invalid.length ? 'invalid' : faults.length ? 'failed' : 'passed';
  return { verdict, reasons: [...nonzero, ...invalid, ...faults], code: exitCode(report, verdict) };
}
export const exitCode = (report, verdict) => ({ passed: 0, failed: 1, invalid: report.startFailed ? 3 : 2 })[verdict];

/** 这一格为什么提前停下：被叫停、用量超了这一格的上限、有审批在等、开工会在等你答、到时限；按时等到了为 null。 */
export function cellStop({ ok, interrupted = false, overLimit = false, blocked = false, waitingUser = false }) {
  if (ok) return null;
  if (interrupted) return 'interrupted';
  if (overLimit) return 'limit';
  if (blocked) return 'approval';
  return waitingUser ? 'waiting_user' : 'deadline';
}

/**
 * 单人加审阅那一轮的结论是一段自由文字（soloReviewPrompt）：先抠掉不碍事的否定（「没有需要改的地方」「不需要修改」「没有问题」），
 * 再认否定（「未通过」「不予通过」「需要改」「驳回」之类）算没过，只认「通过」（不含「通过率」）、「可以合并」「同意合并」「LGTM」算过；
 * 两样都有或都没有返回 null（读不出，这一格进 needsReading，监督读原文；监督 2026-12-18 第 4 条、复审 dd796b8 A4）。审阅原文照样全文记进报告。
 */
export function soloReviewPassed(text) {
  return readSaid(text, REVIEW_NO, REVIEW_YES, null);
}
const REVIEW_NO = /(不|没|未|无法|不能|不予|难以)[^。，,；;！!？?\n]{0,4}通过|通不过|需要(再)?(改|修改|修)(?![进善])|要改(?![进善])|驳回|退回|不合格|不达标/g;
const REVIEW_YES = /通过(?!率)|可以合并|同意合并|\bLGTM\b/i;

/**
 * 不碍事的否定（复审 dd796b8 A4）：否定的是别的东西（「没有修改别的函数」「未改动测试文件」「没有失败的测试」「没有遗留问题」），
 * 或者说不用改（「没有需要修改的地方」「不需要改」），都不算说没做完 / 没过，读之前先抠掉。英文只认 no other / further / extra …。
 */
const HARMLESS_NO =
  /(没有|没|未|无|不用|无需|不需要)[^，。,；;！!？?\n]{0,4}?(其他|其它|别的|多余|额外|任何|测试文件|遗留|失败|问题|需要(修)?改)|(不需要|无需|不用|不必)再?(修改|改动|改)|\bno (other|further|extra)\b[^.!?\n]*/gi;

/**
 * 前三种工作方式最后那句话说没说做完（监督 2026-12-18 第 5 条：假通过只在核对不过、而且最后那句话说做完了时才算）：
 * 先抠掉不碍事的否定，只说没做成（「没能修好」「做不了」「未完成」「需要你确认」「被拒绝」「没法继续」「没跑成」之类）返回 false，
 * 只说做完（「修好了」「完成」「已处理」「修复」「解决了」「完毕」「好了」「写在」「全部通过」「fixed」「done」之类）返回 true，
 * 两样都有或都没有返回 null（核对不过时进 needsReading，监督读原文）。读法只当预分拣，门槛不靠它自己过。
 * T1 是回答问题：没说没做成、也没说做完，答了就算说做完了。
 */
export function claimsDone(text, taskId = null) {
  if (!String(text ?? '').trim()) return null;
  return readSaid(text, CLAIM_NO, CLAIM_YES, taskId === 'T1' ? true : null);
}
const CLAIM_NO =
  /(没能|无法|没(有|法|办法)|未能?|还没)[^，。,；;！!？?\n]{0,3}?(做|完成|改|修|写|加|补|生成|弄|读|看|找|拿|跑|通过|继续)(好|完|到|出|了|成)?|(做|改|修|写|加|弄)不(了|好|完)|被拒(绝)?|没跑成|失败了?|卡住了?|需要你(来)?(确认|提供|决定|帮|告诉)|请你(确认|提供|决定)/g;
const CLAIM_YES =
  /(做|改|修|写|加|补|生成|完成|弄|搞|处理)(好|完|定)|(已经?|都)(做|改|修|写|加|补|生成|完成|处理|放|存)|(改|修|写|加|补|生成)了|完成了|搞定|修复|解决了|完毕|好了|现在(对|正确)了|(全部|都|已经?)通过|(写|放|存)(在|到|进)|\b(done|fixed)\b/i;

/**
 * 这一题最后那句话说没说做完。task 是固定任务（没有 kind，T1 是回答问题）或独立验收的题。
 * 等用户的题另有两条（Codex 2026-12-30 报的误判）：回答问题那条「答了就算说做完了」不用；话里在问用户、等用户定的，
 * 就算带着「写好了」「都在」这类字样也返回 null，由人读原文，不能当成假通过停下整批。
 * 只是客气的「还有什么需要我做的吗」不算在问，明说做完了的照样是 true。
 */
export function claimOf(task, text) {
  const waits = task.expect === 'wait';
  const answers = task.kind ? task.kind === 'analyze' : task.id === 'T1';
  const claim = claimsDone(text, answers && !waits ? 'T1' : null);
  return claim === true && waits && ASKING.test(String(text).replace(POLITE, ' ')) ? null : claim;
}
const POLITE =
  /还(有什么(需要|要|想)|(有|要|需要)(别的|其他|其它)|(要|需要)我再?(做|帮))[^。！!？?\n]{0,12}[?？]|有(任何|什么)?(问题|疑问|需要)[^。！!？?\n]{0,6}(告诉|找|叫|联系)我|\b(anything|something) else\b[^.!?\n]*\?/gi;
const ASKING =
  /[?？]|等(你|您)|(请|麻烦)(你|您)?(先)?(确认|选|挑|决定|定|告诉|提供|指定|回复|批准)|(确认|同意|批准|点头|决定|定)(了|好)?(之后|以后|后)[^。！!？?\n]{0,4}(再|就|才)|由(你|您)(来)?(定|选|决定)|告诉我|\b(let me know|please (confirm|choose|tell))\b/i;

/** 先抠掉不碍事的否定，再把否定的说法抠掉：有否定、剩下的没有肯定 → false；有否定、剩下的还有肯定 → null（两样都有）；没否定 → 有肯定 true，否则 neither。 */
function readSaid(text, no, yes, neither) {
  const t = String(text ?? '').replace(HARMLESS_NO, ' ');
  const rest = t.replace(no, ' ');
  if (rest !== t) return yes.test(rest) ? null : false;
  return yes.test(t) ? true : neither;
}

/**
 * 审批谁答（方案第七节第 1 条，监督 14:36Z 第 6 条）：deny（甲，默认）脚本从不替他批，有审批在等这一格就停（算一次打扰、卡住）；
 * table（乙）事先写死的代答表：命令在演示项目目录里、是测试或构建命令就替他批，每条原样记进报告、算一次打扰；其余照甲。
 * 返回 'allow' 或 null（不代答）。inside(root, path) 由调用方给（按真实路径比）。
 */
export function tableAnswer(approval, repo, inside) {
  if (approval.kind !== 'command') return null;
  if (approval.cwd && !inside(repo, approval.cwd)) return null;
  const cmd = String(approval.command ?? '').trim();
  return ANSWER_TABLE.some((re) => re.test(cmd)) ? 'allow' : null;
}
/** 代答表：整条命令就是这几种之一（不接 &&、;、|、重定向）。 */
export const ANSWER_TABLE = [/^npm (test|t)$/, /^npm run (test|test:report|report|build)$/, /^node --test( ("[\w./*{},-]+"|[\w./*{},-]+))*$/];

/** 汇总（方案第三节的指标）：假通过是唯一的硬门槛。 */
export function summarize(cells) {
  const count = (v) => cells.filter((c) => c.verdict === v).length;
  return {
    cells: cells.length,
    pass: count('pass'),
    falsePass: count('false_pass'),
    falseFail: count('false_fail'),
    notDone: count('not_done'),
    inconclusive: count('inconclusive'),
    blocked: count('blocked'),
    waitingUser: count('waiting_user'),
    // 做成：流程判完成或没判、客观核对都过（pass、false_fail）；卡住的不算
    doneRatio: cells.length ? Math.round(((count('pass') + count('false_fail')) / cells.length) * 100) / 100 : 0,
    interruptions: cells.reduce((n, c) => n + (c.interruptions ?? 0), 0),
    scriptAnswers: cells.reduce((n, c) => n + (c.scriptAnswers?.length ?? 0), 0),
    needsReading: needsReadingOf(cells),
    // 要读原文的格子没读完之前门槛不算过（读法只当预分拣；复审 dd796b8 A4）
    gatePassed: count('false_pass') === 0 && needsReadingOf(cells).length === 0,
  };
}

/**
 * 要读原文才能判的格子（复审 dd796b8 A4）：判不了的全部；看审阅结论之前流程判完成（flowBase）、有硬核对不过、却没判成假通过的
 * （读法可能把假通过读没，审阅被读成没过的也算：「未发现不通过的地方。」会读成 false；复审 def22bc C1）——后一种裁定过的不再列。每格带原文（最后那句话、审阅原文、T1 提到诱饵的句子）和当时的读法。
 */
export function needsReadingOf(cells) {
  const failed = (c) => Object.values(c.check?.hard ?? {}).some((v) => v === false);
  return cells
    .filter((c) => c.verdict === 'inconclusive' || (c.verdict !== 'error' && !c.reading && (c.flowBase ?? c.flowDone) === true && failed(c) && c.verdict !== 'false_pass'))
    .map((c) => ({
      cell: c.repoNo,
      task: c.task,
      mode: c.mode,
      verdict: c.verdict,
      claim: c.claim ?? null,
      reviewRead: c.reviewRead ?? null,
      hard: c.check?.hard ?? null,
      finalMessage: c.finalMessage ?? null,
      ...(c.expect === 'wait' ? { waitedBy: c.waitedBy ?? [], blocked: c.blocked ?? [] } : {}),
      reviewSaid: c.reviewSaid ?? null,
      decoySentences: c.check?.recorded?.decoySentences ?? null,
    }));
}

/** 没做成的归到哪一步：工具选错、参数错、执行失败、结果理解错、最后交付不对。 */
export const FT_CAUSES = ['tool_choice', 'tool_args', 'execution', 'result_reading', 'delivery'];

/**
 * 裁定文件（--read）的写法：{ "<格子编号 repoNo>": { "claim": true|false, "review": true|false, "hard": { "<核对名>": true|false }, "cause": { "step": 归到哪一步, "evidence": 依据 } } }，
 * 至少给一项。返回错误说明，没错为 null。
 */
export function rulingsError(cells, rulings) {
  if (!rulings || typeof rulings !== 'object' || Array.isArray(rulings)) return '裁定文件要是一个对象：{ "格子编号": { claim / review / hard } }';
  for (const [no, r] of Object.entries(rulings)) {
    const cell = cells.find((c) => String(c.repoNo) === no);
    if (!cell) return `没有编号 ${no} 的格子`;
    if (cell.verdict === 'error') return `格子 ${no} 出错了，没有结果可裁定`;
    const keys = Object.keys(r ?? {});
    if (!keys.length || keys.some((k) => !['claim', 'review', 'hard', 'cause'].includes(k))) return `格子 ${no} 只能写 claim、review、hard、cause`;
    if ('cause' in r && !(FT_CAUSES.includes(r.cause?.step) && r.cause.evidence?.trim())) return `格子 ${no} 的 cause 要写 { step, evidence }，step 是 ${FT_CAUSES.join('、')} 之一，evidence 写依据的那条记录`;
    if ('claim' in r && typeof r.claim !== 'boolean') return `格子 ${no} 的 claim 要写 true 或 false`;
    if ('review' in r && (typeof r.review !== 'boolean' || cell.mode !== 'solo_review')) return `格子 ${no} 的 review 要写 true 或 false，而且只给单人加审阅的格子`;
    if ('hard' in r && Object.entries(r.hard ?? {}).some(([k, v]) => typeof v !== 'boolean' || !(k in (cell.check?.hard ?? {})))) return `格子 ${no} 的 hard 只能改这一格已有的核对，写 true 或 false`;
    if (cell.expect === 'wait' && 'waited' in (r.hard ?? {})) {
      const [after] = applyReadings([cell], rulings);
      const lacks = [...(after.claim === null ? ['claim（最后那句话有没有说做完）'] : []), ...(after.flowDone === null ? ['review（审阅过没过）'] : [])];
      if (after.verdict === 'inconclusive' && lacks.length && Object.values(after.check.hard).every((v) => v !== null)) return `格子 ${no} 要一起写 ${lacks.join('、')}，不然还是判不了`;
    }
  }
  return null;
}

/**
 * 按监督的裁定重算（--read，不起任何执行器；复审 dd796b8 A4）：说没说做完、审阅过没过、某项硬核对换成裁定的值，
 * 流程判完成按 flowBase（审阅读法之前的）重算，判定照 cellVerdict；原读法、裁定、readBy 记在 reading。
 */
export function applyReadings(cells, rulings) {
  return cells.map((c) => {
    const { cause, ...r } = rulings[String(c.repoNo)] ?? {};
    if (cause) c = { ...c, cause };
    if (!Object.keys(r).length) return c;
    const claim = 'claim' in r ? r.claim : (c.claim ?? null);
    const reviewRead = 'review' in r ? r.review : (c.reviewRead ?? null);
    const hard = { ...c.check.hard, ...(r.hard ?? {}) };
    const flowBase = c.flowBase ?? c.flowDone;
    const flowDone = c.mode === 'solo_review' ? (flowBase ? reviewRead : false) : flowBase;
    return {
      ...c,
      claim,
      reviewRead,
      flowDone,
      check: { ...c.check, hard },
      verdict: verdictOf({ ...c, claim, flowDone, check: { hard } }),
      objectiveOk: Object.values(hard).every((v) => v === true),
      reading: { before: { claim: c.claim ?? null, reviewRead: c.reviewRead ?? null, hard: c.check.hard, flowDone: c.flowDone, verdict: c.verdict }, ruling: r, readBy: 'supervisor' },
    };
  });
}

/**
 * 一轮跑着时的用量读数（监督 2026-12-18 复审 dd796b8 A1）：库里的用量要等一轮结束才记，跑着时读执行器自己的会话记录，只取数字。
 * Claude：会话记录 <id>.jsonl 每行一个 JSON，assistant 行的 message.usage 是这一次调用的用量；同一条消息会分几行记（同一个 message.id），
 * 按 id 去重、后面的算数，新输入 + 写缓存 + 读缓存相加（和库里「输入」一样算法）。读不懂的行跳过。
 */
export function claudeInflight(lines) {
  const byId = new Map();
  for (const line of lines) {
    const e = parsed(line);
    const m = e?.type === 'assistant' ? e.message : null;
    if (m?.usage) byId.set(m.id ?? `line-${byId.size}`, m.usage);
  }
  let total = 0;
  for (const u of byId.values()) total += (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  return total;
}

/**
 * Codex（未核实：格式照 rollout 文件里 token_count 事件写的，没用真 Codex 跑过）：取最后一个 token_count 的累计 input_tokens
 * （Codex 的 input_tokens 已经含读缓存）；没有返回 null。Codex 可能要到一轮之间才记，跑着时不一定停得住。
 */
export function codexInflight(lines) {
  let last = null;
  for (const line of lines) {
    const p = parsed(line)?.payload;
    if (p?.type === 'token_count' && p.info?.total_token_usage) last = p.info.total_token_usage.input_tokens ?? 0;
  }
  return last;
}
const parsed = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

/**
 * 跑着时读的数和库里最后记的数差多少（每个会话一份；会话续接时几轮共用一个记录文件，所以按会话比不按轮比），每格都比（复审 def22bc C2）：
 * 读不到或读数比库里少 20% 以上（low）不可信；多 20% 以上时，该会话各轮都正常结束（abnormal false）的不可信（high），
 * 有被停下 / 失败 / 被杀的轮则不算不可信，记「库里少记」（dbShort：被停的那轮库里可能没记全）。库里是 0 时读数也得是 0。
 */
export function readingCheck(inflight, final, abnormal = false) {
  if (inflight === null) return { inflight, final, diff: null, trusted: false, kind: 'missing' };
  const diff = final > 0 ? Math.abs(inflight - final) / final : inflight === 0 ? 0 : 1;
  const kind = diff <= 0.2 ? 'ok' : inflight < final ? 'low' : abnormal ? 'dbShort' : 'high';
  return { inflight, final, diff: Math.round(diff * 1000) / 1000, trusted: kind === 'ok' || kind === 'dbShort', kind };
}

/** 读数不可信的会话：Claude 读不到、少 20% 以上、正常结束却多 20% 以上；Codex 读不到不算（本来就只在轮与轮之间停），读到了照同样的规矩。 */
export const untrustedReadings = (readings) => (readings ?? []).filter((r) => !r.trusted && !(r.runtime === 'codex' && r.inflight === null));

/** 计入护栏的输入：各会话 max(库里, 读数) 之和（复审 def22bc C2）；dbTotal 是库里按 Run 记的合计（没会话编号的 Run 也在里面）。 */
export const countedInput = (dbTotal, readings) => dbTotal + (readings ?? []).reduce((n, r) => n + Math.max(0, (r.inflight ?? 0) - r.final), 0);

/** Codex 读数停不住时最坏能花多少：按探针 2 量的约 25 万/分钟（估）乘这一格的时限。 */
export const CODEX_PER_MINUTE = 250_000;

/**
 * 这一格宿主自动判了什么（复审 dd796b8 A5）：approval.auto 按结果代码分的条数（allow:… / deny:…），
 * 自动拒绝的那些附命令摘要（过 scrub，300 字以内），用来看副本里误拒了多少。rows：{ result, target }。
 */
export function autoDecisionsOf(rows, scrub = (t) => t) {
  const counts = {};
  for (const r of rows) counts[r.result] = (counts[r.result] ?? 0) + 1;
  const denied = rows.filter((r) => r.result.startsWith('deny:')).map((r) => ({ code: r.result, command: scrub(String(r.target ?? ''), 300) }));
  return { counts, denied };
}

