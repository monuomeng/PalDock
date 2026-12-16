import type { ApprovalStrictness, StorePort } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { runPolicy } from './project-policy.js';

/** 只有 runPolicy 用到的几样：项目、单人设置、角色设置。 */
function fakeStore(solo: ApprovalStrictness, role: ApprovalStrictness, mode: 'team' | 'solo' = 'team'): StorePort {
  return {
    tasks: { getWorkspace: () => ({ kind: 'project', workspaceMode: 'worktree' }) },
    projectSettings: { get: () => ({ mode, soloIsolation: 'direct', soloApproval: solo }), role: () => ({ isolation: 'worktree', approval: role }) },
  } as unknown as StorePort;
}
const task = { workspaceId: 'w1', workspaceMode: null };

describe('库里留着的审批严格度（0.4.0 挡发布 #6，监督线程 2026-12-16 定）', () => {
  it('角色设置里的 high_only 按 worktree_auto 算，工作和审阅都一样；all 原样传', () => {
    for (const mode of ['work', 'review'] as const) {
      expect(runPolicy(fakeStore('worktree_auto', 'high_only'), task, 'developer', mode).approval).toBe('worktree_auto');
      expect(runPolicy(fakeStore('worktree_auto', 'all'), task, 'developer', mode).approval).toBe('all');
      expect(runPolicy(fakeStore('worktree_auto', 'worktree_auto'), task, 'developer', mode).approval).toBe('worktree_auto');
    }
  });

  it('单人设置里的 high_only 按 worktree_auto 算；all 原样传；团队模式的对话一律 all', () => {
    expect(runPolicy(fakeStore('high_only', 'worktree_auto', 'solo'), task, 'developer', 'conversation').approval).toBe('worktree_auto');
    expect(runPolicy(fakeStore('all', 'worktree_auto', 'solo'), task, 'developer', 'conversation').approval).toBe('all');
    expect(runPolicy(fakeStore('high_only', 'worktree_auto', 'team'), task, 'developer', 'conversation').approval).toBe('all');
  });
});
