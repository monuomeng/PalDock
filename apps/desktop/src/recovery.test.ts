import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dataRootKey } from '@paldock/platform';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openedHere, readBootstrap, writeBootstrap } from './bootstrap.js';
import { afterAttempt, chooseDialog, latestBackup, recoveryView, rejectExistingRoot, repairStamp, startOverDialog, startOverStamp, unseenDataDialog, usedFolderDialog, type Attempt, type Stop } from './recovery.js';

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'paldock-recovery-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const backup = (name: string) => {
  mkdirSync(join(dir, 'backups', name), { recursive: true });
  writeFileSync(join(dir, 'backups', name, 'paldock.db'), 'x');
};
const view = (reason: Stop['reason'], dataRoot = dir, fixedRoot = false, notice?: string) => recoveryView(reason, { dataRoot, message: '服务写的原因。', fixedRoot, notice })!;
const ids = (...args: Parameters<typeof view>) => view(...args).actions.map((a) => a.id);

describe('恢复页', () => {
  it('正常退出没有恢复页；其余都有标题、原因、按钮，都说清飞书和 Telegram 也停了', () => {
    expect(recoveryView('normal_exit', { dataRoot: dir, fixedRoot: false })).toBeUndefined();
    const all: Stop['reason'][] = ['damaged', 'index_damaged', 'damage_suspected', 'data_missing', 'folder_missing', 'data_root_locked', 'newer_data', 'upgrade_failed', 'too_many_crashes', 'restore_unreadable', 'restored_unopened'];
    for (const reason of all) {
      const page = view(reason);
      expect(page.title).not.toBe('');
      expect(page.actions.at(-1)).toEqual({ id: 'quit', label: '退出' });
      expect(page.lines.at(-1)).toContain('飞书');
      expect(page.lines[0]).toContain(reason === 'folder_missing' ? dir : '服务写的原因');
    }
  });

  it('坏了、不见了的列出能选的备份，换下来的也列；别的情况不列', () => {
    backup('manual-2026-12-20T02-00-00-000Z');
    backup('before-restore-2026-12-21T02-00-00-000Z');
    expect(view('damaged').backups.map((b) => b.kind)).toEqual(['replaced', 'manual']);
    expect(view('data_missing').backups).toHaveLength(2);
    // 推荐的那份不是换下来的
    expect(view('damaged').steps.join()).toContain('manual-2026-12-20');
    for (const reason of ['index_damaged', 'damage_suspected', 'newer_data', 'data_root_locked'] as const) expect(view(reason).backups).toEqual([]);
  });

  it('恢复没做成：从恢复页点的回到原来那一页，写明原因', () => {
    expect(afterAttempt({ reason: 'action_failed', message: '这份备份的数据库也是坏的，换更早的一份。数据没有改动' }, { action: 'restore', from: { reason: 'damaged' } })).toMatchObject({ stop: { reason: 'damaged' }, notice: '刚才那一步没做成：这份备份的数据库也是坏的，换更早的一份。数据没有改动。', back: false });
  });

  const STAMP = '2026-12-23T10-00-00-000Z';
  const swapped = { at: '2026-12-20T02:00:00.000Z', stamp: STAMP, kept: `before-restore-${STAMP}`, broken: false };

  it('恢复以后服务退了：没动过的、换到一半的说完接着用；已经换成备份的停下来，不说还在用原来的', () => {
    const now = { reason: 'action_failed' as const, message: '磁盘满了' };
    const tried: Attempt = { action: 'restore', stamp: STAMP };
    expect(afterAttempt(now, tried).resume).toBe('没有恢复成。磁盘满了。还在用恢复之前的数据。');
    // 说得出原因的，服务那句里已经写了换到一半
    expect(afterAttempt({ ...now, message: '占着。文件换到一半，下次启动会先换回原来的' }, tried, { halfway: true }).resume).toBe('没有恢复成。占着。文件换到一半，下次启动会先换回原来的。');
    expect(afterAttempt({ reason: 'action_failed' }, tried, { halfway: true }).resume).toBe('没有恢复成。本地服务退出了，没有说原因。文件换到一半，下次启动会先换回原来的。');
    expect(afterAttempt({ reason: 'action_failed' }, { ...tried, from: { reason: 'damaged' } }, { halfway: true })).toEqual({ stop: { reason: 'damaged' }, notice: '刚才那一步没做成：本地服务退出了，没有说原因。文件换到一半，下次启动会先换回原来的。', back: false });
    for (const from of [undefined, { reason: 'damaged' } as const]) expect(afterAttempt(now, { ...tried, from }, { halfway: false, swapped })).toEqual({ stop: { reason: 'restored_unopened', message: '磁盘满了。' }, back: false });
    // 换过的是上一次，这一次没换成
    expect(afterAttempt(now, { ...tried, stamp: 'x', from: { reason: 'upgrade_failed' } }, { halfway: false, swapped })).toMatchObject({ stop: { reason: 'upgrade_failed' }, notice: '刚才那一步没做成：磁盘满了。' });
    expect(afterAttempt({ reason: 'upgrade_failed', message: 'x' }, tried, { halfway: false, swapped })).toEqual({ stop: { reason: 'upgrade_failed', message: 'x' }, back: false });
  });

  it('已经换成备份、没打开过的：不管停在哪种情况，最上面都写明，列出备份能换回去；被别的进程占着时除外', () => {
    backup(swapped.kept);
    writeFileSync(join(dir, 'restore-unopened.json'), JSON.stringify({ backup: 'manual-2026-12-20T02-00-00-000Z', stamp: STAMP }));
    for (const reason of ['upgrade_failed', 'damaged', 'damage_suspected', 'index_damaged', 'newer_data', 'too_many_crashes', 'restored_unopened'] as const) {
      const page = view(reason);
      expect(page.notice, reason).toMatch(/^数据已经换成 2026年12月(19|20)日 .*的备份，但没能打开。/);
      expect(page.notice).toContain(`上次能正常打开的数据在 backups 里的 ${swapped.kept}，没有动；在下面选第一行就能换回去`);
      expect(page.backups.map((b) => b.name)).toContain(swapped.kept);
    }
    expect(view('upgrade_failed', dir, false, '刚才那一步没做成：x。').notice).toMatch(/^刚才那一步没做成：x。数据已经换成/);
    expect(view('data_root_locked')).toMatchObject({ backups: [] });
    expect(view('data_root_locked').notice).toBeUndefined();
    rmSync(join(dir, 'backups'), { recursive: true });
    expect(view('upgrade_failed').notice).toContain('恢复之前这里没有数据库');
  });

  it('连着恢复几次都没打开：指的是最早那份，放第一行；那份恢复之前就打不开的，不推荐它', () => {
    const later = 'before-restore-2026-12-23T11-00-00-000Z';
    for (const name of [swapped.kept, later, 'manual-2026-12-23T12-00-00-000Z']) backup(name);
    const record = (more: object) => writeFileSync(join(dir, 'restore-unopened.json'), JSON.stringify({ backup: 'manual-2026-12-20T02-00-00-000Z', stamp: '2026-12-23T11-00-00-000Z', original: swapped.kept, ...more }));
    record({});
    const page = view('upgrade_failed');
    expect(page.notice).toContain(swapped.kept);
    expect(page.backups.map((b) => [b.name, b.lastGood])).toEqual([[swapped.kept, true], ['manual-2026-12-23T12-00-00-000Z', undefined], [later, undefined]]);
    record({ broken: true });
    expect(view('damaged').notice).toContain(`${swapped.kept}，没有动，不过那时候就打不开`);
    expect(view('damaged').backups[0]).toMatchObject({ name: 'manual-2026-12-23T12-00-00-000Z' });
    expect(view('damaged').backups.some((b) => b.lastGood)).toBe(false);
  });

  it('恢复那次停在别的原因、没换过文件：说没有恢复；换过的不说', () => {
    const tried: Attempt = { action: 'restore', stamp: STAMP };
    const locked = { reason: 'data_root_locked' as const, message: 'x' };
    expect(afterAttempt(locked, tried)).toEqual({ stop: locked, notice: '刚才选的备份没有恢复，数据没有改动。', back: false });
    expect(afterAttempt(locked, { ...tried, stamp: 'x' }, { halfway: false, swapped }).notice).toContain('没有恢复');
    // 数据是什么样说不准的，不说没有改动
    expect(afterAttempt({ reason: 'restore_unreadable' }, tried, { halfway: true }).notice).toBe('刚才选的备份没有恢复。');
    expect(afterAttempt({ reason: 'folder_missing' }, tried).notice).toBe('刚才选的备份没有恢复。');
    expect(afterAttempt(locked, tried, { halfway: false, swapped }).notice).toBeUndefined();
    expect(afterAttempt(locked, { action: 'retry' }).notice).toBeUndefined();
  });

  it('只有索引坏了、还没查过：不提恢复步骤，也不给从头开始', () => {
    backup('manual-2026-12-20T02-00-00-000Z');
    expect(view('index_damaged').steps).toEqual([]);
    expect(ids('index_damaged')).toEqual(['rebuild_index', 'open_folder', 'quit']);
    expect(view('damage_suspected').steps).toEqual([]);
    expect(view('damage_suspected').actions[0]).toEqual({ id: 'retry', label: '从头检查一遍' });
  });

  it('坏了、不见了：有备份写最近一份和步骤，没有就说没有', () => {
    expect(view('damaged').steps).toEqual([]);
    expect(view('damaged').lines.join()).toContain('没有找到备份');
    backup('manual-2026-12-20T02-00-00-000Z');
    expect(view('damaged').steps.join()).toContain('manual-2026-12-20T02-00-00-000Z');
    writeFileSync(join(dir, 'backups', 'paldock-v70-2026-12-21T02-00-00-000Z.db'), 'x');
    expect(view('data_missing').steps.join()).toContain('改名为 paldock.db');
  });

  it('坏了、不见了：不管有没有找到备份，都写放备份之前先移走 -wal、-shm；真有 -wal 时再说清它是什么', () => {
    for (const reason of ['damaged', 'data_missing'] as const) {
      expect(view(reason).lines.join()).toContain('先把这里的 paldock.db-wal、paldock.db-shm 移走，不要删');
      expect(view(reason).lines.join()).not.toContain('旁边还有');
    }
    expect(view('index_damaged').lines.join()).not.toContain('-wal');
    writeFileSync(join(dir, 'paldock.db-wal'), 'x');
    expect(view('damaged').lines.join()).toContain('备份本身不一定坏');
    // 原来那个库放回来时要连着它，里面可能有最后几条
    expect(view('data_missing').lines.join()).toContain('放回的是原来那个 paldock.db，就别动它');
    backup('manual-2026-12-20T02-00-00-000Z');
    expect(view('damaged').steps.join()).toContain('换更早的一份');
  });

  it('点的那一步没做成：还是原来那种情况的页面，最上面写原因', () => {
    const at: Stop = { reason: 'index_damaged', message: '只有搜索索引坏了。' };
    const tried: Attempt = { action: 'rebuild_index', from: at };
    expect(afterAttempt({ reason: 'action_failed', message: '磁盘满了。数据没有改动' }, tried)).toEqual({ stop: at, notice: '刚才那一步没做成：磁盘满了。数据没有改动。', back: false });
    expect(afterAttempt({ reason: 'action_failed' }, tried).notice).toContain('没有说原因');
    // 做完了、或者再查是另一种情况：照新的显示
    const other: Stop = { reason: 'damaged', message: '重建以后还是坏的。' };
    expect(afterAttempt(other, tried)).toEqual({ stop: other, back: false });
    expect(afterAttempt(other, undefined)).toEqual({ stop: other, back: false });
    expect(view('index_damaged', dir, false, '没做成').notice).toBe('没做成');
  });

  it('换过去的文件夹打不开：回到原来那页，写明是哪个、为什么，还能再选', () => {
    const at: Stop = { reason: 'data_missing', message: '数据库不见了。' };
    const tried: Attempt = { action: 'choose', from: at, chosen: 'D:/另一个' };
    const r = afterAttempt({ reason: 'damaged', message: '数据库文件坏了。' }, tried);
    expect(r).toMatchObject({ stop: at, back: true });
    expect(r.notice).toContain('D:/另一个');
    expect(r.notice).toContain('数据库文件坏了');
    expect(r.notice).toContain('还是原来的位置');
    expect(afterAttempt({ reason: 'folder_missing' }, tried).notice).toContain('找不到数据文件夹');
    expect(view(at.reason as 'data_missing').actions.map((a) => a.id)).toContain('choose');
  });

  it('换过去之前先给他看一眼：路径、数据库最后修改的时间（算上 -wal），默认取消', () => {
    writeFileSync(join(dir, 'paldock.db'), 'x');
    utimesSync(join(dir, 'paldock.db'), new Date('2026-11-01T12:00:00'), new Date('2026-11-01T12:00:00'));
    expect(chooseDialog(dir)).toMatchObject({ defaultId: 0, cancelId: 0, buttons: ['取消', '用这个文件夹'] });
    expect(chooseDialog(dir).detail).toContain(dir);
    expect(chooseDialog(dir).detail).toContain('2026年11月1日');
    writeFileSync(join(dir, 'paldock.db-wal'), 'x');
    utimesSync(join(dir, 'paldock.db-wal'), new Date('2026-11-03T12:00:00'), new Date('2026-11-03T12:00:00'));
    expect(chooseDialog(dir).detail).toContain('2026年11月3日');
  });

  it('最近的备份：做到一半的、重建索引前抄的、别人放的都不算', () => {
    for (const name of ['manual-2026-12-23T02-00-00-000Z.partial', 'before-rebuild-2026-12-23T02-00-00-000Z', '我自己放的']) backup(name);
    expect(latestBackup(dir)).toBeUndefined();
    backup('manual-2026-12-01T02-00-00-000Z');
    expect(latestBackup(dir)?.name).toBe('manual-2026-12-01T02-00-00-000Z');
  });

  it('文件夹不在：上一层也不在（盘没接上）时不给从头开始；环境变量指定的目录换不了文件夹', () => {
    expect(ids('folder_missing', join(dir, 'gone'))).toEqual(['retry', 'choose', 'start_over', 'quit']);
    expect(ids('folder_missing', join(dir, 'drive', 'gone'))).toEqual(['retry', 'choose', 'quit']);
    expect(ids('data_missing', dir, true)).not.toContain('choose');
  });

  it('从头开始的确认框：写明移去哪，默认是取消；上次移到一半的接着用同一个名字', () => {
    const stamp = repairStamp(new Date('2026-12-23T10:00:00.000Z'));
    expect(startOverDialog(dir, stamp)).toMatchObject({ defaultId: 0, cancelId: 0, buttons: ['取消', '新建空的数据'] });
    expect(startOverDialog(dir, stamp).detail).toContain('没有找到原来的数据库文件');
    writeFileSync(join(dir, 'paldock.db'), '');
    expect(startOverDialog(dir, stamp).detail).toContain('移进 paldock-old-2026-12-23T10-00-00-000Z 文件夹');
    expect(startOverStamp(dir, new Date('2026-12-23T11:00:00.000Z'))).toBe('2026-12-23T11-00-00-000Z');
    // 主库移进去了，-wal 还没移，就被结束了
    const half = join(dir, `paldock-old-${stamp}.partial`);
    mkdirSync(half);
    renameSync(join(dir, 'paldock.db'), join(half, 'paldock.db'));
    writeFileSync(join(dir, 'paldock.db-wal'), 'x');
    expect(startOverStamp(dir, new Date('2026-12-23T11:00:00.000Z'))).toBe(stamp);
    expect(startOverDialog(dir, stamp).detail).toContain('接着移');
    // 他又放了一份库进来：不是同一份，另起一个
    writeFileSync(join(dir, 'paldock.db'), 'x');
    expect(startOverStamp(dir, new Date('2026-12-23T11:00:00.000Z'))).toBe('2026-12-23T11-00-00-000Z');
  });

  it('选原来的数据文件夹：没有库、空的库、备份都不收', () => {
    expect(rejectExistingRoot(dir)).toContain('没有 PalDock 的数据库');
    writeFileSync(join(dir, 'paldock.db'), '');
    expect(rejectExistingRoot(dir)).toContain('没有 PalDock 的数据库');
    writeFileSync(join(dir, 'paldock.db'), 'x');
    expect(rejectExistingRoot(dir)).toBeUndefined();
    const manual = join(dir, 'backups', 'manual-2026-12-20T02-00-00-000Z');
    mkdirSync(manual, { recursive: true });
    writeFileSync(join(manual, 'paldock.db'), 'x');
    expect(rejectExistingRoot(manual)).toContain('这是一份备份');
  });
});

