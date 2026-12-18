/**
 * AU-08 插话实测脚本在模拟执行器上跑通：报告只有布尔值和数字（映射核对的 model 除外），
 * 不含回复正文、提示词和账号信息；总预算（次数、总时长、单次超时）超了就停，失败的那次不重试。
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProbeBudget, STEER_MARKER, STEER_TEXT } from '@paldock/platform';
import { MOCK_APP_SERVER_PATH, resolveCodexCommand } from '@paldock/runtime-codex';
import { MOCK_CLAUDE_PATH, resolveClaudeCommand } from '@paldock/runtime-claude';
import { CODEX_STEER_CASES, runCodexSteerProbe } from '../../packages/runtime-codex/src/steer-probe.js';
import { approveShell, CLAUDE_STEER_CASES, deleteProbeSessions, isSessionId, plannedClaudeRuns, runClaudeSteerProbe } from '../../packages/runtime-claude/src/steer-probe.js';

const budget = (maxRuns: number, minutes = 5, perRunMs = 30_000) => new ProbeBudget({ maxRuns, deadlineAt: Date.now() + minutes * 60_000, perRunMs });

/** 叶子值只能是布尔值、数字或 null；allowString 里的键可以是字符串（映射核对的 model、commandTools 里的工具名）。 */
function nonFactLeaves(value: unknown, path = '', allowString: string[] = []): string[] {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return [];
  if (typeof value === 'string') return allowString.includes(path.split('.').findLast((k) => !/^\d+$/.test(k))!) ? [] : [path];
  if (Array.isArray(value)) return value.flatMap((v, i) => nonFactLeaves(v, `${path}.${i}`, allowString));
  return Object.entries(value as object).flatMap(([k, v]) => nonFactLeaves(v, path ? `${path}.${k}` : k, allowString));
}

/** 模拟执行器的回复正文、提示词、插话原文都不能出现在报告里。 */
function expectNoText(report: unknown): void {
  const json = JSON.stringify(report);
  for (const text of [STEER_MARKER, STEER_TEXT, '模拟执行完成', '输出了 done', '单元测试', 'hello.txt', 'mock@', 'email']) expect(json).not.toContain(text);
}

let home: string;
const saved = { codex: process.env.MOCK_CODEX_HOME };
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'pd-au08-'));
  process.env.MOCK_CODEX_HOME = join(home, 'codex');
});
afterAll(() => {
  if (saved.codex === undefined) delete process.env.MOCK_CODEX_HOME;
  else process.env.MOCK_CODEX_HOME = saved.codex;
  rmSync(home, { recursive: true, force: true });
});

