import type { ApprovalRecord, DispatchRecord, PlanDetail, RunDetail, RunHandoffRecord, TaskMemberView, TaskRecord, TaskRequirementRecord } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { keyNodes, type KeyNodeSources } from './key-nodes.js';
import type { TimelineUnit } from './team-timeline.js';

const t = (min: number) => new Date(Date.UTC(2026, 11, 3, 10, min)).toISOString();
const member = (id: string, role: string, name: string) => ({ id, role, name }) as TaskMemberView;
const members = [member('m-coord', 'coordinator', '协调助手'), member('m-dev', 'developer', '开发助手'), member('m-rev', 'reviewer', '审阅助手')];
const run = (id: string, purpose: 'work' | 'review', start: number, end: number | null, extra: Partial<RunDetail> = {}, status = end === null ? 'running' : 'succeeded'): RunDetail =>
  ({
    run: { id, purpose, status, startedAt: t(start), endedAt: end === null ? null : t(end), memberId: purpose === 'review' ? 'm-rev' : 'm-dev', failureReason: null },
    result: null,
    reviews: [],
    approvals: [],
    messages: [],
    ...extra,
  }) as unknown as RunDetail;
const approval = (id: string, status: ApprovalRecord['status'], requested: number, decided: number | null, decidedVia: ApprovalRecord['decidedVia'] = null) =>
  ({ id, status, summary: '运行：Start-Process node tools/tree.cjs', requestedAt: t(requested), decidedAt: decided === null ? null : t(decided), decidedVia }) as ApprovalRecord;

function sources(overrides: Partial<KeyNodeSources> = {}): KeyNodeSources {
  const plan = {
    plan: { revision: 1, status: 'confirmed', createdAt: t(1), decidedAt: t(3), decidedVia: 'feishu', autoConfirmAt: null, decisionNote: null },
    // 计划里「验收」排在前面但依赖第一步：按依赖排，tree.cjs 那步是第 1 步
    nodes: [{ node: { key: 'n2', dependsOn: ['n1'], position: 0 } }, { node: { key: 'n1', dependsOn: [], position: 1 } }],
    preflight: { status: 'issues', issues: [{ path: 'tools/tree.cjs', problem: 'untracked' }], choice: 'shared', chosenVia: 'feishu', checkedAt: t(2) },
  } as unknown as PlanDetail;
  const first: TimelineUnit = {
    node: { key: 'n1', role: 'developer', title: '运行 tree.cjs', goal: 'g' },
    subtask: { id: 'sub1', planId: 'p1', status: 'review', outcome: 'unmet', updatedAt: t(20) } as TimelineUnit['subtask'],
    runs: [
      run('r1', 'work', 4, 9),
      run('rv1', 'review', 10, 11),
      run('r2', 'work', 15, null, { approvals: [approval('a1', 'pending', 16, null), approval('a0', 'approved', 15, 15, 'coordinator')] }),
    ],
  };
  // 审阅结论挂在被审的工作 Run 上
  first.runs[0]!.reviews.push({ id: 'rev1', runId: 'r1', decision: 'rework', note: '进程活不过任务结束\n细节……', reviewerRunId: 'rv1', commitSha: null, requirementMet: false, decidedBy: 'reviewer', decidedAt: t(11) });
  const second: TimelineUnit = { node: { key: 'n2', role: 'tester', title: '验收', goal: 'g' }, subtask: null, runs: [] };
  return {
    task: { status: 'running', updatedAt: t(30) } as TaskRecord,
    requirements: [{ version: 1, createdAt: t(1) } as TaskRequirementRecord],
    plan,
    units: [second, first],
    members,
    nameOf: (role) => ({ developer: '开发助手', reviewer: '审阅助手', tester: '测试助手', coordinator: '协调助手' })[role] ?? role,
    handoffOf: (runId) => (runId === 'r1' ? ({ runId, summary: '脚本能运行，但这一轮结束时进程被一起结束', notes: null, goalMet: false, submittedAt: t(9) } as RunHandoffRecord) : undefined),
    dispatchesOf: () => [{ id: 'd0', origin: 'coordinator', kind: 'work', dispatchedAt: t(4), runId: 'r1' } as DispatchRecord, { id: 'd1', origin: 'you', kind: 'rework', dispatchedAt: t(14), runId: 'r2' } as DispatchRecord],
    ...overrides,
  };
}

