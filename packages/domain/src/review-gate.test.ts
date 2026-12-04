import { describe, expect, it } from 'vitest';
import { DENIED_OPTIONS, GOAL_MISSING, gateAfterReview, gateAfterWork, outOfScope } from './review-gate.js';
import { REASON, splitReason } from './reason-text.js';

describe('outOfScope', () => {
  const files = ['src/a.ts', 'src/deep/b.ts', 'tests/a.test.ts', 'docs/guide.md', 'README.md', 'package.json'];

  it('范围为空时整个 worktree 都可以改', () => {
    expect(outOfScope(files, [])).toEqual([]);
  });

  it('目录与文件前缀', () => {
    expect(outOfScope(files, ['src'])).toEqual(['tests/a.test.ts', 'docs/guide.md', 'README.md', 'package.json']);
    expect(outOfScope(files, ['src/', 'README.md'])).toEqual(['tests/a.test.ts', 'docs/guide.md', 'package.json']);
    // 前缀按整段目录算，不把 src2 当成 src
    expect(outOfScope(['src2/x.ts'], ['src'])).toEqual(['src2/x.ts']);
  });

  it('glob：** 跨目录，* 不跨', () => {
    expect(outOfScope(files, ['**/*.test.*', 'docs/**', '**/*.md'])).toEqual(['src/a.ts', 'src/deep/b.ts', 'package.json']);
    expect(outOfScope(files, ['src/*.ts'])).toEqual(['src/deep/b.ts', 'tests/a.test.ts', 'docs/guide.md', 'README.md', 'package.json']);
    expect(outOfScope(['a.test.ts', 'x/y/z.spec.js'], ['**/*.test.*', '**/*.spec.*'])).toEqual([]);
    expect(outOfScope(['file.txt'], ['file?txt'])).toEqual([]);
  });

  it('反斜杠和 ./ 统一成 git 路径', () => {
    expect(outOfScope(['src\\a.ts', './docs/x.md'], ['.\\src', 'docs/'])).toEqual([]);
  });

  it('模式里的正则字符按字面匹配', () => {
    expect(outOfScope(['a+b/c.ts', 'aab/c.ts'], ['a+b/**'])).toEqual(['aab/c.ts']);
  });
});

describe('gateAfterWork', () => {
  it('越界或检查没通过交给人，原因列出问题', () => {
    expect(gateAfterWork({ outOfScope: ['package.json'], checkStatus: 'passed', writable: true })).toMatchObject({ outcome: 'human', reason: '越出交付范围：package.json' });
    expect(gateAfterWork({ outOfScope: [], checkStatus: 'failed', writable: true })).toMatchObject({ outcome: 'human', reason: '检查命令没通过' });
    const many = Array.from({ length: 7 }, (_, i) => `f${i}`);
    expect(gateAfterWork({ outOfScope: many, checkStatus: 'timed_out', writable: true })).toMatchObject({
      outcome: 'human',
      reason: '越出交付范围：f0、f1、f2、f3、f4 等 7 个文件；检查命令超时',
    });
  });

  it('准备命令失败时只报准备命令（检查没有跑）', () => {
    expect(gateAfterWork({ outOfScope: [], checkStatus: 'error', prepareStatus: 'failed', writable: true })).toMatchObject({ outcome: 'human', reason: '准备命令失败' });
    expect(gateAfterWork({ outOfScope: [], checkStatus: 'passed', prepareStatus: 'passed', writable: true })).toEqual({ outcome: 'review' });
  });

  it('通过后：可写角色交给审阅，只读角色直接通过；没配置检查命令不算失败', () => {
    expect(gateAfterWork({ outOfScope: [], checkStatus: 'not_configured', writable: true })).toEqual({ outcome: 'review' });
    expect(gateAfterWork({ outOfScope: [], checkStatus: 'passed', writable: false })).toEqual({ outcome: 'passed' });
  });
});

