import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { writeDurable } from '@paldock/platform';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RestoreGuard } from './restore-guard.js';

/** 认库（P6-02 第 2 节）：库里一个启动编号，外面一份；对不上就是库被换过。每一步之后各断一次，下次都要认得对。 */
let dir: string;
let root: string;
let guardFile: string;
let store: Store | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'paldock-guard-'));
  root = join(dir, 'data');
  guardFile = join(dir, 'user', 'restore-guard.json');
});
afterEach(() => {
  store?.close();
  store = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const db = () => join(root, 'paldock.db');
const bootOf = (s: Store) => s.db.get<{ user_version: number }>('PRAGMA user_version')!.user_version;
/** Windows 上目录名按小写记。 */
const entryIn = (text: string) => (JSON.parse(text) as Record<string, { boot: number; previous: number | null; swapping: number | null; seq: number }>)[process.platform === 'win32' ? root.toLowerCase() : root]!;
const outside = () => entryIn(readFileSync(guardFile, 'utf8'));
const addEvent = (s: Store) => s.recordRecovery({ kind: 'wake', targetId: 'x', outcome: '测试', detail: null });

class PowerCut extends Error {}
/** 外面那份写到第 n 次就断电（那一次没写成）。 */
const cutAt = (n: number) => {
  let count = 0;
  return (path: string, text: string) => {
    if (++count === n) throw new PowerCut();
    writeDurable(path, text);
  };
};

interface Boot {
  write?: (path: string, text: string) => void;
  voids?: () => void;
  /** 启动以后、退出之前做的事。 */
  use?: (s: Store) => void | Promise<void>;
  /** 第一次打开时他说这是旧备份。 */
  oldCopy?: boolean;
  /** 退出时没赶上记（强行结束）。 */
  killed?: boolean;
}
/** 起一次再退出：返回这次有没有当成换过。断电时抛 PowerCut，库也关掉。 */
async function boot({ write, voids = () => {}, use, oldCopy, killed = false }: Boot = {}): Promise<boolean> {
  store = await openStore(root);
  try {
    const guard = new RestoreGuard(store, guardFile, root, () => {}, write);
    const swapped = guard.begin(oldCopy);
    if (swapped) guard.finish(voids);
    await use?.(store);
    if (!killed) guard.track();
    return swapped;
  } finally {
    store.close();
    store = undefined;
  }
}
async function first(): Promise<void> {
  mkdirSync(root);
  await boot({ use: (s) => void addEvent(s) });
}
/** 退出以后拷一份主库，返回它的路径。 */
function backUp(): string {
  const to = join(dir, 'copy.db');
  copyFileSync(db(), to);
  return to;
}
const putBack = (from: string) => {
  for (const f of ['paldock.db-wal', 'paldock.db-shm']) rmSync(join(root, f), { force: true });
  copyFileSync(from, db());
};

describe('同一份库接着用', () => {
  it('第一次用：外面没有记录，写一份，不当成换过', async () => {
    await first();
    expect(outside()).toMatchObject({ previous: null, swapping: null });
    expect(outside().boot).toBeGreaterThan(0);
  });

  it('每次启动换一个新编号，里外一致', async () => {
    await first();
    const before = outside().boot;
    let inside = 0;
    expect(await boot({ use: (s) => void (inside = bootOf(s)) })).toBe(false);
    expect(outside().boot).not.toBe(before);
    expect(inside).toBe(outside().boot);
  });

  it('换新编号的三步，断在哪一步都认得是同一份', async () => {
    await first();
    for (const n of [1, 2]) {
      await boot({ write: cutAt(n) }).catch((error: unknown) => expect(error).toBeInstanceOf(PowerCut));
      expect(await boot()).toBe(false);
    }
  });

  it('同一个目录换一种写法（末尾带斜杠、绕一下；Windows 上大小写）：还是同一条记录，忘掉也认得', async () => {
    await first();
    const other = `${root}/../${basename(root)}/`;
    for (const path of [other, ...(process.platform === 'win32' ? [root.toUpperCase()] : [])]) {
      store = await openStore(root);
      new RestoreGuard(store, guardFile, path, () => {}).begin();
      store.close();
      store = undefined;
      expect(Object.keys(JSON.parse(readFileSync(guardFile, 'utf8')))).toHaveLength(1);
    }
    RestoreGuard.forget(guardFile, other);
    expect(JSON.parse(readFileSync(guardFile, 'utf8'))).toEqual({});
  });

  it('强行结束：外面记的比库里旧，不当成换过', async () => {
    await first();
    await boot({ use: (s) => void addEvent(s), killed: true });
    expect(await boot()).toBe(false);
  });

  it('外面写不进去（盘满、只读）：没换过的照常启动', async () => {
    await first();
    const full = () => {
      throw new Error('ENOSPC');
    };
    store = await openStore(root);
    const guard = new RestoreGuard(store, guardFile, root, () => {}, full);
    expect(guard.begin()).toBe(false);
    expect(() => guard.track()).not.toThrow();
    store.close();
    store = undefined;
    expect(await boot()).toBe(false);
  });

  it('在这里从头开始以后的空库：不当成换过', async () => {
    await first();
    rmSync(db());
    expect(await boot()).toBe(false);
  });

  it('从头开始先忘掉外面的编号：断在忘掉之后、挪文件之前，原来的库也不当成换过', async () => {
    await first();
    RestoreGuard.forget(guardFile, root);
    expect(outside()).toBeUndefined();
    expect(await boot()).toBe(false);
  });

  it('从头开始时外面那份读不懂：也清掉，不带到新库上', async () => {
    await first();
    writeFileSync(guardFile, '{"');
    RestoreGuard.forget(guardFile, root);
    expect(await boot()).toBe(false);
  });

  it('升级没成，把升级前那份拷回来：是同一份，不当成换过', async () => {
    await first();
    const copy = backUp();
    // 升级没成时服务没走到认库这一步，外面的记录没变
    putBack(copy);
    expect(await boot()).toBe(false);
  });

  it('只重建搜索索引：不当成换过', async () => {
    await first();
    const raw = new DatabaseSync(db());
    raw.exec(`INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')`);
    raw.close();
    expect(await boot()).toBe(false);
  });

  it('两个数据目录各记各的', async () => {
    await first();
    const mine = outside();
    writeFileSync(guardFile, JSON.stringify({ ...(JSON.parse(readFileSync(guardFile, 'utf8')) as object), other: mine }));
    await boot();
    expect((JSON.parse(readFileSync(guardFile, 'utf8')) as Record<string, unknown>).other).toEqual(mine);
  });
});

describe('库被换过', () => {
  it('换回上一次启动时的备份', async () => {
    await first();
    const copy = backUp();
    await boot({ use: (s) => void addEvent(s) });
    putBack(copy);
    expect(await boot()).toBe(true);
    expect(await boot()).toBe(false);
  });

  it('同一次启动里做的备份：编号一样，靠最大事件号认出来', async () => {
    await first();
    let copy = '';
    await boot({
      use: async (s) => {
        copy = (await s.backup()).path;
        addEvent(s);
      },
    });
    putBack(join(copy, 'paldock.db'));
    expect(await boot()).toBe(true);
  });

  it('有这个功能之前做的备份（库里没有编号）', async () => {
      mkdirSync(root);
    store = await openStore(root);
    addEvent(store);
    store.close();
    store = undefined;
    const copy = backUp();
    await boot();
    await boot();
    putBack(copy);
    expect(await boot()).toBe(true);
  });

  it('没在这里打开过、他说是旧备份：处理一次；断在哪一步都正好一次，以后再带着也不重来', async () => {
    await first();
    for (const cut of [1, 2, 3]) {
      rmSync(guardFile, { force: true });
      let voided = 0;
      const voids = () => void voided++;
      await boot({ oldCopy: true, voids, write: cutAt(cut) }).catch((e: unknown) => expect(e).toBeInstanceOf(PowerCut));
      await boot({ oldCopy: true, voids });
      expect(voided, `断在第 ${cut} 次写`).toBe(1);
      expect(await boot({ oldCopy: true, voids })).toBe(false);
      expect(voided).toBe(1);
    }
    // 说是接着用的，照常
    rmSync(guardFile);
    expect(await boot()).toBe(false);
  });

  it('外面那份读不懂：宁可当成换过', async () => {
    await first();
    writeFileSync(guardFile, '{"');
    expect(await boot()).toBe(true);
    expect(await boot()).toBe(false);
  });

  it('四步里断在哪一步，作废都正好做成一次', async () => {
    for (const n of [1, 2]) {
      rmSync(root, { recursive: true, force: true });
      rmSync(guardFile, { force: true });
      await first();
      const copy = backUp();
      await boot({ use: (s) => void addEvent(s) });
      putBack(copy);
      const done: string[] = [];
      const voids = () => void done.push('作废');
      await expect(boot({ write: cutAt(n), voids })).rejects.toBeInstanceOf(PowerCut);
      expect(await boot({ voids })).toBe(true);
      expect(done).toEqual(['作废']);
      expect(await boot({ voids })).toBe(false);
      expect(outside()).toMatchObject({ previous: null, swapping: null });
    }
  });

  it('作废做到一半出错：整个退回去，编号没换，下次从头再来', async () => {
    await first();
    const copy = backUp();
    await boot({ use: (s) => void addEvent(s) });
    putBack(copy);
    let head = 0;
    const half = () => {
      head = store!.events.headSeq();
      addEvent(store!);
      throw new PowerCut();
    };
    await expect(boot({ voids: half })).rejects.toBeInstanceOf(PowerCut);
    let seen = -1;
    expect(await boot({ voids: () => void (seen = store!.events.headSeq()) })).toBe(true);
    expect(seen).toBe(head);
  });

  it('外面那份写不进去：不启动，不带着没说清的状态往下跑', async () => {
    await first();
    const copy = backUp();
    await boot({ use: (s) => void addEvent(s) });
    putBack(copy);
    await expect(boot({ write: cutAt(1) })).rejects.toThrow();
    expect(existsSync(guardFile)).toBe(true);
  });
});

it('记最大事件号之前库先落盘：外面的数不会比盘上的库新', async () => {
  await first();
  store = await openStore(root);
  const seen: number[] = [];
  const logs: string[] = [];
  const guard = new RestoreGuard(store, guardFile, root, (line) => void logs.push(line), (path, text) => {
    // 只拷主库文件（没有 -wal）：里面要已经有外面要写的那么多事件
    const copy = join(dir, 'disk.db');
    copyFileSync(db(), copy);
    seen.push(entryIn(text).seq);
    writeDurable(path, text);
  });
  guard.begin();
  addEvent(store);
  const head = store.events.headSeq();
  guard.track();
  // 写的时候抛的错只进日志：先看它，不然只看得到「没写」
  expect(logs.filter((line) => line.includes('failed'))).toEqual([]);
  expect(seen.at(-1)).toBe(head);
  expect(outside().seq).toBe(head);
  const disk = new DatabaseSync(join(dir, 'disk.db'));
  expect((disk.prepare('SELECT max(seq) AS n FROM events').get() as { n: number }).n).toBe(head);
  disk.close();
});
