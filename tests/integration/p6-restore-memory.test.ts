/**
 * 只换回数据库、项目记忆还是现在的（升级前自动备份里没有记忆）：备份那时排着的写入、备份以后忘掉和清掉的、备份以后新记的（P6-02 第 7 条）。
 * 垫片用假进程（和 memshim.py 同一套协议，数据落文件），由真的 MemoryHost 看管。
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MEMORY_FAULT, MemoryService, restoreNotice, voidAfterRestore } from '@paldock/application';
import type { MemoryEnginePort } from '@paldock/contracts';
import { MemoryHost } from '@paldock/platform';
import { memoryAfterRestore, openStore, restoreBackup, restoreOpened, type Store } from '@paldock/storage-sqlite';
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
let logged: string[];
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
  service = new MemoryService({ store, engine, publish: () => {}, log: (line) => logged.push(line) });
}
async function close(): Promise<void> {
  await service.stop();
  await host.stop();
  store.close();
}
const BACKUP = 'manual-2026-12-22T02-00-00-000Z';
const REPLACED = 'before-restore-2026-12-24T10-00-00-000Z';
/** 退出，抄一份数据库（只有库），再打开。 */
async function backup(): Promise<void> {
  await close();
  mkdirSync(join(dir, 'backups', BACKUP), { recursive: true });
  copyFileSync(join(dir, 'paldock.db'), join(dir, 'backups', BACKUP, 'paldock.db'));
  await open();
}
/** 换回那份库，记忆文件不动，和启动时一样先作废。replaced：打开之前对换下来的那份做点什么。假垫片的文件不叫 .db，有哪个项目直接给。 */
async function restoreDatabase(replaced?: (file: string) => void, projects = [ws]): Promise<void> {
  await close();
  await restoreBackup(dir, { backup: BACKUP, stamp: '2026-12-24T10-00-00-000Z' });
  replaced?.(join(dir, 'backups', REPLACED, 'paldock.db'));
  const memory = { ...memoryAfterRestore(dir), projects };
  await open();
  store.transaction(() => void voidAfterRestore(store, new Date(), store.restores.lastRecordAt(), null, {}, memory));
  restoreOpened(dir);
}
const shown = async () => {
  const listed = await service.list(ws);
  return 'items' in listed ? listed.items.map((i) => [i.status, i.text]) : listed;
};

beforeEach(async () => {
  offline = false;
  logged = [];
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
      expect(await shown()).toEqual({ unavailable: '项目记忆这会儿读不到' });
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
  expect(store.memory.itemsOf(ws)).toEqual([]);
});

