import fs, { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { brokenLinksIn, Database, memoryAfterRestore, migrate, RepairFailedError, restoreBackup, RestoreJournalError, restoreOpened, undoHalfRestore, unopenedRestoreAt, unopenedRestoreFaults } from './index.js';

const STAMP = '2026-12-23T10-00-00-000Z';
const MANUAL = 'manual-2026-12-20T02-00-00-000Z';
const UPGRADE = 'paldock-v70-2026-12-19T02-00-00-000Z.db';
let dir: string;
const at = (...parts: string[]) => join(dir, ...parts);
const aside = (...parts: string[]) => at('backups', `before-restore-${STAMP}`, ...parts);

/** 一个库，里面一句话说明是哪一份。 */
async function makeDb(file: string, body: string): Promise<void> {
  const db = Database.open(file);
  await migrate(db);
  db.run(`INSERT INTO messages (session_id, role, body, created_at) VALUES ('s', 'user', ?, 't')`, body);
  db.close();
}
const says = (file: string) => {
  const db = Database.open(file);
  try {
    return db.all<{ body: string }>('SELECT body FROM messages').map((r) => r.body).join();
  } finally {
    db.close();
  }
};
const put = (path: string, text: string) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};
/** 数据目录里除了 backups 和「换过、还没打开」的记录之外的每个文件和内容。 */
const tree = () => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && f.name !== 'restore-unopened.json' && !f.parentPath.startsWith(at('backups'))).map((f) => [join(f.parentPath, f.name).slice(dir.length + 1), readFileSync(join(f.parentPath, f.name)).toString('base64')]));

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'paldock-restore-files-'));
  mkdirSync(at('backups', MANUAL), { recursive: true });
  await makeDb(at('paldock.db'), '现在的');
  put(at('artifacts', 'new.txt'), '现在的产物');
  put(at('memory', 'proj-a.db'), '现在的记忆 a');
  put(at('memory', 'proj-late.db'), '备份之后才有的项目');
  put(at('memory', 'settings.txt'), '别的东西');
  await makeDb(at('backups', MANUAL, 'paldock.db'), '备份里的');
  put(at('backups', MANUAL, 'artifacts', 'old.txt'), '备份的产物');
  put(at('backups', MANUAL, 'memory', 'proj-a.db'), '备份的记忆 a');
  await makeDb(at('backups', UPGRADE), '升级前的');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const failure = async (work: Promise<unknown>) => {
  const error = await work.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(RepairFailedError);
  return error as RepairFailedError;
};

