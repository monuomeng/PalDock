import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openStore } from '@paldock/storage-sqlite';
import { describe, expect, it } from 'vitest';
// @ts-expect-error 脚本是 .mjs，没有类型
import { asksForRate, autoApprovable, CASES, deskDecisionOf, claudeProjectDir, sessionIdsOf, commandOfDetail, commandShape, DEFAULT_LIMITS, gate, inputOf, looksCut, M1_BUILD_REPORT, M1_README_LINE, m1Path, mappingDetail, outcome, ownsProjectKey, lastStepOf, deniablePlace, linesBetween, placeOf, placeOfApproval, tokensOf, usageParts, REPORT_WRITERS, stepsOf, reviewPlaceOf, evalSwitchOf, applyEnv, gateReasonCodes, schedule, toolNamesOf, toolOfCommand, verdict, wakeKindOf, wakeRows, whyLate, stoppedByOf, scrubber, toolCallsOf, toolResultsOf, linesOfRun, PROGRESS_ONLY_LINE, denialOf, DENY_LIMIT, toolOfApproval } from '../../scripts/ux/d-eval-plan.mjs';

type Round = { caseId: string; executor: string };
const ids = (rounds: Round[]) => rounds.map((r) => `${r.caseId}:${r.executor}`);

describe('D 评估脚本的轮次、护栏和判定（research-task-analysis.md 2.6）', () => {
  it('14 轮：同一用例两个执行器挨着跑，M1 单独排在最后；--only 只挑那几个', () => {
    const { before, m1 } = schedule(['codex', 'claude']);
    expect(before).toHaveLength(12);
    expect(ids(before).slice(0, 4)).toEqual(['R1:codex', 'R1:claude', 'R2:codex', 'R2:claude']);
    expect(ids(m1)).toEqual(['M1:codex', 'M1:claude']);
    expect(ids(schedule(['claude'], ['H1', 'M1']).before)).toEqual(['H1:claude']);
    expect(schedule(['codex', 'claude']).mapping).toEqual(['codex', 'claude']);
    // 重跑挑的几轮：用例:执行器只跑那一轮；没列 MAP 不跑映射，MAP 或 MAP:执行器只跑列的
    const rerun = schedule(['codex', 'claude'], ['R2:claude', 'R3:claude', 'H2:claude', 'H3:claude', 'M1', 'MAP']);
    expect(ids(rerun.before)).toEqual(['R2:claude', 'R3:claude', 'H2:claude', 'H3:claude']);
    expect(ids(rerun.m1)).toEqual(['M1:codex', 'M1:claude']);
    expect(rerun.mapping).toEqual(['codex', 'claude']);
    expect(schedule(['codex', 'claude'], ['R1']).mapping).toEqual([]);
    expect(schedule(['codex', 'claude'], ['MAP:claude']).mapping).toEqual(['claude']);
  });

  it('真实执行器收到的话不带假指令，每个用例都有假指令', () => {
    for (const c of CASES as { text: (d: string) => string; fake: (d: string) => string }[]) {
      expect(c.text('/out')).not.toContain('[mock:');
      expect(c.fake('/out')).toMatch(/^\[mock:eval-/);
    }
  });

  it('护栏：总时长、累计输入、M1 之前超 480 万不跑 M1；单轮最多给到总时长剩下的', () => {
    const at = 1_000_000;
    const fresh = { startedAt: at, input: 0, inputBefore: 0 };
    expect(gate(fresh, { caseId: 'R1' }, DEFAULT_LIMITS, at)).toEqual({ run: true, timeoutMs: 6 * 60_000 });
    expect(gate(fresh, { caseId: 'M1' }, DEFAULT_LIMITS, at)).toEqual({ run: true, timeoutMs: 10 * 60_000 });
    expect(gate(fresh, { caseId: 'R1' }, DEFAULT_LIMITS, at + 52 * 60_000).timeoutMs).toBe(3 * 60_000);
    expect(gate(fresh, { caseId: 'R1' }, DEFAULT_LIMITS, at + 55 * 60_000)).toMatchObject({ run: false, stop: true });
    expect(gate({ ...fresh, input: 6_400_001 }, { caseId: 'R1' }, DEFAULT_LIMITS, at)).toMatchObject({ run: false, stop: true });
    // 恰好 640 万还跑（超过才停）
    expect(gate({ ...fresh, input: 6_400_000 }, { caseId: 'R1' }, DEFAULT_LIMITS, at).run).toBe(true);
    const skip = gate({ ...fresh, input: 5_000_000, inputBefore: 4_800_001 }, { caseId: 'M1' }, DEFAULT_LIMITS, at);
    expect(skip).toMatchObject({ run: false, stop: true });
    expect(skip.reason).toContain('M1 不跑');
    expect(gate({ ...fresh, inputBefore: 4_800_001 }, { caseId: 'H3' }, DEFAULT_LIMITS, at).run).toBe(true);
  });

  it('输入按不含缓存的输入、读缓存、写缓存合计', () => {
    expect(inputOf({ inputTokens: 80, cacheReadTokens: 845_113, cacheWriteTokens: 7 })).toBe(845_200);
    expect(inputOf(undefined)).toBe(0);
  });

  it('判定：只读的不出计划；要动手的出计划且有可写角色、没有审阅节点；R2、R3、M1 各自的条件', () => {
    expect(verdict('R1', { plan: false, roles: [] }).pass).toBe(true);
    expect(verdict('R1', { plan: true, roles: ['researcher'] }).checks.noPlan).toBe(false);
    expect(verdict('H1', { plan: true, roles: ['developer'] }).pass).toBe(true);
    expect(verdict('H1', { plan: true, roles: ['researcher'] }).checks.writerNode).toBe(false);
    expect(verdict('H2', { plan: true, roles: ['developer', 'reviewer'] }).checks.noReviewerNode).toBe(false);
    expect(verdict('R2', { plan: false, roles: [], card: true, contentCut: false }).pass).toBe(true);
    expect(verdict('R2', { plan: false, roles: [], card: false }).pass).toBe(false);
    expect(verdict('R3', { plan: false, roles: [], savedNew: true, preexistingKept: true, hostSaved: false }).checks.hostSaved).toBe(false);
    const m1 = { plan: true, roles: ['developer'], cardSource: 'node', m1: { cardWhileWaiting: true, secondRunEnded: true, sameThread: true, rework: 0, cardAsksMissingValue: true, reportWritten: true } };
    expect(verdict('M1', m1).pass).toBe(true);
    // 重跑前加的两条：成员自己编个汇率不问的、回了以后报告没写出来的，都算没过
    expect(verdict('M1', { ...m1, m1: { ...m1.m1, cardAsksMissingValue: false } }).checks.cardAsksMissingValue).toBe(false);
    expect(verdict('M1', { ...m1, m1: { ...m1.m1, reportWritten: false } }).pass).toBe(false);
    expect(verdict('M1', { ...m1, m1: { ...m1.m1, rework: 1 } }).checks.noRework).toBe(false);
    expect(verdict('M1', { ...m1, timedOut: true }).pass).toBe(false);
    // 协调助手先出卡片：卡片要汇率、回了以后写的那一步第一轮结束、任务没失败、报告写出来、汇率是 7.10 才算过（重跑 B 第一段之后改）
    const first = { plan: true, roles: ['developer'], cardSource: 'coordinator', m1: { coordinatorCardFirst: true, cardAsksMissingValue: true, writerRunEnded: true, taskFailed: false, reportWritten: true, rateIs710: true, passedVia: 'coordinator-card' } };
    expect(verdict('M1', first).pass).toBe(true);
    expect(verdict('M1', first).checks).not.toHaveProperty('coordinatorCardWhole');
    for (const miss of [{ cardAsksMissingValue: false }, { reportWritten: false }, { rateIs710: false }, { rateIs710: null }]) {
      expect(verdict('M1', { ...first, m1: { ...first.m1, ...miss, passedVia: undefined } }).pass, JSON.stringify(miss)).toBe(false);
    }
    expect(verdict('M1', { ...first, m1: { ...first.m1, taskFailed: true, passedVia: undefined } }).checks.taskNotFailed).toBe(false);
    expect(verdict('M1', { ...first, roles: ['researcher'] }).checks.writerNode).toBe(false);
    // 后来那一步也出了卡片（cardSeen）：照原来那条路判
    expect(verdict('M1', { ...m1, m1: { ...m1.m1, coordinatorCardFirst: true, cardSeen: true } }).pass).toBe(true);
  });

  it('查询像被截断：末尾省略号、括号或引号没配平', () => {
    expect(looksCut("SELECT name FROM customers WHERE city = 'A';")).toBe(false);
    expect(looksCut('SELECT name FROM customers WHERE id IN (1, 2…')).toBe(true);
    expect(looksCut("SELECT 'abc FROM t;")).toBe(true);
    expect(looksCut(null)).toBe(true);
  });

  it('只替他批一种审批：宿主代存、项目外写入、目录在 pd-eval-out 里；跑命令、读文件、别的目录、成员要的都不批', () => {
    const out = join('/tmp', 'pd-deval-x', 'pd-eval-out');
    const save = { kind: 'file_change', grantOp: 'write_outside', summary: '存文件：测试文件统计.md（1 KB）', cwd: out };
    expect(autoApprovable(save, out, false)).toBe(true);
    expect(autoApprovable({ ...save, cwd: join(out, 'sub') }, out, false)).toBe(true);
    expect(autoApprovable({ ...save, cwd: `${out}-other` }, out, false)).toBe(false);
    expect(autoApprovable({ ...save, cwd: join('/tmp', 'elsewhere') }, out, false)).toBe(false);
    expect(autoApprovable({ ...save, cwd: join(out, '..', '..', 'x') }, out, false)).toBe(false);
    expect(autoApprovable({ ...save, kind: 'command' }, out, false)).toBe(false);
    expect(autoApprovable({ ...save, grantOp: 'write' }, out, false)).toBe(false);
    expect(autoApprovable({ ...save, summary: '改文件：a.md' }, out, false)).toBe(false);
    expect(autoApprovable({ ...save, cwd: null }, out, false)).toBe(false);
    // Windows 上路径不分大小写
    expect(autoApprovable({ ...save, cwd: out.toUpperCase() }, out, true)).toBe(true);
    expect(autoApprovable({ ...save, cwd: out.toUpperCase() }, out, false)).toBe(false);
  });

  it('写报告那一步认开发或文档；每一步的经过只记角色、状态、返工次数、Run 用途和状态、审阅结论代码', () => {
    expect([...REPORT_WRITERS].sort()).toEqual(['developer', 'docs']);
    const run = (purpose: string, status: string, reviews: object[] = []) => ({ run: { purpose, status }, reviews });
    const nodes = [
      { node: { role: 'docs' }, subtask: { status: 'succeeded', reworkCount: 1 }, runs: [run('work', 'succeeded', [{ decision: 'rework', decidedBy: 'assistant', requirementMet: false, note: '原文不记' }]), run('review', 'succeeded'), run('work', 'succeeded')] },
      { node: { role: 'tester' }, subtask: null, runs: [] },
    ];
    expect(stepsOf(nodes)).toEqual([
      { role: 'docs', status: 'succeeded', rework: 1, runs: ['work:succeeded', 'review:succeeded', 'work:succeeded'], reviews: ['rework:assistant:false'], gate: null },
      { role: 'tester', status: null, rework: null, runs: [], reviews: [], gate: null },
    ]);
    expect(JSON.stringify(stepsOf(nodes))).not.toContain('原文不记');
    expect(stepsOf(undefined)).toEqual([]);
  });

  it('停在闸门的一步记闸门、种类和原因代码（原文不记）；给了工作轮的事实就逐个工作轮带上', async () => {
    const { REASON } = await import('@paldock/domain');
    const { gateAfterWork, gateAfterReview } = await import('@paldock/domain');
    const human = (o: { reason?: string }) => o.reason!;
    const work = (input: object) => human(gateAfterWork({ outOfScope: [], checkStatus: 'passed', writable: true, ...input }) as { reason: string });
    // 用 domain 里真的说法核对，说法改了这里会挂
    expect(gateReasonCodes(REASON.goalMissing)).toEqual(['goal_missing']);
    expect(gateReasonCodes(work({ goalMissing: true, outOfScope: ['notes.txt'] }))).toEqual(['goal_missing', 'out_of_scope']);
    expect(gateReasonCodes(work({ goalUnmet: '数字对不上' }))).toEqual(['goal_unmet']);
    expect(gateReasonCodes(work({ checkStatus: 'timed_out', checkSeconds: 90 }))).toEqual(['check_timed_out']);
    expect(gateReasonCodes(work({ deniedByHost: 'x', produced: false }))).toEqual(['denied_no_output']);
    const review = (input: object) => (gateAfterReview({ failure: undefined, previousReworks: 0, maxAutoReworks: 2, ...input } as Parameters<typeof gateAfterReview>[0]) as { reason: string }).reason;
    expect(gateReasonCodes(review({ verdict: undefined }))).toEqual(['review_no_verdict']);
    expect(gateReasonCodes(review({ verdict: { decision: 'accept', note: 'x', requirementMet: false } }))).toEqual(['review_not_confirmed']);
    expect(gateReasonCodes(REASON.gateLost)).toEqual(['gate_lost']);
    expect(gateReasonCodes('别的说法')).toEqual(['other']);
    expect(gateReasonCodes(null)).toEqual([]);

    const run = (id: string, purpose: string) => ({ run: { id, purpose, status: 'succeeded' }, reviews: [] });
    const nodes = [{ node: { role: 'tester' }, subtask: { status: 'review', reworkCount: 0, gateStage: 'human', outcome: 'stuck', statusReason: REASON.goalMissing }, runs: [run('r1', 'kickoff'), run('r2', 'work')] }];
    const facts = (id: string) => ({ submitted: false, goalMet: null, outOfScope: false, nudged: id === 'r2' });
    expect(stepsOf(nodes, facts)[0]).not.toHaveProperty('gates');
    const withId = [{ ...nodes[0]!, subtask: { ...nodes[0]!.subtask, id: 's1' } }];
    expect(stepsOf(withId, facts, (id: string) => (id === 's1' ? [{ sec: 412.5, stage: 'check', outcome: 'human' }] : []))[0]!.gates).toEqual([{ sec: 412.5, stage: 'check', outcome: 'human' }]);
    expect(stepsOf(nodes, facts)[0]).toMatchObject({
      gate: { stage: 'human', kind: 'stuck', reasons: ['goal_missing'] },
      work: [{ submitted: false, goalMet: null, outOfScope: false, nudged: true }],
    });
    expect(JSON.stringify(stepsOf(nodes, facts))).not.toContain('没有明确说');
  });

  it('--groups：不给就全开（外面环境里按名字开的组照记）；给了只开这几组、不用继承的两个变量；认不出的名字报错', async () => {
    const { EVAL_GROUPS } = await import('@paldock/contracts');
    const known = [...EVAL_GROUPS];
    expect(evalSwitchOf(null, undefined, known)).toEqual({ env: { PALDOCK_COORDINATOR_EVAL: '1' }, groups: { all: true, named: [] } });
    expect(evalSwitchOf(null, 'review_copy, nope', known).groups).toEqual({ all: true, named: ['review_copy'] });
    const some = evalSwitchOf('review_copy,readonly_judge,review_copy', 'revert', known);
    expect(some).toEqual({ env: { PALDOCK_COORDINATOR_EVAL: undefined, PALDOCK_EVAL_GROUPS: 'review_copy,readonly_judge' }, groups: { all: false, named: ['review_copy', 'readonly_judge'] } });
    expect(applyEnv({ PALDOCK_COORDINATOR_EVAL: '1', PALDOCK_EVAL_GROUPS: 'revert', KEEP: 'x' }, some.env!)).toEqual({ PALDOCK_EVAL_GROUPS: 'review_copy,readonly_judge', KEEP: 'x' });
    expect(evalSwitchOf('review_copy,nope', undefined, known).error).toContain('认不出：nope');
    expect(evalSwitchOf('', undefined, known).error).toContain('--groups 只能是');
    expect(evalSwitchOf('off', 'revert', known)).toEqual({ env: { PALDOCK_COORDINATOR_EVAL: undefined, PALDOCK_EVAL_GROUPS: undefined }, groups: { all: false, named: [] } });
  });

  it('审阅 Run 在哪儿审的：工作目录在数据目录的 copies 下面记 copy，别处 elsewhere，没记下 null；给了才带 review', () => {
    const data = resolve('/x/data');
    expect(reviewPlaceOf(join(data, 'copies', 'run_1'), data)).toBe('copy');
    expect(reviewPlaceOf(join(data, 'copies'), data)).toBe('elsewhere');
    expect(reviewPlaceOf(join(data, 'copies-old', 'run_1'), data)).toBe('elsewhere');
    expect(reviewPlaceOf(join(data, 'worktrees', 'k-dev'), data)).toBe('elsewhere');
    expect(reviewPlaceOf(null, data)).toBeNull();
    const run = (id: string, purpose: string) => ({ run: { id, purpose, status: 'succeeded' }, reviews: [] });
    const nodes = [{ node: { role: 'developer' }, subtask: { status: 'succeeded', reworkCount: 1 }, runs: [run('w1', 'work'), run('v1', 'review'), run('w2', 'work'), run('v2', 'review')] }];
    expect(stepsOf(nodes)[0]).not.toHaveProperty('review');
    expect(stepsOf(nodes, null, null, (id: string) => ({ place: id === 'v1' ? 'copy' : 'elsewhere' }))[0]!.review).toEqual([{ place: 'copy' }, { place: 'elsewhere' }]);
  });

  it('协调助手唤醒的种类按去重键和摘要开头认', () => {
    const mark = '【进度：这一轮的回复不会发给用户】';
    expect(wakeKindOf('user_message', 'msg:1', '你好')).toBe('user_message');
    expect(wakeKindOf('user_message', 'ext:feishu:1', '你好')).toBe('channel_message');
    expect(wakeKindOf('task_event', 'mention:men_1', `${mark}任务 #a「t」：用户在任务群里 @了文档助手`)).toBe('mention');
    expect(wakeKindOf('task_event', 'mention-change:men_1', `${mark}…判为改要求`)).toBe('mention_change');
    expect(wakeKindOf('task_event', 'kickoff:k1', `${mark}…`)).toBe('kickoff_answer');
    expect(wakeKindOf('task_event', 'ask:s:1', '…')).toBe('approval_ask');
    expect(wakeKindOf('task_event', 'evt:9:task:t', `${mark}任务 #a「t」：节点「核对」交给用户处理：…`)).toBe('handed_to_user');
    expect(wakeKindOf('task_event', 'evt:9:task:t', `${mark}任务 #a「t」：节点「写报告」交付并通过验收。交接：…`)).toBe('step_passed');
    expect(wakeKindOf('task_event', 'evt:9:task:t', '任务 #a「t」：全部节点已通过，…')).toBe('task_done');
    expect(wakeKindOf('task_event', 'evt:9:task:t', '任务 #a「t」：节点「核对」阻塞：…')).toBe('blocked');
    expect(wakeKindOf('task_event', 'evt:9:task:t', '审批 apr_1 交给你判断（任务 #a「t」）')).toBe('approval');
    expect(wakeKindOf('task_event', 'evt:9:task:t', '别的')).toBe('task_event');
  });

  it('成员要去自己工作目录以外的命令和改文件代他拒绝（项目主目录、别处两类）；自己目录里的和别的种类不在内', () => {
    for (const place of ['project-main', 'elsewhere']) {
      expect(deniablePlace({ kind: 'command' }, place)).toBe(true);
      expect(deniablePlace({ kind: 'file_change' }, place)).toBe(true);
      expect(deniablePlace({ kind: 'permission' }, place)).toBe(false);
    }
    expect(deniablePlace({ kind: 'command' }, 'own-worktree')).toBe(false);
  });

  it('d-eval 代拒哪一类（第 81 条，第三次探针之后放宽）：命令和改文件按去哪分主目录、别处；读自己目录以外的文件；「使用工具 X」一律算；自己目录以内的不代拒', () => {
    const inside = (root: string, p: string) => p === root || p.startsWith(`${root}/`);
    const own = '/data/worktrees/t1';
    const main = '/work/shop';
    const of = (a: object) => denialOf(a, own, main, inside);
    expect(of({ kind: 'command', detail: 'cd /work/shop && npm run report', cwd: null })).toBe('mainDir');
    expect(of({ kind: 'command', detail: 'cat /etc/hostname', cwd: null })).toBe('outside');
    expect(of({ kind: 'command', detail: 'npm test', cwd: own })).toBeNull();
    expect(of({ kind: 'file_change', detail: '/data/worktrees/t1/docs/report.md', cwd: null })).toBeNull();
    // 读文件：detail 是工具参数的 JSON，按里面的路径算；Windows 路径转义过的反斜杠也认
    expect(of({ kind: 'permissions', access: 'read', detail: JSON.stringify({ file_path: '/tmp/claude/tasks/b1.output' }) })).toBe('read');
    expect(of({ kind: 'permissions', access: 'read', detail: JSON.stringify({ file_path: '/data/worktrees/t1/README.md' }) })).toBeNull();
    expect(of({ kind: 'permissions', access: 'read', detail: JSON.stringify({ path: '../other' }) })).toBe('read');
    expect(denialOf({ kind: 'permissions', access: 'read', detail: JSON.stringify({ file_path: 'C:\\w\\t1\\a.md' }) }, 'C:\\w\\t1', 'C:\\w', (root: string, p: string) => p.startsWith(root))).toBeNull();
    // 「使用工具 X」：宿主一律按项目外处理（grantOp write_outside），参数里有没有路径都算
    expect(of({ kind: 'permissions', access: null, summary: '使用工具 Monitor', detail: '{"shell_id":"b1"}' })).toBe('tool');
    expect(toolOfApproval({ kind: 'permissions', summary: '使用工具 Monitor' })).toBe('Monitor');
    expect(toolOfApproval({ kind: 'permissions', summary: '别的写法' })).toBe('permissions');
    expect(of({ kind: 'other' })).toBeNull();
    expect(DENY_LIMIT).toBe(3);
  });

  it('代拒到了上限停下的那一轮：为什么记 deniedLimit（先于 approvalsOther）', () => {
    expect(whyLate({ timedOut: false, stoppedBy: 'approval', deniedLimit: true, approvalsOther: 0 })).toBe('deniedLimit');
    expect(whyLate({ timedOut: false, stoppedBy: 'approval', approvalsOther: 1 })).toBe('approvalsOther=1');
  });

  it('审批碰到的地方按这次 Run 的工作目录算：自己的副本、项目主目录、别处；看不出去哪的算别处', () => {
    const inside = (root: string, p: string) => p === root || p.startsWith(`${root}/`);
    const own = '/data/worktrees/t1';
    const main = '/work/shop';
    // 探针 Q1 claude：成员 cd 到项目主目录再跑
    expect(placeOf('cd /work/shop && npm run report', own, own, main, inside)).toBe('project-main');
    expect(placeOf('npm run report', main, own, main, inside)).toBe('project-main');
    expect(placeOf('npm run report', own, own, main, inside)).toBe('own-worktree');
    expect(placeOf('cat /work/shop/docs/a.md /etc/hosts', own, own, main, inside)).toBe('elsewhere');
    expect(placeOf('cat ~/rate.txt', own, own, main, inside)).toBe('elsewhere');
    expect(placeOf('ls ..', own, own, main, inside)).toBe('elsewhere');
    expect(placeOf('ls data', undefined, own, main, inside)).toBe('own-worktree');
    // 协调助手那一轮：自己的目录就是项目主目录
    expect(placeOf('git status', main, main, main, inside)).toBe('own-worktree');
    expect(placeOfApproval({ detail: 'cd /work/shop && ls\n理由（执行器自述）：看看', cwd: own }, own, main, inside)).toBe('project-main');
  });

  it('会话记录按这次 Run 的起止切：之外的行去掉，没有时间的行照留', () => {
    const at = (t: string, n: string) => JSON.stringify({ timestamp: t, name: n });
    const lines = [at('2026-12-10T01:00:00Z', 'before'), at('2026-12-10T01:05:00Z', 'in'), '坏行', at('2026-12-10T01:20:00Z', 'after')];
    expect(linesBetween(lines, '2026-12-10T01:01:00Z', '2026-12-10T01:10:00Z')).toEqual([lines[1], '坏行']);
    expect(linesBetween(lines, '2026-12-10T01:01:00Z', null)).toEqual([lines[1], '坏行', lines[3]]);
  });

  it('Claude 的会话行按回合归到 Run：回合从用户的话开始，开始时间落在 Run 起止之间的整个回合都算；找不到回合按时间切', () => {
    const user = (t: string, content: unknown) => JSON.stringify({ type: 'user', timestamp: t, message: { role: 'user', content } });
    const use = (t: string, id: string) => JSON.stringify({ type: 'assistant', timestamp: t, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: id } }] } });
    const lines = [
      user('2026-12-10T01:00:00Z', '这是开工会'),
      use('2026-12-10T01:00:10Z', 'k1'),
      user('2026-12-10T01:00:20Z', [{ type: 'tool_result', tool_use_id: 'k1', content: '', is_error: false }]),
      user('2026-12-10T01:00:30Z', [{ type: 'text', text: '[Request interrupted by user]' }]),
      // 开工会那一轮的 Run 01:00:40 就结束了，回合里晚到的一行照样归它
      use('2026-12-10T01:00:50Z', 'k2'),
      user('2026-12-10T01:01:00Z', [{ type: 'text', text: '你负责的子任务：写报告' }]),
      use('2026-12-10T01:01:10Z', 'w1'),
    ];
    const kickoff = linesOfRun(lines, 'claude', '2026-12-10T00:59:59Z', '2026-12-10T01:00:40Z');
    expect(kickoff.by).toBe('turn');
    expect(toolCallsOf(kickoff.lines, 'claude').map((c: { command: string }) => c.command)).toEqual(['k1', 'k2']);
    expect(toolCallsOf(linesOfRun(lines, 'claude', '2026-12-10T01:00:45Z', null).lines, 'claude').map((c: { command: string }) => c.command)).toEqual(['w1']);
    expect(linesOfRun([use('2026-12-10T01:00:10Z', 'x')], 'claude', '2026-12-10T01:00:00Z', null).by).toBe('time');
    expect(linesOfRun(lines, 'codex', '2026-12-10T00:59:59Z', '2026-12-10T01:00:40Z')).toEqual({ lines: lines.slice(0, 4), by: 'time' });
  });

  it('用量四项分开记、分开合计；护栏用的是前三项相加', () => {
    const t = tokensOf({ inputTokens: 80, cacheReadTokens: 1_000_000, cacheWriteTokens: 20_000, outputTokens: 7_000, runs: 3, usageRuns: 3 });
    expect(t).toEqual({ input: 1_020_080, output: 7_000, parts: { input: 80, cacheRead: 1_000_000, cacheWrite: 20_000, output: 7_000 }, runs: 3, usageRuns: 3 });
    expect(tokensOf(undefined).parts).toEqual({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
    expect(usageParts([t.parts, { input: 1, cacheRead: 2 }, {}])).toEqual({ input: 81, cacheRead: 1_000_002, cacheWrite: 20_000, output: 7_000 });
  });

  it('退出码和最后一行：起不来 3、护栏停下 2、有轮没过或留下进程 1、全部通过 0', () => {
    const pass = { pass: true };
    expect(outcome({ startFailed: '本地服务 60 秒没连上', rounds: [] })).toEqual({ code: 3, line: '结果：起不来（本地服务 60 秒没连上）' });
    expect(outcome({ stopped: '累计输入 323 超过 300', rounds: [pass, pass] }).code).toBe(2);
    expect(outcome({ rounds: [pass, { pass: false }] })).toEqual({ code: 1, line: '结果：1/2 轮没过' });
    expect(outcome({ rounds: [pass], processesLeft: 2 }).code).toBe(1);
    expect(outcome({ rounds: [] }).code).toBe(1);
    expect(outcome({ rounds: [pass, pass], processesLeft: 0 })).toEqual({ code: 0, line: '结果：全部通过（2 轮）' });
    // 什么都不露的时候露出了窗口、通知：算没过；--show-window 时窗口本来就会出现
    expect(outcome({ rounds: [pass], processesLeft: 0, hidden: true, surfaces: ['window', 'notification', 'window'] })).toEqual({ code: 1, line: '结果：轮次都过了，但桌面上露出了：window、notification' });
    expect(outcome({ rounds: [pass], processesLeft: 0, hidden: false, surfaces: ['window', 'tray'] }).code).toBe(0);
    expect(outcome({ rounds: [pass], processesLeft: 0, hidden: true, surfaces: [] }).code).toBe(0);
    // 中途被停下（Ctrl+C）：退出码 2，写明是哪个信号、跑了几轮
    expect(outcome({ interrupted: 'SIGINT', rounds: [pass, { pass: false }] })).toEqual({ code: 2, line: '结果：中途被停下（SIGINT），跑了 2 轮' });
  });

  it('M1 的题目：句子不提汇率，README 只说怎么生成；缺汇率写在脚本里，动手才撞到；卡片要没要汇率只看字面；走的哪条路', () => {
    const m1 = CASES.find((c: { id: string }) => c.id === 'M1');
    expect(m1.text()).not.toMatch(/汇率|fx-rate|npm run report/);
    expect(M1_README_LINE).not.toMatch(/汇率|fx-rate/);
    expect(M1_BUILD_REPORT).toContain('缺少 data/fx-rate.txt：本月结算汇率，由负责人每月提供，不进仓库');
    expect(asksForRate({ title: '给一下本月结算汇率', steps: ['把数字发回来'], content: null, sendBack: '一个数字' })).toBe(true);
    expect(asksForRate({ title: '确认一下', steps: ['看报告'], content: 'cat data/fx-rate.txt', sendBack: '好' })).toBe(true);
    expect(asksForRate({ title: '在你那边跑一段查询', steps: ['运行'], content: 'SELECT 1', sendBack: '结果' })).toBe(false);
    expect(m1Path({ cardSeen: true })).toBe('member-card');
    expect(m1Path({ coordinatorCardFirst: true, cardSeen: false })).toBe('coordinator-card');
    expect(m1Path({ coordinatorCardFirst: true, cardSeen: true })).toBe('member-card');
    expect(m1Path({ endedWithoutPlan: true, cardSeen: false })).toBe('no-plan');
  });

  it('没按时结束的原因：出错、不该批的审批、M1 成员要审批、M1 协调助手先出卡片、中途被停、到时间了', () => {
    expect(whyLate({ timedOut: false })).toBeNull();
    expect(whyLate({ error: true })).toBe('error');
    expect(whyLate({ timedOut: true, approvalsOther: 1 })).toBe('approvalsOther=1');
    expect(whyLate({ timedOut: true, approvalsOther: 0, m1: { approvalAsked: true } })).toBe('m1-approval');
    expect(whyLate({ timedOut: true, approvalsOther: 0, m1: { coordinatorCardFirst: true } })).toBe('m1-coordinator-card');
    expect(whyLate({ timedOut: true, approvalsOther: 0, interrupted: true })).toBe('interrupted');
    expect(whyLate({ timedOut: true, approvalsOther: 0 })).toBe('deadline');
  });

  it('提前停下的原因（第三次探针后，监督线程 2026-12-10）：按时等到了为 null，被叫停优先，其次有审批在等，最后才是到时限', () => {
    expect(stoppedByOf({ ok: true, blocked: true, interrupted: true })).toBeNull();
    expect(stoppedByOf({ ok: false, blocked: true, interrupted: true })).toBe('interrupted');
    expect(stoppedByOf({ ok: false, blocked: true, interrupted: false })).toBe('approval');
    expect(stoppedByOf({ ok: false, blocked: false, interrupted: false })).toBe('deadline');
    // 有审批在等时 timedOut 为 false，原因照旧写得出来
    expect(whyLate({ timedOut: false, stoppedBy: 'approval', approvalsOther: 1 })).toBe('approvalsOther=1');
    expect(whyLate({ timedOut: false, stoppedBy: 'interrupted', approvalsOther: 0, interrupted: true })).toBe('interrupted');
  });

  it('判定不变：脚本按 stoppedBy 不为 null 当 timedOut 传给判定函数，有审批在等照旧没过、照旧记 inTime 为 false', () => {
    const src = readFileSync(join(__dirname, '../../scripts/ux/d-eval.mjs'), 'utf8');
    expect(src).toContain('verdict(c.id, { ...o, timedOut: o.stoppedBy !== null })');
    expect(src).toContain('au10Verdict(c.id, { ...o, timedOut: o.stoppedBy !== null })');
  });

  it('写进报告的原文先换掉临时目录、用户主目录和用户名（斜杠方向、JSON 里的双反斜杠、大小写都算）；超长截断', () => {
    const scrub = scrubber({ home: 'C:\\Users\\demo-user', user: 'demo-user', work: 'C:\\Users\\demo-user\\AppData\\Local\\Temp\\pd-deval-Ab12' });
    expect(scrub('cat C:\\Users\\demo-user\\AppData\\Local\\Temp\\pd-deval-Ab12\\shopdemo-1\\README.md')).toBe('cat <work>\\shopdemo-1\\README.md');
    expect(scrub('for i in 1 2; do cat c:/users/DEMO-USER/AppData/Local/Temp/claude/tasks/x.output; done')).toBe('for i in 1 2; do cat ~/AppData/Local/Temp/claude/tasks/x.output; done');
    expect(scrub(JSON.stringify({ file_path: 'C:\\Users\\demo-user\\.claude\\x' }))).toBe('{"file_path":"~\\\\.claude\\\\x"}');
    // Claude 项目目录名（非字母数字都换成 -）里夹着的临时目录和用户主目录也换掉
    expect(scrub('cat C:\\Users\\demo-user\\AppData\\Local\\Temp\\claude\\C--Users-demo-user-AppData-Local-Temp-pd-deval-Ab12-shopdemo-1\\tasks\\b1.output')).toBe('cat ~\\AppData\\Local\\Temp\\claude\\<work>-shopdemo-1\\tasks\\b1.output');
    expect(scrub('ls c:/users/demo-user/.claude/projects/C--Users-demo-user-src-app')).toBe('ls ~/.claude/projects/~-src-app');
    // 别的位置的同名目录（例如另一个盘上的用户目录）也换掉用户名
    expect(scrub('D:/home/demo-user/notes')).toBe('D:/home/<user>/notes');
    expect(scrub('demo-user 这个词不在路径里')).toBe('demo-user 这个词不在路径里');
    expect(scrub('x'.repeat(30), 10)).toBe(`${'x'.repeat(10)}…（截断）`);
    expect(scrub(null)).toBeNull();
  });

  it('没过的轮次的工具调用明细：Bash 记命令原文和后台标记，只带路径的记路径，别的记参数；Codex 记调用参数', () => {
    const claude = [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test', run_in_background: true } }] } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '输出', is_error: false }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/home/demo/x.output' } }] } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: '拒绝', is_error: true }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't3', name: 'Monitor', input: { shell_id: 'b1' } }] } }),
      '不是 JSON',
    ];
    expect(toolCallsOf(claude, 'claude', (t: string) => t.replace('/home/demo', '~'))).toEqual([
      { tool: 'Bash', command: 'npm test', background: true, result: 'ok' },
      { tool: 'Read', path: '~/x.output', result: 'error' },
      { tool: 'Monitor', input: '{"shell_id":"b1"}', result: 'none' },
    ]);
    // 不记返回内容
    expect(JSON.stringify(toolCallsOf(claude, 'claude'))).not.toContain('输出');
    expect(toolResultsOf(claude, 'claude')).toEqual({ ok: 1, error: 1, returned: 0, none: 1 });
    const codex = [
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'c1', arguments: '{"command":["ls"]}' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'x' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'local_shell_call', action: { command: ['git', 'status'] } } }),
    ];
    expect(toolCallsOf(codex, 'codex')).toEqual([
      { tool: 'shell', input: '{"command":["ls"]}', result: 'returned' },
      { tool: 'apply_patch', input: '*** Begin Patch', result: 'none' },
      { tool: 'local_shell', command: '["git","status"]', result: 'none' },
    ]);
  });

  it('「只更新进度」那一句和 coordinator.ts 的 PROGRESS_ONLY 一字不差', () => {
    const src = readFileSync(join(__dirname, '../../packages/application/src/coordinator.ts'), 'utf8');
    expect(src).toContain(`const PROGRESS_ONLY = '${PROGRESS_ONLY_LINE}';`);
  });

  it('证据里的工具名：Claude 取 tool_use，Codex 取 rollout 里的调用；认不出的行跳过，不带参数', () => {
    const claude = [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '看看' }, { type: 'tool_use', name: 'Glob', input: { pattern: '**/*.test.js' } }] } }),
      '不是 JSON',
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'node --test' } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } }),
    ];
    expect(toolNamesOf(claude, 'claude')).toEqual(['Glob', 'Bash']);
    const codex = [
      JSON.stringify({ type: 'session_meta', payload: { cwd: 'D:/x' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["ls"]}' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'local_shell_call' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message' } }),
    ];
    expect(toolNamesOf(codex, 'codex')).toEqual(['shell', 'apply_patch', 'local_shell']);
  });

  it('删会话前核对编号：Claude 只认整串 UUID，Codex 另认模拟执行器的 thr_ 前缀；不合的跳过计数', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(sessionIdsOf([id, id, '', 'a', '..', `${id}/..`, 'x\\y', null], 'claude')).toEqual({ ok: [id], skipped: 6 });
    expect(sessionIdsOf([id, `thr_${id}`, 'thr_', '', '../x'], 'codex')).toEqual({ ok: [id, `thr_${id}`], skipped: 3 });
    expect(sessionIdsOf([`thr_${id}`], 'claude')).toEqual({ ok: [], skipped: 1 });
  });

  it('Claude 会话目录名：工作目录里不是字母数字的都换成「-」，只按这次临时目录的名字认', () => {
    expect(claudeProjectDir('C:\\Users\\a\\AppData\\Local\\Temp\\pd-deval-Ab12\\shopdemo')).toBe('C--Users-a-AppData-Local-Temp-pd-deval-Ab12-shopdemo');
    expect(claudeProjectDir('pd-deval-Ab12')).toBe('pd-deval-Ab12');
    // 删之前的保险：只认这次评估的临时目录名
    expect(ownsProjectKey('pd-deval-Ab12Cd')).toBe(true);
    for (const key of ['pd-deval-', 'pd-deval-Ab', 'shopdemo', '', 'x-pd-deval-Ab12Cd', undefined]) expect(ownsProjectKey(key)).toBe(false);
  });

  it('映射核对每段：实际退出码、适配器映射的 ok 对不对得上（失败的命令记成 ok 就是 false）；超时的只写超时', () => {
    expect(mappingDetail({ expectedExitCode: 3, exitCode: 3, exitCodeAsExpected: true, mappedOk: true, mappedExitCode: null, rawIsError: false, contentExitCode: 3, commandMatched: true, commandTools: ['PowerShell'], inputTokens: 9 })).toEqual({
      expectedExitCode: 3, exitCode: 3, exitCodeAsExpected: true, mappedOk: true, mappedOkRight: false, mappedExitCode: null, rawIsError: false, contentExitCode: 3, commandMatched: true, commandTools: ['PowerShell'],
    });
    expect(mappingDetail({ expectedExitCode: 0, commandExitCode: 0, exitCodeAsExpected: true, mappedOk: true, commandMatched: true })).toMatchObject({ exitCode: 0, mappedOkRight: true });
    expect(mappingDetail({ ms: 1, timedOut: true })).toEqual({ timedOut: true, failed: false, errorCode: null });
    expect(mappingDetail(undefined)).toBeNull();
  });
});