describe('运行记录的关键节点（AU-02 c 段）', () => {
  it('一路走过来的要紧几件事，从早到晚：验收依据、计划和预检、每步开始结束、审阅结论、审批、你的决定；谁做的认成员；第几步按依赖排', () => {
    const nodes = keyNodes(sources());
    expect(nodes.map((n) => `${n.who.name}｜${n.text}${n.why ? `｜${n.why}` : ''}${n.tone ? '｜!' : ''}`)).toEqual([
      'PalDock｜记下验收依据 v1：你的原话',
      '协调助手｜提出计划第 1 版：2 步',
      'PalDock｜开工预检：1 个文件在独立工作目录里拿不到｜你选了「改用共享当前分支」',
      '你｜确认了计划（在飞书上）',
      '开发助手｜开始第 1 步',
      '开发助手｜第 1 步结束 · 未达成｜脚本能运行，但这一轮结束时进程被一起结束｜!',
      '审阅助手｜开始审第 1 步',
      '审阅助手｜审阅结论 · 退回｜对照你的原话没做到｜!',
      '你｜第 1 步：重新开始',
      '开发助手｜第 1 步第 2 次开始',
      '开发助手｜申请：运行：Start-Process node tools/tree.cjs',
      '协调助手｜批准了：运行：Start-Process node tools/tree.cjs',
      '开发助手｜申请：运行：Start-Process node tools/tree.cjs｜!',
    ]);
    expect(nodes.every((n, i) => i === 0 || nodes[i - 1]!.at <= n.at)).toBe(true);
    const ask = nodes.at(-1)!;
    expect([ask.runId, ask.approvalId, ask.nodeKey, ask.who.memberId]).toEqual(['r2', 'a1', 'n1', 'm-dev']);
  });

  it('你选了继续：审阅记录里那一行就够了，紧跟着的派工不重复；接受并关闭和任务结束各一行', () => {
    const base = sources();
    const unit = base.units[1]!;
    unit.runs[0]!.reviews.push({ id: 'rev2', runId: 'r1', decision: 'rework', note: '补测试', reviewerRunId: null, commitSha: null, requirementMet: null, decidedBy: 'user', decidedAt: t(14) });
    const closed = { ...unit, subtask: { ...unit.subtask!, status: 'succeeded', outcome: 'unmet', updatedAt: t(25) } } as TimelineUnit;
    const nodes = keyNodes({ ...base, units: [closed], task: { status: 'succeeded', updatedAt: t(26) } as TaskRecord });
    const texts = nodes.map((n) => n.text);
    expect(texts.filter((x) => x.includes('选了继续') || x.includes('重新开始'))).toEqual(['第 1 步：选了继续']);
    expect(nodes.find((n) => n.text === '第 1 步：选了继续')!.who.name).toBe('你');
    expect(texts.slice(-2)).toEqual(['第 1 步：接受并关闭（未达成）', '任务完成']);
  });

  it('决定来源没记下的老数据（迁移 060 之前）：写「来源没有记录」，不算成你的，也不算成审阅助手的', () => {
    const base = sources();
    const unit = base.units[1]!;
    unit.runs[0]!.reviews.push({ id: 'rev2', runId: 'r1', decision: 'rework', note: '补测试', reviewerRunId: null, commitSha: null, requirementMet: null, decidedBy: null, decidedAt: t(14) });
    const node = keyNodes({ ...base, units: [unit] }).find((n) => n.text === '第 1 步：继续做')!;
    expect(node.who).toMatchObject({ name: '来源没有记录', you: false });
  });

  it('单个任务（没有计划）：不写第几步；执行失败写原因并要你处理；没交接的写「没说做到没有」', () => {
    const unit: TimelineUnit = {
      node: { key: 'sub1', role: 'developer', title: 't', goal: 'g' },
      subtask: { id: 'sub1', planId: null, status: 'running', outcome: null, updatedAt: t(9) } as TimelineUnit['subtask'],
      runs: [{ ...run('r1', 'work', 1, 2, {}, 'failed'), run: { ...run('r1', 'work', 1, 2).run, status: 'failed', failureReason: '执行器没装好\n细节' } }, run('r2', 'work', 3, 4, {}, 'unconfirmed')],
    };
    const nodes = keyNodes({ ...sources(), plan: null, requirements: [], units: [unit], dispatchesOf: () => [] });
    expect(nodes.map((n) => `${n.text}${n.why ? `｜${n.why}` : ''}`)).toEqual(['开始干活', '这一轮结束 · 失败｜执行器没装好', '第 2 次开始', '第 2 次结束 · 没说做到没有']);
  });
});
