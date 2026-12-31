import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunStartRequest, RuntimeApprovalDecision, RuntimeEvent, RuntimeRun, RuntimeUsage } from '@paldock/contracts';
import { MAPPING_COMMANDS, mappingPrompt } from '@paldock/platform';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeAdapter, type ClaudeAdapterOptions } from './claude-adapter.js';
import { TESTED_CLAUDE_VERSION } from './discover.js';
import { hostToolsOnly, isReasoning, noteQuota, permissionResponse, resultEvent, retryEvent, toApprovalRequest, toolActivityKind, toolResults, toolStarts, turnCheckFromTranscript } from './event-mapping.js';
import { MOCK_CLAUDE_PATH } from './mock-path.js';

let home: string;
let cwd: string;
let run: RuntimeRun | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'paldock-mock-claude-home-'));
  cwd = mkdtempSync(join(tmpdir(), 'paldock-mock-claude-cwd-'));
});
afterEach(async () => {
  await run?.dispose();
  run = undefined;
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

const adapter = (extraEnv: Record<string, string> = {}, options: ClaudeAdapterOptions = {}) =>
  new ClaudeAdapter({ configuredPath: MOCK_CLAUDE_PATH, configDir: home, extraEnv, interruptWaitMs: 2_000, requestTimeoutMs: 10_000, ...options });

/** 启动一次 Run，收集事件直到出现终态事件；approve 给出时自动回复每个审批。 */
async function runToEnd(prompt: string, options: { claude?: ClaudeAdapter; resumeThreadId?: string; sessionUsage?: RuntimeUsage[]; model?: string; mcpServer?: RunStartRequest['mcpServer']; disallowedTools?: string[]; approve?: RuntimeApprovalDecision; beforeExit?: (handle: Promise<RuntimeRun>) => Promise<void> } = {}) {
  const events: RuntimeEvent[] = [];
  let done!: () => void;
  const finished = new Promise<void>((resolve) => (done = resolve));
  const terminal = new Set(['completed', 'failed', 'interrupted', 'disconnected']);
  const started = (options.claude ?? adapter()).start(
    { runId: 'run_1', cwd, prompt, ...(options.resumeThreadId ? { resumeThreadId: options.resumeThreadId } : {}), ...(options.sessionUsage ? { sessionUsage: options.sessionUsage } : {}), ...(options.model ? { model: options.model } : {}), ...(options.mcpServer ? { mcpServer: options.mcpServer } : {}), ...(options.disallowedTools ? { disallowedTools: options.disallowedTools } : {}), ...(options.beforeExit ? { beforeExit: () => options.beforeExit!(started) } : {}) },
    (event) => {
      events.push(event);
      // 事件可能先于 start() 的返回值送达，所以经 started 回复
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
const ids = (events: RuntimeEvent[]) => ({
  threadId: ofType(events, 'thread')[0]!.threadId,
  turnId: ofType(events, 'turn')[0]!.turnId,
});

describe('Claude 适配器（模拟 CLI）', () => {
  it('一行很大的输出（独立审查第 18 条）：2 MB 的照样收完；超过上限报失败、写明原因，进程也结束', async () => {
    const ok = await runToEnd('[mock:big-line bytes=2000000]');
    await ok.finished;
    expect(ok.events.at(-1)).toMatchObject({ type: 'completed' });
    const over = await runToEnd('[mock:big-line bytes=2000000]', { claude: adapter({}, { maxFrameBytes: 1024 * 1024 }) });
    await over.finished;
    expect(over.events.at(-1)).toMatchObject({ type: 'failed', message: '执行器一次输出的内容太大（一行超过 1 MB），PalDock 收不下，这一轮已停下' });
    await over.run.dispose();
    expect(() => process.kill(over.run.pid!, 0)).toThrow();
    // 只有一个终态，进程退出后不再补一条断线
    expect(over.events.filter((e) => ['completed', 'failed', 'interrupted', 'disconnected'].includes(e.type))).toHaveLength(1);
  });

  it('换成空的、写空文件也是写入证据（独立审查第 23 条）：删掉一段的 Edit / MultiEdit、内容为空的 Write', () => {
    const writes = (tool: string, input: Record<string, unknown>) => toApprovalRequest(tool, { file_path: join(cwd, 'a.ts'), ...input }, 'id', cwd).writes?.map((w) => [w.kind, w.detail]);
    const removed = [['replace', JSON.stringify({ old: 'x', new: '' })]];
    expect(writes('Edit', { old_string: 'x', new_string: '' })).toEqual(removed);
    expect(writes('MultiEdit', { edits: [{ old_string: 'x', new_string: '' }] })).toEqual(removed);
    expect(writes('Write', { content: '' })).toEqual([['content', '']]);
    // 没有这一项的认不出内容，照旧不记
    expect(writes('Edit', { old_string: 'x' }) ?? []).toEqual([]);
    expect(writes('Write', {}) ?? []).toEqual([]);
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

  it('发现：报告版本与能力；未登录时不可用', async () => {
    expect(await adapter().discover()).toMatchObject({ available: true, version: '2.1.325-mock', capabilities: { resume: true, cancel: true } });
    expect(await adapter({ MOCK_CLAUDE_LOGGED_OUT: '1' }).discover()).toMatchObject({ available: false, reason: expect.stringContaining('未登录') });
    expect(await new ClaudeAdapter({ configuredPath: join(cwd, 'missing.exe') }).discover()).toMatchObject({ available: false });
  });

  it('发现（AU-07「测试连接」走的就是它）：只跑 --version 和 auth status，没发提示词；程序、登录、最低版本分开报', async () => {
    const log = join(cwd, 'argv.log');
    const ok = await adapter({ MOCK_ARGV_LOG: log }).discover();
    expect(ok).toMatchObject({ available: true, loggedIn: true, minimumVersion: '2.1.325', executable: { path: MOCK_CLAUDE_PATH, source: 'configured' } });
    expect(ok).not.toHaveProperty('testedVersion');
    const out = await adapter({ MOCK_ARGV_LOG: log, MOCK_CLAUDE_LOGGED_OUT: '1' }).discover();
    expect(out).toMatchObject({ available: false, loggedIn: false, version: '2.1.325-mock', executable: { path: MOCK_CLAUDE_PATH } });
    const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
    expect(calls).toEqual([['--version'], ['auth', 'status'], ['--version'], ['auth', 'status']]);
  });

  it('比实测过的新：照样能用，报出实测到哪一版', async () => {
    expect(await adapter({ MOCK_CLAUDE_VERSION: '9.9.9' }).discover()).toMatchObject({ available: true, version: '9.9.9', testedVersion: TESTED_CLAUDE_VERSION });
  });

  it('正常流程：thread、turn、只转发主会话的流式输出、完成并带用量', async () => {
    const { events, finished } = await runToEnd('做一点改动');
    await finished;
    expect(events[0]).toMatchObject({ type: 'thread' });
    expect(events[1]).toMatchObject({ type: 'turn' });
    expect(ofType(events, 'output_delta').map((e) => e.text).join('')).toBe('正在处理。完成。');
    // system/init 里的 model（AU-03 模型回报）
    expect(ofType(events, 'model')).toEqual([{ type: 'model', model: 'claude-mock' }]);
    expect(events.at(-1)).toEqual({
      type: 'completed',
      finalMessage: '模拟执行完成：已写入 mock-change.txt。',
      // 按模型合计（主会话 + 子代理）
      usage: { inputTokens: 12, outputTokens: 34, cacheReadTokens: 5, cacheWriteTokens: 6, costUsd: 0.011 },
    });
    expect(existsSync(join(cwd, 'mock-change.txt'))).toBe(true);
  });

  it('模型（P4-11）：按 --model 传给 CLI，续用会话时也能换；不选时不传；可选列表是 CLI 的别名', async () => {
    const first = await runToEnd('[mock:model]', { model: 'opus' });
    await first.finished;
    expect(ofType(first.events, 'completed')[0]!.finalMessage).toBe('model=opus');
    const threadId = ids(first.events).threadId;
    await run?.dispose();
    const resumed = await runToEnd('[mock:model]', { model: 'haiku', resumeThreadId: threadId });
    await resumed.finished;
    expect(ofType(resumed.events, 'completed')[0]!.finalMessage).toBe('已恢复：model=haiku');
    await run?.dispose();
    const plain = await runToEnd('[mock:model]');
    await plain.finished;
    expect(ofType(plain.events, 'completed')[0]!.finalMessage).toBe('model=default');
    expect((await adapter().listModels()).map((m) => m.id)).toEqual(['opus', 'sonnet', 'haiku']);
  });

  it('启动参数固定，Shell 命令都先来问宿主；给了 disallowedTools 才在最后加 --disallowedTools（评估开关开着时协调助手那一轮不给 PowerShell）', async () => {
    const base = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--replay-user-messages', '--permission-prompt-tool', 'stdio', '--permission-mode', 'default', '--strict-mcp-config', '--setting-sources', '', '--settings', expect.any(String) as string];
    const plain = await runToEnd('[mock:args]');
    await plain.finished;
    expect(JSON.parse(ofType(plain.events, 'completed')[0]!.finalMessage!)).toEqual(base);
    // 所有 Shell 命令、搜索内容、读凭据文件都先来问宿主：少了哪一条，宿主的规则就管不到它（2.1.358 离线实测）
    const args = JSON.parse(ofType(plain.events, 'completed')[0]!.finalMessage!) as string[];
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!) as { permissions: { ask: string[] } };
    expect(settings.permissions.ask).toEqual(expect.arrayContaining(['Bash', 'PowerShell', 'Grep', 'Read(.env)', 'Read(.env.*)', 'Read(*.pem)', 'Read(id_rsa*)']));
    await run?.dispose();
    const coordinator = await runToEnd('[mock:args]', { disallowedTools: ['PowerShell'] });
    await coordinator.finished;
    expect(JSON.parse(ofType(coordinator.events, 'completed')[0]!.finalMessage!)).toEqual([...base, '--disallowedTools', 'PowerShell']);
  });

  it('ToolSearch 报成工具发现，只认这一个名字；只接着 PalDock 时报 hostToolsOnly，多接一个别人的 MCP 就不报', async () => {
    expect(['ToolSearch', 'mcp__paldock__todo_update', 'mcp__other__ToolSearch', 'mcp__paldock_ext__ToolSearch', 'toolsearch', 'WebFetch', 'Skill'].map(toolActivityKind)).toEqual(['tool_discovery', 'paldock', 'other', 'other', 'other', 'other', 'other']);
    const mcpServer = { name: 'paldock', command: 'node', args: ['bridge.js'], env: {} };
    const discovery = async (prompt: string, server?: typeof mcpServer) => {
      const { events, finished } = await runToEnd(prompt, server ? { mcpServer: server } : {});
      await finished;
      return ofType(events, 'tool_activity').map((e) => (e.kind === 'tool_discovery' ? `${e.phase}:${e.hostToolsOnly}` : e.kind));
    };
    expect(await discovery('[mock:search]', mcpServer)).toEqual(['start:true', 'end:true']);
    expect(await discovery('[mock:search] [mock:extra-mcp]', mcpServer)).toEqual(['start:false', 'end:false']);
  });

  it('开场消息里只有 PalDock 的才算；缺一样、名字像、工具里混着别人的都不算', () => {
    const init = (servers: unknown, tools: unknown) => hostToolsOnly({ type: 'system', subtype: 'init', mcp_servers: servers, tools });
    const paldock = { name: 'paldock', status: 'connected' };
    expect(init([paldock], ['Bash', 'ToolSearch', 'mcp__paldock__todo_list'])).toBe(true);
    // 还没连上的、连不上的别人的也算接着
    for (const other of [{ name: 'extra', status: 'pending' }, { name: 'claude.ai Gmail', status: 'failed' }, { name: 'PalDock' }, null, 'paldock']) expect(init([paldock, other], ['ToolSearch']), JSON.stringify(other)).toBe(false);
    expect(init([paldock], ['ToolSearch', 'mcp__extra__t1'])).toBe(false);
    expect(init([paldock], ['ToolSearch', 'mcp__paldock_ext__t1'])).toBe(false);
    expect([init(undefined, ['ToolSearch']), init([paldock], undefined), init([paldock], [1])]).toEqual([false, false, false]);
  });

  it('启动参数只给 PalDock 这一个 MCP 服务，不读用户设置', async () => {
    const { events, finished } = await runToEnd('[mock:args]', { mcpServer: { name: 'paldock', command: 'node', args: ['bridge.js'], env: {} } });
    await finished;
    const args = JSON.parse(ofType(events, 'completed')[0]!.finalMessage!) as string[];
    expect(args.filter((a) => a === '--strict-mcp-config')).toHaveLength(1);
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
    expect(args.filter((a) => a === '--mcp-config')).toHaveLength(1);
    expect(Object.keys((JSON.parse(args[args.indexOf('--mcp-config') + 1]!) as { mcpServers: object }).mcpServers)).toEqual(['paldock']);
    expect(args.filter((a) => /^--(?:plugin-dir|add-dir)/.test(a))).toEqual([]);
    // --settings 只有一份，只会让它多来问，不放行、不带钩子
    expect(args.filter((a) => /^--settings/.test(a))).toEqual(['--settings']);
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!) as { permissions: object };
    expect(Object.keys(settings)).toEqual(['permissions']);
    expect(Object.keys(settings.permissions)).toEqual(['ask']);
  });

  it('turn ID 是宿主发出的用户消息 uuid，写进了会话记录', async () => {
    const { events, finished } = await runToEnd('做一点改动');
    await finished;
    const { threadId, turnId } = ids(events);
    const file = join(home, 'projects', 'mock', `${threadId}.jsonl`);
    expect(readFileSync(file, 'utf8')).toContain(turnId);
  });

  it('写文件审批：路径来自参数；拒绝后不写入，批准后写入', async () => {
    const denied = await runToEnd('[mock:file-approval]', { approve: 'deny' });
    await denied.finished;
    const [request] = ofType(denied.events, 'approval_request');
    // 模拟的 Claude 按它自己的 process.cwd() 解析路径，是真实路径（macOS 上 /var 是 /private/var 的链接）
    expect(request!.request).toMatchObject({ kind: 'file_change', paths: [join(realpathSync(cwd), 'approved.txt')] });
    expect(existsSync(join(cwd, 'approved.txt'))).toBe(false);
    await run?.dispose();

    const allowed = await runToEnd('[mock:file-approval]', { approve: 'allow_once' });
    await allowed.finished;
    expect(existsSync(join(cwd, 'approved.txt'))).toBe(true);
    expect(allowed.events.at(-1)).toMatchObject({ type: 'completed', finalMessage: '已写入 approved.txt。' });
  });

  it('工具结果末尾写着 Shell 退回了哪个目录的，带出来；夹在中间的不算', () => {
    const of = (content: string, is_error?: boolean) => toolResults({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content, ...(is_error ? { is_error } : {}) }] } } as never)[0];
    expect(of('a.txt\nShell cwd was reset to /p/x')).toMatchObject({ ok: true, reset: '/p/x' });
    expect(of('Exit code 1\nShell cwd was reset to /p/x', true)).toMatchObject({ ok: false, reset: '/p/x' });
    expect(of('Shell cwd was reset to /p/x\nb')).not.toHaveProperty('reset');
  });

  it('Shell 审批映射为命令；其他工具映射为扩展权限', async () => {
    const command = await runToEnd('[mock:command]', { approve: 'allow_once' });
    await command.finished;
    expect(ofType(command.events, 'approval_request')[0]!.request).toMatchObject({ kind: 'command', command: 'pnpm install', reason: '安装依赖' });
    expect(existsSync(join(cwd, 'installed.txt'))).toBe(true);
    // 批准过的工具执行完：按 tool_use_id 对回审批（AU-06）
    const id = ofType(command.events, 'approval_request')[0]!.request.nativeRequestId;
    expect(ofType(command.events, 'approval_result')).toEqual([{ type: 'approval_result', nativeRequestId: id, ok: true, detail: '执行完了，没有报错' }]);
    // 4.7 第 2 条：推理、工具调用开始和结束都报进展事件（不带内容），顺序在审批前后
    const progress = command.events.filter((e) => e.type === 'reasoning' || e.type === 'tool_activity' || e.type === 'approval_request').map((e) => (e.type === 'tool_activity' ? `${e.phase}:${e.kind}` : e.type));
    expect(progress).toEqual(['reasoning', 'reasoning', 'start:command', 'approval_request', 'end:command']);
    await run?.dispose();

    const failed = await runToEnd('[mock:command] [mock:command-fail]', { approve: 'allow_once' });
    await failed.finished;
    expect(ofType(failed.events, 'approval_result')[0]).toMatchObject({ ok: false, detail: '命令退出码 1' });
    await run?.dispose();

    const tool = await runToEnd('[mock:tool]', { approve: 'deny' });
    await tool.finished;
    expect(ofType(tool.events, 'approval_request')[0]!.request).toMatchObject({ kind: 'permissions', summary: '使用工具 WebFetch' });
    expect(tool.events.at(-1)).toMatchObject({ finalMessage: '联网被拒绝。' });
  });

  it('P6-14：api_retry 报「在重试」、原因和多久后再试；官方列的类别都归好，403 不说成登录问题', async () => {
    const retried = await runToEnd('[mock:retry]');
    await retried.finished;
    expect(ofType(retried.events, 'retrying')).toEqual([
      { type: 'retrying', kind: 'network', delayMs: 500 },
      { type: 'retrying', kind: 'other', delayMs: 1000 },
    ]);
    expect(retried.events.at(-1)).toMatchObject({ type: 'completed', finalMessage: '试了两次，好了。' });
    const kind = (fields: object) => (retryEvent({ type: 'system', subtype: 'api_retry', ...fields }) as { kind: string }).kind;
    expect(kind({ error: 'rate_limit', error_status: 429 })).toBe('quota');
    expect(kind({ error: 'authentication_failed', error_status: 401 })).toBe('auth');
    expect(kind({ error: 'authentication_failed', error_status: 403 })).toBe('other');
    expect(kind({ error: 'unknown', error_status: null, no_response: { waited_ms: 60_000, retry_wait_ms: 1_000 } })).toBe('timeout');
    expect(kind({ error: 'server_error', error_status: 500 })).toBe('other');
    expect(kind({})).toBe('other');
  });

  it('4.7 第 2 条：工具名归类；thinking 块开始和增量算推理，文字不算', () => {
    expect(['Bash', 'PowerShell', 'Edit', 'Write', 'Read', 'Grep', 'mcp__paldock__save_output', 'WebSearch', 'Task'].map(toolActivityKind)).toEqual(['command', 'command', 'edit', 'edit', 'read', 'read', 'paldock', 'other', 'other']);
    expect(isReasoning({ type: 'content_block_delta', delta: { type: 'thinking_delta' } })).toBe(true);
    expect(isReasoning({ type: 'content_block_start', content_block: { type: 'redacted_thinking' } })).toBe(true);
    expect(isReasoning({ type: 'content_block_delta', delta: { type: 'text_delta' } })).toBe(false);
    expect(toolStarts({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }, { type: 'tool_use', id: 't1', name: 'Read' }] } })).toEqual([{ id: 't1', kind: 'read' }]);
  });

  // AU-08 映射核对里 Claude 失败命令被映射成成功的疑点：先把两种形状的现状记下来，映射规则没改（等设备上重跑的证据）
  it('Bash 非零退出：is_error 为真时映射成失败带退出码；现状：is_error 没置上时映射成「执行完了，没有报错」', async () => {
    const { file, source, command } = MAPPING_COMMANDS.fails;
    writeFileSync(join(cwd, file), source);
    const flagged = await runToEnd(`${mappingPrompt(command)} [mock:command] [mock:run]`, { approve: 'allow_once' });
    await flagged.finished;
    expect(existsSync(join(cwd, 'ok.txt'))).toBe(true);
    expect(ofType(flagged.events, 'approval_request')[0]!.request).toMatchObject({ kind: 'command', command });
    expect(ofType(flagged.events, 'approval_result')[0]).toMatchObject({ ok: false, detail: '命令退出码 3' });
    await run?.dispose();

    const unflagged = await runToEnd(`${mappingPrompt(command)} [mock:command] [mock:run] [mock:command-unflagged]`, { approve: 'allow_once' });
    await unflagged.finished;
    expect(ofType(unflagged.events, 'approval_result')[0]).toMatchObject({ ok: true, detail: '执行完了，没有报错' });
  });

  it('执行器收回审批时上报 approval_withdrawn；未知控制请求回错误并记录', async () => {
    const withdrawn = await runToEnd('[mock:withdraw]');
    await withdrawn.finished;
    const [request] = ofType(withdrawn.events, 'approval_request');
    expect(ofType(withdrawn.events, 'approval_withdrawn')).toEqual([{ type: 'approval_withdrawn', nativeRequestId: request!.request.nativeRequestId }]);
    await run?.dispose();

    const unknown = await runToEnd('[mock:unknown-request]');
    await unknown.finished;
    expect(ofType(unknown.events, 'notice')).toEqual([{ type: 'notice', code: 'unknown_request', detail: 'mock_unknown' }]);
    expect(unknown.events.at(-1)).toMatchObject({ finalMessage: '未知请求被拒绝。' });
  });

  it('取消：发中断，以 error_during_execution 结束时报「已中断」，带上那条 result 里的用量', async () => {
    const { events, finished, run: handle } = await runToEnd('[mock:slow]');
    await handle.cancel();
    await finished;
    expect(events.at(-1)).toMatchObject({ type: 'interrupted', usage: { inputTokens: expect.any(Number) } });
  });

  it('取消：执行器不理会中断时，超时后结束进程树并报「已中断」', async () => {
    const { events, finished, run: handle } = await runToEnd('[mock:ignore-interrupt]');
    await handle.cancel();
    await finished;
    expect(events.at(-1)).toEqual({ type: 'interrupted' });
    expect(ofType(events, 'completed')).toEqual([]);
  });

  it('API 报错（is_error）按失败上报', async () => {
    const { events, finished } = await runToEnd('[mock:fail]');
    await finished;
    expect(events.at(-1)).toMatchObject({ type: 'failed', message: 'API Error: mock failure' });
  });

  it('续用会话（0.6.0-p6.2）：执行器报的是整个会话的累计，每一轮只记自己那份；累计的数交给宿主记，下次带回来', async () => {
    const own = { inputTokens: 12, outputTokens: 34, cacheReadTokens: 5, cacheWriteTokens: 6, costUsd: 0.011 };
    const sessionUsage: RuntimeUsage[] = [];
    let resumeThreadId: string | undefined;
    for (const round of [1, 2, 3]) {
      const { events, finished } = await runToEnd(`第 ${round} 轮`, resumeThreadId ? { resumeThreadId, sessionUsage } : {});
      await finished;
      expect(ofType(events, 'completed')[0]!.usage).toEqual(own);
      const [total, ...more] = ofType(events, 'session_usage').map((e) => e.total);
      expect(more).toEqual([]);
      expect(total).toMatchObject({ inputTokens: 12 * round, outputTokens: 34 * round, cacheReadTokens: 5 * round, cacheWriteTokens: 6 * round });
      sessionUsage.unshift(total!);
      resumeThreadId = ids(events).threadId;
      await run?.dispose();
    }
  });

  it('恢复：沿用原会话；会话不存在时启动失败、不发事件', async () => {
    const first = await runToEnd('第一轮');
    await first.finished;
    const { threadId } = ids(first.events);
    await run?.dispose();

    const resumed = await runToEnd('第二轮', { resumeThreadId: threadId });
    await resumed.finished;
    expect(ofType(resumed.events, 'thread')[0]!.threadId).toBe(threadId);
    expect(resumed.events.at(-1)).toMatchObject({ type: 'completed', finalMessage: expect.stringContaining('已恢复') });
    await run?.dispose();
    run = undefined;

    const events: RuntimeEvent[] = [];
    await expect(adapter().start({ runId: 'run_2', cwd, prompt: 'x', resumeThreadId: 'no-such-session' }, (e) => events.push(e))).rejects.toThrow(
      /No conversation found/,
    );
    expect(events).toEqual([]);
  });

  it('进程意外退出报 disconnected；按会话记录核对 turn', async () => {
    const crashed = await runToEnd('[mock:crash]');
    await crashed.finished;
    expect(crashed.events.at(-1)).toMatchObject({ type: 'disconnected' });
    const c = ids(crashed.events);
    expect(await adapter().checkTurn(c.threadId, c.turnId)).toEqual({ status: 'in_progress' });
    await run?.dispose();

    const late = await runToEnd('[mock:crash-after-complete]');
    await late.finished;
    expect(late.events.at(-1)).toMatchObject({ type: 'disconnected' });
    const l = ids(late.events);
    expect(await adapter().checkTurn(l.threadId, l.turnId)).toEqual({ status: 'completed', finalMessage: '模拟执行完成：已写入 mock-change.txt。' });
    expect(await adapter().checkTurn(l.threadId, 'turn-unknown')).toEqual({ status: 'not_found' });
    expect(await adapter().checkTurn('no-such-session', l.turnId)).toEqual({ status: 'not_found' });
    expect(await adapter().checkTurn('../escape', l.turnId)).toEqual({ status: 'not_found' });
  });
});

