import type { TimelineNodeState } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { memberName, memberViews, placeSteps, withMembers, type MemberStepInput } from './members.js';

const step = (key: string, dependsOn: string[] = [], role = 'developer'): MemberStepInput => ({ key, role, dependsOn });
const slotsFactory = () => {
  const slots: { id: string; role: string; seq: number }[] = [];
  const create = (role: string) => {
    const seq = slots.filter((s) => s.role === role).length + 1;
    return { id: `${role}-${seq}`, role, seq };
  };
  return { slots, create };
};

describe('任务群成员的分法（AU-04）', () => {
  it('四步串行都由开发助手做：只有一个成员', () => {
    const { slots, create } = slotsFactory();
    const assigned = new Map<string, string>();
    placeSteps([step('a'), step('b', ['a']), step('c', ['b']), step('d', ['c'])], assigned, slots, create);
    expect(new Set(assigned.values())).toEqual(new Set(['developer-1']));
    expect(slots).toHaveLength(1);
  });

  it('两步可能同时进行才分成 A / B；串行接在后面的步骤归属稳定（跟着自己的上游）', () => {
    const { slots, create } = slotsFactory();
    const assigned = new Map<string, string>();
    const plan = [step('spec', [], 'architect'), step('ui', ['spec']), step('api', ['spec']), step('ui2', ['ui']), step('api2', ['api']), step('join', ['ui2', 'api2'])];
    placeSteps(plan, assigned, slots, create);
    expect(Object.fromEntries(assigned)).toEqual({ spec: 'architect-1', ui: 'developer-1', api: 'developer-2', ui2: 'developer-1', api2: 'developer-2', join: 'developer-1' });
    // 计划里的顺序打乱也一样（按依赖排）
    const again = slotsFactory();
    const second = new Map<string, string>();
    placeSteps([plan[5]!, plan[4]!, plan[3]!, plan[2]!, plan[1]!, plan[0]!], second, again.slots, again.create);
    expect(Object.fromEntries(second)).toEqual({ spec: 'architect-1', api: 'developer-1', ui: 'developer-2', api2: 'developer-1', ui2: 'developer-2', join: 'developer-1' });
  });

  it('计划改版：已经定下的不重算，原成员 ID 不变；新步骤按同一规则分；被删的步骤不再算「最后一步」', () => {
    const { slots, create } = slotsFactory();
    const assigned = new Map<string, string>();
    placeSteps([step('a'), step('b', ['a'])], assigned, slots, create);
    // 第 2 版：b 删了，加了 c（接在 a 后面）和 d（和 c 并行）
    const placed = placeSteps([step('a'), step('c', ['a']), step('d', ['a'])], assigned, slots, create);
    expect(placed).toEqual(['c', 'd']);
    expect(Object.fromEntries(assigned)).toEqual({ a: 'developer-1', b: 'developer-1', c: 'developer-1', d: 'developer-2' });
  });

  it('显示名：同角色只有一个叫角色名；两个起按序号加 A / B；改过名的用你的', () => {
    const nameOf = (role: string) => ({ developer: '开发助手' })[role] ?? role;
    expect(memberName({ role: 'developer', seq: 1, customName: null }, 1, nameOf)).toBe('开发助手');
    expect(memberName({ role: 'developer', seq: 1, customName: null }, 2, nameOf)).toBe('开发助手 A');
    expect(memberName({ role: 'developer', seq: 2, customName: null }, 2, nameOf)).toBe('开发助手 B');
    expect(memberName({ role: 'developer', seq: 2, customName: '小王' }, 2, nameOf)).toBe('小王');
  });
});

