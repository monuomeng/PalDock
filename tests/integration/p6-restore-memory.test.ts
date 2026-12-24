/**
 * 只换回数据库、项目记忆还是现在的（升级前自动备份里没有记忆）：备份那时排着的写入、备份以后忘掉和清掉的（P6-02 第 7 条）。
 * 垫片用假进程（和 memshim.py 同一套协议，数据落文件），由真的 MemoryHost 看管。
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryService, voidAfterRestore } from '@paldock/application';
import type { MemoryEnginePort } from '@paldock/contracts';
import { MemoryHost } from '@paldock/platform';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const FAKE = fileURLToPath(new URL('../../apps/desktop/memory/fake-memshim.mjs', import.meta.url));
const SECRET = '老板的生日是五月';
const own = { source: 'own_words' as const, channel: 'desk' as const };

let dir: string;
let store: Store;
let service: MemoryService;
let host: MemoryHost;
let offline = false;
let ws: string;
const upstream = () => {
  const file = join(dir, 'memory', `proj-${ws}.json`);
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')).items as { mem_id: string; text: string }[]).map((i) => i.text) : [];
};
async function open(): Promise<void> {
  store = await openStore(dir);
  host = new MemoryHost({ launch: { file: process.execPath, args: [FAKE], env: { PATH: process.env.PATH } }, root: join(dir, 'memory') });
  const engine: MemoryEnginePort = {
    call: async (method, params, ms) => (offline ? { ok: false, code: 'unavailable', message: '拔线了' } : host.call(method, params, ms)),
    state: () => host.state(),
    retry: () => host.retry(),
    backups: (p) => host.backups(p),
    dropBackups: (p) => host.dropBackups(p),
  } as MemoryEnginePort;
  service = new MemoryService({ store, engine, publish: () => {} });
}
async function close(): Promise<void> {
  await service.stop();
  await host.stop();
  store.close();
}
/** 退出，抄一份数据库（只有库），再打开。 */
async function backup(): Promise<void> {
  await close();
  copyFileSync(join(dir, 'paldock.db'), join(dir, 'old.db'));
  await open();
}
/** 换回那份库，记忆文件不动，和启动时一样先作废。 */
async function restoreDatabase(): Promise<void> {
  await close();
  for (const f of ['paldock.db-wal', 'paldock.db-shm']) rmSync(join(dir, f), { force: true });
  copyFileSync(join(dir, 'old.db'), join(dir, 'paldock.db'));
  await open();
  store.transaction(() => void voidAfterRestore(store, new Date(), store.restores.lastRecordAt()));
}
const shown = async () => {
  const listed = await service.list(ws);
  return 'items' in listed ? listed.items.map((i) => [i.status, i.text]) : listed;
};

beforeEach(async () => {
  offline = false;
  dir = mkdtempSync(join(tmpdir(), 'paldock-恢复记忆-'));
  mkdirSync(join(dir, 'memory'));
  await open();
  ws = store.tasks.ensureWorkspace('商城后台', 'D:/a').id;
});
afterEach(async () => {
  await close();
  rmSync(dir, { recursive: true, force: true });
});

const NOTE = '备份那时有 1 条话排着要记进项目记忆，不确定你后来忘掉没有，没有记。还要的话再说一次。';
const notes = () => store.db.all<{ body: string }>(`SELECT body FROM messages WHERE role = 'system' AND body LIKE '%项目记忆%'`).map((m) => m.body);

describe('备份那时有一条还排着没写', () => {
  beforeEach(async () => {
    store.coordinator.createMainSession(ws, '主对话');
    offline = true;
    service.remember(ws, SECRET, own);
    await backup();
    offline = false;
  });

  it('后来写进去了、没忘：还是那一条', async () => {
    await service.drain(ws);
    await restoreDatabase();
    expect(await service.drain(ws)).toBe(true);
    expect([upstream(), await shown(), notes()]).toEqual([[SECRET], [['active', SECRET]], []]);
  });

  const gone = {
    '写进去又忘掉': async () => {
      await service.drain(ws);
      service.forget(ws, [store.memory.itemsOf(ws)[0]!.id], 'user');
      await service.drain(ws);
    },
    '没写进去就忘掉（记忆进程没见过它）': async () => {
      service.forget(ws, [store.memory.itemsOf(ws)[0]!.id], 'user');
      await service.drain(ws);
    },
    '写进去，后来清掉了这个项目的记忆（做过的编号也没了）': async () => {
      await service.drain(ws);
      await service.clearProject(ws);
    },
  };
  for (const [what, act] of Object.entries(gone))
    it(`后来${what}：不写回来，说一句、不带正文；他再说一遍照常记`, async () => {
      await act();
      expect(upstream()).toEqual([]);
      await restoreDatabase();
      // 记忆进程还没好：先留着，页面上也不露出来
      offline = true;
      expect(await service.drain(ws)).toBe(false);
      expect(await shown()).toEqual([]);
      offline = false;
      expect(await service.drain(ws)).toBe(true);
      expect([upstream(), await shown(), store.memory.itemsOf(ws), notes()]).toEqual([[], [], [], [NOTE]]);
      service.hostRemember(ws, store.coordinator.mainSessions(ws)[0]!.sessionId, SECRET, 'Fact', 'desk', 1);
      await service.drain(ws);
      expect(upstream()).toEqual([SECRET]);
    });
});

it('备份那时排着一次改口，后来改成了又整个忘掉：都不回来；排着的忘掉照做', async () => {
  const a = service.remember(ws, '端口是 3000', own);
  const c = service.remember(ws, '不支持 IE', own);
  await service.drain(ws);
  offline = true;
  const b = service.correct(ws, a.id, '端口是 4000', own);
  service.forget(ws, [c.id], 'user');
  await backup();
  offline = false;
  await service.drain(ws);
  service.forget(ws, [a.id, b.id], 'user');
  await service.drain(ws);
  await restoreDatabase();
  expect(await service.drain(ws)).toBe(true);
  expect([upstream(), await shown()]).toEqual([[], []]);
  expect(store.memory.itemsOf(ws).map((i) => i.id)).toEqual([a.id]);
});