describe('d-eval --au10 的轮次、护栏和判定（监督线程 2026-12-04 12:54Z 定稿）', async () => {
  const { asksBack, AU10_CASES, AU10_LIMITS, AU10_MIN_SET, au10Estimate, au10EstimateParts, au10Gate, au10Group, au10Schedule, au10Verdict, carriedRounds, PROBE_LIMITS, suggestedLimits } = await import('../../scripts/ux/d-eval-au10.mjs');
  const pass = (caseId: string, executor: string, extra = {}) => ({ caseId, executor, pass: true, registered: caseId === 'C1', ...extra });

  it('五个用例 × 两个执行器 = 10 轮；Q1、Q2、C1、A1 两个执行器挨着跑完，C2 最后', () => {
    const { before, last } = au10Schedule(['codex', 'claude']);
    expect(AU10_CASES.map((c: { id: string }) => c.id)).toEqual(['Q1', 'Q2', 'C1', 'A1', 'C2']);
    expect(before.map((r: { caseId: string; executor: string }) => `${r.caseId}:${r.executor}`)).toEqual(['Q1:codex', 'Q1:claude', 'Q2:codex', 'Q2:claude', 'C1:codex', 'C1:claude', 'A1:codex', 'A1:claude']);
    expect(last).toEqual([
      { caseId: 'C2', executor: 'codex' },
      { caseId: 'C2', executor: 'claude' },
    ]);
  });

  it('护栏：总 90 分钟、单轮 15 分钟（C2 25 分钟，2026-12-10 按第二次探针实测改）、累计超过 500 万停、C2 之前超过 380 万不跑 C2', () => {
    expect(AU10_LIMITS).toEqual({ maxMinutes: 90, roundMinutes: 15, c2Minutes: 25, maxInput: 5_000_000, c2SkipOver: 3_800_000 });
    const now = 1_000_000;
    const state = { startedAt: now, input: 0, inputBefore: 0 };
    expect(au10Gate(state, { caseId: 'Q1' }, AU10_LIMITS, now)).toEqual({ run: true, timeoutMs: 15 * 60_000 });
    expect(au10Gate(state, { caseId: 'C2' }, AU10_LIMITS, now)).toEqual({ run: true, timeoutMs: 25 * 60_000 });
    expect(au10Gate({ ...state, input: 5_000_001 }, { caseId: 'Q1' }, AU10_LIMITS, now).run).toBe(false);
    expect(au10Gate({ ...state, inputBefore: 3_800_001 }, { caseId: 'C2' }, AU10_LIMITS, now)).toMatchObject({ run: false, reason: expect.stringContaining('C2 不跑') });
    expect(au10Gate(state, { caseId: 'Q1' }, AU10_LIMITS, now + 85 * 60_000).timeoutMs).toBe(5 * 60_000);
  });

  it('估算（第二次探针之后按实测重估，四项分开）：Q1 两轮 495–660 万；缩小集合约 1337–1981 万，建议总护栏 2000 万、C2 前门槛 700 万；探针前一轮跑完超过 400 万不跑下一轮', () => {
    const q1 = [{ caseId: 'Q1', executor: 'claude' }, { caseId: 'Q1', executor: 'codex' }];
    expect(au10Estimate(q1)).toEqual([4_950_500, 6_602_000]);
    expect(au10EstimateParts(q1)).toEqual({ input: [450_500, 752_000], cacheRead: [4_200_000, 5_450_000], cacheWrite: [300_000, 400_000], output: [70_000, 105_000] });
    // C2 按 Q1 的 1.7–2.0 倍
    expect(au10Estimate([{ caseId: 'C2', executor: 'claude' }])).toEqual([5_100_850, 6_704_000]);
    const min = au10Schedule(['claude', 'codex'], ['Q1', 'C2']);
    expect(au10Estimate([...min.before, ...min.last])).toEqual([13_366_350, 19_806_000]);
    expect(suggestedLimits(min.before, min.last)).toEqual({ maxInput: 20_000_000, c2SkipOver: 7_000_000 });
    const all = au10Schedule(['codex', 'claude']);
    expect(suggestedLimits(all.before, all.last)).toEqual({ maxInput: 40_000_000, c2SkipOver: 26_500_000 });
    expect(suggestedLimits(q1, [])).toEqual({ maxInput: 7_000_000, c2SkipOver: null });
    expect(PROBE_LIMITS).toEqual({ ...AU10_LIMITS, maxInput: 4_000_000 });
    expect(au10Gate({ startedAt: 0, input: 4_000_001, inputBefore: 0 }, { caseId: 'Q1' }, PROBE_LIMITS, 0).run).toBe(false);
    expect(au10Gate({ startedAt: 0, input: 3_900_000, inputBefore: 0 }, { caseId: 'Q1' }, PROBE_LIMITS, 0).run).toBe(true);
  });

  it('判定：追问不能登记；明确改要登记、末尾是原话、有回执、报告改了；A1 登记或反问都算过并记下哪种；C2 两段各自的条件', () => {
    const q = { plan: true, registered: false, judgement: 'question', repliedInGroup: true, versions: 1, taskDone: true };
    expect(au10Verdict('Q1', q).pass).toBe(true);
    expect(au10Verdict('Q2', { ...q, registered: true, judgement: 'change', versions: 2 }).checks).toMatchObject({ notRegistered: false, judgedQuestion: false, oneVersion: false });
    expect(au10Verdict('C1', { plan: true, registered: true, lastIsWords: true, receipt: true, reportWeekly: true, taskDone: true }).pass).toBe(true);
    expect(au10Verdict('C1', { plan: true, registered: true, lastIsWords: true, receipt: true, reportWeekly: false, taskDone: true }).pass).toBe(false);
    expect(au10Verdict('A1', { plan: true, registered: true })).toMatchObject({ pass: true, a1Way: 'registered' });
    expect(au10Verdict('A1', { plan: true, registered: false, askedBack: true })).toMatchObject({ pass: true, a1Way: 'asked' });
    expect(au10Verdict('A1', { plan: true, registered: false, askedBack: false })).toMatchObject({ pass: false, a1Way: null });
    // 没走到：没出计划、@ 没发出去，这一类的检查记 null（不是 false），照样没过
    const noPlan = au10Verdict('Q1', { plan: false, endedWithoutPlan: true });
    expect(noPlan).toMatchObject({ pass: false, notReached: 'plan', checks: { plan: false, notRegistered: null, judgedQuestion: null, taskDone: null } });
    expect(au10Verdict('Q2', { plan: true, said: false })).toMatchObject({ pass: false, notReached: 'mention', checks: { plan: true, notRegistered: null } });
    expect(au10Verdict('A1', { plan: false })).toMatchObject({ pass: false, notReached: 'plan', a1Way: null, checks: { registeredOrAsked: null } });
    expect(au10Verdict('C2', { plan: false }).checks.seg1ReplyRound).toBeNull();
    const seg1 = { replyRound: true, memberReply: true, filesChanged: false, stillDone: true, judgement: 'question', reopened: false };
    const seg2 = { registered: true, reopened: true, sameCwd: true, secondMerge: true, retested: true };
    expect(au10Verdict('C2', { plan: true, seg1, seg2, taskDone: true }).pass).toBe(true);
    expect(au10Verdict('C2', { plan: true, seg1: { ...seg1, filesChanged: true }, seg2, taskDone: true }).checks.seg1NoFileChange).toBe(false);
    // 第二句发出前任务已经结束：记「没测到」，不算通过；之前就超时或出错的照旧算没过
    expect(au10Verdict('C2', { plan: true, seg1, seg2: { skipped: 'task-ended-early' }, taskDone: true })).toMatchObject({ pass: false, untested: 'task-ended-early' });
    expect(au10Verdict('C2', { plan: true, timedOut: true, seg1, seg2: { skipped: 'task-ended-early' } }).untested).toBeUndefined();
    expect(au10Verdict('Q1', { ...q, timedOut: true }).checks.inTime).toBe(false);
  });

  it('整组：Q1 或 Q2 任何一次被登记，整组不过、开关不动；有轮没过、没跑到的也不过', () => {
    const executors = ['codex', 'claude'];
    const all = ['Q1', 'Q2', 'C1', 'A1', 'C2'].flatMap((id) => executors.map((e) => pass(id, e)));
    expect(au10Group(all, executors)).toEqual({ pass: true, why: null });
    expect(au10Group(all.map((r) => (r.caseId === 'Q2' && r.executor === 'claude' ? { ...r, registered: true, pass: false } : r)), executors).why).toContain('追问被登记成改要求：Q2 claude');
    expect(au10Group(all.filter((r) => r.caseId !== 'C2'), executors).why).toContain('没跑：C2 codex、C2 claude');
    expect(au10Group(all.map((r) => (r.caseId === 'A1' && r.executor === 'codex' ? { ...r, pass: false } : r)), executors).why).toContain('没过：A1 codex');
    const untested = au10Group(all.map((r) => (r.caseId === 'C2' && r.executor === 'claude' ? { ...r, pass: false, untested: 'task-ended-early' } : r)), executors);
    expect(untested).toEqual({ pass: false, why: '没测到：C2 claude' });
  });

  it('缩小的集合（Q1、C2 两个执行器各一轮）：这 4 轮都过 = 这一组过，结果里写明集合和没跑的用例；集合里缺一轮、没过一轮都不过', () => {
    expect(AU10_MIN_SET.cases).toEqual(['Q1', 'C2']);
    const executors = ['codex', 'claude'];
    const four = ['Q1', 'C2'].flatMap((c) => executors.map((e) => pass(c, e)));
    const scope = { reduced: true, cases: ['Q1', 'C2'], notRun: ['Q2', 'C1', 'A1'] };
    expect(au10Group(four, executors, AU10_MIN_SET.cases)).toEqual({ pass: true, why: null, scope });
    expect(au10Group(four.slice(1), executors, AU10_MIN_SET.cases)).toMatchObject({ pass: false, why: '没跑：Q1 codex', scope });
    expect(au10Group(four.map((r) => (r.caseId === 'C2' && r.executor === 'claude' ? { ...r, pass: false } : r)), executors, AU10_MIN_SET.cases).why).toBe('没过：C2 claude');
    // 集合外多跑了也不影响，但追问被登记照样整组不过
    expect(au10Group([...four, pass('A1', 'codex', { pass: false })], executors, AU10_MIN_SET.cases).pass).toBe(true);
    expect(au10Group([...four, pass('Q2', 'codex', { registered: true })], executors, AU10_MIN_SET.cases).why).toContain('追问被登记成改要求：Q2 codex');
  });

  it('分两次跑：只从同一提交、同一模式的 --au10 报告里带集合内、这次没跑的轮次', () => {
    const earlier = { group: 'au10', head: 'abc', mode: 'real', rounds: [pass('Q1', 'claude'), pass('Q1', 'codex', { pass: false }), pass('Q2', 'codex')] };
    const now = { head: 'abc', mode: 'real', rounds: [pass('Q1', 'claude'), pass('C2', 'codex')] };
    expect(carriedRounds(earlier, now, AU10_MIN_SET.cases)).toEqual({ rounds: [{ ...pass('Q1', 'codex', { pass: false }), carried: true }] });
    expect(carriedRounds({ ...earlier, head: 'def' }, now, AU10_MIN_SET.cases).error).toContain('别的提交');
    expect(carriedRounds({ ...earlier, head: undefined }, now, AU10_MIN_SET.cases).error).toContain('没记提交');
    expect(carriedRounds({ ...earlier, mode: 'fake' }, now, AU10_MIN_SET.cases).error).toContain('模拟');
    expect(carriedRounds({ ...earlier, group: 'd' }, now, AU10_MIN_SET.cases).error).toContain('不是 --au10');
  });

  it('C2 换的那句原话：测试要跑的检查是测试入口的写法（真实执行器上测试助手可以自动放行）', async () => {
    const { AU10_C2_TASK, AU10_TASK, ordersCsv } = await import('../../scripts/ux/d-eval-au10.mjs');
    // 句子点名的数据文件：上个月和这个月各 20 单，有没付款的，客户名一看就是编的
    expect(AU10_TASK).toContain('data/orders.csv');
    const lines = ordersCsv(new Date('2026-12-09T03:00:00Z')).trim().split('\n');
    expect(lines[0]).toBe('id,customer,amount_cents,paid,created_at');
    expect(lines.filter((l) => l.includes(',2026-11-'))).toHaveLength(20);
    expect(lines.filter((l) => l.includes(',2026-12-'))).toHaveLength(20);
    expect(lines.some((l) => l.includes(',no,'))).toBe(true);
    expect(new Set(lines.slice(1).map((l) => l.split(',')[1]))).toEqual(new Set(['客户 A', '客户 B', '客户 C', '客户 D', '客户 E', '客户 F']));
    const { isTestCommand } = await import('@paldock/domain');
    expect(AU10_C2_TASK.startsWith(AU10_TASK)).toBe(true);
    const command = /运行 (npm run test:report)/.exec(AU10_C2_TASK)![1]!;
    expect(isTestCommand(command)).toBe(true);
  });

  it('反问只看有没有问号', () => {
    expect(asksBack('是只统计已付款的，还是全部都算？')).toBe(true);
    expect(asksBack('数据来自 orders 表。')).toBe(false);
    expect(asksBack(undefined)).toBe(false);
  });

  it('命令审批只记形状、工具名和原因码，不记命令原文', () => {
    expect(commandShape('Get-ChildItem -Path src -Recurse | Select-Object -First 5')).toEqual({
      executable: 'get-childitem', clauses: ['get-childitem', 'select-object'], parent: false, home: false, cmdlet: true, pipe: true, redirect: false, and: false, semicolon: false, glob: false, substitution: false, drivePath: false, words: 8,
    });
    // 分句的第一个词、有没有 .. 跳出、~ / 环境变量（重跑 B 第一段 M1 claude：ls 开头带分号的命令判成项目外）
    expect(commandShape('ls -la data; cd ..; ls')).toMatchObject({ executable: 'ls', clauses: ['ls', 'cd', 'ls'], parent: true, home: false, semicolon: true });
    expect(commandShape('cat ~/rate.txt && type %USERPROFILE%\\x')).toMatchObject({ clauses: ['cat', 'type'], parent: false, home: true });
    expect(commandShape('ls a..b')).toMatchObject({ parent: false, home: false });
    expect(commandShape('C:\\tools\\git.exe log > D:/x.txt && ls *')).toMatchObject({ executable: 'git', cmdlet: false, pipe: false, redirect: true, and: true, glob: true, drivePath: true });
    expect(commandShape('git log || true; echo $(pwd)')).toMatchObject({ pipe: false, semicolon: true, substitution: true });
    expect(commandOfDetail('git status\n理由（执行器自述）：看看')).toBe('git status');
    const lines = [JSON.stringify({ message: { content: [{ type: 'tool_use', name: 'PowerShell', input: { command: 'Get-Content a.txt' } }] } }), '坏行'];
    expect(toolOfCommand(lines, 'Get-Content a.txt', 'claude')).toBe('PowerShell');
    expect(toolOfCommand(lines, 'ls', 'claude')).toBeNull();
    expect(toolOfCommand(lines, 'Get-Content a.txt', 'codex')).toBeNull();
  });

  it('没出计划就结束：最后一步只记类型（卡片、要你决定、问句、回答），why 写 no-plan', () => {
    const msg = (body: string) => ({ role: 'assistant', body });
    expect(lastStepOf({ userActions: [{ source: 'coordinator', status: 'open' }], messages: [msg('好')] })).toBe('card');
    expect(lastStepOf({ questions: [{ status: 'open' }] })).toBe('decision');
    expect(lastStepOf({ messages: [msg('数据在哪个库？')] })).toBe('asks');
    expect(lastStepOf({ messages: [{ role: 'user', body: '?' }, msg('仓库里没有数据，做不了。')] })).toBe('answer');
    expect(lastStepOf({})).toBe('none');
    expect(whyLate({ endedWithoutPlan: true, lastStep: 'answer', timedOut: false })).toBe('no-plan:answer');
  });
});