describe('AU-08 插话实测脚本（模拟执行器）', () => {
  it('Codex：C1–C5 和映射核对都跑通，报告只有布尔值和数字', async () => {
    const report = await runCodexSteerProbe({
      cmd: resolveCodexCommand(MOCK_APP_SERVER_PATH)!,
      cases: [...CODEX_STEER_CASES],
      repeat: 1,
      checkMapping: true,
      budget: budget(7),
      graceMs: 200,
      mock: true,
    });
    expect(nonFactLeaves(report.steer)).toEqual([]);
    expect(nonFactLeaves(report.mapping, '', ['model'])).toEqual([]);
    expectNoText(report);
    const one = (key: string) => report.steer[key]![0] as Record<string, unknown>;
    expect(one('C1-text')).toMatchObject({ triggered: true, steerAccepted: true, steerSameTurn: true, markerInFirstTurn: true, turnsStarted: 1 });
    expect(one('C2-command')).toMatchObject({ commandStarted: true, commandCompleted: true, commandExitCode: 0, commandOutputDone: true });
    expect(one('C3-approval')).toMatchObject({ approvalRequested: true, steerAccepted: true });
    expect(one('C4-after')).toMatchObject({ firstTurnDoneBeforeSteer: true, steerAccepted: false, steerErrorCode: -32600 });
    expect(one('C5-start')).toMatchObject({ steerAccepted: false, steerErrorCode: -32600 });
    expect(report.mapping).toMatchObject({
      succeeds: { modelReported: true, model: 'gpt-mock', approvalMatchedCommand: true, commandMatched: true, mappedOk: true, commandExitCode: 0, exitCodeAsExpected: true, okFileWritten: true },
      // 模拟执行器带 [mock:run] 时真的在 shell 里跑 `node pd-map-fail.cjs`：Windows 上是 cmd，mac 上是 sh，退出码都应是 3
      fails: { commandMatched: true, mappedOk: false, commandExitCode: 3, expectedExitCode: 3, exitCodeAsExpected: true, okFileWritten: true },
    });
    expect(report.budget).toEqual({ runs: 7, maxRuns: 7, stoppedByBudget: false, stoppedByDeadline: false });
  }, 60_000);

  it('Claude：L1–L4、回放对照和映射核对都跑通，报告只有布尔值和数字', async () => {
    const cases = [...CLAUDE_STEER_CASES];
    expect(plannedClaudeRuns(cases, 3, true, false)).toBe(18); // 方案里的次数：4 种 × 3 + L1、L2 回放对照 2 × 3
    const report = await runClaudeSteerProbe({
      launch: resolveClaudeCommand(MOCK_CLAUDE_PATH)!,
      cases,
      repeat: 1,
      replay: true,
      checkMapping: true,
      budget: budget(plannedClaudeRuns(cases, 1, true, true)),
      // 等第二轮开始的时间：200 毫秒在 Windows CI 上不够（a8fbe32，L4 的第二轮还没开始就收了）；判断条件不变
      graceMs: 1500,
      mock: true,
    });
    expect(nonFactLeaves(report.steer)).toEqual([]);
    expect(nonFactLeaves(report.mapping, '', ['model', 'commandTools'])).toEqual([]);
    expectNoText(report);
    const one = (key: string) => report.steer[key]![0] as Record<string, unknown>;
    expect(one('L1-text')).toMatchObject({ triggered: true, steerSent: true, results: 1, markerInFirstResult: true, replayFlag: false });
    expect(one('L1-text-replay')).toMatchObject({ replayFlag: true, replayEchoed: true });
    expect(one('L2-command')).toMatchObject({ commandAllowed: true, commandResultReported: true, commandOk: true, commandOutputDone: true });
    expect(one('L3-permission')).toMatchObject({ permissionRequested: true, results: 1 });
    expect(one('L4-after')).toMatchObject({ resultsBeforeSteer: 1, results: 2, markerInFirstResult: false, markerInLaterResult: true });
    expect(report.mapping).toMatchObject({
      succeeds: { modelReported: true, model: 'claude-mock', commandApprovals: 1, commandTools: ['Bash'], commandMatched: true, rawIsError: false, contentExitCode: null, exitCode: 0, exitCodeAsExpected: true, okFileWritten: true, mappedOk: true },
      fails: { commandMatched: true, rawIsError: true, contentExitCode: 3, exitCode: 3, expectedExitCode: 3, exitCodeAsExpected: true, okFileWritten: true, mappedOk: false, mappedExitCode: 3 },
    });
    expect(report.budget).toMatchObject({ runs: 8, stoppedByBudget: false });
  }, 60_000);

  it('Claude 映射核对：Bash 和 PowerShell 都批并记下工具名，别的工具不批', () => {
    const calls: { tool: string; command: string }[] = [];
    expect(approveShell(calls, 'PowerShell', { command: 'node fails.mjs' })).toBe(true);
    expect(approveShell(calls, 'Bash', { command: 'node ok.mjs' })).toBe(true);
    expect(approveShell(calls, 'Write', { file_path: 'x' })).toBe(false);
    expect(calls.map((c) => c.tool)).toEqual(['PowerShell', 'Bash']);
  });

  it('总预算：次数用完就停，不再开新的一次', async () => {
    const report = await runCodexSteerProbe({
      cmd: resolveCodexCommand(MOCK_APP_SERVER_PATH)!,
      cases: ['after', 'text'],
      repeat: 2,
      checkMapping: true,
      budget: budget(3),
      graceMs: 100,
      mock: true,
    });
    expect(report.steer['C4-after']).toHaveLength(2);
    expect(report.steer['C1-text']).toHaveLength(1);
    expect(report.mapping).toEqual({ succeeds: undefined, fails: undefined });
    expect(report.budget).toEqual({ runs: 3, maxRuns: 3, stoppedByBudget: true, stoppedByDeadline: false });
  }, 60_000);

  it('总时长到了就停；单次超时记 timedOut，不重试', async () => {
    const late = new ProbeBudget({ maxRuns: 10, deadlineAt: Date.now() - 1, perRunMs: 1000 });
    expect(await late.run(async () => ({ ran: true }))).toBeUndefined();
    expect(late.summary()).toMatchObject({ runs: 0, stoppedByDeadline: true });

    const b = budget(10, 5, 50);
    let calls = 0;
    let aborted = false;
    const slow = await b.run((signal) => {
      calls++;
      signal.addEventListener('abort', () => (aborted = true));
      return new Promise<object>(() => {});
    });
    expect(slow).toMatchObject({ timedOut: true });
    expect(aborted).toBe(true);
    const failed = await b.run(async () => {
      calls++;
      throw Object.assign(new Error('里面有路径 C:/Users/x'), { code: -32600 });
    });
    expect(failed).toMatchObject({ failed: true, errorCode: -32600 });
    expect(JSON.stringify(failed)).not.toContain('Users');
    expect(calls).toBe(2);
    expect(b.summary().runs).toBe(2);
  });

  it('只删这次的 Claude 会话记录', () => {
    const dir = join(home, 'claude-config');
    const ours = '11111111-1111-4111-8111-111111111111';
    const other = '22222222-2222-4222-8222-222222222222';
    const probeProject = join(dir, 'projects', 'C--Temp-paldock-claude-steer-abc');
    const userProject = join(dir, 'projects', 'D--work-repo');
    for (const d of [probeProject, userProject, join(dir, 'todos'), join(dir, 'file-history', ours), join(dir, 'file-history', other)]) mkdirSync(d, { recursive: true });
    writeFileSync(join(probeProject, `${ours}.jsonl`), '');
    writeFileSync(join(userProject, `${other}.jsonl`), '');
    writeFileSync(join(dir, 'todos', `${ours}-agent-${ours}.json`), '[]');
    writeFileSync(join(dir, 'todos', `${other}-agent-${other}.json`), '[]');
    mkdirSync(join(dir, 'projects', 'E--empty-but-not-ours'));

    expect(deleteProbeSessions(dir, [ours])).toBe(4); // 会话记录、临时目录对应的项目目录、todos、file-history
    expect(readdirSync(join(dir, 'projects')).sort()).toEqual(['D--work-repo', 'E--empty-but-not-ours']);
    expect(readdirSync(userProject)).toEqual([`${other}.jsonl`]);
    expect(readdirSync(join(dir, 'todos'))).toEqual([`${other}-agent-${other}.json`]);
    expect(readdirSync(join(dir, 'file-history'))).toEqual([other]);
  });

  it('编号不像会话 ID 的一个文件都不删（空串、a、..、带斜杠的；监督线程 2026-12-18 实测空串删光了 projects）', () => {
    const dir = join(home, 'claude-config-bad-ids');
    const other = '22222222-2222-4222-8222-222222222222';
    const userProject = join(dir, 'projects', 'D--work-repo');
    for (const d of [userProject, join(dir, 'todos'), join(dir, 'file-history', other), join(dir, 'session-env', other)]) mkdirSync(d, { recursive: true });
    writeFileSync(join(userProject, `${other}.jsonl`), '');
    writeFileSync(join(dir, 'todos', `${other}-agent-${other}.json`), '[]');
    const before = () => ['projects/D--work-repo', 'todos', 'file-history', 'session-env'].map((d) => readdirSync(join(dir, d)).sort());
    const snapshot = before();
    expect(deleteProbeSessions(dir, ['', 'a', '..', '../D--work-repo', 'x/y', 'x\\y', `${other}/..`, ` ${other}`])).toBe(0);
    expect(before()).toEqual(snapshot);
    expect(isSessionId(other)).toBe(true);
    for (const id of ['', 'a', '..', `${other}/`, `${other}.jsonl`, `${other.slice(0, -1)}`, null]) expect(isSessionId(id)).toBe(false);
  });
});