describe('第一次选数据文件夹', () => {
  it('空的、只有别的东西的、里面有库的：不多问', () => {
    expect(usedFolderDialog(dir)).toBeUndefined();
    writeFileSync(join(dir, '照片.zip'), 'x');
    expect(usedFolderDialog(dir)).toBeUndefined();
    backup('manual-2026-12-20T02-00-00-000Z');
    writeFileSync(join(dir, 'paldock.db'), 'x');
    expect(usedFolderDialog(dir)).toBeUndefined();
  });

  it('有同名的文件夹、没有库（或是 0 字节）：当场问，写明有哪几个；默认是换一个', () => {
    // 空的 backups 不拦启动，也不用问
    mkdirSync(join(dir, 'backups'));
    expect(usedFolderDialog(dir)).toBeUndefined();
    writeFileSync(join(dir, 'backups', '照片.zip'), 'x');
    mkdirSync(join(dir, 'personal'));
    for (const spoil of [() => {}, () => writeFileSync(join(dir, 'paldock.db'), '')]) {
      spoil();
      const box = usedFolderDialog(dir)!;
      expect(box.message + box.detail).toContain('backups、personal');
      expect(box).toMatchObject({ defaultId: 0, cancelId: 0, buttons: ['换一个文件夹', '就用这个'] });
    }
  });
});

