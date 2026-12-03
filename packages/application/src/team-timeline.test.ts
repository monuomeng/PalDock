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
});
