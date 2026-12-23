/**
 * 一行一条 JSON 的读法只按 \n 切（CI 上 Node 24 的 readline 把没转义的 U+2028 / U+2029 也当换行，
 * JSON.stringify 不转义这两个字符：参数里带了，一条请求被切成两半，再也没人回）。
 * 每个按行读 JSON 的 .mjs 都真起进程，发一行带这两个字符的消息：要有回应，内容原样到对端。
 * 行里单独的 \r（JSON 的空白）、行尾的 \r\n 也不切。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTERNAL_ENDPOINT_FILE } from '@paldock/contracts';
import { createIpcPath } from '@paldock/platform';
import { MOCK_CLAUDE_PATH } from '@paldock/runtime-claude';
import { MOCK_APP_SERVER_PATH } from '@paldock/runtime-codex';
import { afterEach, describe, expect, it } from 'vitest';

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const MCP_BRIDGE = at('../../apps/local-service/bridge/mcp-bridge.mjs');
const EXTERNAL_BRIDGE = at('../../apps/local-service/bridge/external-mcp.mjs');
const MCP_STUB = at('../../scripts/p3/mcp-stub.mjs');
const DEVICE_TEE = at('../../scripts/ux/device-tee.mjs');
const D_EVAL_MOCK = at('../../scripts/ux/d-eval-mock.mjs');

/** 带两个分行符的字（还有一个普通换行，JSON 里会转义成 \n，不算）。 */
const TRICKY = '一\u2028二\u2029三\n四';

/** 收子进程的输出：只按 \n 切（测试这边也不用 readline）。 */
function lines(child: ChildProcessWithoutNullStreams): { next(match?: (m: any) => boolean): Promise<any>; raw: string[] } {
  const raw: string[] = [];
  const waiters: { match: (m: any) => boolean; resolve: (m: any) => void }[] = [];
  const seen: any[] = [];
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      raw.push(line);
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const w = waiters.findIndex((x) => x.match(message));
      if (w >= 0) waiters.splice(w, 1)[0]!.resolve(message);
      else seen.push(message);
    }
  });
  return {
    raw,
    next(match = () => true) {
      const i = seen.findIndex(match);
      if (i >= 0) return Promise.resolve(seen.splice(i, 1)[0]);
      return new Promise((resolve) => waiters.push({ match, resolve }));
    },
  };
}

