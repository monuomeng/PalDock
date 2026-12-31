/**
 * Claude 先查工具定义（ToolSearch）、再用 PalDock 的工具：仍算你本人说的那一轮（0.6.0-p6.2 之后的补修）。
 * 整个本地服务，Claude 适配器接模拟的 CLI；模拟的 CLI 和真的一样，第一次用某个 MCP 工具之前先发 ToolSearch。不花额度。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpGateway } from '@paldock/application';
import { memoryToolDefinitions, mcpToolsFor, personalToolDefinitions, preferenceToolDefinitions, projectTodoToolDefinitions, quietToolDefinitions, watchToolDefinitions, type AgentRole, type CommandArgsOf, type CommandName, type CommandResultOf } from '@paldock/contracts';
import { LocalService } from '@paldock/local-service';
import { createIpcPath, createToken, IpcClient } from '@paldock/platform';
import { ClaudeAdapter, MOCK_CLAUDE_PATH } from '@paldock/runtime-claude';
import type { Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';

let root: string;
let service: LocalService | undefined;
let client: IpcClient | undefined;
let sessionId: string;
let personal: string;

const call = <N extends CommandName>(name: N, args: CommandArgsOf<N>): Promise<CommandResultOf<N>> => client!.request(name, args) as Promise<CommandResultOf<N>>;
const store = () => (service as unknown as { store: Store }).store;
const last = () => store().db.get<{ body: string }>(`SELECT body FROM messages WHERE session_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1`, sessionId)?.body ?? '';

/** 说一句，助手照着调这几个工具；等它回完，返回每次调用的结果（一行一个）。 */
async function say(tools: [string, object][], extra = ''): Promise<string[]> {
  const ended = () => store().db.get<{ n: number }>(`SELECT count(*) AS n FROM runs WHERE session_id = ? AND ended_at IS NOT NULL`, sessionId)!.n;
  const before = ended();
  await call('chat.send', { sessionId, text: `报销单不用做了 ${extra}[mock:tools ${JSON.stringify(tools)}]`, idempotencyKey: `own-words-${sessionId}-${before}` });
  for (const end = Date.now() + 20_000; ended() === before; await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error('没等到回复');
  // 头尾两行是模拟 CLI 自己的「正在处理。」「完成。」
  return last().split('\n').slice(1, -1);
}
const cancel: [string, object] = ['todo_update', { id: '@id', version: '@version', status: 'cancelled' }];
const todo = () => store().todos.create({ workspaceId: personal, title: '报销单', source: 'desk' }, null).record;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'paldock-own-'));
  mkdirSync(join(root, 'data'));
  const token = createToken();
  const ipcPath = createIpcPath(root);
  service = await LocalService.start({ dataRoot: join(root, 'data'), ipcPath, token, runtime: new ClaudeAdapter({ configuredPath: MOCK_CLAUDE_PATH, configDir: join(root, 'claude') }), log: () => {} });
  client = new IpcClient(() => {});
  await client.connect(ipcPath, token);
  personal = store().tasks.listWorkspaces().find((w) => w.kind === 'personal')!.id;
  sessionId = store().coordinator.createMainSession(personal, '个人').record.sessionId;
});
afterEach(async () => {
  await client?.close();
  await service?.stop();
  client = service = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

it('先查工具定义、再取消待办：算你本人说的，当场取消', async () => {
  const { id } = todo();
  expect(JSON.parse((await say([['todo_list', {}], cancel]))[0]!)).toMatchObject({ applied: true });
  expect(store().todos.get(id)!.status).toBe('cancelled');
});

it.each([
  ['读网页', 'WebFetch'],
  ['读文件', 'Read'],
])('中间%s了：照旧不算，不改、转成问你', async (_what, tool) => {
  const { id } = todo();
  expect(JSON.parse((await say([['todo_list', {}], [tool, {}], cancel]))[0]!)).toMatchObject({ applied: false, ask: '要取消「报销单」吗？' });
  expect(store().todos.get(id)!.status).toBe('todo');
});

it('执行器还接着别的 MCP：查工具定义照旧算读过外部内容，不改、转成问你', async () => {
  const { id } = todo();
  expect(JSON.parse((await say([['todo_list', {}], cancel], '[mock:extra-mcp] '))[0]!)).toMatchObject({ applied: false, ask: '要取消「报销单」吗？' });
  expect(store().todos.get(id)!.status).toBe('todo');
});

it('设免打扰也一样：先查定义不挡，读过网页就拒', async () => {
  expect(JSON.parse((await say([['set_focus', { minutes: 60 }]]))[0]!)).toMatchObject({ active: true });
  expect((await say([['WebFetch', {}], ['set_focus', { minutes: 120 }]]))[0]).toContain('免打扰只能由用户亲口说的那一轮设');
});

/**
 * ToolSearch 不算读过外部内容，靠的是「这一轮列得出来的工具，说明全是宿主写死的」。外部 MCP（P4）是外面的客户端连进来，
 * PalDock 不替执行器转接第三方的工具；哪天转接了，这里会红：第三方的工具挂在 paldock 名下，适配器分不出来，要重看 outside-words.ts。
 */
it('网关给执行器列的工具，名字、说明、参数全来自宿主自己的几张表，没有第三方写的', async () => {
  const host = new Set([...(['coordinator', 'developer', 'tester', 'reviewer', 'docs', 'researcher'] as const).flatMap((r) => [false, true].flatMap((on) => mcpToolsFor(r, on))), ...personalToolDefinitions(), ...projectTodoToolDefinitions(), ...quietToolDefinitions(), ...preferenceToolDefinitions(), ...memoryToolDefinitions(), ...watchToolDefinitions()].map((t) => JSON.stringify(t)));
  const gateway = (service as unknown as { mcp: McpGateway }).mcp;
  // 连着一个外部客户端也一样：它有自己的六个工具，不进执行器这边
  mkdirSync(join(root, 'repo'));
  const project = store().tasks.ensureWorkspace('repo', join(root, 'repo')).id;
  await call('external.create', { name: '别的客户端', workspaceIds: [project] });
  todo();
  // 个人空间一轮、项目对话一轮
  const rounds = [];
  for (const chat of [sessionId, store().coordinator.createMainSession(project, '项目').record.sessionId]) {
    sessionId = chat;
    await say([['todo_list', {}]]);
    rounds.push(store().db.get<{ id: string }>(`SELECT id FROM runs WHERE session_id = ? ORDER BY rowid DESC LIMIT 1`, sessionId)!.id);
  }
  for (const runId of rounds) for (const role of ['coordinator', 'developer', 'tester', 'reviewer', 'docs', 'researcher'] as AgentRole[]) {
    const listed = gateway.list({ runId, role });
    expect(listed.length).toBeGreaterThan(0);
    for (const tool of listed) expect(host.has(JSON.stringify(tool)), tool.name).toBe(true);
  }
});
