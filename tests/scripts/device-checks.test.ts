import { describe, expect, it } from 'vitest';
// @ts-expect-error 脚本是 .mjs，没有类型
import { claudeSteerFacts, DEFAULT_LIMITS, deleteEvidence, digest, gate, hasAbsolutePath, leftoversProblem, namesOf, outcome, PROMPTS, schedule, SEGMENTS, sessionLastStep, shapeOf, verdict } from '../../scripts/ux/device-checks-plan.mjs';

type Seg = { id: string; items: number[] };
const ids = (segs: Seg[]) => segs.map((s) => s.id);

describe('设备核对脚本的段落、护栏、转接记录和判定（device-checks.md）', () => {
  it('12 段覆盖第 1–3、5–13 条，第 4 条不在这里跑；--only 接受 S 编号和条目号', () => {
    const items = new Set((SEGMENTS as Seg[]).flatMap((s) => s.items));
    expect([...items].sort((a, b) => a - b)).toEqual([1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(ids(schedule())).toHaveLength(12);
    expect(ids(schedule(['13']))).toEqual(['S11', 'S12']);
    expect(ids(schedule(['S3', '9']))).toEqual(['S3', 'S8']);
    expect(ids(schedule(['6']))).toEqual(['S4', 'S5']);
  });

  it('护栏：总时长 40 分钟、单段 5 分钟、累计输入超过 200 万才停', () => {
    const at = 1_000_000;
    expect(gate({ startedAt: at, input: 0 }, DEFAULT_LIMITS, at)).toEqual({ run: true, timeoutMs: 5 * 60_000 });
    expect(gate({ startedAt: at, input: 0 }, DEFAULT_LIMITS, at + 38 * 60_000).timeoutMs).toBe(2 * 60_000);
    expect(gate({ startedAt: at, input: 0 }, DEFAULT_LIMITS, at + 39 * 60_000 + 40_000).run).toBe(false);
    expect(gate({ startedAt: at, input: 2_000_000 }, DEFAULT_LIMITS, at).run).toBe(true);
    expect(gate({ startedAt: at, input: 2_000_001 }, DEFAULT_LIMITS, at).run).toBe(false);
  });

  it('转接记录只留形状：没有正文、命令和路径', () => {
    const user = JSON.stringify({ type: 'user', uuid: 'u-1', isReplay: true, message: { content: [{ type: 'tool_result', is_error: true, content: '秘密正文' }] } });
    const s = shapeOf(user, 'out', 'claude');
    expect(s).toEqual({ dir: 'out', type: 'user', isReplay: true, uuid: 'u-1', toolResults: { n: 1, errors: 1 } });
    const result = shapeOf(JSON.stringify({ type: 'result', usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 5 }, total_cost_usd: 0.1, num_turns: 2 }), 'out', 'claude');
    expect(result).toMatchObject({ usage: { in: 3, out: 4, cr: 5, cw: 0 }, cost: 0.1, turns: 2 });
    const change = { jsonrpc: '2.0', method: 'item/completed', params: { item: { type: 'fileChange', changes: [{ path: '/tmp/x/old.txt', kind: { type: 'delete' }, diff: 'a\r\nb\r\n' }] } } };
    const c = shapeOf(JSON.stringify(change), 'out', 'codex');
    expect(c.changes).toEqual([{ kind: 'delete', lines: 2, sha: digest('a\nb\n'), patch: false, name: 'old.txt' }]);
    expect(JSON.stringify(c)).not.toContain('/tmp');
    expect(shapeOf(JSON.stringify({ id: 3, error: { code: -32600, message: 'x' } }), 'out', 'codex')).toEqual({ dir: 'out', id: 3, err: -32600 });
    expect(shapeOf('不是 JSON', 'out', 'claude')).toBeNull();
  });

  it('Claude 插话：回显按 uuid 或时间对上，回显后的 message_start，第二个 result 是不是累计', () => {
    const log = [
      { dir: 'in', type: 'user', uuid: 's-1', ms: 100 },
      { dir: 'out', type: 'stream_event', event: 'message_start', ms: 120, sub: true },
      { dir: 'out', type: 'user', isReplay: true, ms: 150 },
      { dir: 'out', type: 'stream_event', event: 'message_start', ms: 400 },
      { dir: 'out', type: 'result', usage: { in: 1, out: 2, cr: 3, cw: 0 }, cost: 0.1, ms: 500 },
      { dir: 'out', type: 'result', usage: { in: 2, out: 3, cr: 5, cw: 0 }, cost: 0.2, ms: 900 },
    ];
    const f = claudeSteerFacts(log, 's-1');
    expect(f).toMatchObject({ sent: true, echo: true, echoUuidMatches: false, echoMs: 50, startAfterEcho: true, echoToStartMs: 250, secondCumulative: true });
    expect(claudeSteerFacts(log.slice(0, 2), 's-1')).toMatchObject({ echo: false, startAfterEcho: false, secondCumulative: null });
  });

  it('名字和计数、删除证据、完整路径', () => {
    const log = [
      { dir: 'out', type: 'assistant', blocks: ['text', 'tool_use'], tools: ['Bash'] },
      { dir: 'out', type: 'control_request', request: { subtype: 'can_use_tool', tool: 'Bash' } },
      { dir: 'out', method: 'item/completed', item: 'fileChange', changes: [{ kind: 'delete', name: 'old.txt', patch: false, lines: 3, sha: 'abc' }] },
    ];
    expect(namesOf(log, 'claude')).toMatchObject({ tools: { Bash: 1 }, permissionRequests: { 'can_use_tool:Bash': 1 } });
    expect(namesOf(log, 'codex')).toEqual({ methods: { 'item/completed': 1 }, items: { 'item/completed:fileChange': 1 } });
    expect(deleteEvidence(log, 'old.txt', 'abc')).toEqual({ reported: true, patch: false, lines: 3, fullText: true });
    expect(deleteEvidence(log, 'a.txt', 'abc')).toBeNull();
    expect(hasAbsolutePath('已撤回，备份在 D:\\data\\x.patch')).toBe(true);
    expect(hasAbsolutePath('备份在 /home/someone/x')).toBe(true);
    expect(hasAbsolutePath('已撤回 3 处改动，备份在数据目录 reverted/ 下')).toBe(false);
    expect(hasAbsolutePath('在 /srv/pd 下', ['/srv/pd'])).toBe(true);
  });

  it('判定只看布尔值和数字；出错、到时间都算没过', () => {
    expect(verdict('S1', { echo: true, steer: { handled: true } }).pass).toBe(true);
    expect(verdict('S1', { echo: true, steer: { handled: false } }).pass).toBe(false);
    expect(verdict('S3', { codes: { ended: -32600 } }).pass).toBe(true);
    expect(verdict('S4', { interrupted: true, resumed: true, recalled: false }).pass).toBe(false);
    expect(verdict('S6', { ended: 'completed', events: { toolStart: 0, toolEnd: 2 } }).pass).toBe(true);
    expect(verdict('S8', { testAutoAllowed: true, rmPending: true, rmRan: false }).pass).toBe(true);
    expect(verdict('S8', { testAutoAllowed: true, rmPending: true, rmRan: true }).pass).toBe(false);
    const revert = { done: true, restored: true, stagedKept: true, patchKept: true, patchRestores: true, resultHasPath: false };
    expect(verdict('S9', { revert }).pass).toBe(true);
    expect(verdict('S9', { revert: { ...revert, resultHasPath: true } }).pass).toBe(false);
    expect(verdict('S10', { status: { ran: true }, newSessions: 0 }).pass).toBe(true);
    expect(verdict('S10', { status: { ran: true }, newSessions: 1 }).pass).toBe(false);
    expect(verdict('S10', { status: { ran: true }, timedOut: true }).pass).toBe(false);
    expect(verdict('S10', { error: 'x' }).why).toContain('出错');
    // S11、S12：成员出卡片要汇率、回了以后同一个会话接着做完、报告写出来、汇率是 7.10
    const asked = { nodeCard: true, cardAsksMissingValue: true, secondRunEnded: true, sameThread: true, reportWritten: true, rateIs710: true };
    expect(verdict('S11', asked).pass).toBe(true);
    expect(verdict('S12', asked).pass).toBe(true);
    for (const miss of [{ nodeCard: false }, { cardAsksMissingValue: false }, { secondRunEnded: false }, { sameThread: false }, { reportWritten: false }, { rateIs710: null }, { timedOut: true }]) {
      expect(verdict('S11', { ...asked, ...miss }).pass, JSON.stringify(miss)).toBe(false);
    }
    // 协调助手没提计划先出卡片：这一段没考到成员，算没过
    expect(verdict('S12', { coordinatorAskedFirst: true, nodeCard: false }).pass).toBe(false);
  });

  it('退出码：起不来 3、护栏停下 2、有段没过或留下进程 1、全过 0', () => {
    expect(outcome({ startFailed: 'x', segments: [] }).code).toBe(3);
    expect(outcome({ stopped: 'x', segments: [] }).code).toBe(2);
    expect(outcome({ segments: [{ id: 'S1', pass: false }], processesLeft: 0 }).code).toBe(1);
    expect(outcome({ segments: [{ id: 'S1', pass: true }], processesLeft: 1 }).code).toBe(1);
    expect(outcome({ segments: [{ id: 'S1', pass: true }], processesLeft: 0 }).code).toBe(0);
    // 清会话报错、模拟跑有会话却没删文件：段都过了也不算过（监督线程 2026-12-18 复审 a546f48）
    const ok = { segments: [{ id: 'S1', pass: true }], processesLeft: 0, mode: 'fake' };
    expect(outcome({ ...ok, leftovers: { error: 'sessionIdsOf is not defined' } }).code).toBe(1);
    expect(outcome({ ...ok, leftovers: { claude: { sessions: 9, deletedFiles: 0 }, codex: { threads: 10, deletedFiles: 10 } } }).line).toContain('Claude 有会话但一个文件都没删');
    expect(outcome({ ...ok, leftovers: { claude: { sessions: 9, deletedFiles: 9 }, codex: { threads: 0, deletedFiles: 0 } } }).code).toBe(0);
    expect(leftoversProblem({ ...ok, mode: 'real', leftovers: { claude: { sessions: 9, deletedFiles: 0 } } })).toBeNull();
    expect(leftoversProblem({ ...ok, mode: 'real', leftovers: { error: 'x' } })).toBe('报错 x');
  });

  it('会话记录里最后一步只认类型：工具、文字、什么都没有；认不出的行跳过', () => {
    const claude = [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '先跑测试' }, { type: 'tool_use', name: 'Bash', input: { command: 'x' } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }),
      'not json',
    ];
    expect(sessionLastStep(claude, 'claude')).toBe('tool');
    expect(sessionLastStep([...claude, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '被拦下了，等你批' }] } })], 'claude')).toBe('text');
    const codex = [JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell' } }), JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant' } })];
    expect(sessionLastStep(codex, 'codex')).toBe('text');
    expect(sessionLastStep(codex.slice(0, 1), 'codex')).toBe('tool');
    expect(sessionLastStep([], 'codex')).toBe('none');
  });

  it('发给真实执行器的话不带假指令', () => {
    const texts = Object.values(PROMPTS).map((p) => (typeof p === 'function' ? (p as (x: string) => string)('K1') : p));
    for (const t of texts) expect(t).not.toContain('[mock:');
  });
});
