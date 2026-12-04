import { mkdtempSync, rmSync } from 'node:fs';
import type { Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCHEMA_VERSION, type PersistentEvent } from '@paldock/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { createIpcPath, listenIpc, readFrames, writeFrame } from './ipc.js';
import { IpcClient, NOT_SENT, OUTCOME_UNKNOWN } from './ipc-client.js';

const event = (seq: number, attempt: number) => ({
  schemaVersion: SCHEMA_VERSION,
  seq,
  aggregateId: 'run_1',
  occurredAt: '2026-12-04T03:02:12.000Z',
  type: 'run.created',
  payload: { subtaskId: 'sub_1', runtime: 'codex', attempt },
});

let dir: string;
let server: Server | undefined;
const sockets: Socket[] = [];

/** 一个假的服务端：握手回 welcome，之后按 onCommand 回帧。 */
async function fakeService(onCommand: (socket: Socket, id: string, name: string) => void) {
  dir = mkdtempSync(join(tmpdir(), 'paldock-ipc-client-'));
  const path = createIpcPath(dir);
  server = await listenIpc(path, (socket) => {
    sockets.push(socket);
    readFrames(socket, (raw) => {
      const frame = raw as { kind: string; id: string; name: string };
      if (frame.kind === 'hello') writeFrame(socket, { kind: 'welcome', schemaVersion: SCHEMA_VERSION, serviceVersion: 'test', headSeq: 0 });
      if (frame.kind === 'command') onCommand(socket, frame.id, frame.name);
    });
  });
  return path;
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe('IPC 客户端', () => {
  it('过不了契约的帧跳过并报出来，连接不断（2026-12-04：开工会那一轮 attempt 为负的 run.created 让桌面一直「IPC 未连接」）', async () => {
    const path = await fakeService((socket, id) => {
      // 一条过不了契约的事件（attempt 为 0）、一条正常的事件、一个格式不对的结果帧
      writeFrame(socket, { kind: 'event', event: event(5, 0) });
      writeFrame(socket, { kind: 'event', event: event(6, -1) });
      writeFrame(socket, { kind: 'result', id, ok: 'yes' });
    });
    const received: PersistentEvent[] = [];
    const problems: string[] = [];
    let disconnects = 0;
    const client = new IpcClient((e) => received.push(e), undefined, { onInvalidFrame: (p) => problems.push(p), onDisconnect: () => disconnects++ });
    await client.connect(path, 'token');
    await expect(client.request('focus.get', {})).rejects.toThrow('服务返回的结果格式不对');
    expect(received.map((e) => e.seq)).toEqual([6]);
    expect(problems).toEqual(['event run.created #5 event.payload.attempt:custom', 'result ok:invalid_union']);
    expect(disconnects).toBe(0);
    await client.close();
    // 自己关的不算断开
    expect(disconnects).toBe(0);
  });

  it('超长的一行只丢掉这一行，后面的帧照常收，连接不断', async () => {
    const path = await fakeService((socket) => {
      socket.write(`{"kind":"event","pad":"${'x'.repeat(1_500_000)}"}\n`);
      writeFrame(socket, { kind: 'event', event: event(7, 1) });
    });
    const received: PersistentEvent[] = [];
    const problems: string[] = [];
    const client = new IpcClient((e) => received.push(e), undefined, { onInvalidFrame: (p) => problems.push(p) });
    await client.connect(path, 'token');
    void client.request('focus.get', {}).catch(() => {});
    await new Promise<void>((resolve) => {
      const wait = () => (received.length > 0 ? resolve() : setTimeout(wait, 10));
      wait();
    });
    expect(received.map((e) => e.seq)).toEqual([7]);
    expect(problems[0]).toBe('frame too_large');
    await client.close();
  });

  it('断开时用户看到的话：发出去还没回的写「可能已经生效」，断开后再点的写「没有发出去」', async () => {
    const path = await fakeService((socket) => setTimeout(() => socket.destroy(), 20));
    let disconnected!: () => void;
    const gone = new Promise<void>((resolve) => (disconnected = resolve));
    const client = new IpcClient(() => {}, undefined, { onDisconnect: () => disconnected() });
    await client.connect(path, 'token');
    await expect(client.request('plan.confirm', { planId: 'plan_1', expectedVersion: 0 })).rejects.toMatchObject({ code: 'unavailable', message: OUTCOME_UNKNOWN });
    await gone;
    await expect(client.request('task.list', {})).rejects.toMatchObject({ code: 'unavailable', message: NOT_SENT });
  });

  it('握手之后服务端断开：通知调用方（主进程据此重连），重连时带上收到的最后一个序号', async () => {
    const hellos: unknown[] = [];
    const path = await fakeService((socket) => {
      writeFrame(socket, { kind: 'event', event: event(9, 1) });
      setTimeout(() => socket.destroy(), 20);
    });
    server!.on('connection', (socket) => readFrames(socket, (raw) => (raw as { kind: string }).kind === 'hello' && hellos.push(raw)));
    let disconnected!: () => void;
    const gone = new Promise<void>((resolve) => (disconnected = resolve));
    const client = new IpcClient(() => {}, undefined, { onDisconnect: () => disconnected() });
    await client.connect(path, 'token');
    await client.request('focus.get', {}).catch(() => {});
    await gone;
    await client.connect(path, 'token');
    expect(hellos.at(-1)).toMatchObject({ kind: 'hello', afterSeq: 9 });
    await client.close();
  });
});
