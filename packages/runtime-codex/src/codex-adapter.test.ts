import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RuntimeApprovalDecision, RuntimeEvent, RuntimeRun } from '@paldock/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodexAdapter, type CodexAdapterOptions } from './codex-adapter.js';
import { approvalResponse, commandResult, errorKindOfTurn, finalTurnEvent, itemActivityKind, mergeRateLimits, toApprovalRequest, toTurnCheck } from './event-mapping.js';
import { TESTED_CODEX_VERSION } from './discover.js';
import { MOCK_APP_SERVER_PATH } from './mock-path.js';

let home: string;
let cwd: string;
let run: RuntimeRun | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'paldock-mock-home-'));
  cwd = mkdtempSync(join(tmpdir(), 'paldock-mock-cwd-'));
});
afterEach(async () => {
  await run?.dispose();
  run = undefined;
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

const adapter = (extraEnv: Record<string, string> = {}, options: CodexAdapterOptions = {}) =>
  new CodexAdapter({
    configuredPath: MOCK_APP_SERVER_PATH,
    extraEnv: { MOCK_CODEX_HOME: home, ...extraEnv },
    cancelWaitMs: 2_000,
    interruptWaitMs: 2_000,
    requestTimeoutMs: 10_000,
    ...options,
  });

/** 启动一次 Run，收集事件直到出现终态事件；onEvent 可在途中响应（例如批准审批）。 */
async function runToEnd(
  prompt: string,
  options: { codex?: CodexAdapter; resumeThreadId?: string; model?: string; disabledFeatures?: string[]; approve?: RuntimeApprovalDecision; beforeExit?: (handle: Promise<RuntimeRun>) => Promise<void> } = {},
) {
  const events: RuntimeEvent[] = [];
  let done!: () => void;
  const finished = new Promise<void>((resolve) => (done = resolve));
  const terminal = new Set(['completed', 'failed', 'interrupted', 'disconnected']);
  const started = (options.codex ?? adapter()).start(
    { runId: 'run_1', cwd, prompt, ...(options.resumeThreadId ? { resumeThreadId: options.resumeThreadId } : {}), ...(options.model ? { model: options.model } : {}), ...(options.disabledFeatures ? { disabledFeatures: options.disabledFeatures } : {}), ...(options.beforeExit ? { beforeExit: () => options.beforeExit!(started) } : {}) },
    (event) => {
      events.push(event);
      // 事件可能先于 start() 的返回值送达（同一批 I/O 里先处理了审批请求，CI 实测），所以经 started 回复
      if (event.type === 'approval_request' && options.approve) {
        const decision = options.approve;
        void started.then((handle) => handle.respondApproval(event.request.nativeRequestId, decision));
      }
      if (terminal.has(event.type)) done();
    },
  );
  run = await started;
  return { events, finished, run };
}

const ofType = <T extends RuntimeEvent['type']>(events: RuntimeEvent[], type: T) =>
  events.filter((e): e is Extract<RuntimeEvent, { type: T }> => e.type === type);

describe('Codex 适配器（模拟 app-server）', () => {
  it('一行很大的输出（独立审查第 18 条）：2 MB 的照样收完；超过上限报失败、写明原因，进程也结束', async () => {
    const ok = await runToEnd('[mock:big-line bytes=2000000]');
    await ok.finished;
    expect(ok.events.at(-1)).toMatchObject({ type: 'completed' });
    const over = await runToEnd('[mock:big-line bytes=2000000]', { codex: adapter({}, { maxFrameBytes: 1024 * 1024 }) });
    await over.finished;
    expect(over.events.at(-1)).toMatchObject({ type: 'failed', message: '执行器一次输出的内容太大（一行超过 1 MB），PalDock 收不下，这一轮已停下' });
    await over.run.dispose();
    expect(() => process.kill(over.run.pid!, 0)).toThrow();
    // 只有一个终态，进程退出后不再补一条断线
    expect(over.events.filter((e) => ['completed', 'failed', 'interrupted', 'disconnected'].includes(e.type))).toHaveLength(1);
  });

  it('续用时返回的会话历史很大（独立审查第 18 条）：2 MB 照样续上；超过上限按启动失败拒绝、写明原因，不报终态', async () => {
    const first = await runToEnd('做一点改动');
    await first.finished;
    const resumeThreadId = ofType(first.events, 'thread')[0]!.threadId;
    const history = { MOCK_CODEX_HISTORY_BYTES: '2000000' };
    const ok = await runToEnd('接着做', { codex: adapter(history), resumeThreadId });
    await ok.finished;
    expect(ofType(ok.events, 'thread')[0]!.threadId).toBe(resumeThreadId);
    expect(ok.events.at(-1)).toMatchObject({ type: 'completed' });
    const events: RuntimeEvent[] = [];
    const over = adapter(history, { maxFrameBytes: 1024 * 1024 }).start({ runId: 'run_1', cwd, prompt: '接着做', resumeThreadId }, (e) => events.push(e));
    await expect(over).rejects.toThrow('一行超过 1 MB');
    expect(events).toEqual([]);
  });

  it('改名的改动（独立审查第 19 条）：审批请求里改名前后两头的路径都在，目标在工作目录外也看得到', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'x\n');
    const { events, finished } = await runToEnd('[mock:file-move]', { approve: 'deny' });
    await finished;
    const { request } = ofType(events, 'approval_request')[0]!;
    expect(request.paths).toEqual([join(cwd, 'a.txt'), expect.stringMatching(/moved-fc_/)]);
    expect(request.paths![1]!.startsWith(cwd)).toBe(false);
  });

  it('这一轮结束后、结束进程树之前调 beforeExit（AU-14）：调的时候执行器进程还在，返回后才结束', async () => {
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    let resolveExit!: () => void;
    const seen: boolean[] = [];
    // 终态可能先于 start() 返回送达（mock 很快，macOS CI 上出过），所以经 start 的 promise 拿 pid，不用 await 之后才赋值的变量
    const { finished, run } = await runToEnd('做一点改动', {
      beforeExit: async (handle) => {
        seen.push(alive((await handle).pid!));
        return new Promise<void>((resolve) => (resolveExit = resolve));
      },
    });
    await finished;
    await new Promise((r) => setTimeout(r, 300));
    expect(seen).toEqual([true]);
    expect(alive(run.pid!)).toBe(true);
    resolveExit();
    const deadline = Date.now() + 10_000;
    while (alive(run.pid!) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(alive(run.pid!)).toBe(false);
  });

  it('要关的功能：app-server 带 --disable，只对这个进程；不给时启动参数和原来一字不差（评估开关下协调助手那一轮用）', async () => {
    const log = join(home, 'argv.log');
    const plain = await runToEnd('做一点改动', { codex: adapter({ MOCK_ARGV_LOG: log }) });
    await plain.finished;
    const off = await runToEnd('做一点改动', { codex: adapter({ MOCK_ARGV_LOG: log }), disabledFeatures: ['multi_agent'] });
    await off.finished;
    expect(off.events.at(-1)?.type).toBe('completed');
    const launches = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]).filter((a) => a.includes('app-server'));
    expect(launches.map((a) => a.slice(a.indexOf('app-server')))).toEqual([
      ['app-server', '--listen', 'stdio://'],
      ['app-server', '--disable', 'multi_agent', '--listen', 'stdio://'],
    ]);
  });

  it('要关的功能它不认、起不来：去掉这一项重起一次，记一条说明，这一轮照常做完', async () => {
    const log = join(home, 'argv.log');
    const { events, finished } = await runToEnd('做一点改动', { codex: adapter({ MOCK_ARGV_LOG: log, MOCK_CODEX_UNKNOWN_FEATURE: 'multi_agent' }), disabledFeatures: ['multi_agent'] });
    await finished;
    expect(ofType(events, 'notice')).toEqual([{ type: 'notice', code: 'feature_not_disabled', detail: expect.stringContaining('multi_agent') }]);
    expect(events.at(-1)?.type).toBe('completed');
    expect(readFileSync(log, 'utf8').trim().split('\n').filter((l) => l.includes('app-server'))).toHaveLength(2);
  });

  it('发现：模拟执行器报告版本与能力', async () => {
    expect(await adapter().discover()).toMatchObject({ available: true, version: '0.166.0-mock', capabilities: { cancel: true } });
  });

  it('发现（翻页、加载设置时走的）：只跑 --version，不查登录、不起 app-server；版本太低时报不可用', async () => {
    const log = join(home, 'argv.log');
    const out = await adapter({ MOCK_ARGV_LOG: log }).discover();
    expect(out).toMatchObject({ available: true, minimumVersion: '0.166.0', executable: { path: MOCK_APP_SERVER_PATH, source: 'configured' } });
    expect(out).not.toHaveProperty('loggedIn');
    expect(out).not.toHaveProperty('testedVersion');
    const old = await adapter({ MOCK_ARGV_LOG: log, MOCK_CODEX_VERSION: '0.152.0' }).discover();
    expect(old).toMatchObject({ available: false, version: '0.152.0', minimumVersion: '0.166.0', reason: expect.stringContaining('版本过低') });
    expect(readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])).toEqual([['--version'], ['--version']]);
  });

  it('比实测过的新：照样能用，报出实测到哪一版', async () => {
    expect(await adapter({ MOCK_CODEX_VERSION: '0.999.0' }).discover()).toMatchObject({ available: true, version: '0.999.0', testedVersion: TESTED_CODEX_VERSION });
  });

  it('查登录（只在「测试连接」时跑）：退出 0 = 已登录，退出 1 且说没登录 = 未登录，其余 = 没查出来；只跑 login status', async () => {
    const log = join(home, 'argv.log');
    expect(await adapter({ MOCK_ARGV_LOG: log }).checkLogin()).toBe(false);
    writeFileSync(join(home, 'auth.json'), '{}');
    try {
      expect(await adapter({ MOCK_ARGV_LOG: log }).checkLogin()).toBe(true);
      expect(await adapter({ MOCK_ARGV_LOG: log, MOCK_CODEX_LOGIN: 'unknown' }).checkLogin()).toBeUndefined();
    } finally {
      rmSync(join(home, 'auth.json'));
    }
    expect(readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])).toEqual([['login', 'status'], ['login', 'status'], ['login', 'status']]);
  });

  it('正常流程：thread、模型回报、turn、流式输出、完成并带最后一条回复', async () => {
    const { events, finished } = await runToEnd('做一点改动');
    await finished;
    expect(events[0]).toMatchObject({ type: 'thread' });
    // thread/start 响应里的 model（AU-03 模型回报）
    expect(events[1]).toEqual({ type: 'model', model: 'gpt-mock' });
    expect(events[2]).toMatchObject({ type: 'turn' });
    expect(ofType(events, 'output_delta').map((e) => e.text).join('')).toBe('正在处理。完成。');
    expect(events.at(-1)).toEqual({
      type: 'completed',
      finalMessage: '模拟执行完成：已写入 mock-change.txt。',
      usage: { inputTokens: 80, cacheReadTokens: 20, cacheWriteTokens: 0, outputTokens: 10 },
    });
    expect(existsSync(join(cwd, 'mock-change.txt'))).toBe(true);
  });

  it('模型（P4-11）：thread/start 与 thread/resume 带 model；可选列表来自 model/list，隐藏的不列', async () => {
    const first = await runToEnd('[mock:model]', { model: 'gpt-mock' });
    await first.finished;
    expect(ofType(first.events, 'completed')[0]!.finalMessage).toBe('model=gpt-mock');
    const threadId = ofType(first.events, 'thread')[0]!.threadId;
    await run?.dispose();
    const resumed = await runToEnd('[mock:model]', { model: 'gpt-mock-mini', resumeThreadId: threadId });
    await resumed.finished;
    expect(ofType(resumed.events, 'completed')[0]!.finalMessage).toBe('model=gpt-mock-mini');
    expect(await adapter().listModels()).toEqual([{ id: 'gpt-mock', label: 'GPT Mock', isDefault: true }]);
  });

  it('用量只算这一次 Run：续做的 thread 累计里扣掉以前的 turn，重复上报不重复计', async () => {
    const first = await runToEnd('第一轮');
    await first.finished;
    const threadId = ofType(first.events, 'thread')[0]!.threadId;
    const second = await runToEnd('第二轮', { resumeThreadId: threadId });
    await second.finished;
    expect(second.events.at(-1)).toMatchObject({ type: 'completed', usage: { inputTokens: 80, cacheReadTokens: 20, outputTokens: 10 } });
  });

  it('文件改动审批：路径来自 item/started；拒绝后不写入', async () => {
    const { events, finished } = await runToEnd('[mock:file-approval]', {
      approve: 'deny',
    });
    await finished;
    const [request] = ofType(events, 'approval_request');
    expect(request?.request).toMatchObject({ kind: 'file_change', summary: '修改 1 个文件' });
    expect(request?.request.paths?.[0]).toMatch(/approved\.txt$/);
    expect(existsSync(join(cwd, 'approved.txt'))).toBe(false);
    expect(events.at(-1)?.type).toBe('completed');
  });

  it('命令审批：批准后执行', async () => {
    const { finished } = await runToEnd('[mock:command]', {
      approve: 'allow_once',
    });
    await finished;
    expect(existsSync(join(cwd, 'installed.txt'))).toBe(true);
  });

  it('批准过的命令执行完：按条目 ID 对回审批，退出码 0 回报成功、非 0 回报失败；被拒绝的不回报（AU-06）', async () => {
    const ok = await runToEnd('[mock:command]', { approve: 'allow_once' });
    await ok.finished;
    const id = ofType(ok.events, 'approval_request')[0]!.request.nativeRequestId;
    expect(ofType(ok.events, 'approval_result')).toEqual([{ type: 'approval_result', nativeRequestId: id, ok: true, detail: '命令执行完，退出码 0' }]);
    const failed = await runToEnd('[mock:command] [mock:command-fail]', { approve: 'allow_once' });
    await failed.finished;
    expect(ofType(failed.events, 'approval_result')[0]).toMatchObject({ ok: false, detail: '命令退出码 1' });
    const denied = await runToEnd('[mock:command]', { approve: 'deny' });
    await denied.finished;
    expect(ofType(denied.events, 'approval_result')).toEqual([]);
    // 没跑完（超时、启动失败）没有退出码，但状态是 failed：照样记失败；什么都没说的不回报
    expect(commandResult('failed', null)).toEqual({ ok: false, detail: '命令没有跑完（执行器没给退出码）' });
    expect(commandResult('completed', null)).toBeNull();
  });

  it('4.7 第 2 条：推理、命令开始 / 有输出 / 结束、改文件都报进展事件，不带内容；用量刷新不报', async () => {
    const steered = await runToEnd('[mock:steer-command]');
    await steered.finished;
    const progress = steered.events.filter((e) => e.type === 'reasoning' || e.type === 'tool_activity');
    expect(progress).toEqual([
      { type: 'reasoning' },
      { type: 'tool_activity', phase: 'start', kind: 'command' },
      { type: 'tool_activity', phase: 'output', kind: 'command' },
      { type: 'tool_activity', phase: 'end', kind: 'command' },
    ]);
    const edited = await runToEnd('[mock:file-approval]', { approve: 'allow_once' });
    await edited.finished;
    expect(ofType(edited.events, 'tool_activity').map((e) => `${e.phase}:${e.kind}`)).toContain('start:edit');
    expect([itemActivityKind({ type: 'mcpToolCall', server: 'paldock' }), itemActivityKind({ type: 'mcpToolCall', server: 'other' }), itemActivityKind({ type: 'webSearch' }), itemActivityKind({ type: 'agentMessage' }), itemActivityKind({ type: 'reasoning' })]).toEqual(['paldock', 'other', 'other', null, null]);
  });

  it('P6-14：请求没成、Codex 自己会再试的报「在重试」和原因；别的 thread 的、不会再试的不报', async () => {
    const run = await runToEnd('[mock:retry]');
    await run.finished;
    expect(ofType(run.events, 'retrying')).toEqual([
      { type: 'retrying', kind: 'network', delayMs: 0 },
      { type: 'retrying', kind: 'timeout', delayMs: 0 },
    ]);
    expect(run.events.at(-1)!.type).toBe('completed');
  });

  it('权限扩展：你允许一次才授予它请求的权限（只限本 turn），拒绝时授予空权限', async () => {
    const allowed = await runToEnd('[mock:permissions]', { approve: 'allow_once' });
    await allowed.finished;
    expect(ofType(allowed.events, 'approval_request')[0]?.request).toMatchObject({ kind: 'permissions', summary: '请求扩展权限：联网' });
    expect(ofType(allowed.events, 'output_delta').map((e) => e.text).join('')).toContain('已获得联网权限');
    const denied = await runToEnd('[mock:permissions]', { approve: 'deny' });
    await denied.finished;
    expect(ofType(denied.events, 'output_delta').map((e) => e.text).join('')).toContain('没有获得额外权限');
  });

  it('未识别的服务端请求立即回错误并上报，turn 不挂起', async () => {
    const { events, finished } = await runToEnd('[mock:unknown-request]');
    await finished;
    expect(ofType(events, 'notice')).toEqual([{ type: 'notice', code: 'unknown_request', detail: 'item/tool/requestUserInput' }]);
    expect(events.at(-1)?.type).toBe('completed');
  });

  it('执行器收回请求时上报 approval_withdrawn', async () => {
    const { events, finished } = await runToEnd('[mock:withdraw]');
    await finished;
    const [request] = ofType(events, 'approval_request');
    expect(ofType(events, 'approval_withdrawn')).toEqual([{ type: 'approval_withdrawn', nativeRequestId: request!.request.nativeRequestId }]);
  });

  it('执行中取消：等 turn/started 后中断，以 interrupted 结束', async () => {
    const { events, finished, run: handle } = await runToEnd('[mock:slow]');
    while (!events.some((e) => e.type === 'output_delta')) await new Promise((r) => setTimeout(r, 10));
    await handle.cancel();
    await finished;
    expect(events.at(-1)).toEqual({ type: 'interrupted' });
  });

  it('开始前取消：先等 turn/started 再中断，不会报 no active turn', async () => {
    const { events, finished, run: handle } = await runToEnd('[mock:slow]', { codex: adapter({ MOCK_CODEX_START_DELAY_MS: '300' }) });
    await handle.cancel();
    await finished;
    expect(events.at(-1)).toEqual({ type: 'interrupted' });
    expect(ofType(events, 'output_delta').length).toBeLessThan(5);
  });

  it('turn 失败映射为 failed', async () => {
    const { events, finished } = await runToEnd('[mock:fail]');
    await finished;
    expect(events.at(-1)).toMatchObject({ type: 'failed', message: '模拟失败', usage: { inputTokens: 80 } });
  });

  it('进程崩溃上报 disconnected；核对只认这次的 turn', async () => {
    const first = await runToEnd('第一轮');
    await first.finished;
    const threadId = ofType(first.events, 'thread')[0]!.threadId;
    const firstTurn = ofType(first.events, 'turn')[0]!.turnId;

    const crashed = await runToEnd('[mock:crash]', { resumeThreadId: threadId });
    await crashed.finished;
    expect(crashed.events.at(-1)).toMatchObject({ type: 'disconnected' });
    const crashedTurn = ofType(crashed.events, 'turn')[0]!.turnId;

    const codex = adapter();
    expect(await codex.checkTurn(threadId, crashedTurn)).toEqual({ status: 'in_progress' });
    expect(await codex.checkTurn(threadId, firstTurn)).toMatchObject({ status: 'completed' });
    expect(await codex.checkTurn(threadId, 'turn_unknown')).toEqual({ status: 'not_found' });
    expect(await codex.checkTurn('thr_unknown', firstTurn)).toEqual({ status: 'not_found' });
  });

  it('完成落盘后崩溃：核对得到 completed 与最终回复', async () => {
    const { events, finished } = await runToEnd('[mock:crash-after-complete]');
    await finished;
    expect(events.at(-1)).toMatchObject({ type: 'disconnected' });
    const threadId = ofType(events, 'thread')[0]!.threadId;
    const turnId = ofType(events, 'turn')[0]!.turnId;
    expect(await adapter().checkTurn(threadId, turnId)).toEqual({
      status: 'completed',
      finalMessage: '模拟执行完成：已写入 mock-change.txt。',
    });
  });

  it('续做失败时启动直接报错，不静默新建 thread', async () => {
    await expect(runToEnd('继续', { resumeThreadId: 'thr_missing' })).rejects.toThrow(/thread not found/);
  });
});

