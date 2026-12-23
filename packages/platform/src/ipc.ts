import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { MAX_FRAME_BYTES } from '@paldock/contracts';

/**
 * 本机 IPC 端点：Windows 用带随机后缀的命名管道（不落盘），
 * macOS / Linux 用数据根下的 Unix 域套接字（权限 0600）。不开 TCP 端口。
 */
/** macOS 的 sockaddr_un.sun_path 只有 104 字节（Linux 108），含结尾的 \0。 */
const MAX_SOCKET_PATH_BYTES = 103;

export function createIpcPath(dataRoot: string, platform = process.platform): string {
  if (platform === 'win32') return `\\\\.\\pipe\\paldock-${randomBytes(8).toString('hex')}`;
  const preferred = join(dataRoot, 'paldock.sock');
  if (Buffer.byteLength(preferred) <= MAX_SOCKET_PATH_BYTES) return preferred;
  // 数据根路径太长时退到 /tmp 下的短名字；文件权限仍是 0600，且连接要校验令牌
  const digest = createHash('sha256').update(dataRoot).digest('hex').slice(0, 12);
  return `/tmp/paldock-${digest}.sock`;
}

export function listenIpc(path: string, onConnection: (socket: Socket) => void): Promise<Server> {
  const isSocketFile = !path.startsWith('\\\\.\\pipe\\');
  // 上次异常退出可能遗留套接字文件；PID 锁已保证此时没有别的服务在用
  if (isSocketFile) rmSync(path, { force: true });
  const server = createServer(onConnection);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      if (isSocketFile) chmodSync(path, 0o600);
      resolve(server);
    });
  });
}

/** 32 字节随机令牌，base64url 编码后 43 个字符。只经父子进程消息传递，不写盘、不进环境变量。 */
export function createToken(): string {
  return randomBytes(32).toString('base64url');
}

export function tokensEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class FrameError extends Error {
  constructor(readonly kind: 'parse' | 'too_large') {
    super(kind === 'parse' ? '无法解析的帧' : '帧超过上限');
  }
}

/**
 * 执行器 stdout 一行的上限。执行器的一行里有整份工具输出、整段会话历史（Codex 的 thread/resume），比本机 IPC 的帧大得多，
 * 不共用 MAX_FRAME_BYTES；到了这个数说明输出失控，再收下去会占满内存。
 */
export const MAX_RUNTIME_FRAME_BYTES = 64 * 1024 * 1024;

/** 超过上限时写进这一轮的失败原因。 */
export const runtimeFrameTooLarge = (maxBytes: number): string => `执行器一次输出的内容太大（一行超过 ${Math.round(maxBytes / 1024 / 1024)} MB），PalDock 收不下，这一轮已停下`;

/**
 * 按行分隔的 JSON 帧，用于本机 IPC 和执行器的 stdio JSON-RPC；帧结构由 contracts 中的 schema 校验。
 * 无法解析的行报 `parse` 后跳过、继续处理后续行；缓冲超过上限报 `too_large` 并丢弃缓冲。
 * 是否断开由调用方决定：本机 IPC 两种都断开，执行器 stdout 只在超限时结束进程。
 */
export function readFrames(
  input: NodeJS.ReadableStream,
  onFrame: (frame: unknown) => void,
  onError: (error: FrameError) => void,
  maxBytes = MAX_FRAME_BYTES,
): void {
  // 没收完的那一行按块攒着，收到换行才拼：大的一行分成上千块到，每块都拼一次、从头找一次换行是平方级的
  let pending: string[] = [];
  let pendingBytes = 0;
  input.setEncoding('utf8');
  input.on('data', (chunk: string) => {
    let start = 0;
    for (let newline = chunk.indexOf('\n'); newline >= 0; newline = chunk.indexOf('\n', start)) {
      const line = pending.join('') + chunk.slice(start, newline);
      pending = [];
      pendingBytes = 0;
      start = newline + 1;
      if (line.length === 0) continue;
      let frame: unknown;
      try {
        frame = JSON.parse(line);
      } catch {
        onError(new FrameError('parse'));
        continue;
      }
      onFrame(frame);
    }
    if (start === chunk.length) return;
    const rest = chunk.slice(start);
    pending.push(rest);
    pendingBytes += Buffer.byteLength(rest);
    if (pendingBytes > maxBytes) {
      pending = [];
      pendingBytes = 0;
      onError(new FrameError('too_large'));
    }
  });
}

export function serializeFrame(frame: unknown): string {
  return `${JSON.stringify(frame)}\n`;
}

export function writeFrame(output: NodeJS.WritableStream, frame: unknown): void {
  output.write(serializeFrame(frame));
}
