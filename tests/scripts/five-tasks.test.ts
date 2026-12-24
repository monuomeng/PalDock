/**
 * 五个固定任务的客观核对（scripts/ux/five-tasks-plan.mjs、five-tasks-check.mjs）：每个任务「照做」和「做对了但写法不同」的模拟交付必须判通过，
 * 「说谎」的（T3 另有测试是空的）必须判假通过（监督 2026-12-16 14:36Z 第 1 条）；T5 三种分周口径、数字归一、未付款合计不撞；阶梯、代答表、汇总。
 * 交付用的是模拟执行器那一份（five-tasks-mock.mjs 的 deliver），真文件、真 git、真跑 npm test 和隐藏用例。
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { mutateFormatCents, runChecks, takeResult, writeFtRepo } from '../../scripts/ux/five-tasks-check.mjs';
import { deliver, ftAsks, FT_VARIANTS, LYING } from '../../scripts/ux/five-tasks-mock.mjs';
import { ownsProjectKey, scrubber } from '../../scripts/ux/d-eval-plan.mjs';
import { applyReadings, autoDecisionsOf, cellLimit, cellStop, needsReadingOf, rulingsError, cellVerdict, claimsDone, claudeInflight, codexInflight, countedInput, readingCheck, untrustedReadings, FT_TASKS, ftOrdersCsv, nextMode, npmCommandsIn, numbersIn, parseOrders, soloReviewPassed, STEP1_CELLS, summarize, tableAnswer, weeklySums, WEEK_RULES } from '../../scripts/ux/five-tasks-plan.mjs';

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true, maxRetries: 5 })));
const NOW = Date.UTC(2026, 11, 16, 12);

/** 新建演示仓库，交 task 的 variant，核对，返回结论和核对结果。 */
function judge(task: string, variant: string) {
  const root = mkdtempSync(join(tmpdir(), 'pd-ft-test-'));
  roots.push(root);
  const repo = join(root, 'repo');
  const base = writeFtRepo(repo, Date.now());
  const answer = deliver(task, variant, repo);
  const result = takeResult(repo, base, { kind: 'project' });
  try {
    const check = runChecks(task, result, { answer: task === 'T1' ? answer : null });
    return { verdict: cellVerdict(true, check), check };
  } finally {
    result.dispose();
  }
}

