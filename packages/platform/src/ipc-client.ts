import { connect, type Socket } from 'node:net';
import {
  CodedError,
  SCHEMA_VERSION,
  ServerFrame,
  type CommandArgsOf,
  type CommandName,
  type CommandResultOf,
  type EphemeralEvent,
  type PersistentEvent,
} from '@paldock/contracts';
import { readFrames, writeFrame } from './ipc.js';
import { PendingRequests } from './pending-requests.js';

/** 连接断了、请求没发出去（桌面直接给用户看）。 */
export const NOT_SENT = '和本地服务的连接断了，这一步没有发出去。连上后再试一次。';
/** 请求发出去了、结果没回来连接就断了：服务那边可能已经做了。 */
export const OUTCOME_UNKNOWN = '和本地服务的连接断了，这一步可能已经生效，也可能没有。连上后页面会自动刷新，先看状态再决定要不要再做一次。';

/**
 * 本机 IPC 客户端（Electron 主进程使用）。同一个实例可在服务重启后用新的管道名和令牌重连：
 * 它记住最后收到的持久事件序号，重连时由服务端先补发断线期间的事件，connect() 返回时已追上。
 * 首次连接不补发历史，从服务端告知的 headSeq 开始。
 */
export class IpcClient {
  private socket: Socket | undefined;
  private readonly pending = new PendingRequests();
  private lastSeq: number | undefined;
  private closing = false;

  constructor(
    private readonly onEvent: (event: PersistentEvent) => void,
    /** 临时事件（流式输出片段），断线期间的不补发。 */
    private readonly onEphemeral: (event: EphemeralEvent) => void = () => {},
    private readonly hooks: {
      /** 握手完成后连接断了（服务退出、或服务还在但连接没了）：调用方决定要不要重连。 */
      onDisconnect?: () => void;
      /** 收到过不了契约的帧：跳过这一帧、不断开连接，只报帧的种类、事件类型、序号和字段路径（不带值）。 */
      onInvalidFrame?: (problem: string) => void;
    } = {},
  ) {}

  /** 握手完成且补发结束后 resolve；握手前连接被关闭（令牌错误、超时、版本不符）则 reject。 */
  connect(path: string, token: string): Promise<void> {
    return new Promise((resolve, reject) => {
      let welcomed = false;
      const socket = connect(path);
      this.socket = socket;
      // 常驻的 error 监听：服务崩溃时的 ECONNRESET / EPIPE 只导致 close，不变成未捕获异常
      socket.on('error', (error) => {
        if (!welcomed) reject(error);
      });
      socket.once('connect', () => {
        const resume = this.lastSeq === undefined ? {} : { afterSeq: this.lastSeq };
        writeFrame(socket, { kind: 'hello', schemaVersion: SCHEMA_VERSION, token, client: 'desktop-main', ...resume });
      });
      socket.on('close', () => {
        if (!welcomed) reject(new Error('IPC 握手未完成即断开'));
        this.pending.rejectAll(new CodedError('unavailable', OUTCOME_UNKNOWN));
        // 自己 close() 的不算；换了新连接后旧连接的关闭也不算
        if (welcomed && this.socket === socket && !this.closing) this.hooks.onDisconnect?.();
      });
      readFrames(
        socket,
        (raw) => {
          const parsed = ServerFrame.safeParse(raw);
          if (!parsed.success) {
            // 2026-12-04：开工会那一轮的 run.created 过不了契约，以前这里直接断开连接，之后整个界面都是「IPC 未连接」
            if (welcomed) return this.skipInvalid(raw, parsed.error.issues);
            return socket.destroy();
          }
          const frame = parsed.data;
          if (frame.kind === 'welcome') {
            this.lastSeq ??= frame.headSeq;
            welcomed = true;
            resolve();
          } else if (frame.kind === 'event') {
            this.lastSeq = Math.max(this.lastSeq ?? 0, frame.event.seq);
            this.onEvent(frame.event);
          } else if (frame.kind === 'ephemeral') {
            this.onEphemeral(frame.event);
          } else if (frame.kind === 'result') {
            if (frame.ok) this.pending.resolve(frame.id, frame.value);
            else this.pending.reject(frame.id, new CodedError(frame.error.code, frame.error.message));
          }
        },
        // 握手前坏帧就断开；握手后一行解析不了或超长只跳过这一行（超长的那个请求由服务端改回错误结果，见 local-service 的 send）
        (error) => (welcomed ? this.hooks.onInvalidFrame?.(`frame ${error.kind}`) : socket.destroy()),
      );
    });
  }

  request<N extends CommandName>(name: N, args: CommandArgsOf<N>): Promise<CommandResultOf<N>> {
    const socket = this.socket;
    if (!socket || socket.destroyed) return Promise.reject(new CodedError('unavailable', NOT_SENT));
    return this.pending.add((id) => writeFrame(socket, { kind: 'command', id, name, args })) as Promise<CommandResultOf<N>>;
  }

  /** 换了一份数据（从头开始、恢复备份、换数据文件夹）：旧的事件序号对新库没意义，下次连接从新库的最后一条开始。 */
  forgetSeq(): void {
    this.lastSeq = undefined;
  }

  /** 等连接真正关闭后再返回，之后不会再收到任何事件。 */
  async close(): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.destroyed) return;
    this.closing = true;
    try {
      await new Promise<void>((resolve) => socket.destroy().once('close', () => resolve()));
    } finally {
      this.closing = false;
    }
  }

  /**
   * 跳过一帧过不了契约的：事件照样往前记序号（重连补发不会再发它），结果帧让对应的请求失败，临时事件直接丢。
   * 报的内容只有帧的种类、事件类型、序号和字段路径、错误码。
   */
  private skipInvalid(raw: unknown, issues: readonly { path: readonly PropertyKey[]; code: string }[]): void {
    const frame = (raw ?? {}) as { kind?: unknown; id?: unknown; event?: { type?: unknown; seq?: unknown } };
    const seq = typeof frame.event?.seq === 'number' ? frame.event.seq : undefined;
    if (frame.kind === 'event' && seq !== undefined) this.lastSeq = Math.max(this.lastSeq ?? 0, seq);
    if (frame.kind === 'result' && typeof frame.id === 'string') this.pending.reject(frame.id, new CodedError('internal', '服务返回的结果格式不对'));
    const what = [String(frame.kind), typeof frame.event?.type === 'string' ? frame.event.type : '', seq === undefined ? '' : `#${seq}`].filter(Boolean).join(' ');
    this.hooks.onInvalidFrame?.(`${what} ${issues.map((i) => `${i.path.map(String).join('.')}:${i.code}`).join(', ')}`);
  }
}
