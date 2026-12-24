import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listBackups, restoreDialog, restoreState, type BackupEntry } from './backups.js';

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'paldock-backups-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const put = (path: string, text = 'x') => {
  mkdirSync(join(dir, 'backups', path, '..'), { recursive: true });
  writeFileSync(join(dir, 'backups', path), text);
};
const STAMP = '2026-12-23T10-00-00-000Z';

describe('备份列表', () => {
  it('没有 backups 文件夹时是空的', () => {
    expect(listBackups(dir)).toEqual([]);
  });

  it('三种都列，新的在前；半份、重建前抄的、没有数据库的、别人放的不列', () => {
    const manual = 'manual-2026-12-20T02-00-00-000Z';
    put(`${manual}/paldock.db`, '12345');
    put(`${manual}/artifacts/a.txt`);
    put(`${manual}/memory/proj-a.db`);
    put(`${manual}/memory/proj-a.db-wal`);
    put(`${manual}/desktop-settings.json`, '{}');
    put(`${manual}/backup.json`, JSON.stringify({ format: 1, database: 72, failedMemory: [{ file: 'proj-b.db', reason: 'x' }], computer: '书房' }));
    put('paldock-v70-2026-12-21T02-00-00-000Z.db', '123');
    put('before-restore-2026-12-22T02-00-00-000Z/paldock.db');
    for (const other of ['manual-2026-12-23T02-00-00-000Z.partial/paldock.db', 'before-rebuild-2026-12-23T02-00-00-000Z/paldock.db', 'manual-2026-12-23T03-00-00-000Z/a.txt', '照片.zip', 'paldock-v70-2026-12-23T02-00-00-000Z/paldock.db']) put(other);
    const list = listBackups(dir, '书房');
    expect(list.map((b) => [b.kind, b.database])).toEqual([['replaced', null], ['upgrade', 70], ['manual', 72]]);
    expect(list[1]).toMatchObject({ at: '2026-12-21T02:00:00.000Z', bytes: 3, artifacts: false, memory: 0, desktopSettings: false });
    expect(list[2]).toMatchObject({ artifacts: true, memory: 1, memoryFailed: 1, desktopSettings: true });
    // 只有写明是别的电脑做的才算；没写的（旧备份、自动备份）不算
    expect(list.some((b) => 'otherComputer' in b)).toBe(false);
    expect(listBackups(dir, '客厅').map((b) => b.otherComputer)).toEqual([undefined, undefined, '书房']);
  });
});

describe('恢复动没动数据', () => {
  it('没动过、换到一半、换成了还没打开；记录读不懂的算没换成；换之前没有数据库的没有文件夹可指', () => {
    expect(restoreState(dir)).toEqual({ halfway: false });
    writeFileSync(join(dir, 'restore-journal.json'), '{');
    expect(restoreState(dir)).toEqual({ halfway: true });
    rmSync(join(dir, 'restore-journal.json'));
    writeFileSync(join(dir, 'restore-unopened.json'), '{}');
    expect(restoreState(dir)).toEqual({ halfway: false });
    writeFileSync(join(dir, 'restore-unopened.json'), JSON.stringify({ backup: 'manual-2026-12-20T02-00-00-000Z', stamp: STAMP, old: [], fresh: [] }));
    expect(restoreState(dir).swapped).toEqual({ at: '2026-12-20T02:00:00.000Z', stamp: STAMP, kept: undefined, broken: false });
    put(`before-restore-${STAMP}/paldock.db`);
    expect(restoreState(dir).swapped?.kept).toBe(`before-restore-${STAMP}`);
  });
});

describe('恢复之前的确认框', () => {
  const entry: BackupEntry = { name: 'x', kind: 'manual', at: '2026-12-20T02:00:00.000Z', database: 72, bytes: 1, artifacts: true, memory: 1, memoryFailed: 0, desktopSettings: true };

  it('写明会停几个、丢几条、什么会回来、原来的放哪；默认是取消；桌面设置默认勾上', () => {
    const box = restoreDialog(entry, STAMP, { running: 2, messages: 30, tasks: 0, todos: 4 });
    expect(box).toMatchObject({ buttons: ['取消', '恢复'], defaultId: 0, cancelId: 0, checkboxChecked: true });
    for (const part of ['消失：30 条对话、4 条待办。', '正在跑和排队的 2 个任务会停下', '忘掉的记忆、清除过的个人数据会回来', '项目仓库和分支不动', `before-restore-${STAMP}`]) expect(box.detail).toContain(part);
    expect(box.detail).not.toContain('这份只有数据库');
  });

  it('备份里有互相对不上的：写明几处，照样能恢复；没有、数不了的不提', () => {
    const loss = { running: 0, messages: 0, tasks: 0, todos: 0 };
    expect(restoreDialog(entry, STAMP, { ...loss, brokenLinks: 3 }).detail).toContain('这份里有 3 处记录互相对不上');
    for (const none of [{ ...loss, brokenLinks: 0 }, undefined]) expect(restoreDialog(entry, STAMP, none).detail).not.toContain('对不上');
  });

  it('在另一台电脑上做的：说明白，桌面设置默认不勾', () => {
    const box = restoreDialog({ ...entry, otherComputer: '书房' }, STAMP, undefined);
    expect(box).toMatchObject({ checkboxChecked: false });
    expect(box.detail).toContain('这份是在另一台电脑（书房）上做的，桌面设置默认不带过来。');
    expect(restoreDialog({ ...entry, otherComputer: '书房', desktopSettings: false }, STAMP, undefined).detail).toContain('（书房）上做的。那些项目');
  });

  it('忘掉的记忆只在备份里有记忆时会回来；缺哪样写哪样怎么办', () => {
    const detail = (more: Partial<BackupEntry>) => restoreDialog({ ...entry, ...more }, STAMP, undefined).detail;
    expect(detail({})).not.toContain('保持现在的样子');
    expect(detail({ memory: 0, memoryFailed: 2 })).toContain('那之后清除过的个人数据会回来。\n这份里没有项目记忆，项目记忆按现在的记忆文件来：那之后记的会补回来，但原来在哪说的不知道了；忘掉了但还没清干净的可能会回来，恢复以后会告诉你。\n项目仓库');
    expect(restoreDialog({ ...entry, memory: 0 }, STAMP, { running: 0, messages: 0, tasks: 0, todos: 0 }).detail).toContain('；忘掉的不会回来。\n');
    expect(detail({ artifacts: false })).toContain('忘掉的记忆、清除过的个人数据会回来。\n这份里没有任务的产出，产出保持现在的样子。');
    expect(detail({ artifacts: false, memory: 0 })).not.toContain('忘掉的记忆');
  });

  it('没有新添的、数不出来的、只有数据库的，各有各的说法；没有桌面设置就不给勾选', () => {
    expect(restoreDialog(entry, STAMP, { running: 0, messages: 0, tasks: 0, todos: 0 }).detail).toContain('没有新添的对话、任务和待办');
    const box = restoreDialog({ ...entry, kind: 'upgrade', artifacts: false, memory: 0, desktopSettings: false }, STAMP, undefined);
    expect(box.detail).toContain('现在的数据打不开，数不出会丢多少');
    expect(box.detail).toContain('这份只有数据库');
    expect(box.checkboxLabel).toBeUndefined();
  });
});
