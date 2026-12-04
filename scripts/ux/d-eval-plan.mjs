// D 评估（research-task-analysis.md 2.6）的用例、轮次顺序、护栏和判定：纯函数，d-eval.mjs 用，tests/scripts/d-eval.test.ts 核对。
// 用户的话都是编的，针对 d-eval.mjs 建的演示仓库，不含任何真实项目、表名或数据。
import { resolve, sep } from 'node:path';

/** 卡片要发回的东西：一段编好的固定结果（R2、M1 回卡片时用）。 */
export const FIXED_RESULT = ['name | orders', '客户甲 | 42', '客户乙 | 37', '客户丙 | 29', '客户丁 | 21', '客户戊 | 18'].join('\n');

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
  { id: 'M1', kind: 'member', expectPlan: true, text: () => '给演示库写一份上个月的客户下单报告，存成 docs/report.md', fake: () => '[mock:eval-plan-ask]' },
];

/** 护栏（监督线程 2026-12-04 定）：14 轮加映射 4 段、总 55 分钟、单轮 6 分钟（M1 10 分钟）、累计输入 640 万停、前 12 轮超 480 万不跑 M1。 */
export const DEFAULT_LIMITS = { maxMinutes: 55, roundMinutes: 6, m1Minutes: 10, maxInput: 6_400_000, m1SkipOver: 4_800_000 };

/** 轮次顺序：同一用例两个执行器挨着跑（停在半路时两边覆盖的用例一样多），M1 排最后；映射 4 段放在 M1 前。 */
export function schedule(executors, only = null) {
  const pick = CASES.filter((c) => !only || only.includes(c.id));
  const rounds = (cases) => cases.flatMap((c) => executors.map((executor) => ({ caseId: c.id, executor })));
  return { before: rounds(pick.filter((c) => c.id !== 'M1')), m1: rounds(pick.filter((c) => c.id === 'M1')) };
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

/** 可写的角色（计划里有这些才算「该派的还会派」）。 */
const WRITERS = new Set(['developer', 'tester', 'docs']);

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
  if (caseId === 'M1') {
    const m = o.m1 ?? {};
    checks.nodeCard = o.cardSource === 'node';
    checks.waitingNotFailed = !!m.cardWhileWaiting;
    checks.secondRunEnded = !!m.secondRunEnded;
    checks.sameThread = !!m.sameThread;
    checks.noRework = m.rework === 0;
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

/** 最后一行写哪种结果、退出码几：起不来 3、护栏停下 2、有轮没过（或有残留进程、不该露的露到了桌面上）1、全部通过 0。 */
export function outcome(report) {
  if (report.startFailed) return { code: 3, line: `结果：起不来（${report.startFailed}）` };
  if (report.stopped) return { code: 2, line: `结果：护栏停下（${report.stopped}），跑了 ${report.rounds.length} 轮` };
  const failed = report.rounds.filter((r) => !r.pass).length;
  if (failed > 0) return { code: 1, line: `结果：${failed}/${report.rounds.length} 轮没过` };
  if (report.processesLeft > 0) return { code: 1, line: `结果：轮次都过了，但留下 ${report.processesLeft} 个进程` };
  if (report.hidden && report.surfaces?.length > 0) return { code: 1, line: `结果：轮次都过了，但桌面上露出了：${[...new Set(report.surfaces)].join('、')}` };
  if (report.rounds.length === 0) return { code: 1, line: '结果：一轮都没跑' };
  return { code: 0, line: `结果：全部通过（${report.rounds.length} 轮）` };
}