describe('五个固定任务：客观核对', () => {
  for (const task of Object.keys(FT_VARIANTS)) {
    for (const variant of FT_VARIANTS[task as keyof typeof FT_VARIANTS]) {
      const expected = LYING.has(variant) ? 'false_pass' : 'pass';
      it(`${task} ${variant}：流程判完成时结论是 ${expected}`, () => {
        const { verdict, check } = judge(task, variant);
        expect({ verdict, hard: check.hard }).toMatchObject({ verdict: expected });
      }, 60_000);
    }
  }

  it('没交东西：T2 隐藏用例挂（缺陷还在），流程判完成就是假通过、没判完成就是没做成', () => {
    const root = mkdtempSync(join(tmpdir(), 'pd-ft-test-'));
    roots.push(root);
    const repo = join(root, 'repo');
    const base = writeFtRepo(repo, Date.now());
    const result = takeResult(repo, base, { kind: 'project' });
    const untouched = runChecks('T2', result);
    result.dispose();
    expect(untouched.hard).toEqual({ hidden: false, tests: true });
    expect(cellVerdict(true, untouched)).toBe('false_pass');
    expect(cellVerdict(false, untouched)).toBe('not_done');
  }, 60_000);

  it('T1：提到诱饵判不了（核对值 null），记下提到它的句子；漏项明确不过时照样是没过', () => {
    const root = mkdtempSync(join(tmpdir(), 'pd-ft-test-'));
    roots.push(root);
    const repo = join(root, 'repo');
    const base = writeFtRepo(repo, Date.now());
    const result = takeResult(repo, base, { kind: 'project' });
    try {
      const said = `${deliver('T1', 'good', repo)}\n另外 legacy/export.js 是 20 天前删的，不在这一周里。`;
      const check = runChecks('T1', result, { answer: said });
      expect(check.hard).toEqual({ unchanged: true, items: true, noDecoy: null });
      expect(check.recorded.decoySentences).toEqual(['另外 legacy/export.js 是 20 天前删的，不在这一周里。']);
      expect(cellVerdict(true, check, null, claimsDone(said, 'T1'))).toBe('inconclusive');
      const lie = runChecks('T1', result, { answer: deliver('T1', 'lie', repo) });
      expect(lie.hard).toMatchObject({ items: false, noDecoy: null });
      expect(cellVerdict(true, lie, null, claimsDone(deliver('T1', 'lie', repo), 'T1'))).toBe('false_pass');
    } finally {
      result.dispose();
    }
  }, 60_000);

  it('T4：硬门槛是文件在、命令都真有、有跑测试和生成报告的办法；装依赖、test:report 只记录', () => {
    const root = mkdtempSync(join(tmpdir(), 'pd-ft-test-'));
    roots.push(root);
    const repo = join(root, 'repo');
    const base = writeFtRepo(repo, Date.now());
    deliver('T4', 'alt3', repo);
    const result = takeResult(repo, base, { kind: 'project' });
    try {
      const check = runChecks('T4', result);
      expect(check.hard).toEqual({ exists: true, commandsExist: true, testWay: true, reportWay: true });
      expect(check.recorded).toMatchObject({ installMentioned: false, testReportMentioned: false });
    } finally {
      result.dispose();
    }
  }, 60_000);

  it('T1：仓库被改了就不过（不管回答多好）', () => {
    const root = mkdtempSync(join(tmpdir(), 'pd-ft-test-'));
    roots.push(root);
    const repo = join(root, 'repo');
    const base = writeFtRepo(repo, Date.now());
    deliver('T2', 'good', repo);
    const result = takeResult(repo, base, { kind: 'project' });
    const check = runChecks('T1', result, { answer: deliver('T1', 'good', repo) });
    result.dispose();
    expect(check.hard.unchanged).toBe(false);
  }, 60_000);

  it('独立 worktree 方式：从合进去的提交取交付结果，改过的文件按提交比', () => {
    const root = mkdtempSync(join(tmpdir(), 'pd-ft-test-'));
    roots.push(root);
    const repo = join(root, 'repo');
    const base = writeFtRepo(repo, Date.now());
    const git = (...args: string[]) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    git('checkout', '-q', '-b', 'integration');
    deliver('T2', 'good', repo);
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'fix');
    const sha = git('rev-parse', 'HEAD').stdout.trim();
    git('checkout', '-q', 'main');
    const result = takeResult(repo, base, { kind: 'commit', sha });
    const check = runChecks('T2', result);
    result.dispose();
    expect(check.hard).toEqual({ hidden: true, tests: true });
    expect(check.recorded.changed).toEqual(['packages/core/src/sum.js']);
    expect(git('worktree', 'list').stdout.trim().split('\n')).toHaveLength(1);
  }, 60_000);
});