/** 假的 PalDock 本地服务：认 mcp_hello，mcp_list 回一个工具，mcp_call 把参数原样回回去；记下收到的每一帧。 */
async function fakeService(dataRoot: string): Promise<{ path: string; frames: any[]; close(): Promise<void> }> {
  const path = createIpcPath(dataRoot);
  const frames: any[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
        const frame = JSON.parse(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
        frames.push(frame);
        const send = (value: unknown) => socket.write(`${JSON.stringify(value)}\n`);
        if (frame.kind === 'mcp_hello') send({ kind: 'welcome' });
        else if (frame.kind === 'mcp_list') send({ kind: 'result', id: frame.id, ok: true, value: [{ name: 'echo', description: TRICKY, inputSchema: { type: 'object' } }] });
        else if (frame.kind === 'mcp_call') send({ kind: 'result', id: frame.id, ok: true, value: { echo: frame.args } });
      }
    });
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return {
    path,
    frames,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

describe('按行读 JSON 只按 \\n 切', () => {
  const cleanup: (() => unknown)[] = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'pd-lines-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  function start(command: string, args: string[], env: Record<string, string> = {}, cwd?: string): ChildProcessWithoutNullStreams {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: 'pipe' });
    cleanup.push(() => stop(child));
    return child;
  }

  /** 杀掉并等它真的退出：Windows 上还活着的进程占着自己的工作目录，这时候删那个目录会报 EPERM。 */
  function stop(child: ChildProcessWithoutNullStreams): Promise<void> {
    return new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', () => resolve());
      child.kill();
    });
  }

  /** 一条 MCP 请求，故意不转义 U+2028 / U+2029（JSON.stringify 本来就不转义），行尾 \r\n。 */
  const request = (id: number, method: string, params: unknown) => `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\r\n`;

  for (const [name, bridge, env] of [
    ['MCP 桥（执行器调 PalDock 工具）', MCP_BRIDGE, (path: string) => ({ PALDOCK_IPC_PATH: path, PALDOCK_MCP_TOKEN: 'test-token' })],
    ['对外 MCP 服务', EXTERNAL_BRIDGE, (path: string) => {
      const root = mkdtempSync(join(tmpdir(), 'pd-lines-'));
      cleanup.push(() => rmSync(root, { recursive: true, force: true }));
      writeFileSync(join(root, EXTERNAL_ENDPOINT_FILE), JSON.stringify({ ipcPath: path }));
      return { PALDOCK_DATA_ROOT: root, PALDOCK_EXTERNAL_TOKEN: 'pdx_test' };
    }],
  ] as const) {
    it(`${name}：参数里带 U+2028 / U+2029 的工具调用有回应，两头收到的字一字不差`, async () => {
      const service = await fakeService(tempDir());
      cleanup.push(() => service.close());
      const child = start(process.execPath, [bridge], env(service.path));
      const out = lines(child);
      child.stdin.write(request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: TRICKY, version: '0' } }));
      expect((await out.next((m) => m.id === 1)).result.serverInfo).toBeDefined();
      child.stdin.write(request(2, 'tools/list', {}));
      expect((await out.next((m) => m.id === 2)).result.tools[0].description).toBe(TRICKY);
      child.stdin.write(request(3, 'tools/call', { name: 'echo', arguments: { text: TRICKY } }));
      const called = await out.next((m) => m.id === 3);
      // 到服务那头是原样的
      expect(service.frames.find((f) => f.kind === 'mcp_call').args).toEqual({ text: TRICKY });
      // 回到执行器这头也是原样的（回的那一行里两个字符照样没转义，读的人也只按 \n 切）
      expect(called.result.structuredContent).toEqual({ echo: { text: TRICKY } });
      expect(out.raw.some((l) => l.includes('\u2028') && l.includes('\u2029'))).toBe(true);
      // 行里单独一个 \r（JSON 的空白）不切行
      child.stdin.write(`{"jsonrpc":"2.0",\r"id":4,"method":"ping"}\n`);
      expect(await out.next((m) => m.id === 4)).toEqual({ jsonrpc: '2.0', id: 4, result: {} });
    });
  }

  it('探测用的最小 MCP 服务器（p3 mcp-stub）：带 U+2028 / U+2029 的请求有回应', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pd-lines-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const child = start(process.execPath, [MCP_STUB], { PALDOCK_PROBE_LOG: join(dir, 'probe.log') });
    const out = lines(child);
    child.stdin.write(request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: TRICKY, version: '0' } }));
    expect((await out.next((m) => m.id === 1)).result).toBeDefined();
    child.stdin.write(request(2, 'tools/list', {}));
    expect((await out.next((m) => m.id === 2)).result.tools).toBeDefined();
  });

  it('模拟 Claude：带 U+2028 / U+2029 的一句话原样读到（--replay-user-messages 回写的字一字不差）', async () => {
    // 工作目录给临时目录：模拟 Claude 活得够久会走默认那一轮，往工作目录写 mock-change.txt，不能落在仓库根
    const home = mkdtempSync(join(tmpdir(), 'pd-lines-'));
    cleanup.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
    const child = start(process.execPath, [MOCK_CLAUDE_PATH, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--replay-user-messages'], { CLAUDE_CONFIG_DIR: home }, home);
    const out = lines(child);
    child.stdin.write(`${JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'text', text: TRICKY }] } })}\n`);
    const replay = await out.next((m) => m.isReplay === true);
    expect(replay.message.content[0].text).toBe(TRICKY);
  });

  it('模拟 Codex app-server：带 U+2028 / U+2029 的请求有回应', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pd-lines-'));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const child = start(process.execPath, [MOCK_APP_SERVER_PATH, 'app-server', '--listen', 'stdio://'], { MOCK_CODEX_HOME: home, CODEX_HOME: home });
    const out = lines(child);
    child.stdin.write(`${JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: TRICKY, version: '0' }, capabilities: {} } })}\n`);
    expect((await out.next((m) => m.id === 1)).result).toMatchObject({ userAgent: expect.any(String) });
  });

  it('设备核对的转接（device-tee）：两个方向都一行一行原样转过去', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pd-lines-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const log = join(dir, 'tee.log');
    const target = { command: process.execPath, prefixArgs: ['-e', 'process.stdin.pipe(process.stdout)'] };
    const child = start(process.execPath, [DEVICE_TEE], { DEVCHECK_TEE_TARGET: JSON.stringify(target), DEVCHECK_TEE_LOG: log });
    const out = lines(child);
    const message = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: TRICKY }] } };
    child.stdin.write(`${JSON.stringify(message)}\n`);
    expect(await out.next()).toEqual(message);
    expect(out.raw).toEqual([JSON.stringify(message)]);
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('假执行器的 MCP 客户端（d-eval-mock withMcpServer）：经 MCP 桥调工具，带 U+2028 / U+2029 的结果原样拿到', async () => {
    const service = await fakeService(tempDir());
    cleanup.push(() => service.close());
    const { withMcpServer } = (await import(D_EVAL_MOCK)) as { withMcpServer(server: unknown, fn: (call: (tool: string, input: unknown) => Promise<any>) => Promise<unknown>): Promise<any> };
    const result = await withMcpServer({ command: process.execPath, args: [MCP_BRIDGE], env: { PALDOCK_IPC_PATH: service.path, PALDOCK_MCP_TOKEN: 'test-token' } }, (call) => call('echo', { text: TRICKY }));
    expect(result.structuredContent).toEqual({ echo: { text: TRICKY } });
  });
});