describe('gateAfterWork：检查没过先自动退回（4.7 第 1 条）', () => {
  const work = { outOfScope: [], checkStatus: 'failed' as const, checkExitCode: 1, writable: true, produced: true, maxAutoReworks: 2 };
  it('只有检查没过（退出码不是 0）：没用完就退回同一成员，写退出码；用完了交给你，列出每一轮', () => {
    expect(gateAfterWork({ ...work, previousReworks: 0 })).toEqual({ outcome: 'rework', reason: '检查没过（退出码 1）' });
    expect(gateAfterWork({ ...work, previousReworks: 1 })).toEqual({ outcome: 'rework', reason: '检查没过（退出码 1）' });
    expect(gateAfterWork({ ...work, previousReworks: 2, rounds: ['检查没过（退出码 1）', '审阅退回：断言写反了'] })).toEqual({
      outcome: 'human',
      kind: 'stuck',
      reason: '自动退回已经 2 次，这次检查仍没过。第 1 轮：检查没过（退出码 1）；第 2 轮：审阅退回：断言写反了；第 3 轮：检查没过（退出码 1）',
    });
  });

  it('超时、没能运行、被中止、准备命令失败、越界、没说目标、说没达成：照旧交给你，不退回；超时写跑了多少秒', () => {
    expect(gateAfterWork({ ...work, checkStatus: 'timed_out', checkSeconds: 600 })).toEqual({ outcome: 'human', reason: '检查命令超时（跑了 600 秒没结束）', kind: 'stuck' });
    expect(gateAfterWork({ ...work, checkStatus: 'error' })).toMatchObject({ outcome: 'human', reason: '检查命令没能运行' });
    expect(gateAfterWork({ ...work, checkStatus: 'cancelled' })).toMatchObject({ outcome: 'human' });
    expect(gateAfterWork({ ...work, checkStatus: 'error', prepareStatus: 'failed' })).toMatchObject({ outcome: 'human', reason: '准备命令失败' });
    expect(gateAfterWork({ ...work, outOfScope: ['package.json'] })).toMatchObject({ outcome: 'human', reason: '越出交付范围：package.json；检查命令没通过' });
    expect(gateAfterWork({ ...work, goalMissing: true })).toMatchObject({ outcome: 'human', reason: `${GOAL_MISSING}；检查命令没通过` });
    expect(gateAfterWork({ ...work, goalUnmet: '缺脚本' })).toMatchObject({ outcome: 'human', kind: 'unmet' });
    expect(gateAfterWork({ ...work, deniedByHost: 'X', produced: false })).toMatchObject({ outcome: 'human', kind: 'stuck' });
  });
});

describe('gateAfterWork：被 PalDock 拒绝（2026-12-02）', () => {
  const base = { outOfScope: [], checkStatus: 'not_configured' as const, writable: true };
  it('被拒又没有产出：不送审，直接交给人，写明被拒的原因和可选做法', () => {
    expect(gateAfterWork({ ...base, deniedByHost: '命令要动受保护的位置 X', produced: false })).toMatchObject({
      outcome: 'human',
      reason: `这一步被 PalDock 拒绝了，没有产出：命令要动受保护的位置 X。${DENIED_OPTIONS}`,
    });
  });
  it('开发助手说目标没达成（goalMet=false）：不送审、不算完成，交给人（2026-12-02 飞书复测：脚本缺失也被验收通过）', () => {
    expect(gateAfterWork({ ...base, produced: true, goalUnmet: 'node tools/tree.cjs 报 MODULE_NOT_FOUND，退出码 1' })).toMatchObject({
      outcome: 'human',
      reason: '开发助手说这一步的目标没有达成：node tools/tree.cjs 报 MODULE_NOT_FOUND，退出码 1',
    });
  });

  it('被拒过但有产出、或没被拒：照常送审', () => {
    expect(gateAfterWork({ ...base, deniedByHost: '某处', produced: true })).toEqual({ outcome: 'review' });
    expect(gateAfterWork({ ...base, produced: false })).toEqual({ outcome: 'review' });
  });
});