describe('Claude 中途插话（AU-09 第 1 条：有没处理到的插话时不在第一个 result 就结束）', () => {
  const steerAdapter = (steerGraceMs = 5_000) => new ClaudeAdapter({ configuredPath: MOCK_CLAUDE_PATH, configDir: home, interruptWaitMs: 2_000, requestTimeoutMs: 10_000, steerGraceMs });

  /** 出第一段字以后插一句话，等到终态。 */
  async function steerDuring(prompt: string, claude = steerAdapter(), text = '改成只改 Telegram ZEBRA-17') {
    const { events, finished, run } = await runToEnd(prompt, { claude });
    while (!events.some((e) => e.type === 'output_delta')) await new Promise((r) => setTimeout(r, 10));
    expect(await run.steer?.('steer_1', text)).toBe('handed');
    await finished;
    const results = events.filter((e) => ['completed', 'failed', 'interrupted', 'disconnected'].includes(e.type));
    return { events, results, statuses: ofType(events, 'steer_status').map((e) => `${e.id}:${e.status}`), run };
  }

  it('这一轮里读到并处理了：回显后开始新一段回复，第一个 result 就结束', async () => {
    const { results, statuses } = await steerDuring('[mock:steer-text]');
    expect(statuses).toEqual(['steer_1:read', 'steer_1:handled']);
    expect(results).toEqual([expect.objectContaining({ type: 'completed', finalMessage: expect.stringContaining('ZEBRA-17') })]);
  });

  it('读到了但第一个 result 没处理（L1）：压下第一个 result，等第二个 result 才结束，最后的回复是处理插话的那段', async () => {
    const { results, statuses, events } = await steerDuring('[mock:steer-next]');
    expect(statuses).toEqual(['steer_1:read', 'steer_1:handled']);
    // 用量：执行器两次报的都是从头累计的，换算成每段自己的再相加，正好是最后一次报的数
    expect(results).toEqual([
      expect.objectContaining({
        type: 'completed',
        finalMessage: '收到插话：改成只改 Telegram ZEBRA-17',
        usage: { inputTokens: 15, outputTokens: 42, cacheReadTokens: 7, cacheWriteTokens: 7, costUsd: 0.016 },
      }),
    ]);
    const notes = ofType(events, 'notice');
    expect(notes).toEqual([expect.objectContaining({ code: 'usage_two_results' })]);
    expect(notes[0]!.detail).toBe(
'你中途插了话，这次运行里执行器报了两次用量。它报的是从头累计的数，这里换算成每段自己的：第一段 输入 12、输出 34、缓存读 5、缓存写 6、费用 $0.011；第二段 输入 3、输出 8、缓存读 2、缓存写 1、费用 $0.005。用量页记的是两段合计',
    );
    expect(notes[0]!.detail).not.toMatch(/result|Run/);
  });

  it('第一个 result 时还没回显（命令跑着读不进来）：照样等，回显、处理后才结束', async () => {
    const { results, statuses } = await steerDuring('[mock:steer-next echo=late]');
    expect(statuses).toEqual(['steer_1:read', 'steer_1:handled']);
    expect(results).toEqual([expect.objectContaining({ type: 'completed', finalMessage: expect.stringContaining('收到插话') })]);
  });

  it('等不到第二个 result：到时按第一个 result 结束，插话记送达未知，不重发', async () => {
    const started = Date.now();
    const { results, statuses, run } = await steerDuring('[mock:steer-drop]', steerAdapter(400));
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    expect(statuses).toEqual(['steer_1:unknown']);
    expect(results).toEqual([expect.objectContaining({ type: 'completed', finalMessage: '模拟执行完成：已写入 mock-change.txt。' })]);
    expect(await run.steer?.('steer_2', '再说一句')).toBe('ended');
  });

  it('首条提示词的回显不算插话；没有插话时第一个 result 就结束', async () => {
    const { events, finished } = await runToEnd('[mock:steer-next]', { claude: steerAdapter() });
    await finished;
    expect(ofType(events, 'steer_status')).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: 'completed', finalMessage: '模拟执行完成：已写入 mock-change.txt。' });
  });

  it('压着第一个 result 时叫停：按中断结束，插话记送达未知', async () => {
    const { events, finished, run } = await runToEnd('[mock:steer-drop]', { claude: steerAdapter(30_000) });
    while (!events.some((e) => e.type === 'output_delta')) await new Promise((r) => setTimeout(r, 10));
    await run.steer?.('steer_1', '换个做法');
    while (!events.some((e) => e.type === 'output_delta' && e.text === '完成。')) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 100));
    await run.cancel();
    await finished;
    expect(ofType(events, 'steer_status').map((e) => e.status)).toEqual(['unknown']);
    expect(events.at(-1)).toMatchObject({ type: 'interrupted' });
  });
});

