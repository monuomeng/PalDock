/**
 * 对外 MCP 接口试验（离线）：外部客户端令牌（只存哈希、限定项目、可作废），
 * external-mcp.mjs 像 Claude Desktop 那样按 stdio 启动、经端点文件找到本地服务，六个工具和审计。
 * 协调助手用模拟 Claude。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTERNAL_ENDPOINT_FILE, type CommandArgsOf, type CommandName } from '@paldock/contracts';
import { LocalService } from '@paldock/local-service';
import { IpcClient, createIpcPath, createToken } from '@paldock/platform';
import { ClaudeAdapter, MOCK_CLAUDE_PATH } from '@paldock/runtime-claude';
import { openStore } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

const BRIDGE = fileURLToPath(new URL('../../apps/local-service/bridge/external-mcp.mjs', import.meta.url));

/** 按行收发的最小 MCP 客户端。 */
function mcpClient(env: Record<string, string>, launch: { command: string; args: string[] } = { command: process.execPath, args: [BRIDGE] }) {
  const child: ChildProcessWithoutNullStreams = spawn(launch.command, launch.args, { env: { ...process.env, ...env }, stdio: 'pipe' });
  const waiting = new Map<number, (message: Record<string, unknown>) => void>();
  // 只按 \n 切（readline 在 Node 24 下会在 U+2028 / U+2029 处切开）
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, i)) as { id: number };
      buffer = buffer.slice(i + 1);
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  let id = 0;
  const rpc = (method: string, params: unknown = {}) =>
    new Promise<Record<string, any>>((resolve) => {
      waiting.set(++id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const { result } = await rpc('tools/call', { name, arguments: args });
    return { error: result.isError ? (result.content[0].text as string) : undefined, value: result.structuredContent as Record<string, any> };
  };
  return { rpc, tool, close: () => child.stdin.end() };
}

describe('对外 MCP 接口（试验）', () => {
  let root: string;
  let service: LocalService | undefined;
  let client: IpcClient | undefined;
  const bridges: { close(): void }[] = [];
  afterEach(async () => {
    for (const b of bridges.splice(0)) b.close();
    await client?.close();
    await service?.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  function repo(name: string): string {
    const dir = join(root, name);
    mkdirSync(dir);
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(dir, 'README.md'), '# demo\n');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
    return dir;
  }

  it('令牌限定项目；列项目、会话，发话并等到协调助手回复，读消息和任务；作废立即生效；每次调用都审计', { timeout: 30_000 }, async () => {
    root = mkdtempSync(join(tmpdir(), 'paldock-ext-mcp-'));
    const dataRoot = join(root, 'data');
    mkdirSync(dataRoot);
    const ipcPath = createIpcPath(dataRoot);
    const token = createToken();
    service = await LocalService.start({
      dataRoot,
      ipcPath,
      token,
      runtime: new ClaudeAdapter({ configuredPath: MOCK_CLAUDE_PATH, configDir: join(root, 'claude-home') }),
    });
    expect(existsSync(join(dataRoot, EXTERNAL_ENDPOINT_FILE))).toBe(true);
    client = new IpcClient(() => {}, () => {});
    await client.connect(ipcPath, token);
    const call = <N extends CommandName>(name: N, args: CommandArgsOf<N>) => client!.request(name, args);

    const open = await call('workspace.add', { rootPath: repo('open') });
    await call('workspace.add', { rootPath: repo('hidden') });
    const { client: record, token: extToken } = await call('external.create', { name: 'Claude Desktop', workspaceIds: [open.id] });
    expect(extToken).toMatch(/^pdx_/);
    expect(await call('external.list', {})).toEqual([expect.objectContaining({ id: record.id, workspaceIds: [open.id], revokedAt: null })]);

    // 错误的令牌：连接被拒，工具列不出来
    const bad = mcpClient({ PALDOCK_DATA_ROOT: dataRoot, PALDOCK_EXTERNAL_TOKEN: `pdx_${'x'.repeat(43)}` });
    bridges.push(bad);
    expect((await bad.rpc('tools/list')).error.message).toMatch(/拒绝了连接/);

    const mcp = mcpClient({ PALDOCK_DATA_ROOT: dataRoot, PALDOCK_EXTERNAL_TOKEN: extToken });
    bridges.push(mcp);
    expect((await mcp.rpc('initialize', { protocolVersion: '2025-06-18' })).result.serverInfo.name).toBe('paldock-external');
    expect((await mcp.rpc('tools/list')).result.tools.map((t: { name: string }) => t.name)).toEqual([
      'list_projects',
      'list_sessions',
      'read_messages',
      'send_message',
      'list_tasks',
      'get_task',
    ]);

    // 只看得到开放的项目
    const projects = (await mcp.tool('list_projects')).value.projects;
    expect(projects.map((p: { id: string }) => p.id)).toEqual([open.id]);
    const hiddenId = (await call('workspace.list', {})).find((w) => w.id !== open.id)!.id;
    expect((await mcp.tool('list_sessions', { projectId: hiddenId })).error).toMatch(/项目不存在/);

    const [session] = (await mcp.tool('list_sessions', { projectId: open.id })).value.sessions;
    const sent = await mcp.tool('send_message', { sessionId: session.sessionId, text: '你好，看一下这个项目', waitSeconds: 20 });
    expect(sent.value).toMatchObject({ status: 'replied', replies: [expect.objectContaining({ role: 'assistant' })] });
    const messages = (await mcp.tool('read_messages', { sessionId: session.sessionId, limit: 10 })).value.messages;
    expect(messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant']);
    expect(messages[0].text).toBe('你好，看一下这个项目');

    // 等不到回复时返回 processing，消息照样进了会话
    const quick = await mcp.tool('send_message', { sessionId: session.sessionId, text: '[mock:slow] 慢慢来', waitSeconds: 0 });
    expect(quick.value.status).toBe('processing');

    expect((await mcp.tool('list_tasks', { projectId: open.id })).value.tasks).toEqual([]);
    expect((await mcp.tool('get_task', { taskId: 'task_missing' })).error).toMatch(/任务不存在/);
    expect((await mcp.tool('approve', {})).error).toMatch(/没有这个工具/);
    expect((await mcp.tool('read_messages', { sessionId: session.sessionId, limit: 1000 })).error).toBeDefined();

    // 作废后同一连接上的调用立即被拒
    await call('external.revoke', { id: record.id });
    expect((await mcp.tool('list_projects')).error).toMatch(/已作废/);
    await client.close();
    client = undefined;
    await service.stop();
    service = undefined;
    expect(existsSync(join(dataRoot, EXTERNAL_ENDPOINT_FILE))).toBe(false);

    const store = await openStore(dataRoot);
    try {
      // 库里只有哈希，没有令牌原文
      expect(JSON.stringify(store.db.all('SELECT * FROM external_clients'))).not.toContain(extToken);
      const actions = store.db.all<{ action: string; result: string }>(`SELECT action, result FROM audit_log WHERE actor LIKE 'external:%' ORDER BY id`);
      expect(actions.map((a) => `${a.action}:${a.result}`)).toEqual([
        'ext.hello:denied:invalid_token',
        'ext.hello:ok',
        'ext.list_projects:ok',
        'ext.list_sessions:error:not_found',
        'ext.list_sessions:ok',
        'ext.send_message:ok:replied',
        'ext.read_messages:ok',
        'ext.send_message:ok:processing',
        'ext.list_tasks:ok',
        'ext.get_task:error:not_found',
        'ext.approve:denied:unknown_tool',
        'ext.read_messages:denied:bad_args',
        'ext.list_projects:denied:revoked',
      ]);
    } finally {
      store.close();
    }
  });

  it('P4-06：按设置页给的 Claude Desktop 配置启动；只绑定一个会话的令牌看不到别的会话；消息标明来自哪个客户端', { timeout: 30_000 }, async () => {
    root = mkdtempSync(join(tmpdir(), 'paldock-ext-mcp-'));
    const dataRoot = join(root, 'data');
    mkdirSync(dataRoot);
    const ipcPath = createIpcPath(dataRoot);
    const token = createToken();
    service = await LocalService.start({ dataRoot, ipcPath, token, runtime: new ClaudeAdapter({ configuredPath: MOCK_CLAUDE_PATH, configDir: join(root, 'claude-home') }) });
    client = new IpcClient(() => {}, () => {});
    await client.connect(ipcPath, token);
    const call = <N extends CommandName>(name: N, args: CommandArgsOf<N>) => client!.request(name, args);

    const ws = await call('workspace.add', { rootPath: repo('one') });
    const first = (await call('chat.sessions', { workspaceId: ws.id }))[0]!;
    const second = await call('chat.newSession', { workspaceId: ws.id, title: '另一个会话' });
    expect(await call('external.config', {})).toContain('<在这里填令牌>');
    const created = await call('external.create', { name: 'Claude Desktop', workspaceIds: [], sessionId: second.sessionId });
    expect(created.client).toMatchObject({ sessionId: second.sessionId, workspaceIds: [ws.id] });
    const server = (JSON.parse(created.config!) as { mcpServers: { paldock: { command: string; args: string[]; env: Record<string, string> } } }).mcpServers.paldock;
    expect(server.env).toMatchObject({ PALDOCK_DATA_ROOT: dataRoot, PALDOCK_EXTERNAL_TOKEN: created.token });

    const mcp = mcpClient(server.env, server);
    bridges.push(mcp);
    expect((await mcp.tool('list_sessions', { projectId: ws.id })).value.sessions.map((x: { sessionId: string }) => x.sessionId)).toEqual([second.sessionId]);
    expect((await mcp.tool('read_messages', { sessionId: first.sessionId })).error).toMatch(/会话不存在/);
    expect((await mcp.tool('send_message', { sessionId: first.sessionId, text: '越界', waitSeconds: 0 })).error).toMatch(/会话不存在/);
    await mcp.tool('send_message', { sessionId: second.sessionId, text: '从外面来的', waitSeconds: 20 });
    const detail = await call('chat.get', { sessionId: second.sessionId });
    expect(detail.messages.find((m) => m.body === '从外面来的')).toMatchObject({ source: 'Claude Desktop', channel: null });
    expect((await call('chat.get', { sessionId: first.sessionId })).messages).toEqual([]);
  });
});
