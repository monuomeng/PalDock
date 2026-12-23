import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readBootstrap, writeBootstrap } from './bootstrap.js';
import { latestBackup, recoveryView, rejectExistingRoot, repairStamp, startOverDialog, type StopReason } from './recovery.js';

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'paldock-recovery-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const backup = (name: string) => mkdirSync(join(dir, 'backups', name), { recursive: true });
const view = (reason: StopReason, dataRoot = dir, fixedRoot = false) => recoveryView(reason, { dataRoot, message: '服务写的原因。', fixedRoot })!;
const ids = (...args: Parameters<typeof view>) => view(...args).actions.map((a) => a.id);

describe('恢复页', () => {
  it('正常退出没有恢复页；其余都有标题、原因、按钮，都说清飞书和 Telegram 也停了', () => {
    expect(recoveryView('normal_exit', { dataRoot: dir, fixedRoot: false })).toBeUndefined();
    const all: StopReason[] = ['damaged', 'index_damaged', 'damage_suspected', 'data_missing', 'folder_missing', 'data_root_locked', 'newer_data', 'upgrade_failed', 'too_many_crashes'];
    for (const reason of all) {
      const page = view(reason);
      expect(page.title).not.toBe('');
      expect(page.actions.at(-1)).toEqual({ id: 'quit', label: '退出' });
      expect(page.lines.at(-1)).toContain('飞书');
      expect(page.lines[0]).toContain(reason === 'folder_missing' ? dir : '服务写的原因');
    }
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

  it('从头开始的确认框：写明改成什么名字，默认是取消', () => {
    const stamp = repairStamp(new Date('2026-12-23T10:00:00.000Z'));
    expect(startOverDialog(dir, stamp)).toMatchObject({ defaultId: 0, cancelId: 0, buttons: ['取消', '新建空的数据'] });
    expect(startOverDialog(dir, stamp).detail).toContain('没有找到原来的数据库文件');
    writeFileSync(join(dir, 'paldock.db'), '');
    expect(startOverDialog(dir, stamp).detail).toContain('改名为 paldock-old-2026-12-23T10-00-00-000Z.db');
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
    for (const bad of ['', '{', '{}', '{"dataRoot":""}']) {
      writeFileSync(path, bad);
      expect(readBootstrap(path)).toBeUndefined();
    }
  });
});
