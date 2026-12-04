import { describe, expect, it } from 'vitest';
// @ts-expect-error 脚本是 .mjs，没有类型
import { CASES, DEFAULT_LIMITS, gate, inputOf, looksCut, schedule, verdict } from '../../scripts/ux/d-eval-plan.mjs';

type Round = { caseId: string; executor: string };
const ids = (rounds: Round[]) => rounds.map((r) => `${r.caseId}:${r.executor}`);

describe('D 评估脚本的轮次、护栏和判定（research-task-analysis.md 2.6）', () => {
  it('14 轮：同一用例两个执行器挨着跑，M1 单独排在最后；--only 只挑那几个', () => {
    const { before, m1 } = schedule(['codex', 'claude']);
    expect(before).toHaveLength(12);
    expect(ids(before).slice(0, 4)).toEqual(['R1:codex', 'R1:claude', 'R2:codex', 'R2:claude']);
    expect(ids(m1)).toEqual(['M1:codex', 'M1:claude']);
    expect(ids(schedule(['claude'], ['H1', 'M1']).before)).toEqual(['H1:claude']);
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
    const m1 = { plan: true, roles: ['developer'], cardSource: 'node', m1: { cardWhileWaiting: true, secondRunEnded: true, sameThread: true, rework: 0 } };
    expect(verdict('M1', m1).pass).toBe(true);
    expect(verdict('M1', { ...m1, m1: { ...m1.m1, rework: 1 } }).checks.noRework).toBe(false);
    expect(verdict('M1', { ...m1, timedOut: true }).pass).toBe(false);
  });

  it('查询像被截断：末尾省略号、括号或引号没配平', () => {
    expect(looksCut("SELECT name FROM customers WHERE city = 'A';")).toBe(false);
    expect(looksCut('SELECT name FROM customers WHERE id IN (1, 2…')).toBe(true);
    expect(looksCut("SELECT 'abc FROM t;")).toBe(true);
    expect(looksCut(null)).toBe(true);
  });
});
