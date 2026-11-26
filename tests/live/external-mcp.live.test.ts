/**
 * 对外 MCP 接口试验（真实 claude CLI，消耗额度，PALDOCK_LIVE_EXT=1 才跑）：
 * 临时数据根里起本地服务（和桌面一样 fork 子进程），生成外部客户端令牌，
 * 用真实 claude CLI 按 --mcp-config --strict-mcp-config 启动 external-mcp.mjs，
 * 让它列出项目和会话、给会话发一句话并读回复。协调助手先用模拟执行器，再换真实 Claude 各跑一次。
 * 不改 ~/.claude 和 Claude Desktop 的配置（MCP 配置写在临时文件里，只对这一次调用生效）。
 * 结果追加到 PALDOCK_LIVE_REPORT（JSONL）。
 */
import { execFileSync, fork, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandArgsOf, CommandName, CommandResultOf } from '@paldock/contracts';
import { IpcClient, createIpcPath, createToken } from '@paldock/platform';
import { ClaudeAdapter, MOCK_CLAUDE_PATH } from '@paldock/runtime-claude';
import { openStore } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

const MAIN = fileURLToPath(new URL('../../apps/local-service/dist/main.js', import.meta.url));
const BRIDGE = fileURLToPath(new URL('../../apps/local-service/bridge/external-mcp.mjs', import.meta.url));
const REPORT = process.env.PALDOCK_LIVE_REPORT ?? join(tmpdir(), 'paldock-ext-live-report.jsonl');
const MINUTE = 60_000;

let root: string;
let child: ChildProcess | undefined;
let client: IpcClient | undefined;

afterEach(async () => {
  await client?.close().catch(() => {});
  if (child && child.exitCode === null) {
    await new Promise<void>((resolve) => {
      child!.once('exit', () => resolve());
      child!.send({ type: 'shutdown' });
      setTimeout(resolve, 30_000);
    });
  }
  child = client = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
});

async function boot(mockCoordinator: boolean) {
  root = mkdtempSync(join(tmpdir(), 'paldock-ext-live-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# 小演示\n\n一个只有 README 的仓库。\n');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  const dataRoot = join(root, 'data');
  mkdirSync(dataRoot);
  const ipcPath = createIpcPath(dataRoot);
  const token = createToken();
  const env = { ...process.env, ...(mockCoordinator ? { PALDOCK_CLAUDE_PATH: MOCK_CLAUDE_PATH } : {}) };
  child = fork(MAIN, [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  child.stdout!.on('data', (d) => appendFileSync(join(root, 'service.log'), d));
  child.stderr!.on('data', (d) => appendFileSync(join(root, 'service.log'), d));
  await new Promise<void>((resolve, reject) => {
    child!.once('message', (m: { type: string; message?: string }) => (m.type === 'ready' ? resolve() : reject(new Error(m.message))));
    child!.once('exit', (code) => reject(new Error(`服务退出 ${code}`)));
    child!.send({ type: 'init', dataRoot, ipcPath, token });
  });
  client = new IpcClient(() => {});
  await client.connect(ipcPath, token);
  const call = <N extends CommandName>(name: N, args: CommandArgsOf<N>) => client!.request(name, args) as Promise<CommandResultOf<N>>;
  const workspace = await call('workspace.add', { rootPath: repo });
  const { token: extToken } = await call('external.create', { name: 'claude CLI 实测', workspaceIds: [workspace.id] });
  return { dataRoot, extToken, call };
}

/** 真实 claude CLI：MCP 配置只在临时文件里，--strict-mcp-config 不读用户配置的其他 MCP 服务器，只放行这一个服务器的工具。 */
async function askClaude(dataRoot: string, extToken: string, prompt: string) {
  const discovery = await new ClaudeAdapter().discover();
  if (!discovery.available || !discovery.executable) throw new Error(`找不到可用的 claude：${discovery.reason}`);
  const config = join(root, 'mcp.json');
  writeFileSync(
    config,
    JSON.stringify({
      mcpServers: { paldock_ext: { command: process.execPath, args: [BRIDGE], env: { PALDOCK_DATA_ROOT: dataRoot, PALDOCK_EXTERNAL_TOKEN: extToken } } },
    }),
  );
  const cwd = join(root, 'client');
  mkdirSync(cwd);
  const startedAt = Date.now();
  const output = await new Promise<string>((resolve, reject) => {
    const proc = spawn(
      discovery.executable!.path,
      ['-p', prompt, '--mcp-config', config, '--strict-mcp-config', '--allowedTools', 'mcp__paldock_ext', '--output-format', 'json'],
      { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    let out = '';
    let err = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => (err += d));
    proc.once('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`claude 退出 ${code}：${err.slice(0, 500)}`))));
  });
  const result = JSON.parse(output) as { result: string; total_cost_usd?: number; num_turns?: number };
  return { ...result, elapsedMs: Date.now() - startedAt, version: discovery.version };
}

function audit(dataRoot: string) {
  return openStore(dataRoot).then((store) => {
    try {
      return store.db.all<{ action: string; result: string }>(`SELECT action, result FROM audit_log WHERE actor LIKE 'external:%' ORDER BY id`);
    } finally {
      store.close();
    }
  });
}

const PROMPT =
  '用 paldock_ext 的工具：先列出项目，再列出第一个项目的会话；给第一个会话发一句「你好，请用一句话介绍这个项目」，' +
  '然后把协调助手的回复原样告诉我。如果 send_message 返回 processing，就隔一会儿用 read_messages 再读，最多读三次。最后用一行说明你调用了哪些工具。';

describe.skipIf(process.env.PALDOCK_LIVE_EXT !== '1')('对外 MCP 接口（真实 claude CLI）', () => {
  for (const mock of [true, false]) {
    it(mock ? '协调助手用模拟执行器' : '协调助手用真实 Claude', { timeout: 15 * MINUTE }, async () => {
      const { dataRoot, extToken, call } = await boot(mock);
      const answer = await askClaude(dataRoot, extToken, PROMPT);
      const [session] = await call('chat.sessions', { workspaceId: (await call('workspace.list', {}))[0]!.id });
      const messages = (await call('chat.get', { sessionId: session!.sessionId, limit: 20 })).messages;
      await client!.close();
      client = undefined;
      await new Promise<void>((resolve) => {
        child!.once('exit', () => resolve());
        child!.send({ type: 'shutdown' });
      });
      const actions = await audit(dataRoot);
      appendFileSync(
        REPORT,
        `${JSON.stringify({
          name: mock ? 'ext-mock-coordinator' : 'ext-real-coordinator',
          at: new Date().toISOString(),
          claudeVersion: answer.version,
          elapsedMs: answer.elapsedMs,
          numTurns: answer.num_turns,
          clientCostUsd: answer.total_cost_usd,
          answer: answer.result,
          messages: messages.map((m) => ({ role: m.role, body: m.body.slice(0, 300) })),
          audit: actions.map((a) => `${a.action}:${a.result}`),
        })}\n`,
      );
      expect(actions.map((a) => a.action)).toEqual(expect.arrayContaining(['ext.list_projects', 'ext.list_sessions', 'ext.send_message']));
      expect(messages.some((m) => m.role === 'assistant')).toBe(true);
    });
  }
});