describe('gateAfterReview', () => {
  const base = { failure: undefined, previousReworks: 0, maxAutoReworks: 2 };

  it('通过放行；退回在轮数内回去重做', () => {
    expect(gateAfterReview({ ...base, verdict: { decision: 'accept', note: null, requirementMet: true } })).toEqual({ outcome: 'passed' });
    expect(gateAfterReview({ ...base, verdict: { decision: 'rework', note: '缺测试' } })).toEqual({ outcome: 'rework', reason: '缺测试' });
    expect(gateAfterReview({ ...base, previousReworks: 1, verdict: { decision: 'rework', note: '还缺' } })).toEqual({ outcome: 'rework', reason: '还缺' });
  });

  it('自动退回满两轮后第三次交给人', () => {
    expect(gateAfterReview({ ...base, previousReworks: 2, verdict: { decision: 'rework', note: '还是不行' } })).toMatchObject({
      outcome: 'human',
      reason: '自动退回已经 2 次，这次审阅仍退回：还是不行',
    });
    // 给了之前每一轮：列出来（4.7 第 1 条）
    expect(gateAfterReview({ ...base, previousReworks: 2, rounds: ['检查没过（退出码 1）', '审阅退回：断言写反了'], verdict: { decision: 'rework', note: '还是不行' } })).toMatchObject({
      reason: '自动退回已经 2 次，这次审阅仍退回：还是不行。第 1 轮：检查没过（退出码 1）；第 2 轮：审阅退回：断言写反了；第 3 轮：审阅退回：还是不行',
    });
  });

  it('2026-12-02：这一轮被 PalDock 拒绝过（受保护路径），审阅退回时不再重做，直接交给人；通过的照常放行', () => {
    expect(gateAfterReview({ ...base, deniedByHost: '命令要动受保护的位置 D:\r\tools\tree.cjs', verdict: { decision: 'rework', note: '进程没启动' } })).toMatchObject({
      outcome: 'human',
      reason: `这一步被 PalDock 拒绝了，重做也过不去，需要你决定：命令要动受保护的位置 D:\r\tools\tree.cjs。${DENIED_OPTIONS}。审阅意见：进程没启动`,
    });
    expect(gateAfterReview({ ...base, deniedByHost: '某处', verdict: { decision: 'accept', note: null, requirementMet: true } })).toEqual({ outcome: 'passed' });
  });

  it('2026-12-02：审阅意见说要权限、配置或你来定，交给人；退回过一次后这一轮仍没产出，不再循环', () => {
    expect(gateAfterReview({ ...base, verdict: { decision: 'rework', note: '需先通过正常权限/工作目录配置流程解决写入受限，不得绕过拒绝' } })).toMatchObject({ outcome: 'human' });
    expect(gateAfterReview({ ...base, verdict: { decision: 'rework', note: '缺少测试' } })).toEqual({ outcome: 'rework', reason: '缺少测试' });
    expect(gateAfterReview({ ...base, produced: false, verdict: { decision: 'rework', note: '没做' } })).toEqual({ outcome: 'rework', reason: '没做' });
    expect(gateAfterReview({ ...base, produced: false, previousReworks: 1, verdict: { decision: 'rework', note: '还是没做' } })).toMatchObject({
      outcome: 'human',
      reason: '退回重做后这一轮仍然没有产出，不再自动重做：还是没做',
    });
  });

  it('开发助手说目标没达成时，审阅给了通过也不算；审阅交 blocked（记成「需要用户决定」的退回）交给人', () => {
    expect(gateAfterReview({ ...base, goalUnmet: '进程没起来', verdict: { decision: 'accept', note: '交接准确' } })).toMatchObject({
      outcome: 'human',
      reason: '开发助手说这一步的目标没有达成：进程没起来',
    });
    expect(gateAfterReview({ ...base, verdict: { decision: 'rework', note: '需要用户决定：工作树里没有 tools/tree.cjs' } })).toMatchObject({ outcome: 'human' });
  });

  it('审阅失败或没交结论交给人', () => {
    expect(gateAfterReview({ ...base, verdict: undefined })).toMatchObject({ outcome: 'human', reason: '审阅助手没有给出结论' });
    expect(gateAfterReview({ ...base, verdict: undefined, failure: '执行失败：额度用完' })).toMatchObject({ outcome: 'human', reason: '审阅没有完成：执行失败：额度用完' });
    // 两层原因再包一层后仍拆得开：第一句带上外层说法，细节还是原文
    const wrapped = gateAfterReview({ ...base, verdict: undefined, failure: REASON.runFailed('codex', 'quota', 'usage limit') });
    expect(wrapped).toMatchObject({ outcome: 'human' });
    expect(splitReason((wrapped as { reason: string }).reason)).toEqual({ text: '审阅没有完成：Codex 这一轮没做完：额度或调用频率到上限了', detail: 'usage limit' });
  });
});