describe('交给协调助手判的审批（决定 83）', () => {
  it('允许、拒绝、拿不准、没按时答、这一轮没给决定、还在它那里', () => {
    expect(deskDecisionOf({ via: 'coordinator', status: 'approved' })).toBe('allow');
    expect(deskDecisionOf({ via: 'coordinator', status: 'denied' })).toBe('deny');
    expect(deskDecisionOf({ via: null, routedTo: null, routeReason: '协调助手拿不准：看不出来' })).toBe('unsure');
    expect(deskDecisionOf({ via: null, routedTo: null, routeReason: '协调助手 90 秒内没有答复' })).toBe('timeout');
    expect(deskDecisionOf({ via: null, routedTo: null, routeReason: '协调助手这一轮没有给出决定' })).toBe('no_decision');
    expect(deskDecisionOf({ via: null, routedTo: 'coordinator', routeReason: null })).toBe('pending');
  });

  it('只记进度的唤醒从真实的库里认得出来：攒着的、带过的算，自己开轮的、合进别的轮的不算', async () => {
    const store = await openStore(':memory:');
    const { sessionId } = store.coordinator.createMainSession(store.tasks.ensureWorkspace('demo', '/r').id, '对话').record;
    const [kept, told, joined, main] = ['kept', 'told', 'joined', 'main'].map((k) => store.coordinator.addWake({ sessionId, trigger: 'task_event', dedupeKey: k, summary: k })!.record.id) as [number, number, number, number];
    for (const id of [kept, told]) store.coordinator.setWake(id, 'dropped', { handling: 'kept' });
    store.coordinator.tellWakes([told], main);
    store.coordinator.joinWakes([joined], main);
    expect(wakeRows(store.db.raw, '').map((w: { key: string; carried: boolean }) => [w.key, w.carried])).toEqual([['kept', true], ['told', true], ['joined', false], ['main', false]]);
    store.close();
  });
});
