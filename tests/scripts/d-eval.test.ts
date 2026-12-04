import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error 脚本是 .mjs，没有类型
import { autoApprovable, CASES, claudeProjectDir, DEFAULT_LIMITS, gate, inputOf, looksCut, mappingDetail, outcome, ownsProjectKey, schedule, toolNamesOf, verdict, whyLate } from '../../scripts/ux/d-eval-plan.mjs';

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

  it('没按时结束的原因：出错、不该批的审批、M1 成员要审批、M1 协调助手先出卡片、中途被停、到时间了', () => {
    expect(whyLate({ timedOut: false })).toBeNull();
    expect(whyLate({ error: true })).toBe('error');
    expect(whyLate({ timedOut: true, approvalsOther: 1 })).toBe('approvalsOther=1');
    expect(whyLate({ timedOut: true, approvalsOther: 0, m1: { approvalAsked: true } })).toBe('m1-approval');
    expect(whyLate({ timedOut: true, approvalsOther: 0, m1: { coordinatorCardFirst: true } })).toBe('m1-coordinator-card');
    expect(whyLate({ timedOut: true, approvalsOther: 0, interrupted: true })).toBe('interrupted');
    expect(whyLate({ timedOut: true, approvalsOther: 0 })).toBe('deadline');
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

  it('Claude 会话目录名：工作目录里不是字母数字的都换成「-」，只按这次临时目录的名字认', () => {
    expect(claudeProjectDir('C:\\Users\\a\\AppData\\Local\\Temp\\pd-deval-Ab12\\shopdemo')).toBe('C--Users-a-AppData-Local-Temp-pd-deval-Ab12-shopdemo');
    expect(claudeProjectDir('pd-deval-Ab12')).toBe('pd-deval-Ab12');
    // 删之前的保险：只认这次评估的临时目录名
    expect(ownsProjectKey('pd-deval-Ab12Cd')).toBe(true);
    for (const key of ['pd-deval-', 'pd-deval-Ab', 'shopdemo', '', 'x-pd-deval-Ab12Cd', undefined]) expect(ownsProjectKey(key)).toBe(false);
  });

  it('映射核对每段：实际退出码、适配器映射的 ok 对不对得上（失败的命令记成 ok 就是 false）；超时的只写超时', () => {
    expect(mappingDetail({ expectedExitCode: 3, exitCode: 3, exitCodeAsExpected: true, mappedOk: true, mappedExitCode: null, rawIsError: false, contentExitCode: 3, commandMatched: true, inputTokens: 9 })).toEqual({
      expectedExitCode: 3, exitCode: 3, exitCodeAsExpected: true, mappedOk: true, mappedOkRight: false, mappedExitCode: null, rawIsError: false, contentExitCode: 3, commandMatched: true,
    });
    expect(mappingDetail({ expectedExitCode: 0, commandExitCode: 0, exitCodeAsExpected: true, mappedOk: true, commandMatched: true })).toMatchObject({ exitCode: 0, mappedOkRight: true });
    expect(mappingDetail({ ms: 1, timedOut: true })).toEqual({ timedOut: true, failed: false, errorCode: null });
    expect(mappingDetail(undefined)).toBeNull();
  });
});