describe('备份以后记的、改的、忘的：和记忆文件对一遍', () => {
  const card = () => restoreNotice(store)!.lines.filter((l) => l.includes('记忆'));
  const sources = async () => (await service.page(ws)).items.map((i) => [i.text, i.status, i.sourceText]);
  const SAID = '你在桌面说的';
  const RECOVERED = '恢复数据时从记忆文件里补回来的，原来在哪说的没有记下';
  let old: { id: string };
  beforeEach(async () => {
    old = service.remember(ws, '端口是 3000', own);
    service.remember(ws, '不支持 IE', own);
    await service.drain(ws);
    await backup();
  });

  it('新记的、改口的补回来，写明是恢复时补的，被顶掉的成历史；重启不再对；补回来的照常查得到、改得了、忘得掉', async () => {
    service.remember(ws, '周五下午不发版', own);
    service.correct(ws, old.id, '端口是 4000', own);
    await service.drain(ws);
    await restoreDatabase();
    expect(card()).toEqual(['还有 1 个项目的记忆没和记忆文件对完，对完之前助手先不用这几个项目的记忆。']);
    expect(await sources()).toEqual([['端口是 4000', 'active', RECOVERED], ['周五下午不发版', 'active', RECOVERED], ['不支持 IE', 'active', SAID], ['端口是 3000', 'superseded', SAID]]);
    expect(card()).toEqual(['有 2 条项目记忆这份数据里没有、记忆文件里有，补回来了，在「项目」页「记忆」里写着是恢复时补的。']);
    await close();
    await open();
    expect(store.restores.memoryToCheck()).toEqual([]);
    expect(await service.drain(ws)).toBe(true);
    expect(card()).toHaveLength(1);
    const found = await service.recall(ws, '端口是多少');
    expect(found).toMatchObject({ items: [{ text: '端口是 4000', source: 'recovered' }] });
    const [port] = (found as { items: { id: string }[] }).items;
    const next = service.correct(ws, port!.id, '端口是 5000', own);
    await service.drain(ws);
    service.forget(ws, [next.id, port!.id], 'user');
    await service.drain(ws);
    expect(upstream().sort()).toEqual(['不支持 IE', '周五下午不发版', '端口是 3000'].sort());
  });

  it('忘干净了的：不回来，留墓碑；说明卡写去掉几条', async () => {
    service.forget(ws, [old.id], 'user');
    await service.drain(ws);
    await restoreDatabase();
    expect(await sources()).toEqual([['不支持 IE', 'active', SAID]]);
    expect(store.memory.isTombstoned(old.id)).toBe(true);
    expect(card()).toEqual(['有 1 条项目记忆后来忘掉了、或者记忆文件里已经没有了，去掉了。']);
  });

  it('忘掉了、文件里还没清干净的（备份里有的和后来才记的）：当场不显示，记忆进程好了接着清，不补回来', async () => {
    const late = service.remember(ws, SECRET, own);
    await service.drain(ws);
    offline = true;
    service.forget(ws, [old.id, late.id], 'user');
    await service.drain(ws);
    await restoreDatabase();
    expect(store.memory.getItem(old.id)!.status).toBe('unclean');
    expect(await service.list(ws)).toEqual({ unavailable: '项目记忆这会儿读不到' });
    offline = false;
    await service.tick();
    expect(await sources()).toEqual([['不支持 IE', 'active', SAID]]);
    expect(upstream()).toEqual(['不支持 IE']);
    expect(store.memory.uncleanTombstones()).toEqual([]);
    expect(card()).toEqual(['有 1 条项目记忆后来忘掉了、或者记忆文件里已经没有了，去掉了。']);
  });

  it('换下来的库读不出来：分不清忘掉过没有，照样补，说明卡单说一句', async () => {
    const late = service.remember(ws, SECRET, own);
    await service.drain(ws);
    offline = true;
    service.forget(ws, [late.id], 'user');
    await service.drain(ws);
    await restoreDatabase((file) => writeFileSync(file, '坏了'));
    offline = false;
    await service.tick();
    expect(upstream()).toContain(SECRET);
    expect(card()).toEqual([expect.stringContaining('有 1 条项目记忆这份数据里没有'), '补回来的这 1 条分不清之前有没有忘掉过，到「项目」页「记忆」里看一眼。']);
  });

  it('恢复以后、还没对完就又记了、忘了：新记的写一次，忘的照忘，都不当成多出来的', async () => {
    offline = true;
    await restoreDatabase();
    service.remember(ws, '新记的一条', own);
    service.forget(ws, [old.id], 'user');
    expect(await service.drain(ws)).toBe(false);
    offline = false;
    await service.drain(ws);
    expect(await sources()).toEqual([['新记的一条', 'active', SAID], ['不支持 IE', 'active', SAID]]);
    expect(upstream().sort()).toEqual(['不支持 IE', '新记的一条'].sort());
    expect(card()).toEqual([]);
  });

  it('还没对完又恢复了一次、清掉了这个项目的记忆：各按最后一次的算', async () => {
    service.remember(ws, '周五下午不发版', own);
    await service.drain(ws);
    offline = true;
    await restoreDatabase();
    store.transaction(() => void voidAfterRestore(store, new Date(), null, null, {}, { projects: [ws], forgotten: [], unsure: false }));
    expect(store.restores.memoryToCheck()).toEqual([ws]);
    offline = false;
    await service.clearProject(ws);
    await service.tick();
    expect([await sources(), upstream(), card()]).toEqual([[], [], []]);
  });
});