describe('成员状态和旧任务推断（AU-04）', () => {
  const nameOf = (role: string) => ({ developer: '开发助手', reviewer: '审阅助手', coordinator: '协调助手' })[role] ?? role;
  const subtask = (status: string, planId: string | null = 'plan1') => ({ id: `sub-${status}-${Math.random()}`, status, planId }) as never;
  const unit = (key: string, status: string, dependsOn: string[] = [], runs: unknown[] = []) => ({
    node: { key, role: 'developer', title: `做 ${key}`, goal: '', dependsOn },
    subtask: subtask(status),
    runs: runs as never,
  });
  const state = (nodeKey: string, waitingOn: string | null, next: string): TimelineNodeState => ({ nodeKey, owner: '开发助手', waitingOn, next });

  it('旧任务没有成员记录：按记录推断（标出来），一个成员负责串行的几步，状态挑最要紧的那一步；协调助手、审阅也推出来', () => {
    const units = [unit('a', 'succeeded'), unit('b', 'running', ['a']), unit('c', 'draft', ['b'])];
    const reviewRun = { run: { purpose: 'review' }, approvals: [] };
    units[0]!.runs = [reviewRun] as never;
    const states = [state('a', null, '已完成'), state('b', '开发助手', '开发助手执行中'), state('c', '协调助手', '等协调助手派单')];
    const views = memberViews([], new Map(), units, states, { nameOf, dispatchesOf: () => [] });
    expect(views.map((v) => [v.id, v.name, v.duty, v.status, v.statusText, v.steps, v.inferred])).toEqual([
      ['inferred:developer:1', '开发助手', '做 b', 'working', '开发助手执行中', ['a', 'b', 'c'], true],
      ['inferred:coordinator:1', '协调助手', '拆分任务、派工、回答请示', 'working', '等协调助手派单', [], true],
      ['inferred:reviewer:1', '审阅助手', '审阅各步的交付', 'done', '交付都审过了', [], true],
    ]);
  });

  it('4.7 第 2 条：执行器在跑时写和回执同一句（最近在做什么、多久没动静）；在等长任务算在等', () => {
    const states = [state('b', '开发助手', '开发助手执行中')];
    const running = { ...unit('b', 'running'), live: { text: '还在处理 · 已用 6 分钟 · 最近在：运行命令', waiting: false } };
    expect(memberViews([], new Map(), [running], states, { nameOf, dispatchesOf: () => [] })[0]).toMatchObject({ status: 'working', statusText: '还在处理 · 已用 6 分钟 · 最近在：运行命令' });
    const job = { ...unit('b', 'running'), live: { text: '在等长任务「导出数据」跑完 · 已运行 12 分钟', waiting: true } };
    expect(memberViews([], new Map(), [job], states, { nameOf, dispatchesOf: () => [] })[0]).toMatchObject({ status: 'waiting', statusText: '在等长任务「导出数据」跑完 · 已运行 12 分钟' });
    // 已经交付在审阅的，不拿执行器的进展盖掉
    const review = { ...unit('b', 'review'), live: { text: '还在处理', waiting: false } };
    expect(memberViews([], new Map(), [review], [state('b', '审阅助手', '审阅这次交付')], { nameOf, dispatchesOf: () => [] })[0]).toMatchObject({ statusText: '等审阅：审阅这次交付' });
  });

  it('验收交给了你的一步：成员写「等你处理」，不写等审阅；审阅助手不算在审它', () => {
    const reviewed = { run: { purpose: 'review' }, approvals: [] };
    const views = memberViews([], new Map(), [unit('b', 'review', [], [reviewed])], [state('b', '你', '你处理：没有说达成没有')], { nameOf, dispatchesOf: () => [] });
    expect(views.map((v) => [v.name, v.status, v.statusText])).toEqual([
      ['开发助手', 'waiting', '等你处理：没有说达成没有'],
      ['协调助手', 'idle', '没有等它处理的事'],
      ['审阅助手', 'done', '交付都审过了'],
    ]);
  });

  it('等审批时是「等谁」；全做完是「完成」，职责写最后一步；团队动态条目按步骤换成成员 ID', () => {
    const pending = { run: { purpose: 'work' }, approvals: [{ status: 'pending' }] };
    const units = [unit('a', 'succeeded'), unit('b', 'running', ['a'], [pending])];
    const records = [
      { id: 'm1', taskId: 't', role: 'developer', seq: 1, customName: null, runMode: 'local' as const, createdAt: '' },
      { id: 'm2', taskId: 't', role: 'coordinator', seq: 1, customName: null, runMode: 'local' as const, createdAt: '' },
    ];
    const assigned = new Map([['a', 'm1'], ['b', 'm1']]);
    const states = [state('a', null, '已完成'), state('b', '你', '你决定 appr_1：运行 snake.exe')];
    const [dev] = memberViews(records, assigned, units, states, { nameOf, dispatchesOf: () => [] });
    expect(dev).toMatchObject({ id: 'm1', status: 'waiting', statusText: '等你决定 appr_1：运行 snake.exe', duty: '做 b', inferred: false });
    const done = memberViews(records, assigned, [unit('a', 'succeeded'), unit('b', 'succeeded', ['a'])], [state('a', null, '已完成'), state('b', null, '已完成')], { nameOf, dispatchesOf: () => [] });
    expect(done[0]).toMatchObject({ status: 'done', duty: '做 b' });
    const views = memberViews(records, assigned, units, states, { nameOf, dispatchesOf: () => [] });
    const entries = withMembers(
      [
        { at: '1', kind: 'dispatch', from: '协调助手', to: '开发助手', text: '做什么', ref: null, runId: null, nodeKey: 'b' },
        { at: '2', kind: 'request', from: '开发助手', to: '你', text: '要运行', ref: null, runId: null, nodeKey: 'b' },
      ],
      views,
      units,
      nameOf,
    );
    expect(entries.map((e) => [e.fromMember, e.toMember])).toEqual([
      ['m2', 'm1'],
      ['m1', undefined],
    ]);
  });
});
