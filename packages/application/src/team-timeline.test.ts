import type { SubtaskRecord } from '@paldock/contracts';
import { WAITING_EARLIER } from '@paldock/domain';
import { describe, expect, it } from 'vitest';
import { teamTimeline, type TimelineUnit } from './team-timeline.js';

describe('团队动态的节点状态', () => {
  it('等前面的步骤：按词表写「前面的步骤」，和桌宠状态句比对的是同一处写法', () => {
    const unit = { node: { key: 'b', role: 'tester', title: '测一遍', goal: 'g' }, subtask: { id: 'st-b', status: 'waiting_dependency', statusReason: null } as unknown as SubtaskRecord, runs: [], stopping: false } as TimelineUnit;
    const { states } = teamTimeline([unit], { nameOf: (role) => (role === 'tester' ? '测试助手' : role), auditOf: () => [] });
    expect(states).toEqual([expect.objectContaining({ nodeKey: 'b', owner: '测试助手', waitingOn: WAITING_EARLIER, next: '前面的步骤通过后开始' })]);
    expect(WAITING_EARLIER).toBe('前面的步骤');
  });

  it('还没派过的步骤不写「派单」；早期任务干过活、没有派工记录的才按计划推断一行，开工会那一轮不算', () => {
    const at = '2026-12-01T01:00:00.000Z';
    const step = (key: string, ...purposes: string[]) =>
      ({
        node: { key, role: 'developer', title: `做 ${key}`, goal: 'g' },
        subtask: { id: `st-${key}`, planId: 'p', status: purposes.length ? 'running' : 'waiting_dependency', statusReason: null, updatedAt: at } as unknown as SubtaskRecord,
        runs: purposes.map((purpose, i) => ({ run: { id: `run-${key}-${i}`, purpose, status: 'running', startedAt: at }, result: null, approvals: [], reviews: [] })),
        stopping: false,
      }) as unknown as TimelineUnit;
    const { entries } = teamTimeline([step('a', 'work'), step('b'), step('c', 'kickoff')], { nameOf: () => '开发助手', auditOf: () => [] });
    expect(entries.filter((e) => e.kind === 'dispatch').map((e) => [e.nodeKey, e.runId])).toEqual([['a', 'run-a-0']]);
    expect(entries[0]!.text).toContain('（早期任务没有派工记录，按计划推断）');
  });
});