describe('从备份恢复：换文件', () => {
  it('手动备份：数据库、产物、记忆换进来，换下来的原样留着，备份还在，不留临时文件', async () => {
    writeFileSync(at('paldock.db-shm'), 'x');
    await restoreBackup(dir, { backup: MANUAL, stamp: STAMP });
    expect(says(at('paldock.db'))).toBe('备份里的');
    expect(readdirSync(at('artifacts'))).toEqual(['old.txt']);
    expect(readFileSync(at('memory', 'proj-a.db'), 'utf8')).toBe('备份的记忆 a');
    // 记忆按项目一个库换：备份时还没有的项目换下来，别的文件不动
    expect(readdirSync(at('memory')).sort()).toEqual(['proj-a.db', 'settings.txt']);
    expect(existsSync(aside('paldock.db-shm'))).toBe(true);
    rmSync(aside('paldock.db-shm'));
    expect(says(aside('paldock.db'))).toBe('现在的');
    expect(readdirSync(aside('memory')).sort()).toEqual(['proj-a.db', 'proj-late.db']);
    expect(says(at('backups', MANUAL, 'paldock.db'))).toBe('备份里的');
    // 只留一条「换过、还没打开」的记录，打开了就删
    expect(readdirSync(dir).filter((n) => n.startsWith('restore-'))).toEqual(['restore-unopened.json']);
    expect(unopenedRestoreAt(dir)).toBe('2026-12-20T02:00:00.000Z');
    restoreOpened(dir);
    expect(unopenedRestoreAt(dir)).toBeNull();
  });

  it('升级前的自动备份：只换数据库；恢复以后再恢复回来，和原来一样', async () => {
    const before = tree();
    await restoreBackup(dir, { backup: UPGRADE, stamp: STAMP });
    expect(says(at('paldock.db'))).toBe('升级前的');
    expect(readdirSync(at('artifacts'))).toEqual(['new.txt']);
    expect(readdirSync(aside())).toEqual(['paldock.db']);
    await restoreBackup(dir, { backup: `before-restore-${STAMP}`, stamp: '2026-12-23T11-00-00-000Z' });
    expect(tree()).toEqual(before);
  });

  it('换下来的那份带着没并进去的 -wal：恢复回来时一起，最后几条不丢', async () => {
    const db = Database.open(at('paldock.db'));
    db.run(`INSERT INTO messages (session_id, role, body, created_at) VALUES ('s', 'user', '最后一句', 't')`);
    for (const f of ['paldock.db', 'paldock.db-wal']) cpSync(at(f), at(`${f}.copy`));
    db.close();
    for (const f of ['paldock.db', 'paldock.db-wal']) renameSync(at(`${f}.copy`), at(f));
    await restoreBackup(dir, { backup: MANUAL, stamp: STAMP });
    expect(says(at('paldock.db'))).toBe('备份里的');
    await restoreBackup(dir, { backup: `before-restore-${STAMP}`, stamp: '2026-12-23T11-00-00-000Z' });
    expect(says(at('paldock.db'))).toBe('现在的,最后一句');
  });

  it('动数据之前就停下：坏的、比程序新、没有库、不在了、名字不对、盘上不够；原来的一个字节不变', async () => {
    const before = tree();
    const newer = Database.open(at('backups', UPGRADE));
    newer.run(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (999, 'x', 't')`);
    newer.close();
    const bad = 'manual-2026-12-21T02-00-00-000Z';
    put(at('backups', bad, 'paldock.db'), '坏'.repeat(9000));
    const empty = 'manual-2026-12-22T02-00-00-000Z';
    mkdirSync(at('backups', empty));
    const cases: [string, RegExp, { free?: () => number }?][] = [
      [bad, /也是坏的/],
      [UPGRADE, /更新版本的 PalDock 做的：数据库是第 999 版/],
      [empty, /没有数据库/],
      ['manual-2026-12-01T02-00-00-000Z', /不在了/],
      ['../../etc', /不是 PalDock 的备份/],
      [MANUAL, /地方不够：要 \d+ MB，只剩 1 MB/, { free: () => 1000 }],
    ];
    for (const [backup, reason, options] of cases) {
      const error = await failure(restoreBackup(dir, { backup, stamp: STAMP }, options));
      expect(error.message, backup).toMatch(reason);
      expect(error.untouched).toBe(true);
      expect(tree()).toEqual(before);
      expect(existsSync(aside())).toBe(false);
    }
  });

  it('页都好、表和表之间对不上的：照样换，记下几处；换之前数得出来，备份不动', async () => {
    const spoil = (file: string, version: number) => {
      const db = new DatabaseSync(file);
      db.exec(`PRAGMA foreign_keys = OFF; INSERT INTO tasks (id, workspace_id, title, status, created_at, updated_at) VALUES ('t', '没有的项目', 'x', 'draft', 't', 't'); DROP INDEX wakes_kept; ALTER TABLE wakes DROP COLUMN handling; ALTER TABLE wakes DROP COLUMN into_wake; DELETE FROM schema_migrations WHERE version > ${version}`);
      db.close();
    };
    expect(brokenLinksIn(dir, MANUAL)).toBe(0);
    spoil(at('backups', MANUAL, 'paldock.db'), 73);
    const files = readdirSync(at('backups', MANUAL)).sort();
    expect([brokenLinksIn(dir, MANUAL), brokenLinksIn(dir, UPGRADE), brokenLinksIn(dir, 'manual-2026-12-01T02-00-00-000Z'), brokenLinksIn(dir, '../x')]).toEqual([1, 0, 0, 0]);
    expect(readdirSync(at('backups', MANUAL)).sort()).toEqual(files);
    await restoreBackup(dir, { backup: MANUAL, stamp: STAMP });
    expect(unopenedRestoreFaults(dir)).toEqual({ brokenLinks: 1 });
    // 旧版本的这一份，升级也过得去
    const db = Database.open(at('paldock.db'));
    expect((await migrate(db)).from).toBe(73);
    expect(db.all('PRAGMA foreign_key_check')).toHaveLength(1);
    db.close();
    await restoreBackup(dir, { backup: UPGRADE, stamp: '2026-12-23T11-00-00-000Z' });
    expect(unopenedRestoreFaults(dir)).toEqual({});
  });

  it('和清单对不上的照样换，记下来；一样的、没有清单的不记', async () => {
    const list = (over: object = {}) => {
      const size = (...path: string[]) => statSync(at('backups', MANUAL, ...path)).size;
      const contents = { database: { bytes: size('paldock.db') }, artifacts: { files: 1, bytes: size('artifacts', 'old.txt') }, memory: [{ file: 'proj-a.db', bytes: size('memory', 'proj-a.db') }], desktopSettings: null, ...over };
      put(at('backups', MANUAL, 'backup.json'), JSON.stringify({ format: 1, program: null, database: 1, at: '2026-12-20T02:00:00.000Z', contents, failedMemory: [] }));
    };
    let hour = 10;
    const altered = async () => {
      await restoreBackup(dir, { backup: MANUAL, stamp: `2026-12-23T${hour++}-00-00-000Z` });
      return unopenedRestoreFaults(dir).altered === true;
    };
    expect(await altered()).toBe(false);
    list();
    expect(await altered()).toBe(false);
    list({ artifacts: { files: 2, bytes: 100 } });
    expect(await altered()).toBe(true);
    list({ memory: [{ file: 'proj-gone.db', bytes: 5 }] });
    expect(await altered()).toBe(true);
  });

  it('记忆没跟着换的：读得出换下来的那份里忘掉了、还没清干净的；换下来的坏了、是旧版本的、没有的各按各的；跟着换的照备份', async () => {
    const forgot = Database.open(at('paldock.db'));
    forgot.run(`INSERT INTO memory_tombstones (memory_id, workspace_id, forgotten_at, op_id, clean) VALUES ('mem_1', 'a', 't1', 'op_1', 0), ('mem_2', 'a', 't2', 'op_2', 1)`);
    forgot.close();
    // 自己换的文件：没有换下来的可看
    expect(memoryAfterRestore(dir)).toEqual({ projects: ['a', 'late'], forgotten: [], unsure: true });

    await restoreBackup(dir, { backup: UPGRADE, stamp: STAMP });
    const left = readdirSync(aside()).sort();
    const forgotten = [{ memoryId: 'mem_1', workspaceId: 'a', forgottenAt: 't1', opId: 'op_1', clean: false }];
    expect(memoryAfterRestore(dir)).toEqual({ projects: ['a', 'late'], forgotten, unsure: false });
    // 换下来的那份只看，不动
    expect(readdirSync(aside()).sort()).toEqual(left);

    // 换进来的一直没打开、又恢复了一次：看的还是他原来那份；说过那份是坏的，读得出来的也算上
    await restoreBackup(dir, { backup: UPGRADE, stamp: '2026-12-23T11-00-00-000Z' });
    expect(memoryAfterRestore(dir)).toMatchObject({ forgotten, unsure: false });
    const record = JSON.parse(readFileSync(at('restore-unopened.json'), 'utf8')) as object;
    writeFileSync(at('restore-unopened.json'), JSON.stringify({ ...record, broken: true }));
    expect(memoryAfterRestore(dir)).toMatchObject({ forgotten, unsure: true });
    writeFileSync(at('restore-unopened.json'), JSON.stringify(record));

    const old = new DatabaseSync(aside('paldock.db'));
    old.exec('DROP TABLE memory_tombstones');
    old.close();
    expect(memoryAfterRestore(dir)).toMatchObject({ forgotten: [], unsure: false });
    writeFileSync(aside('paldock.db'), '坏了');
    expect(memoryAfterRestore(dir)).toMatchObject({ forgotten: [], unsure: true });

    restoreOpened(dir);
    await restoreBackup(dir, { backup: MANUAL, stamp: '2026-12-23T12-00-00-000Z' });
    expect(memoryAfterRestore(dir)).toEqual({ projects: ['a'], forgotten: [], unsure: false });
  });

  it('盘上的地方：拷的加 64 MB；备份比程序旧的，再加一份数据库（打开时要抄升级前备份）；刚好够就做', async () => {
    const old = Database.open(at('backups', UPGRADE));
    old.run('DELETE FROM schema_migrations WHERE version = (SELECT max(version) FROM schema_migrations)');
    old.close();
    const db = statSync(at('backups', UPGRADE)).size;
    const spare = 64 * 1024 * 1024;
    const beside = readdirSync(at('backups'));
    expect((await failure(restoreBackup(dir, { backup: UPGRADE, stamp: STAMP }, { free: () => 2 * db + spare - 1 }))).message).toMatch(/地方不够：要 \d+ MB，只剩 \d+ MB/);
    // 看版本不在备份旁边留文件
    expect(readdirSync(at('backups'))).toEqual(beside);
    await restoreBackup(dir, { backup: UPGRADE, stamp: STAMP }, { free: () => 2 * db + spare });
    const next = '2026-12-23T11-00-00-000Z';
    expect((await failure(restoreBackup(dir, { backup: `before-restore-${STAMP}`, stamp: next }, { free: () => db + spare - 1 }))).untouched).toBe(true);
    await restoreBackup(dir, { backup: `before-restore-${STAMP}`, stamp: next }, { free: () => db + spare });
  });

  it('同一个时间用两次：以前换下来的不盖掉，第二次不做', async () => {
    await restoreBackup(dir, { backup: MANUAL, stamp: STAMP });
    const before = tree();
    expect(await failure(restoreBackup(dir, { backup: UPGRADE, stamp: STAMP }))).toMatchObject({ untouched: true, message: `before-restore-${STAMP} 已经有了，请再点一次` });
    expect(tree()).toEqual(before);
    expect(says(aside('paldock.db'))).toBe('现在的');
  });

  it('链接一律不用：备份本身是、里面有', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'paldock-outside-'));
    try {
      await makeDb(join(outside, 'paldock.db'), '外面的');
      const linked = 'manual-2026-12-21T02-00-00-000Z';
      symlinkSync(outside, at('backups', linked), 'junction');
      expect((await failure(restoreBackup(dir, { backup: linked, stamp: STAMP }))).message).toContain('链接');
      symlinkSync(outside, at('backups', MANUAL, 'artifacts', 'out'), 'junction');
      expect((await failure(restoreBackup(dir, { backup: MANUAL, stamp: STAMP }))).message).toContain('是一个链接');
      expect(says(at('paldock.db'))).toBe('现在的');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('检查以后才换成链接的', () => {
  it('拷的时候再认一遍：不跟着链接走，原来的不动', async () => {
    const before = tree();
    const outside = mkdtempSync(join(tmpdir(), 'paldock-outside-'));
    writeFileSync(join(outside, 'x.txt'), '外面的');
    // 看盘上还有多少地方这一步，正好在检查之后、拷之前
    const swap = () => {
      symlinkSync(outside, at('backups', MANUAL, 'artifacts', 'out'), 'junction');
      return Infinity;
    };
    try {
      const error = await failure(restoreBackup(dir, { backup: MANUAL, stamp: STAMP }, { free: swap }));
      expect(error).toMatchObject({ untouched: true, message: expect.stringContaining('是一个链接') as string });
      expect(tree()).toEqual(before);
      expect(readdirSync(dir).filter((n) => n.startsWith('restore-'))).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true });
    }
  });
});

describe('换到一半', () => {
  /** 第 n 次改名时出事；数一数一共改几次名。 */
  const counting = (failAt: number, how: () => never) => {
    let n = 0;
    return { count: () => n, rename: async (from: string, to: string) => (++n === failAt ? how() : renameSync(from, to)) };
  };

  /** 这份备份换一遍一共改几次名。 */
  const renames = async () => {
    const all = counting(-1, () => {
      throw new Error();
    });
    cpSync(dir, `${dir}-copy`, { recursive: true });
    await restoreBackup(`${dir}-copy`, { backup: MANUAL, stamp: STAMP }, { rename: all.rename });
    rmSync(`${dir}-copy`, { recursive: true });
    expect(all.count()).toBeGreaterThan(5);
    return all.count();
  };

  it('改名失败（文件被占着）：断在哪一次都当场换回来，和原来一样', async () => {
    const before = tree();
    for (let i = 1; i <= (await renames()); i++) {
      const error = await failure(restoreBackup(dir, { backup: MANUAL, stamp: STAMP }, { rename: counting(i, () => { throw new Error('占着'); }).rename }));
      expect(error, `第 ${i} 次`).toMatchObject({ untouched: true, message: '占着' });
      expect(tree(), `第 ${i} 次`).toEqual(before);
      expect(existsSync(aside())).toBe(false);
    }
  });

  it('进程被结束：断在哪一次，下次启动都换回来；换回来的途中再断也一样', async () => {
    const before = tree();
    /** 从某一次起所有改名都不再发生，等于进程没了。 */
    const killed = (failAt: number) => {
      let n = 0;
      return async (from: string, to: string) => {
        if (++n >= failAt) throw new Error('没了');
        renameSync(from, to);
      };
    };
    for (let i = 1; i <= (await renames()); i++) {
      const error = await failure(restoreBackup(dir, { backup: MANUAL, stamp: STAMP }, { rename: killed(i) }));
      expect(error.untouched, `第 ${i} 次`).toBe(i === 1);
      await undoHalfRestore(dir, killed(2)).catch(() => {});
      await undoHalfRestore(dir);
      // 记号留着，等他看到那句话
      expect(existsSync(at('restore-undone')), `第 ${i} 次`).toBe(i > 1);
      rmSync(at('restore-undone'), { force: true });
      expect(tree(), `第 ${i} 次`).toEqual(before);
      expect(await undoHalfRestore(dir)).toBe(false);
    }
  });

  it('记忆库被上一个服务留下的进程占着（Windows 上改不了名）：不换，原来的原样', async () => {
    const before = tree();
    const busy = async (from: string, to: string) => {
      if (from === at('memory', 'proj-a.db')) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      renameSync(from, to);
    };
    expect(await failure(restoreBackup(dir, { backup: MANUAL, stamp: STAMP }, { rename: busy }))).toMatchObject({ untouched: true, cause: { code: 'EBUSY' } });
    expect(tree()).toEqual(before);
  });

  // 真的占着：只有 Windows 上开着的文件改不了名
  it.runIf(process.platform === 'win32')('产物文件夹里有文件开着：等一会儿还不行就不换，原来的原样', { timeout: 60_000 }, async () => {
    const before = tree();
    const held = openSync(at('artifacts', 'new.txt'), 'r');
    try {
      expect((await failure(restoreBackup(dir, { backup: MANUAL, stamp: STAMP }))).untouched).toBe(true);
    } finally {
      closeSync(held);
    }
    expect(tree()).toEqual(before);
  });

  /** 期间删 hit 认得的路径都报被占着，和 Windows 上刚写完正被扫着一样。 */
  const cannotRemove = async (hit: (path: string) => boolean, work: () => Promise<void>) => {
    const real = fs.rmSync;
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation((path, options) => {
      if (hit(String(path))) throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${String(path)}'`), { code: 'EBUSY' });
      real(path, options);
    });
    syncBuiltinESMExports();
    try {
      await work();
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  };

  it('临时文件夹删不动：换好了的照样算换好，退回去的照样说没改动，下次启动不拦、能删了再删', async () => {
    const before = tree();
    const staging = (path: string) => path.endsWith('.partial');
    await cannotRemove(staging, async () => {
      const failed = counting(3, () => {
        throw new Error('占着');
      });
      expect(await failure(restoreBackup(dir, { backup: MANUAL, stamp: STAMP }, { rename: failed.rename }))).toMatchObject({ untouched: true, message: '占着' });
      expect(await undoHalfRestore(dir)).toBe(false);
      // 没拷成的也一样
      expect(await failure(restoreBackup(dir, { backup: 'manual-2026-12-01T02-00-00-000Z', stamp: STAMP }))).toMatchObject({ untouched: true });
    });
    expect(await undoHalfRestore(dir)).toBe(false);
    expect(tree()).toEqual(before);
    await cannotRemove(staging, () => restoreBackup(dir, { backup: MANUAL, stamp: STAMP }));
    expect(says(at('paldock.db'))).toBe('备份里的');
    await undoHalfRestore(dir);
    expect(readdirSync(dir).filter((n) => n.startsWith('restore-'))).toEqual(['restore-unopened.json']);
  });

  it('打开以后那条记录删不动：不算没打开，回 false', async () => {
    await restoreBackup(dir, { backup: MANUAL, stamp: STAMP });
    await cannotRemove((path) => path.endsWith('restore-unopened.json'), async () => expect(restoreOpened(dir)).toBe(false));
    expect(restoreOpened(dir)).toBe(true);
    expect(unopenedRestoreAt(dir)).toBeNull();
  });

  it('占着的说清是哪一个：文件、文件夹里的哪个文件、备份里的；下次启动换不回来也说', async () => {
    const busy = (path: string, code = 'EBUSY') => Object.assign(new Error(`${code}: x, rename '${path}'`), { code, path });
    const refusing = (path: string, code?: string) => async (from: string, to: string) => {
      if (from === path) throw busy(path, code);
      renameSync(from, to);
    };
    const before = tree();
    const text = async (path: string, code?: string) => (await failure(restoreBackup(dir, { backup: MANUAL, stamp: STAMP }, { rename: refusing(path, code) }))).message;
    expect(await text(at('memory', 'proj-a.db'))).toContain(`${join('memory', 'proj-a.db')} 被别的程序占着，关掉那个程序再试`);
    // 改文件夹的名，系统只说文件夹没有权限
    expect(await text(at('artifacts'), 'EPERM')).toMatch(/^artifacts 里有文件被别的程序开着，或者没有权限/);
    const real = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === at('artifacts', 'new.txt')) throw busy(String(from));
      real(from, to);
    });
    syncBuiltinESMExports();
    try {
      expect(await text(at('artifacts'), 'EPERM')).toContain(`${join('artifacts', 'new.txt')} 被别的程序占着`);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    expect(tree()).toEqual(before);
    // 断在一半，换下来的那份库又被占着
    const stuck = refusing(aside('paldock.db'));
    let n = 0;
    const cut = async (from: string, to: string) => (++n > 2 ? Promise.reject(new Error('没了')) : renameSync(from, to));
    expect((await failure(restoreBackup(dir, { backup: MANUAL, stamp: STAMP }, { rename: cut }))).untouched).toBe(false);
    const error = await failure(undoHalfRestore(dir, stuck));
    expect(error.message).toContain(`${join('backups', `before-restore-${STAMP}`, 'paldock.db')} 被别的程序占着`);
    expect(error).toMatchObject({ untouched: false, halfway: expect.stringContaining('上次恢复') as string });
    expect(await undoHalfRestore(dir)).toBe(true);
    rmSync(at('restore-undone'));
    expect(tree()).toEqual(before);
  });

  it('记录读不懂、写着不归这里管的文件：什么都不搬，抛错带文件名；移走以后照常', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'paldock-outside-'));
    const journal = at('restore-journal.json');
    try {
      put(join(outside, 'proj-x.db'), '外面的');
      put(at(`restore-${STAMP}.partial`, 'x'), 'x');
      const good = { backup: MANUAL, stamp: STAMP, old: ['paldock.db'], fresh: ['paldock.db'] };
      const up = join('..', basename(outside), 'proj-x.db');
      const bad = [
        '{',
        '{}',
        ...[{ stamp: '../x' }, { fresh: [up] }, { old: [up] }, { fresh: [join(outside, 'proj-x.db')] }, { fresh: ['memory/../../x.db'] }, { fresh: [`memory/proj-/../../${up}`] }, { fresh: ['backups'] }, { fresh: ['memory'] }, { fresh: ['memory/settings.txt'] }, { old: 'paldock.db' }, { fresh: [1] }].map((x) => JSON.stringify({ ...good, ...x })),
      ];
      const before = tree();
      for (const text of bad) {
        writeFileSync(journal, text);
        const error = await undoHalfRestore(dir).catch((e: unknown) => e);
        expect(error, text).toBeInstanceOf(RestoreJournalError);
        expect((error as Error).message).toBe(`恢复记录读不懂，没有动任何文件：${journal}`);
        expect(tree(), text).toEqual({ ...before, 'restore-journal.json': Buffer.from(text).toString('base64') });
      }
      expect(readFileSync(join(outside, 'proj-x.db'), 'utf8')).toBe('外面的');
      rmSync(journal);
      writeFileSync(`${journal}.tmp`, '半份记录');
      expect(await undoHalfRestore(dir)).toBe(false);
      expect(readdirSync(dir).filter((n) => n.startsWith('restore-'))).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('拷到一半的只清掉，不算换过', async () => {
    const before = tree();
    put(at(`restore-${STAMP}.partial`, 'paldock.db'), '半份');
    expect(await undoHalfRestore(dir)).toBe(false);
    expect(tree()).toEqual(before);
  });
});
