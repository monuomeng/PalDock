#!/usr/bin/env node
// PalDock 对外 MCP 服务（试验）：给外部 MCP 客户端（Claude Desktop、claude CLI 等）用的 stdio MCP 服务器，
// 经本机 IPC 连到正在运行的 PalDock 本地服务。只做协议转换；工具列表、权限、审计全在服务端按令牌决定。
// 不依赖任何包，用 Node 直接运行。
//
// 环境变量：
//   PALDOCK_DATA_ROOT       PalDock 的数据根（本地服务在这里写 external-endpoint.json，记着本次启动的 IPC 端点）
//   PALDOCK_EXTERNAL_TOKEN  在 PalDock「设置 → 对外接口」里生成的令牌（pdx_ 开头）
// PalDock 重启后管道名会变：每次连接都重新读端点文件，断开后下一次调用自动重连。
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';

const SCHEMA_VERSION = 1;
const ENDPOINT_FILE = 'external-endpoint.json';
const dataRoot = process.env.PALDOCK_DATA_ROOT;
const token = process.env.PALDOCK_EXTERNAL_TOKEN;
if (!dataRoot || !token) {
  process.stderr.write('PalDock 对外 MCP 服务缺少 PALDOCK_DATA_ROOT 或 PALDOCK_EXTERNAL_TOKEN\n');
  process.exit(1);
}

const out = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => out({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => out({ jsonrpc: '2.0', id, error: { code, message } });

/**
 * 按行收一条条 JSON：只按 \n 切，行尾多出的 \r 由 JSON.parse 当空白。
 * 不用 readline：Node 24 的 readline 把没转义的 U+2028 / U+2029 也当换行（单独的 \r 也切），
 * 而 JSON.stringify 不转义这两个字符，参数里带了就会把一条请求切成两半、再也没人回。
 * 流结束时没收尾的半行也交出去（和 readline 一样）。
 */
function onLines(stream, handle) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      handle(line);
    }
  });
  stream.on('end', () => {
    const rest = buffer;
    buffer = '';
    if (rest) handle(rest);
  });
}

// ---- 与本地服务的连接（按需建立，断开后下次调用重连）----
let nextId = 0;
let connection;

function open() {
  let endpoint;
  try {
    endpoint = JSON.parse(readFileSync(join(dataRoot, ENDPOINT_FILE), 'utf8'));
  } catch {
    return Promise.reject(new Error('PalDock 没有在运行（找不到本地服务的端点），请先打开 PalDock'));
  }
  return new Promise((resolve, reject) => {
    const pending = new Map();
    const socket = connect(endpoint.ipcPath);
    let welcomed = false;
    const conn = {
      request(frame) {
        const id = `x${++nextId}`;
        return new Promise((res, rej) => {
          pending.set(id, { resolve: res, reject: rej });
          socket.write(`${JSON.stringify({ ...frame, id })}\n`);
        });
      },
    };
    socket.on('connect', () => socket.write(`${JSON.stringify({ kind: 'mcp_hello', schemaVersion: SCHEMA_VERSION, token })}\n`));
    socket.on('error', () => {});
    socket.on('close', () => {
      if (connection === promise) connection = undefined;
      if (!welcomed) reject(new Error('PalDock 拒绝了连接：令牌无效、已作废，或 PalDock 已退出'));
      for (const { reject: rej } of pending.values()) rej(new Error('与 PalDock 的连接已断开'));
      pending.clear();
    });
    onLines(socket, (line) => {
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        return;
      }
      if (frame.kind === 'welcome') {
        welcomed = true;
        resolve(conn);
      } else if (frame.kind === 'result' && pending.has(frame.id)) {
        const { resolve: res, reject: rej } = pending.get(frame.id);
        pending.delete(frame.id);
        if (frame.ok) res(frame.value);
        else rej(Object.assign(new Error(frame.error.message), { code: frame.error.code }));
      }
    });
  });
}

/** 当前这条连接（建立中或已建立）；断开时清空，下次调用重连。 */
let promise;
async function request(frame) {
  if (!connection) {
    promise = open();
    connection = promise;
    promise.catch(() => {
      if (connection === promise) connection = undefined;
    });
  }
  const conn = await connection;
  return conn.request(frame);
}

// ---- MCP（stdio，按行分隔的 JSON-RPC）----
async function handle(message) {
  const { id, method, params } = message;
  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'paldock-external', version: '0.1.0' },
        instructions:
          'PalDock 本机助手的对外接口（试验）：先 list_projects，再 list_sessions，用 send_message 给协调助手说话、read_messages 读回复，list_tasks / get_task 看任务进度。' +
          '没有审批、确认计划、写文件的工具：这些要用户在 PalDock 桌面上做。',
      });
    case 'tools/list':
      try {
        return reply(id, { tools: await request({ kind: 'mcp_list' }) });
      } catch (error) {
        return fail(id, -32000, error.message);
      }
    case 'tools/call':
      try {
        const value = await request({ kind: 'mcp_call', tool: String(params?.name ?? ''), args: params?.arguments ?? {} });
        return reply(id, {
          content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
          structuredContent: value && typeof value === 'object' && !Array.isArray(value) ? value : { result: value },
        });
      } catch (error) {
        return reply(id, { content: [{ type: 'text', text: error.message }], isError: true });
      }
    case 'ping':
      return reply(id, {});
    default:
      return fail(id, -32601, `method not found: ${method}`);
  }
}

onLines(process.stdin, (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined || message.id === null) return; // 通知不回
  handle(message).catch((error) => fail(message.id, -32603, error.message));
});
process.stdin.on('end', () => process.exit(0));