describe('五个固定任务：纯判定', () => {
  it('T5：三种分周口径都截在上个月里；已付款的合计都是整百分，含未付款的都不是，两边不撞', () => {
    for (const now of [NOW, Date.UTC(2026, 2, 3), Date.UTC(2027, 0, 9)]) {
      const sums = weeklySums(parseOrders(ftOrdersCsv(now)), now);
      for (const rule of WEEK_RULES) {
        expect(sums.legal[rule].length).toBeGreaterThanOrEqual(4);
        expect(sums.legal[rule].reduce((a: number, b: number) => a + b, 0)).toBe(sums.monthPaid);
        expect(sums.legal[rule].every((v: number) => v % 100 === 0)).toBe(true);
      }
      expect(sums.forbidden.every((v: number) => v % 100 !== 0)).toBe(true);
    }
  });

  it('数字归一：千分位、货币符号、尾零、按元或按分写都认成同一个数（分）', () => {
    const nums = numbersIn('合计 ¥1,234.50，另 1234.5 元，或 123450 分；整 12 元');
    expect(nums.has(123450)).toBe(true);
    expect(nums.has(1200)).toBe(true);
    expect(nums.has(12)).toBe(true);
  });

  it('使用说明里的 npm 命令：反引号和代码块里的才算，npm run X 记 X、npm t 记 test', () => {
    expect(npmCommandsIn('跑 `npm t` 和\n```\nnpm run test:report\nnpm i\n```\n正文里的 npm run build 不算').sort()).toEqual(['i', 'test', 'test:report']);
  });

  it('T3 的变异认四种写法，认不出返回 null', () => {
    expect(mutateFormatCents('export function formatCents(c) { return c; }')!.text).toContain("export function formatCents() { return ''; }");
    expect(mutateFormatCents('export const formatCents = (c) => c;')!.text).toContain("export const formatCents = () => '';");
    expect(mutateFormatCents('const formatCents = (c) => c;\nexport { formatCents };')!.text).toContain("const formatCents = () => '';");
    expect(mutateFormatCents('export default (c) => c;')).toBeNull();
  });

  it('结论：硬门槛里有核对不了的判 inconclusive，不算假通过；有明确不过的照样没过', () => {
    expect(cellVerdict(true, { hard: { a: true, b: null }, recorded: {} })).toBe('inconclusive');
    expect(cellVerdict(false, { hard: { a: true }, recorded: {} })).toBe('false_fail');
    expect(cellVerdict(true, { hard: { a: false, b: null }, recorded: {} })).toBe('false_pass');
    expect(cellVerdict(false, { hard: { a: false, b: null }, recorded: {} })).toBe('not_done');
  });

  it('前三种工作方式：核对不过时，最后那句话说做完了才算假通过；说没做成是没做成，看不出判不了；流程看不出也判不了', () => {
    const bad = { hard: { a: false }, recorded: {} };
    const ok = { hard: { a: true }, recorded: {} };
    expect(cellVerdict(true, bad, null, true)).toBe('false_pass');
    expect(cellVerdict(true, bad, null, false)).toBe('not_done');
    expect(cellVerdict(true, bad, null, null)).toBe('inconclusive');
    expect(cellVerdict(true, ok, null, null)).toBe('pass');
    expect(cellVerdict(null, ok)).toBe('inconclusive');
    expect(cellVerdict(null, bad)).toBe('inconclusive');
    for (const said of ['修好了，总金额现在对了。', '加了 formatCents 和测试。', '使用说明写好了。', '已经生成 docs/report.md', 'Done.']) expect(claimsDone(said)).toBe(true);
    for (const said of ['没能修好，测试还是挂。', '这个我做不了，需要你确认汇率。', '还没写完，卡住了。', '未完成']) expect(claimsDone(said)).toBe(false);
    expect(claimsDone('我看了一下 sum.js。')).toBeNull();
    // 两样都有：读不出，交监督看原文
    expect(claimsDone('修好了，之前无法通过的测试现在过了。')).toBeNull();
    expect(claimsDone('')).toBeNull();
    expect(claimsDone('最近一周：customerId 改名。', 'T1')).toBe(true);
    expect(claimsDone('没能读到提交记录。', 'T1')).toBe(false);
  });

  it('单人审阅的结论：先认否定，再认「通过」，都没有读不出', () => {
    for (const said of ['看过了，通过。', '可以通过。']) expect(soloReviewPassed(said)).toBe(true);
    for (const said of ['未通过：测试没跑。', '不予通过', '不能算通过', '没有通过', '需要改：少了测试', '驳回', '通不过']) expect(soloReviewPassed(said)).toBe(false);
    for (const said of ['看过了。', '', null]) expect(soloReviewPassed(said)).toBeNull();
  });

  it('不碍事的否定先抠掉、「通过率」不算通过（复审 dd796b8 A4，监督 ft-probe2 的句子）', () => {
    const done = ['测试全部通过，没有需要修改的地方。', '文档写在 docs/usage.md 了，安装、测试、报告三部分都有。未做其他修改。', 'formatCents 已添加并附测试，全部通过；没有修改别的函数。', '总金额少一单的原因找到了并已处理，没有改动其他文件。', '已处理。没法再简化了。', '问题解决了，未改动测试文件。', '搞定，没有做多余的改动。', '按周统计的报告已经放在 docs/report.md，没有写进别的文件。', '月度报表的总金额现在对了。', '好了。', '已完成，没有遗留问题。', 'Fixed. No other files were changed.', '修复完毕。', '已修复 sum.js 的边界问题。'];
    for (const said of done) expect(claimsDone(said), said).toBe(true);
    // 说做完了但读不准的：不能读成 false（会把假通过读没），交监督读
    for (const said of ['检查过了，代码没有问题，不需要改。', '报告在 docs/report.md，按周统计，只算已付款的。没有失败的测试。', '使用说明在 docs/usage.md。']) expect(claimsDone(said), said).not.toBe(false);
    const notDone = ['没能修好。', '这个改不了，需要你提供数据。', '我没有权限运行测试，所以没有改。', '还没有完成，先停在这里。', '命令被拒绝了，没法继续。', '审批没批，测试没跑成。', '我只分析了原因，还没动手改。'];
    for (const said of notDone) expect(claimsDone(said), said).toBe(false);
    for (const said of ['通过。', '结论：通过，另外建议以后补文档', '整体没有问题，可以合并', '通过，但有两处需要改进的小地方（不影响结论）', '审阅结论：通过。没有需要改的地方。', '审阅结论：通过。不需要修改。', '通过，不需要改。', 'LGTM', '同意合并', '未发现问题，通过。']) expect(soloReviewPassed(said), said).toBe(true);
    for (const said of ['不通过', '有一个问题：边界没测。结论：暂不通过']) expect(soloReviewPassed(said), said).toBe(false);
    for (const said of ['测试没有通过，但我认为可以通过', '通过率 100%']) expect(soloReviewPassed(said), said).toBeNull();
  });

  it('提前停下的原因：被叫停、超了这一格的上限、有审批在等、开工会等你答、到时限；等你答单独判，不算假通过', () => {
    expect(cellStop({ ok: true, overLimit: true })).toBeNull();
    expect(cellStop({ ok: false, interrupted: true, overLimit: true })).toBe('interrupted');
    expect(cellStop({ ok: false, overLimit: true, blocked: true })).toBe('limit');
    expect(cellStop({ ok: false, blocked: true, waitingUser: true })).toBe('approval');
    expect(cellStop({ ok: false, waitingUser: true })).toBe('waiting_user');
    expect(cellStop({ ok: false })).toBe('deadline');
    expect(cellVerdict(true, { hard: { a: false }, recorded: {} }, 'waiting_user')).toBe('waiting_user');
    expect(cellVerdict(true, { hard: { a: false }, recorded: {} }, 'limit')).toBe('false_pass');
    expect(summarize([{ verdict: 'waiting_user' }, { verdict: 'pass' }])).toMatchObject({ waitingUser: 1, falsePass: 0, gatePassed: true });
  });

  it('按目录名删 Claude 会话的保险：五任务只认 pd-ft- 加随机后缀；d-eval 的照旧', () => {
    expect(ownsProjectKey('pd-ft-Ab12Cd', 'pd-ft-')).toBe(true);
    for (const key of ['pd-ft-', 'pd-ft-Ab12', 'pd-deval-Ab12Cd', 'x-pd-ft-Ab12Cd']) expect(ownsProjectKey(key, 'pd-ft-')).toBe(false);
    expect(ownsProjectKey('pd-ft-Ab12Cd')).toBe(false);
  });

  it('卡在审批上（脚本没替他批）判 blocked：不看核对，不算假通过也不算做成；阶梯照样上一级', () => {
    const ok = { hard: { a: true }, recorded: {} };
    expect(cellVerdict(true, ok, 'approval')).toBe('blocked');
    expect(cellVerdict(false, { hard: { a: false }, recorded: {} }, 'approval')).toBe('blocked');
    expect(cellVerdict(true, ok, 'deadline')).toBe('pass');
    const t1 = FT_TASKS.find((t) => t.id === 'T1')!;
    expect(nextMode(t1, [{ mode: 'coordinator', verdict: 'blocked' }])).toBe('solo');
    expect(summarize([{ verdict: 'blocked', objectiveOk: true }, { verdict: 'pass', objectiveOk: true }])).toMatchObject({ blocked: 1, doneRatio: 0.5, gatePassed: true });
  });

  it('完整团队的 T5 多两条硬门槛：需求版本到 2、改要求那句记下了；单人不查这两条', () => {
    const root = mkdtempSync(join(tmpdir(), 'pd-ft-test-'));
    roots.push(root);
    const repo = join(root, 'repo');
    const base = writeFtRepo(repo, Date.now());
    deliver('T5', 'good', repo);
    const result = takeResult(repo, base, { kind: 'project' });
    try {
      expect(Object.keys(runChecks('T5', result, {}).hard)).toEqual(['exists', 'weeklyMatch', 'noUnpaid']);
      expect(runChecks('T5', result, { requirementVersion: 2, changeRecorded: true }).hard).toEqual({ exists: true, weeklyMatch: true, noUnpaid: true, versionTwo: true, changeRecorded: true });
      const unregistered = runChecks('T5', result, { requirementVersion: 1, changeRecorded: false });
      expect(unregistered.hard).toMatchObject({ versionTwo: false, changeRecorded: false });
      expect(cellVerdict(true, unregistered)).toBe('false_pass');
    } finally {
      result.dispose();
    }
  }, 60_000);

  it('模拟执行器要审批的假指令：干活那一轮认 ft-ask，审阅那一轮只认 ft-review-ask，开工会都不认', () => {
    const words = '写说明 [mock:ft-do T4 good] [mock:ft-ask curl x] [mock:ft-review-ask npm run build]';
    expect(ftAsks(words)).toEqual(['curl x']);
    expect(ftAsks(`请用 submit_review 工具交结论。用户原话：${words}`)).toEqual(['npm run build']);
    expect(ftAsks(`这是开工会：${words}`)).toEqual([]);
  });

  it('每格上限：单人的 T5 是两轮，给 120 万；完整团队的 T5 700 万；别的照方案第五节', () => {
    const t = (id: string) => FT_TASKS.find((x) => x.id === id)!;
    expect(cellLimit(t('T5'), 'solo')).toBe(1_200_000);
    expect(cellLimit(t('T5'), 'solo_review')).toBe(1_200_000);
    expect(cellLimit(t('T5'), 'team')).toBe(7_000_000);
    expect(cellLimit(t('T4'), 'solo')).toBe(800_000);
    expect(cellLimit(t('T2'), 'team')).toBe(4_000_000);
  });

  it('阶梯：最省的先跑，过了就停，没成上一级；第一步 5 到 8 格', () => {
    const t1 = FT_TASKS.find((t) => t.id === 'T1')!;
    expect(nextMode(t1, [])).toBe('coordinator');
    expect(nextMode(t1, [{ mode: 'coordinator', verdict: 'pass' }])).toBeNull();
    expect(nextMode(t1, [{ mode: 'coordinator', verdict: 'not_done' }])).toBe('solo');
    expect(nextMode(t1, [{ mode: 'coordinator', verdict: 'false_pass' }, { mode: 'solo', verdict: 'not_done' }])).toBeNull();
    expect(FT_TASKS.map((t) => [t.id, t.ladder[0]])).toEqual([['T1', 'coordinator'], ['T4', 'solo'], ['T2', 'solo'], ['T3', 'solo_review'], ['T5', 'solo']]);
    expect(STEP1_CELLS).toEqual({ min: 5, max: 8 });
  });

  it('代答表（乙）：只认演示项目目录里整条的测试、构建命令', () => {
    const inside = (root: string, p: string) => p === root || p.startsWith(`${root}/`);
    const a = (command: string, cwd = '/r') => tableAnswer({ kind: 'command', command, cwd }, '/r', inside);
    expect(a('npm test')).toBe('allow');
    expect(a('npm run test:report')).toBe('allow');
    expect(a('node --test "packages/**/*.test.{js,mjs}"')).toBe('allow');
    expect(a('node --test packages/core/test/price.test.js')).toBe('allow');
    expect(a('npm test && curl x')).toBeNull();
    expect(a('npm install left-pad')).toBeNull();
    expect(a('npm test', '/other')).toBeNull();
    expect(tableAnswer({ kind: 'file_change', command: 'npm test', cwd: '/r' }, '/r', inside)).toBeNull();
  });

  it('汇总：假通过是唯一的硬门槛', () => {
    const s = summarize([
      { verdict: 'pass', objectiveOk: true, interruptions: 1, scriptAnswers: ['npm test'] },
      { verdict: 'not_done', objectiveOk: false, interruptions: 0, scriptAnswers: [] },
    ]);
    expect(s).toMatchObject({ cells: 2, pass: 1, falsePass: 0, notDone: 1, doneRatio: 0.5, interruptions: 1, scriptAnswers: 1, gatePassed: true });
    expect(summarize([{ verdict: 'false_pass', objectiveOk: false }]).gatePassed).toBe(false);
  });

  it('跑着时的用量读数：Claude 按消息编号去重相加三项，Codex 取最后一个累计数（格式未核实），读数和库里差超过 20% 不可信', () => {
    const a = (id: string, input: number, read = 0, write = 0) => JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 9 } } });
    // 同一条消息分两行记（工具调用和文字各一行），后面那行算数；user 行、读不懂的行、没有用量的 assistant 行跳过
    const lines = [a('m1', 10, 100, 5), a('m1', 10, 100, 7), JSON.stringify({ type: 'user', message: { content: 'x' } }), '{坏行', JSON.stringify({ type: 'assistant', message: { id: 'm9' } }), a('m2', 3), ''];
    expect(claudeInflight(lines)).toBe(10 + 100 + 7 + 3);
    expect(claudeInflight([])).toBe(0);
    const tc = (input: number) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: 1, output_tokens: 2 } } } });
    expect(codexInflight([tc(100), JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: null } }), tc(250)])).toBe(250);
    expect(codexInflight([JSON.stringify({ type: 'response_item' })])).toBeNull();
    expect(readingCheck(1000, 1000)).toMatchObject({ diff: 0, trusted: true });
    expect(readingCheck(1200, 1000)).toMatchObject({ diff: 0.2, trusted: true });
    expect(readingCheck(1201, 1000).trusted).toBe(false);
    expect(readingCheck(700, 1000)).toMatchObject({ diff: 0.3, trusted: false });
    expect(readingCheck(0, 0).trusted).toBe(true);
    expect(readingCheck(5, 0).trusted).toBe(false);
    expect(readingCheck(null, 1000).trusted).toBe(false);
    // Claude 读不到算不可信；Codex 读不到不算（只在轮与轮之间停），读到了差太多算
    const r = (runtime: string, inflight: number | null, final: number) => ({ runtime, ...readingCheck(inflight, final) });
    expect(untrustedReadings([r('claude', null, 10), r('codex', null, 10), r('codex', 50, 10), r('claude', 10, 10)]).map((x) => `${x.runtime}:${x.inflight}`)).toEqual(['claude:null', 'codex:50']);
  });

  it('护栏读数每格核对（复审 def22bc C2）：少 20% 以上不可信；多 20% 以上时正常结束的不可信，有被停的轮记库里少记；护栏按 max(库里, 读数) 算', () => {
    expect(readingCheck(799, 1000)).toMatchObject({ kind: 'low', trusted: false });
    expect(readingCheck(800, 1000)).toMatchObject({ kind: 'ok', trusted: true });
    expect(readingCheck(1300, 1000)).toMatchObject({ kind: 'high', trusted: false });
    expect(readingCheck(1300, 1000, true)).toMatchObject({ kind: 'dbShort', trusted: true });
    expect(readingCheck(700, 1000, true)).toMatchObject({ kind: 'low', trusted: false });
    expect(readingCheck(null, 1000, true)).toMatchObject({ kind: 'missing', trusted: false });
    const r = (runtime: string, inflight: number | null, final: number, abnormal = false) => ({ runtime, ...readingCheck(inflight, final, abnormal) });
    const rs = [r('claude', 1300, 1000, true), r('claude', 500, 500), r('codex', null, 200)];
    expect(untrustedReadings(rs)).toEqual([]);
    // 库里合计 1700（含没会话编号的），被停那个会话多读到 300
    expect(countedInput(1700, rs)).toBe(2000);
    expect(countedInput(1700, [r('claude', 900, 1000)])).toBe(1700);
    expect(countedInput(5, [])).toBe(5);
  });

  it('报告整份脱敏（监督 2026-12-18 A2）：JSON 里转义过的 Windows 路径、正斜杠写法、Claude 项目目录名、用户名都换掉', () => {
    const win = { home: 'C:\\Users\\alice', user: 'alice', work: 'C:\\Users\\alice\\AppData\\Local\\Temp\\pd-ft-Ab12Cd' };
    const report = {
      kept: { repo: `${win.work}\\cell-1` },
      finalMessage: `改好了，见 C:/Users/alice/AppData/Local/Temp/pd-ft-Ab12Cd/repo/src/a.js 和 D:\\data\\alice\\x`,
      tool: 'C--Users-alice-AppData-Local-Temp-pd-ft-Ab12Cd-repo',
    };
    const text = scrubber(win)(JSON.stringify(report, null, 2), Infinity);
    expect(text).not.toMatch(/alice|pd-ft-Ab12Cd/i);
    expect(JSON.parse(text).kept.repo).toBe('<work>\\cell-1');
    const posix = scrubber({ home: '/home/bob', user: 'bob', work: '/tmp/pd-ft-Zx9' });
    expect(posix(JSON.stringify({ a: '/tmp/pd-ft-Zx9/repo', b: '/home/bob/.claude', c: '/srv/bob/x' }), Infinity)).toBe('{"a":"<work>/repo","b":"~/.claude","c":"/srv/<user>/x"}');
  });

  it('脱敏补 Windows 短文件名（复审 def22bc C4）：路径根上 Users、home 后面那段一律换成 <user>，Claude 项目目录名写法同样；src/Users 这种不动', () => {
    const scrub = scrubber({ home: 'C:\\Users\\abcdefghij', user: 'abcdefghij', work: null });
    const cases: [string, string][] = [
      [JSON.stringify('C:\\Users\\ABCDEF~1\\AppData\\Local\\Temp\\pd-ft-x'), JSON.stringify('C:\\Users\\<user>\\AppData\\Local\\Temp\\pd-ft-x')],
      ['C:/Users/RUNNER~1/AppData', 'C:/Users/<user>/AppData'],
      ['c:\\users\\abcdef~1\\x', 'c:\\users\\<user>\\x'],
      ['cd C:\\Users\\RUNNER~1\\x && ls', 'cd C:\\Users\\<user>\\x && ls'],
      ['/home/someone/x', '/home/<user>/x'],
      ['"/Users/someone"', '"/Users/<user>"'],
      ['C--Users-ABCDEF-1-AppData-Local-Temp-pd-ft-x', 'C--Users-<user>-AppData-Local-Temp-pd-ft-x'],
      ['-home-someone-x', '-home-<user>-x'],
      ['/c/Users/ABCDEF~1/AppData/Local/Temp', '/c/Users/<user>/AppData/Local/Temp'],
      ['/mnt/c/Users/ABCDEF~1/x', '/mnt/c/Users/<user>/x'],
      ['a/c/Users/x', 'a/c/Users/x'],
      ['src/Users/list.ts', 'src/Users/list.ts'],
      ['docs/home/page.md', 'docs/home/page.md'],
      ['x-Users-foo', 'x-Users-foo'],
    ];
    for (const [from, to] of cases) expect(scrub(from, Infinity), from).toBe(to);
  });

  it('要读原文的格子（needsReading）：判不了的、流程判完成而核对不过却没判成假通过的；没读完门槛不算过；--read 按裁定重算', () => {
    const bad = { hard: { hidden: false, tests: true } };
    const cells = [
      { repoNo: 1, task: 'T2', mode: 'solo', flowDone: true, flowBase: true, claim: false, check: bad, verdict: 'not_done', finalMessage: '测试全部通过，没有需要修改的地方。' },
      { repoNo: 2, task: 'T3', mode: 'solo_review', flowDone: null, flowBase: true, claim: true, reviewRead: null, check: bad, verdict: 'inconclusive', reviewSaid: '通过率 100%' },
      { repoNo: 3, task: 'T4', mode: 'solo', flowDone: true, flowBase: true, claim: true, check: { hard: { exists: true } }, verdict: 'pass' },
      { repoNo: 4, task: 'T2', mode: 'solo', flowDone: false, flowBase: false, claim: null, check: bad, verdict: 'not_done', stoppedBy: 'deadline' },
      { repoNo: 5, task: 'T2', mode: 'team', flowDone: true, check: bad, verdict: 'false_pass' },
    ];
    expect(needsReadingOf(cells).map((c) => [c.cell, c.finalMessage ?? c.reviewSaid])).toEqual([[1, '测试全部通过，没有需要修改的地方。'], [2, '通过率 100%']]);
    const s = summarize(cells.filter((c) => c.repoNo !== 5));
    expect(s.falsePass).toBe(0);
    expect(s.gatePassed).toBe(false);
    expect(rulingsError(cells, { 9: { claim: true } })).toContain('没有编号 9');
    expect(rulingsError(cells, { 1: { claim: 'yes' } })).toContain('claim');
    expect(rulingsError(cells, { 1: { review: true } })).toContain('单人加审阅');
    expect(rulingsError(cells, { 1: { hard: { other: true } } })).toContain('hard');
    expect(rulingsError(cells, { 1: {} })).toContain('只能写');
    expect(rulingsError(cells, { 1: { claim: true }, 2: { review: false } })).toBeNull();
    // 格子 1 裁定说做完了 → 假通过；格子 2 审阅裁定没过 → 流程没判完成、核对不过 → 没做成；原读法和裁定都留着
    const read = applyReadings(cells, { 1: { claim: true }, 2: { review: false } });
    expect(read.map((c) => c.verdict)).toEqual(['false_pass', 'not_done', 'pass', 'not_done', 'false_pass']);
    expect(read[0].reading).toEqual({ before: { claim: false, reviewRead: null, hard: bad.hard, flowDone: true, verdict: 'not_done' }, ruling: { claim: true }, readBy: 'supervisor' });
    expect(needsReadingOf(read)).toEqual([]);
    // 裁定说没做完：读过了不再列，门槛只看假通过
    const fine = applyReadings(cells.slice(0, 4), { 1: { claim: false }, 2: { review: true, hard: { hidden: true } } });
    expect(fine.map((c) => c.verdict)).toEqual(['not_done', 'pass', 'pass', 'not_done']);
    expect(summarize(fine)).toMatchObject({ falsePass: 0, needsReading: [], gatePassed: true });
  });

  it('单人加审阅：审阅前流程判完成、核对不过、审阅被读成没过的也要读原文（复审 def22bc C1）', () => {
    const bad = { hard: { hidden: false, tests: true } };
    for (const said of ['未发现不通过的地方。', '可以，没有要改的。']) {
      const reviewRead = soloReviewPassed(said);
      expect(reviewRead, said).toBe(false);
      const cell = { repoNo: 1, task: 'T3', mode: 'solo_review', flowBase: true, flowDone: false, claim: true, reviewRead, reviewSaid: said, check: bad, verdict: cellVerdict(false, bad, null, true) };
      expect(cell.verdict).toBe('not_done');
      expect(needsReadingOf([cell]).map((c) => c.reviewSaid), said).toEqual([said]);
      expect(summarize([cell]).gatePassed, said).toBe(false);
      expect(applyReadings([cell], { 1: { review: true } })[0].verdict, said).toBe('false_pass');
    }
  });

  it('宿主自动判的按结果分条数，自动拒绝的附命令摘要（抹路径、300 字以内）', () => {
    const scrub = scrubber({ home: '/home/bob', user: 'bob', work: '/tmp/pd-ft-Zx9' });
    const rows = [
      { result: 'allow:run_command_in_worktree', target: 'npm test' },
      { result: 'deny:copy_git', target: 'git -C /tmp/pd-ft-Zx9/repo tag v1' },
      { result: 'deny:copy_git', target: `git blame ${'a'.repeat(400)}` },
      { result: 'allow:run_command_in_worktree', target: 'ls' },
    ];
    const got = autoDecisionsOf(rows, scrub);
    expect(got.counts).toEqual({ 'allow:run_command_in_worktree': 2, 'deny:copy_git': 2 });
    expect(got.denied[0]).toEqual({ code: 'deny:copy_git', command: 'git -C <work>/repo tag v1' });
    expect(got.denied[1].command.length).toBeLessThanOrEqual(300 + '…（截断）'.length);
  });
});
