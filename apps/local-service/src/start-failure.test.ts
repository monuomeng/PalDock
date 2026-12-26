import { ServiceExitCode } from '@paldock/contracts';
import { DataDamagedError, DataMissingError, NewerDataError, RepairFailedError, RestoreJournalError, UpgradeFailedError } from '@paldock/storage-sqlite';
import { describe, expect, it } from 'vitest';
import { DataRootLockedError } from './service.js';
import { failureText, startFailure } from './start-failure.js';

describe('启动失败的归类', () => {
  it('重启没用的几种各有退出码，其余照旧按出错退出', () => {
    expect(startFailure(new DataRootLockedError(1))).toEqual({ reason: 'locked', exitCode: ServiceExitCode.locked });
    expect(startFailure(new NewerDataError(71, 70))).toEqual({ reason: 'newer_data', exitCode: ServiceExitCode.newerData });
    expect(startFailure(new UpgradeFailedError(70, 71, undefined, new Error('x')))).toEqual({ reason: 'upgrade_failed', exitCode: ServiceExitCode.upgradeFailed });
    expect(startFailure(new DataDamagedError('checked', new Error('x')))).toEqual({ reason: 'damaged', exitCode: ServiceExitCode.damaged });
    expect(startFailure(new DataDamagedError('rebuilt', new Error('x')))).toEqual({ reason: 'damaged', exitCode: ServiceExitCode.damaged });
    expect(startFailure(new DataDamagedError('index', new Error('x')))).toEqual({ reason: 'index_damaged', exitCode: ServiceExitCode.indexDamaged });
    expect(startFailure(new DataDamagedError('unchecked', new Error('x')))).toEqual({ reason: 'damage_suspected', exitCode: ServiceExitCode.damageSuspected });
    expect(startFailure(new DataDamagedError('backup', new Error('x')))).toEqual({ reason: 'damage_suspected', exitCode: ServiceExitCode.damageSuspected });
    expect(startFailure(new DataMissingError('D:/data', 'zero', 'backups'))).toEqual({ reason: 'data_missing', exitCode: ServiceExitCode.dataMissing });
    expect(startFailure(new RestoreJournalError('D:/data/restore-journal.json', new Error('x')))).toEqual({ reason: 'restore_unreadable', exitCode: ServiceExitCode.restoreUnreadable });
    expect(startFailure(new Error('x'))).toEqual({ reason: 'error', exitCode: ServiceExitCode.error });
  });

  it('磁盘满、没权限这类换成人话，带上原话；别的照原样', () => {
    expect(failureText(Object.assign(new Error('database or disk is full'), { errcode: 13 }))).toBe('磁盘满了，数据库写不进去：请腾出一些空间。出错的原话：database or disk is full');
    expect(failureText(Object.assign(new Error('unable to open database file'), { errcode: 14 }))).toContain('数据库文件打不开');
    expect(failureText(Object.assign(new Error('EACCES: x'), { code: 'EACCES' }))).toContain('没有权限');
    expect(failureText(new Error('别的'))).toBe('别的');
    // 恢复页上点的那一步没做成
    const full = Object.assign(new Error('ENOSPC: x'), { code: 'ENOSPC' });
    expect(failureText(new RepairFailedError(true, full))).toBe('磁盘满了，写不进去：请腾出一些空间。出错的原话：ENOSPC: x。数据没有改动');
    expect(failureText(new RepairFailedError(false, full))).toContain('没移完');
    expect(failureText(new RepairFailedError(false, new Error('占着'), '文件换到一半'))).toBe('占着。文件换到一半');
    // 刚从备份换进来的：不叫他装回旧版本
    const upgrade = new UpgradeFailedError(70, 71, undefined, new Error('x'));
    expect(failureText(upgrade)).toContain('装回原来的版本');
    expect(failureText(upgrade, true)).not.toContain('装回原来的版本');
    expect(failureText(upgrade, true)).toContain('停在升到第 71 版那一步');
  });

  it('数据比程序新、数据目录被占用、别的错误：各自的原因和退出码', () => {
    expect(startFailure(new NewerDataError(73, 72))).toEqual({ reason: 'newer_data', exitCode: 76 });
    expect(startFailure(new DataRootLockedError(1234))).toEqual({ reason: 'locked', exitCode: 75 });
    expect(startFailure(new Error('别的'))).toEqual({ reason: 'error', exitCode: 1 });
  });
});
