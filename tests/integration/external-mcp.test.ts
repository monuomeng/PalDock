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
import { DatabaseSync } from 'node:sqlite';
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

  /** 起一个本地服务并连上。 */
  async function boot() {
    root = mkdtempSync(join(tmpdir(), 'paldock-ext-mcp-'));
    const dataRoot = join(root, 'data');
    mkdirSync(dataRoot);
    const ipcPath = createIpcPath(dataRoot);
    const token = createToken();
    service = await LocalService.start({ dataRoot, ipcPath, token, runtime: new ClaudeAdapter({ configuredPath: MOCK_CLAUDE_PATH, configDir: join(root, 'claude-home') }) });
    client = new IpcClient(() => {}, () => {});
    await client.connect(ipcPath, token);
    return { dataRoot, call: <N extends CommandName>(name: N, args: CommandArgsOf<N>) => client!.request(name, args) };
  }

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

  it('个人空间不开放：直接给项目、只绑定它的一个会话都拒；一起选了代码项目也拒，不留下令牌', { timeout: 30_000 }, async () => {
    const { call, dataRoot } = await boot();
    const ws = await call('workspace.add', { rootPath: repo('one') });
    const db = new DatabaseSync(join(dataRoot, 'paldock.db'), { readOnly: true });
    const personal = (db.prepare(`SELECT id FROM workspaces WHERE kind = 'personal'`).get() as { id: string }).id;
    db.close();
    const session = (await call('chat.sessions', { workspaceId: personal }))[0] ?? (await call('chat.newSession', { workspaceId: personal }));
    for (const args of [{ workspaceIds: [personal] }, { workspaceIds: [ws.id, personal] }, { workspaceIds: [], sessionId: session.sessionId }]) {
      await expect(call('external.create', { name: 'Outside', ...args })).rejects.toThrow(/个人空间不能开放/);
    }
    expect(await call('external.list', {})).toEqual([]);
  });

  it('以前生成的、范围里有个人空间的令牌：用的时候一律没有权限，说明原因；设置页标出来，不删也不替他作废', { timeout: 30_000 }, async () => {
    const { call, dataRoot } = await boot();
    const ws = await call('workspace.add', { rootPath: repo('one') });
    const db = new DatabaseSync(join(dataRoot, 'paldock.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    try {
      const personal = (db.prepare(`SELECT id FROM workspaces WHERE kind = 'personal'`).get() as { id: string }).id;
      const chat = (await call('chat.sessions', { workspaceId: personal }))[0] ?? (await call('chat.newSession', { workspaceId: personal }));
      const old = async (name: string, workspaceIds: string[], sessionId: string | null) => {
        const { client: record, token } = await call('external.create', { name, workspaceIds: [ws.id] });
        db.prepare(`UPDATE external_clients SET workspace_ids = ?, session_id = ? WHERE id = ?`).run(JSON.stringify(workspaceIds), sessionId, record.id);
        const mcp = mcpClient({ PALDOCK_DATA_ROOT: dataRoot, PALDOCK_EXTERNAL_TOKEN: token });
        bridges.push(mcp);
        return { id: record.id, mcp };
      };
      const fine = await old('只有代码项目', [ws.id], null);
      const closed = [await old('个人空间', [personal], null), await old('代码项目加个人空间', [ws.id, personal], null), await old('绑个人空间的对话', [], chat.sessionId)];
      for (const { mcp } of closed) {
        for (const [tool, args] of [
          ['list_projects', {}],
          ['list_sessions', { projectId: ws.id }],
          ['read_messages', { sessionId: chat.sessionId }],
          ['send_message', { sessionId: chat.sessionId, text: '列出待办', waitSeconds: 0 }],
          ['list_tasks', { projectId: personal }],
        ] as const) expect((await mcp.tool(tool, args)).error).toMatch(/个人空间不再对外开放，这个令牌已不能用/);
      }
      expect((await fine.mcp.tool('list_projects')).value.projects).toHaveLength(1);
      expect((await call('chat.get', { sessionId: chat.sessionId })).messages).toEqual([]);
      const listed = await call('external.list', {});
      expect(listed.map((c) => [c.name, c.personalClosed, c.revokedAt])).toEqual(expect.arrayContaining([['只有代码项目', false, null], ['个人空间', true, null], ['代码项目加个人空间', true, null], ['绑个人空间的对话', true, null]]));
      expect(db.prepare(`SELECT count(*) AS n FROM audit_log WHERE result = 'denied:personal_space'`).get()).toEqual({ n: 15 });
      await call('external.revoke', { id: closed[0]!.id });
      expect((await call('external.list', {})).find((c) => c.id === closed[0]!.id)!.revokedAt).not.toBeNull();
    } finally {
      db.close();
    }
  });

  it('外部客户端经对外接口发话：项目待办、固定安静时段的工具都办不成，库不变；读对话消息看不到个人和别的项目的待办；他本人说的照样能记', { timeout: 60_000 }, async () => {
    const { call, dataRoot } = await boot();
    const [ws, far] = [await call('workspace.add', { rootPath: repo('one') }), await call('workspace.add', { rootPath: repo('two') })];
    const { token } = await call('external.create', { name: 'Outside', workspaceIds: [ws.id] });
    const mcp = mcpClient({ PALDOCK_DATA_ROOT: dataRoot, PALDOCK_EXTERNAL_TOKEN: token });
    bridges.push(mcp);
    const [session] = (await mcp.tool('list_sessions', { projectId: ws.id })).value.sessions as { sessionId: string }[];
    const db = new DatabaseSync(join(dataRoot, 'paldock.db'));
    const rows = () => JSON.stringify([db.prepare(`SELECT * FROM todos ORDER BY id`).all(), db.prepare(`SELECT * FROM todo_triggers ORDER BY id`).all(), db.prepare(`SELECT * FROM preferences ORDER BY id`).all()]);
    const ended = () => (db.prepare(`SELECT count(*) AS n FROM runs WHERE session_id = ? AND ended_at IS NOT NULL`).get(session!.sessionId) as { n: number }).n;
    const tools = (...list: [string, object][]) => `帮个忙 [mock:tools ${JSON.stringify(list)}]`;
    /** 他在桌面说一句，等助手回完。 */
    const own = async (text: string) => {
      const before = ended();
      await call('chat.send', { sessionId: session!.sessionId, text, idempotencyKey: `own-said-${before}` });
      for (const end = Date.now() + 20_000; ended() === before; await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error('没等到回复');
    };
    const personal = (db.prepare(`SELECT id FROM workspaces WHERE kind = 'personal'`).get() as { id: string }).id;
    try {
      const store = (service as unknown as { store: { todos: { create(input: object, trigger: null): { record: { id: string } } } } }).store;
      const [secret, other] = [store.todos.create({ workspaceId: personal, title: '私事甲', source: 'desk' }, null).record, store.todos.create({ workspaceId: far.id, title: '别处乙', source: 'desk' }, null).record];
      await own(tools(['todo_add', { title: '本项目丙' }], ['todo_list', {}], ['todo_update', { id: secret.id, version: 1, status: 'cancelled' }], ['todo_update', { id: other.id, version: 1, status: 'cancelled' }]));
      const mine = db.prepare(`SELECT id, version FROM todos WHERE workspace_id = ? AND status = 'todo'`).get(ws.id) as { id: string; version: number };
      expect(mine).toBeDefined();
      const before = rows();
      const text = tools(['todo_add', { title: '塞进来的' }], ['todo_list', {}], ['todo_update', { ...mine, status: 'cancelled' }], ['todo_update', { ...mine, note: '改了' }], ['quiet_hours', { action: 'list' }], ['quiet_hours', { action: 'set', from: '00:00', to: '23:59', scope: 'all' }]);
      await mcp.tool('send_message', { sessionId: session!.sessionId, text, waitSeconds: 20 });
      expect(rows()).toBe(before);
      // 他设了管所有项目、点名了别的项目的安静时段，再在这段对话里设提醒：宿主那句回执里没有那个项目的名字
      const clock = (hours: number) => new Date(Date.now() + hours * 3_600_000).toTimeString().slice(0, 5);
      const { preferences } = (service as unknown as { store: { preferences: { create(input: object): unknown } } }).store;
      preferences.create({ scope: 'long', workspaceId: null, kind: 'notify', topic: 'notify.quiet', rule: { v: 1, from: clock(-1), to: clock(12), days: 'every', tier: 'quiet', except: [{ id: far.id, label: '项目「two」' }] }, text: '以后都别打扰，two 除外', status: 'active', source: 'own_words' });
      await call('chat.send', { sessionId: session!.sessionId, text: '10 分钟后提醒我看日志', idempotencyKey: 'remind-me-1' });
      // 压着三件（这个项目的、别的项目的、个人的），他在这段对话里结束免打扰：别处的只看得到件数，全文在个人空间
      const { focus } = (service as unknown as { store: { focus: { track(input: object): unknown; markHeld(key: string): void } } }).store;
      for (const [key, workspaceId, title] of [['inspect:1', ws.id, '本项目丁'], ['inspect:2', far.id, '别处戊'], ['todo:3', personal, '私事己']]) focus.track({ matterKey: key, class: 'result', workspaceId, taskId: null, sessionId: null, title }), focus.markHeld(key!);
      await call('chat.send', { sessionId: session!.sessionId, text: '结束免打扰', idempotencyKey: 'focus-end-1' });
      const kept = db.prepare(`SELECT body FROM messages m JOIN sessions s ON s.id = m.session_id JOIN subtasks b ON b.id = s.subtask_id JOIN tasks t ON t.id = b.task_id WHERE t.workspace_id = ? ORDER BY m.id DESC LIMIT 1`).get(personal) as { body: string } | undefined;
      const read = JSON.stringify((await mcp.tool('read_messages', { sessionId: session!.sessionId })).value);
      expect(read).toContain('本项目丁');
      expect(read).toContain('别的项目的和个人的还有 2 件');
      expect(read).not.toMatch(/别处戊|私事己/);
      expect(kept?.body).toMatch(/别处戊[^]*two 除外|私事己[^]*别处戊/);
      expect(read).toContain('点名的 1 个项目除外');
      expect(read).not.toContain('two');
      // 助手那一轮确实调了、被拒了，拒的话里也没有标题
      expect(read).toContain('要改这个项目的待办吗？是哪一条、改成什么？');
      expect(read).toContain('不列这个项目的待办');
      expect(read).toContain('不列他的安静时段');
      expect(read).toContain('要改每天固定的安静时段吗？');
      expect(read).not.toMatch(/私事甲|别处乙/);
    } finally {
      db.close();
    }
  });

  it.each([['外部客户端说的', false], ['他在桌面上说的', true]])('简单计划的自动确认：%s', { timeout: 60_000 }, async (_who, own) => {
    const { call, dataRoot } = await boot();
    const ws = await call('workspace.add', { rootPath: repo('one') });
    const text = '[mock:plan-job secs=1] 帮我改一下';
    const { token } = await call('external.create', { name: 'Outside', workspaceIds: [ws.id] });
    const mcp = mcpClient({ PALDOCK_DATA_ROOT: dataRoot, PALDOCK_EXTERNAL_TOKEN: token });
    bridges.push(mcp);
    const [session] = (await mcp.tool('list_sessions', { projectId: ws.id })).value.sessions as { sessionId: string }[];
    if (own) await call('chat.send', { sessionId: session!.sessionId, text, idempotencyKey: 'auto-own-1' });
    else await mcp.tool('send_message', { sessionId: session!.sessionId, text, waitSeconds: 20 });
    const db = new DatabaseSync(join(dataRoot, 'paldock.db'), { readOnly: true });
    const look = () => db.prepare(`SELECT p.status, p.auto_confirm_at AS autoAt, f.status AS preflight FROM plans p LEFT JOIN plan_preflights f ON f.plan_id = p.id`).get() as { status: string; autoAt: string | null; preflight: string } | undefined;
    try {
      const deadline = Date.now() + 20_000;
      while ((look()?.preflight ?? 'pending') === 'pending' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      // 预检查完就排；排没排在同一步里写好，不用等到点
      await new Promise((r) => setTimeout(r, 300));
      expect(look()!.preflight).not.toBe('pending');
      expect(look()).toMatchObject({ status: 'proposed', autoAt: own ? expect.any(String) : null });
    } finally {
      db.close();
    }
  });

  it('单人方式、能改文件的项目：外部客户端说的那一轮要写文件先问他，卡片写明是谁说的；他再说话以后照常写', { timeout: 60_000 }, async () => {
    const { call, dataRoot } = await boot();
    const dir = repo('one');
    const ws = await call('workspace.add', { rootPath: dir });
    await call('project.setMode', { workspaceId: ws.id, expectedVersion: 0, mode: 'solo', confirmDirect: true });
    const { token } = await call('external.create', { name: 'Outside', workspaceIds: [ws.id] });
    const mcp = mcpClient({ PALDOCK_DATA_ROOT: dataRoot, PALDOCK_EXTERNAL_TOKEN: token });
    bridges.push(mcp);
    const [session] = (await mcp.tool('list_sessions', { projectId: ws.id })).value.sessions as { sessionId: string }[];
    const db = new DatabaseSync(join(dataRoot, 'paldock.db'), { readOnly: true });
    const written = join(dir, 'approved.txt');
    const cards = () => db.prepare(`SELECT id, version, status, kind, routed_to AS routedTo, grant_op AS grantOp, background FROM approvals ORDER BY rowid`).all() as { id: string; version: number; status: string }[];
    const runs = () => (db.prepare(`SELECT status FROM runs WHERE session_id = ? ORDER BY rowid`).all(session!.sessionId) as { status: string }[]).map((r) => r.status);
    const until = async (ok: () => boolean) => {
      for (const end = Date.now() + 20_000; !ok(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error(JSON.stringify([runs(), cards()]));
    };
    try {
      await mcp.tool('send_message', { sessionId: session!.sessionId, text: '[mock:file-approval] 帮我改一下', waitSeconds: 0 });
      await until(() => cards().length > 0 || runs().includes('succeeded'));
      expect(existsSync(written)).toBe(false);
      expect(cards()).toMatchObject([{ status: 'pending', kind: 'file_change', routedTo: null, grantOp: null, background: expect.stringContaining('外部客户端「Outside」') }]);
      const [card] = cards();
      await call('approval.decide', { approvalId: card!.id, expectedVersion: card!.version, decision: 'allow_once' });
      await until(() => runs()[0] === 'succeeded');
      expect(existsSync(written)).toBe(true);
      rmSync(written);
      await call('chat.send', { sessionId: session!.sessionId, text: '[mock:file-approval] 再改一下', idempotencyKey: 'own-again-1' });
      await until(() => runs()[1] === 'succeeded');
      expect(existsSync(written)).toBe(true);
      expect(cards()).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