describe('AU-00：完成判定不靠助手自觉', () => {
  const review = { failure: undefined, previousReworks: 0, maxAutoReworks: 2 };
  it('开发助手没说目标达成没有：交付后不送审，交给人', () => {
    expect(gateAfterWork({ outOfScope: [], checkStatus: 'passed', writable: true, produced: true, goalMissing: true })).toEqual({ outcome: 'human', reason: GOAL_MISSING, kind: 'stuck' });
    expect(gateAfterWork({ outOfScope: [], checkStatus: 'passed', writable: false, goalMissing: true })).toMatchObject({ outcome: 'human', reason: GOAL_MISSING });
    // 同时越界、检查失败：一起列出来
    expect(gateAfterWork({ outOfScope: ['x.ts'], checkStatus: 'failed', writable: true, produced: true, goalMissing: true })).toMatchObject({
      outcome: 'human',
      reason: expect.stringMatching(new RegExp(`^${GOAL_MISSING.replace(/[()]/g, '\\$&')}；越出交付范围：x\\.ts；检查命令`)),
    });
  });
  it('审阅通过但没说对照原话做到了，或说没做到：不算通过', () => {
    expect(gateAfterReview({ ...review, verdict: { decision: 'accept', note: '交接准确', requirementMet: null } })).toMatchObject({
      outcome: 'human',
      reason: '审阅助手没有确认对照你的原话已经做到，不能算完成：交接准确',
    });
    expect(gateAfterReview({ ...review, verdict: { decision: 'accept', note: 'x', requirementMet: false } })).toMatchObject({ outcome: 'human' });
    expect(gateAfterReview({ ...review, verdict: { decision: 'accept', note: 'x', requirementMet: true } })).toEqual({ outcome: 'passed' });
  });
  it('交给人的分两种：如实说没做到 / 审阅说对照原话没做到是「未达成」，检查没过、被拒、没报结果是「卡住」', () => {
    const work = { outOfScope: [], checkStatus: 'passed' as const, writable: true, produced: true };
    expect(gateAfterWork({ ...work, goalUnmet: '缺脚本' })).toMatchObject({ kind: 'unmet' });
    expect(gateAfterWork({ ...work, checkStatus: 'failed' })).toMatchObject({ kind: 'stuck' });
    expect(gateAfterWork({ ...work, produced: false, deniedByHost: 'X' })).toMatchObject({ kind: 'stuck' });
    expect(gateAfterReview({ ...review, verdict: { decision: 'rework', note: '需要用户决定：缺 tools/tree.cjs', requirementMet: false } })).toMatchObject({ outcome: 'human', kind: 'unmet' });
    expect(gateAfterReview({ ...review, verdict: { decision: 'accept', note: 'x', requirementMet: false } })).toMatchObject({ kind: 'unmet' });
    expect(gateAfterReview({ ...review, verdict: undefined })).toMatchObject({ kind: 'stuck' });
  });

  it('开发助手漏报目标、审阅给了通过：仍交给人（tree.cjs 案例的已知缺口）', () => {
    expect(gateAfterReview({ ...review, goalMissing: true, verdict: { decision: 'accept', note: 'x', requirementMet: true } })).toMatchObject({ outcome: 'human', reason: GOAL_MISSING });
  });

  it('宿主核实这一轮要它启动的进程没达成（AU-14）：助手报达成、审阅通过都不算，按未达成交给人', () => {
    const work = { outOfScope: [], checkStatus: 'passed' as const, writable: true, produced: true };
    const reason = 'PalDock 核实这一轮要它启动的进程没有达成：「网页」启动后就退出了，退出码 1';
    expect(gateAfterWork({ ...work, hostUnmet: '「网页」启动后就退出了，退出码 1' })).toEqual({ outcome: 'human', reason, kind: 'unmet' });
    expect(gateAfterWork({ ...work, hostUnmet: '「网页」启动后就退出了，退出码 1', goalUnmet: '没起来' })).toMatchObject({ reason });
    expect(gateAfterReview({ ...review, hostUnmet: '「网页」启动后就退出了，退出码 1', verdict: { decision: 'accept', note: 'x', requirementMet: true } })).toEqual({ outcome: 'human', reason, kind: 'unmet' });
  });
});