describe('没在这台电脑上打开过的数据', () => {
  it('问是接着用还是旧备份：写明在哪、什么时候改的、两种各会怎样；默认是不用它', () => {
    writeFileSync(join(dir, 'paldock.db'), 'x');
    utimesSync(join(dir, 'paldock.db'), new Date('2026-11-01T12:00:00'), new Date('2026-11-01T12:00:00'));
    const box = unseenDataDialog(dir, '换一个文件夹');
    expect(box).toMatchObject({ defaultId: 0, cancelId: 0, buttons: ['换一个文件夹', '搬过来接着用', '这是旧备份'] });
    for (const part of [dir, '2026年11月1日', '错过的提醒会补上', '都不会自己动', '拿不准就选']) expect(box.detail).toContain(part);
  });

  it('打开过没有：看编号文件里有没有这个目录；没有这个文件是没打开过，读不懂的不问', () => {
    const guard = join(dir, 'restore-guard.json');
    expect(openedHere(guard, dir)).toBe(false);
    writeFileSync(guard, JSON.stringify({ [dataRootKey(join(dir, '别处'))]: {} }));
    expect(openedHere(guard, dir)).toBe(false);
    expect(openedHere(guard, `${join(dir, '别处')}/`)).toBe(true);
    writeFileSync(guard, '{');
    expect(openedHere(guard, dir)).toBe(true);
  });
});

describe('bootstrap.json', () => {
  it('旧版本写的只有目录也读得懂；写完不留临时文件；坏的算没选过', () => {
    const path = join(dir, 'user', 'bootstrap.json');
    expect(readBootstrap(path)).toBeUndefined();
    writeBootstrap(path, { dataRoot: 'D:/data', opened: true });
    expect(readBootstrap(path)).toEqual({ dataRoot: 'D:/data', opened: true });
    expect(readdirSync(join(dir, 'user'))).toEqual(['bootstrap.json']);
    // 旧版本照样只取 dataRoot
    expect((JSON.parse(readFileSync(path, 'utf8')) as { dataRoot: string }).dataRoot).toBe('D:/data');
    writeFileSync(path, '{"dataRoot":"D:/old"}');
    expect(readBootstrap(path)).toEqual({ dataRoot: 'D:/old' });
    writeBootstrap(path, { dataRoot: 'D:/old', oldCopy: true });
    expect(readBootstrap(path)).toEqual({ dataRoot: 'D:/old', oldCopy: true });
    for (const bad of ['', '{', '{}', '{"dataRoot":""}']) {
      writeFileSync(path, bad);
      expect(readBootstrap(path)).toBeUndefined();
    }
  });
});
