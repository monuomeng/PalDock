// 库里有过不了契约的事件行时重连补发（2026-12-04：开工会那一轮 attempt 为负的 run.created；
// 以前补发读到它会抛错，抛在连接回调里让服务退出，重启后主进程带着序号再连上来又会崩）。
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCHEMA_VERSION, type PersistentEvent } from '@paldock/contracts';
import { LocalService } from '@paldock/local-service';
import { IpcClient, createIpcPath, createToken } from '@paldock/platform';
import { CodexAdapter, MOCK_APP_SERVER_PATH } from '@paldock/runtime-codex';
import { openStore } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let root: string;
let dataRoot: string;
let service: LocalService | undefined;
const logs: string[] = [];

async function start() {
  const ipcPath = createIpcPath(dataRoot);
  const token = createToken();
  service = await LocalService.start({
    dataRoot,
    ipcPath,
    token,
    runtime: new CodexAdapter({ configuredPath: MOCK_APP_SERVER_PATH, extraEnv: { MOCK_CODEX_HOME: join(root, 'mock-home') } }),
    log: (message) => logs.push(message),
  });
  return { ipcPath, token };
}

/** 绕过 EventLog 直接写一行事件（模拟 ux.3 已经写进他库里的那种行）。 */
async function insertRaw(type: string, payload: object): Promise<number> {
  const store = await openStore(dataRoot);
  try {
    const sql = `INSERT INTO events (aggregate_id, type, payload, schema_version, occurred_at) VALUES ('run_x', ?, ?, ?, ?) RETURNING seq`;
    return store.db.get<{ seq: number }>(sql, type, JSON.stringify(payload), SCHEMA_VERSION, new Date().toISOString())!.seq;
  } finally {
    store.close();
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'paldock-bad-event-'));
  dataRoot = join(root, 'data');
  mkdirSync(dataRoot);
  logs.length = 0;
});

afterEach(async () => {
  await service?.stop();
  service = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe('库里有过不了契约的事件', () => {
  it('重连补发跳过那一行、记日志，后面的事件照常补发，服务不退出', async () => {
    const received: PersistentEvent[] = [];
    const client = new IpcClient((e) => received.push(e));
    const first = await start();
    await client.connect(first.ipcPath, first.token);
    await client.close();
    await service!.stop();
    service = undefined;

    const bad = await insertRaw('run.created', { subtaskId: 'sub_x', runtime: 'codex', attempt: 0 });
    const good = await insertRaw('task.member_renamed', { memberId: 'mem_x' });

    const { ipcPath, token } = await start();
    await client.connect(ipcPath, token);
    expect(received.map((e) => e.seq)).toContain(good);
    expect(received.map((e) => e.seq)).not.toContain(bad);
    expect(logs).toContain(`event not sendable: run.created #${bad} payload.attempt:custom`);
    // 服务还活着，命令照常
    await expect(client.request('focus.get', {})).resolves.toBeDefined();
    await client.close();
  });
});