describe('记忆文件里有读不出来的条目（监督在 1faf055 上量出来的：一条就让整个项目的记忆一直对不完）', () => {
  const memoryLines = () => restoreNotice(store)!.lines.filter((l) => l.includes('记忆'));
  const texts = async (id: string) => {
    const listed = await service.list(id);
    return 'items' in listed ? listed.items.map((i) => [i.text, i.kind]) : listed;
  };
  type Raw = Record<string, unknown>;
  /** 一号项目的记忆文件改掉几条：按正文找，改哪几个字段。 */
  const damage = (changes: Record<string, Raw>) => {
    const file = join(dir, 'memory', `proj-${ws}.json`);
    const data = JSON.parse(readFileSync(file, 'utf8')) as { items: Raw[] };
    for (const [text, change] of Object.entries(changes)) Object.assign(data.items.find((i) => i.text === text)!, change);
    writeFileSync(file, JSON.stringify(data));
  };
  let second: string;
  beforeEach(async () => {
    second = store.tasks.ensureWorkspace('官网', 'D:/b').id;
    service.remember(ws, '端口是 3000', own);
    service.remember(second, '首页用蓝色', own);
    await service.tick();
    await backup();
    service.remember(ws, '周五下午不发版', own, 'Decision');
    service.remember(ws, '不支持 IE', own, 'Decision');
    service.remember(second, '页脚写备案号', own);
    await service.tick();
  });
  const restore = () => restoreDatabase(undefined, [ws, second]);

  it('没有类别：当事实补回来，两个项目都对完，查得到', async () => {
    damage({ '不支持 IE': { kind: null } });
    await restore();
    await service.tick();
    expect(await texts(ws)).toEqual([['不支持 IE', 'Fact'], ['周五下午不发版', 'Decision'], ['端口是 3000', 'Fact']]);
    expect(await texts(second)).toEqual([['页脚写备案号', 'Fact'], ['首页用蓝色', 'Fact']]);
    expect([await service.recall(ws, '不支持 IE'), logged]).toMatchObject([{ items: [{ text: '不支持 IE' }] }, []]);
    expect(memoryLines()).toEqual([expect.stringContaining('有 3 条项目记忆这份数据里没有')]);
  });

  it('缺正文、状态不认识：那几条不补、卡上写几条，别的照补；读不出来的不当成文件里没有', async () => {
    const kept = store.memory.itemsOf(ws).find((r) => r.kind === 'Fact')!.id;
    damage({ '端口是 3000': { state: '??' }, '不支持 IE': { text: null } });
    await restore();
    await service.tick();
    expect(await texts(ws)).toEqual([['周五下午不发版', 'Decision'], ['端口是 3000', 'Fact']]);
    expect(store.memory.getItem(kept)!.status).toBe('active');
    expect(memoryLines()).toEqual([expect.stringContaining('有 2 条项目记忆这份数据里没有'), '记忆文件里有 1 条读不出来，没补，文件没有动。']);
  });

  it('连编号都没有：说不准是不是库里那条，库里的不去掉', async () => {
    const kept = store.memory.itemsOf(ws).find((r) => r.kind === 'Fact')!.id;
    damage({ '端口是 3000': { mem_id: null } });
    await restore();
    await service.tick();
    expect([store.memory.getItem(kept)!.status, store.restores.memoryToCheck()]).toEqual(['active', []]);
    expect(memoryLines()).toEqual([expect.stringContaining('有 3 条项目记忆这份数据里没有'), '记忆文件里有 1 条读不出来，没补，文件没有动。']);
  });

  it('一个项目出错：记一笔日志，别的项目照对，没清干净的照清；查它回「暂时用不了」和原因，不往外抛；好了自己接上', async () => {
    offline = true;
    const late = store.memory.itemsOf(second).find((r) => r.status === 'active')!;
    service.forget(second, [late.id], 'user');
    await restore();
    offline = false;
    const { recover } = store.memory;
    store.memory.recover = (id, items) => {
      if (id === ws) throw new Error('库这会儿写不进去');
      return recover.call(store.memory, id, items);
    };
    await service.tick();
    expect(logged).toEqual([`memory: drain of ${ws} failed: 库这会儿写不进去`]);
    expect([store.restores.memoryToCheck(), store.memory.uncleanTombstones()]).toEqual([[ws], []]);
    expect(await texts(second)).toHaveLength(1);
    expect([await service.recall(ws, '端口'), await service.list(ws)]).toEqual([{ unavailable: MEMORY_FAULT }, { unavailable: MEMORY_FAULT }]);
    expect(await service.pageForget(ws, [store.memory.itemsOf(ws)[0]!.id])).toEqual({ receipt: expect.stringContaining('记下要忘了') });

    store.memory.recover = recover;
    await service.tick();
    expect([await texts(ws), store.restores.memoryToCheck()]).toEqual([[['不支持 IE', 'Decision'], ['周五下午不发版', 'Decision']], []]);
  });

  it('这份数据里没有的项目：卡上写有几个，文件不动', async () => {
    await restoreDatabase(undefined, [ws, second, 'ws-late-1', 'ws-late-2']);
    await service.tick();
    expect(memoryLines().at(-1)).toBe('盘上还有 2 个项目的记忆文件，这份数据里没有这几个项目，多半是备份以后加的。文件没有动，助手不会用。');
  });
});