describe('Codex 中途插话（AU-09 第 2 条）', () => {
  /** 出第一段字以后插一句话；返回插话的结果和这次 Run 的事件。 */
  async function steerDuring(prompt: string, codex = adapter()) {
    const { events, finished, run } = await runToEnd(prompt, { codex });
    while (!events.some((e) => e.type === 'output_delta')) await new Promise((r) => setTimeout(r, 10));
    const ack = await run.steer!('steer_1', '只改 Telegram ZEBRA-17');
    await finished;
    return { ack, events, run, statuses: ofType(events, 'steer_status').map((e) => `${e.id}:${e.status}`) };
  }

  it('这一轮进行中：turn/steer 交给同一轮，记处理了；这一轮结束后再插话说已结束', async () => {
    const { ack, events, run, statuses } = await steerDuring('[mock:steer-text]');
    expect(ack).toBe('handed');
    expect(statuses).toEqual(['steer_1:handled']);
    expect(events.at(-1)).toMatchObject({ type: 'completed', finalMessage: expect.stringContaining('ZEBRA-17') });
    expect(await run.steer!('steer_2', '再说一句')).toBe('ended');
  });

  const steerLines = (log: string) => readFileSync(log, 'utf8').trim().split('\n');

  it('报 -32600、这一轮还在跑：用当前回合号重发一次，收下了就记处理了', async () => {
    const log = join(home, 'steer.log');
    const { ack, statuses, events } = await steerDuring('[mock:steer-text]', adapter({ MOCK_CODEX_STEER_ERROR_ONCE: '-32600', MOCK_CODEX_STEER_LOG: log }));
    expect(ack).toBe('handed');
    expect(statuses).toEqual(['steer_1:handled']);
    expect(events.at(-1)).toMatchObject({ type: 'completed', finalMessage: expect.stringContaining('ZEBRA-17') });
    const lines = steerLines(log);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(lines[0]);
  });

  it('报 -32600：这一轮确实结束了说已结束（宿主另开一轮）；还在跑时只重发一次，再报就等结束，等不到算送达未知', async () => {
    const ended = await steerDuring('[mock:steer-text]', adapter({ MOCK_CODEX_STEER_ERROR: '-32600' }));
    expect(ended.ack).toBe('ended');
    expect(ended.statuses).toEqual([]);
    const log = join(home, 'steer-busy.log');
    const busy = new CodexAdapter({ configuredPath: MOCK_APP_SERVER_PATH, extraEnv: { MOCK_CODEX_HOME: home, MOCK_CODEX_STEER_ERROR: '-32600', MOCK_CODEX_STEER_LOG: log }, cancelWaitMs: 2_000, interruptWaitMs: 300, requestTimeoutMs: 10_000 });
    const { events, run } = await runToEnd('[mock:slow]', { codex: busy });
    while (!events.some((e) => e.type === 'output_delta')) await new Promise((r) => setTimeout(r, 10));
    expect(await run.steer!('steer_1', '换个做法')).toBe('unknown');
    expect(steerLines(log)).toHaveLength(2);
    await run.dispose();
  });

  it('回合号拿到了、这一轮还没开始（turn/started 没到）：直接发，执行器收下（设备上核对过）', async () => {
    const slow = new CodexAdapter({ configuredPath: MOCK_APP_SERVER_PATH, extraEnv: { MOCK_CODEX_HOME: home, MOCK_CODEX_START_DELAY_MS: '1500' }, cancelWaitMs: 200, interruptWaitMs: 2_000, requestTimeoutMs: 10_000 });
    const { events, run, finished } = await runToEnd('[mock:steer-text]', { codex: slow });
    while (!events.some((e) => e.type === 'turn')) await new Promise((r) => setTimeout(r, 10));
    expect(events.some((e) => e.type === 'output_delta')).toBe(false);
    expect(await run.steer!('steer_1', '只改 Telegram ZEBRA-17')).toBe('handed');
    expect(ofType(events, 'steer_status').map((e) => e.status)).toEqual(['handled']);
    await finished;
    expect(events.at(-1)).toMatchObject({ type: 'completed', finalMessage: expect.stringContaining('ZEBRA-17') });
  });

  it('别的错误码是执行器明确拒绝', async () => {
    const { ack, statuses } = await steerDuring('[mock:steer-text]', adapter({ MOCK_CODEX_STEER_ERROR: '-32602' }));
    expect(ack).toBe('rejected');
    expect(statuses).toEqual([]);
  });
});