describe('Claude 事件映射', () => {
  it('相对路径按工作目录解析；路径缺失时 paths 为空（风险按目录外）', () => {
    expect(toApprovalRequest('Edit', { file_path: 'src/a.ts' }, 'r1', cwd)).toMatchObject({ kind: 'file_change', paths: [join(cwd, 'src/a.ts')] });
    expect(toApprovalRequest('NotebookEdit', {}, 'r2', cwd)).toMatchObject({ kind: 'file_change', paths: [] });
    expect(toApprovalRequest('PowerShell', { command: 'Remove-Item x' }, 'r3', cwd)).not.toHaveProperty('cwd');
  });

  it('批准原样带回参数；拒绝和取消都是 deny', () => {
    expect(permissionResponse('allow_once', { a: 1 })).toEqual({ behavior: 'allow', updatedInput: { a: 1 } });
    expect(permissionResponse('deny', { a: 1 })).toMatchObject({ behavior: 'deny' });
    expect(permissionResponse('cancel', { a: 1 })).toMatchObject({ behavior: 'deny' });
  });

  describe('额度用完（A2）：三处说法，有哪个认哪个', () => {
    const LIMIT = "You've hit your session limit · resets 3:45pm";
    const failed = { type: 'result', subtype: 'success', is_error: true, result: LIMIT };
    const news = (...messages: Parameters<typeof noteQuota>[1][]) => {
      const seen: Parameters<typeof noteQuota>[0] = {};
      for (const m of messages) noteQuota(seen, m);
      return seen;
    };
    const event = (status: string, extra = {}) => ({ type: 'rate_limit_event', rate_limit_info: { status, resetsAt: 1_760_000_000, rateLimitType: 'five_hour', ...extra } });
    const reply = (error?: string, parent: string | null = null) => ({ type: 'assistant', parent_tool_use_id: parent, ...(error ? { error } : {}) });

    it('rate_limit_event 说用完了：带上它给的恢复时间', () => {
      expect(resultEvent(failed, false, news(event('rejected')))).toMatchObject({ type: 'failed', message: LIMIT, kind: 'quota', resetsAt: '2025-10-09T08:53:20.000Z' });
    });
    it('只有 assistant 消息上的 error、连 is_error 都没标：不当成助手的回复', () => {
      expect(resultEvent({ ...failed, is_error: false }, false, news(reply('rate_limit')))).toMatchObject({ type: 'failed', kind: 'quota' });
      expect(resultEvent({ ...failed, result: 'x' }, false, news(reply('billing_error')))).toMatchObject({ kind: 'quota' });
    });
    it('只有 result 上的 429，或者只有原文', () => {
      expect(resultEvent({ ...failed, result: 'x', api_error_status: 429 }, false)).toMatchObject({ kind: 'quota' });
      expect(resultEvent(failed, false)).toMatchObject({ kind: 'quota' });
    });
    it('快用完的提醒、用完后接着用额外点数、之后又放行了的，都不算', () => {
      const other = { ...failed, result: '编译不过' };
      for (const seen of [news(event('allowed_warning')), news(event('rejected', { isUsingOverage: true })), news(event('rejected'), event('allowed'))]) expect(resultEvent(other, false, seen)).not.toHaveProperty('kind');
    });
    it('子代理撞上的、后来又接着说了话的，照常算做完', () => {
      const done = { ...failed, is_error: false, result: '做完了' };
      expect(resultEvent(done, false, news(reply('rate_limit', 'toolu_1')))).toMatchObject({ type: 'completed' });
      expect(resultEvent(done, false, news(reply('rate_limit'), reply()))).toMatchObject({ type: 'completed', finalMessage: '做完了' });
    });
  });

  it('error_during_execution 只有宿主发过中断才算已中断', () => {
    const result = { type: 'result', subtype: 'error_during_execution', is_error: false };
    expect(resultEvent(result, true)).toEqual({ type: 'interrupted' });
    expect(resultEvent(result, false)).toMatchObject({ type: 'failed' });
    // 被叫停的 Run 也算用量（2026-12-04 真实评估：叫停的几轮输入记成 0）
    const usage = { inputTokens: 5, outputTokens: 2, cacheReadTokens: 100, cacheWriteTokens: 0 };
    expect(resultEvent(result, true, {}, usage)).toEqual({ type: 'interrupted', usage });
  });

  it('核对：还在调工具算进行中；有中断标记算已中断；下一句用户消息之后的回复不算', () => {
    const line = (entry: object) => JSON.stringify(entry);
    const prompt = line({ type: 'user', uuid: 't1', message: { content: '做事' } });
    const toolUse = line({ type: 'assistant', message: { content: [{ type: 'tool_use' }], stop_reason: 'tool_use' } });
    const toolResult = line({ type: 'user', message: { content: [{ type: 'tool_result' }] } });
    const interrupted = line({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
    const answer = line({ type: 'assistant', message: { content: [{ type: 'text', text: '好了' }], stop_reason: 'end_turn' } });
    const next = line({ type: 'user', uuid: 't2', message: { content: '下一句' } });
    expect(turnCheckFromTranscript([prompt, toolUse], 't1')).toEqual({ status: 'in_progress' });
    expect(turnCheckFromTranscript([prompt, toolUse, toolResult, answer], 't1')).toEqual({ status: 'completed', finalMessage: '好了' });
    expect(turnCheckFromTranscript([prompt, toolUse, interrupted], 't1')).toEqual({ status: 'interrupted' });
    expect(turnCheckFromTranscript([prompt, toolUse, next, answer], 't1')).toEqual({ status: 'in_progress' });
    expect(turnCheckFromTranscript(['不是 JSON', prompt], 't1')).toEqual({ status: 'in_progress' });
  });
});