describe('协议映射', () => {
  it('失败的 turn 按 codexErrorInfo 给出报错类别：字符串和单键对象都认，认不出的不给', () => {
    expect(errorKindOfTurn('usageLimitExceeded')).toBe('quota');
    expect(errorKindOfTurn('unauthorized')).toBe('auth');
    expect(errorKindOfTurn({ httpConnectionFailed: { httpStatusCode: 502 } })).toBe('network');
    expect(errorKindOfTurn('contextWindowExceeded')).toBeUndefined();
    expect(errorKindOfTurn(null)).toBeUndefined();
    const turn = { id: 't', status: 'failed', error: { message: 'You have hit your usage limit', codexErrorInfo: 'usageLimitExceeded' } } as const;
    expect(toTurnCheck(turn)).toEqual({ status: 'failed', message: 'You have hit your usage limit', kind: 'quota' });
    expect(finalTurnEvent(turn, null)).toEqual({ type: 'failed', message: 'You have hit your usage limit', kind: 'quota' });
    // 额度窗口（A2）：用满的那个什么时候重新算；都满取晚的，更新没带的窗口留着上一次的
    const limits = mergeRateLimits(mergeRateLimits({}, { primary: { usedPercent: 100, resetsAt: 1_760_000_000 }, secondary: { usedPercent: 40, resetsAt: 1_760_500_000 } }), { secondary: { usedPercent: 41, resetsAt: 1_760_500_000 } });
    expect(finalTurnEvent(turn, null, undefined, limits)).toMatchObject({ kind: 'quota', resetsAt: '2025-10-09T08:53:20.000Z' });
    expect(finalTurnEvent(turn, null, undefined, mergeRateLimits(limits, { secondary: { usedPercent: 100, resetsAt: 1_760_500_000 } }))).toMatchObject({ resetsAt: '2025-10-15T03:46:40.000Z' });
    expect(finalTurnEvent({ ...turn, error: { ...turn.error, message: 'Your workspace is out of credits.' } }, null, undefined, limits)).not.toHaveProperty('resetsAt');
    expect(finalTurnEvent({ ...turn, error: { message: 'boom', codexErrorInfo: 'badRequest' } }, null, undefined, limits)).not.toHaveProperty('resetsAt');
    expect(toTurnCheck({ id: 't', status: 'failed', error: null })).toEqual({ status: 'failed', message: 'Codex 没有给出原因' });
  });

  it('中断的 turn 也带上已经回报的用量（被叫停的 Run 不再记成 0）', () => {
    const usage = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 50, cacheWriteTokens: 0 };
    expect(finalTurnEvent({ id: 't', status: 'interrupted' }, null, usage)).toEqual({ type: 'interrupted', usage });
    expect(finalTurnEvent({ id: 't', status: 'interrupted' }, null)).toEqual({ type: 'interrupted' });
  });

  it('fileChange 带 grantRoot 时一并列入路径', () => {
    const request = toApprovalRequest('item/fileChange/requestApproval', { itemId: 'x', grantRoot: 'C:/' }, '7', new Map());
    expect(request).toMatchObject({ kind: 'file_change', paths: ['C:/'], summary: '修改 1 个文件' });
  });

  it('命令审批：除了这条命令还要别的（联网、额外权限、给正在跑的程序输入、没给命令）时标出来', () => {
    const of = (p: object) => toApprovalRequest('item/commandExecution/requestApproval', { itemId: 'x', cwd: 'C:/p', ...p }, '7', new Map());
    const command = `/bin/bash -lc 'git status'`;
    for (const plain of [{ command }, { command, kind: 'command', networkApprovalContext: null, additionalPermissions: null }]) expect(of(plain)).not.toHaveProperty('beyondCommand');
    for (const more of [{ command, kind: 'writeStdin' }, { command, additionalPermissions: { network: { enabled: true } } }, { command: null, networkApprovalContext: { host: 'example.com' } }, {}]) expect(of(more)).toMatchObject({ kind: 'command', beyondCommand: true });
  });

  it('审批决定映射到协议值', () => {
    expect(approvalResponse('command', 'allow_once')).toEqual({ decision: 'accept' });
    expect(approvalResponse('file_change', 'deny')).toEqual({ decision: 'decline' });
    expect(approvalResponse('command', 'cancel')).toEqual({ decision: 'cancel' });
    expect(approvalResponse('permissions', 'allow_once')).toEqual({ permissions: {}, scope: 'turn' });
  });

  it('非审批请求返回 undefined', () => {
    expect(toApprovalRequest('account/chatgptAuthTokens/refresh', {}, '1', new Map())).toBeUndefined();
  });
});
