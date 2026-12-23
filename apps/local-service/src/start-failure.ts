import { ServiceExitCode, type ServiceToParent } from '@paldock/contracts';
import { DataDamagedError, DataMissingError, NewerDataError, RepairFailedError, RestoreJournalError, UpgradeFailedError, upgradeFailedText } from '@paldock/storage-sqlite';
import { DataRootLockedError } from './service.js';

type FatalReason = Extract<ServiceToParent, { type: 'fatal' }>['reason'];

/** 启动失败归哪一类、按哪个退出码退：看护程序只看退出码决定要不要重启。 */
export function startFailure(error: unknown): { reason: FatalReason; exitCode: number } {
  if (error instanceof DataRootLockedError) return { reason: 'locked', exitCode: ServiceExitCode.locked };
  if (error instanceof NewerDataError) return { reason: 'newer_data', exitCode: ServiceExitCode.newerData };
  if (error instanceof UpgradeFailedError) return { reason: 'upgrade_failed', exitCode: ServiceExitCode.upgradeFailed };
  if (error instanceof DataDamagedError) {
    if (error.kind === 'index') return { reason: 'index_damaged', exitCode: ServiceExitCode.indexDamaged };
    if (error.kind === 'unchecked' || error.kind === 'backup') return { reason: 'damage_suspected', exitCode: ServiceExitCode.damageSuspected };
    return { reason: 'damaged', exitCode: ServiceExitCode.damaged };
  }
  if (error instanceof DataMissingError) return { reason: 'data_missing', exitCode: ServiceExitCode.dataMissing };
  if (error instanceof RestoreJournalError) return { reason: 'restore_unreadable', exitCode: ServiceExitCode.restoreUnreadable };
  return { reason: 'error', exitCode: ServiceExitCode.error };
}

// SQLite 主错误码：https://www.sqlite.org/rescode.html
const SQLITE_TEXT: Record<number, string> = {
  8: '数据库写不进去：文件是只读的，或者没有权限',
  10: '读写数据库文件出错：请看看数据所在的盘是不是正常',
  13: '磁盘满了，数据库写不进去：请腾出一些空间',
  14: '数据库文件打不开：请看看文件夹的权限，或者是不是被别的程序占着',
};
const FILE_TEXT: Record<string, string> = {
  ENOSPC: '磁盘满了，写不进去：请腾出一些空间',
  EACCES: '数据文件夹没有权限读写',
  EPERM: '数据文件夹没有权限读写',
  EROFS: '数据文件夹是只读的',
  EBUSY: '数据文件被别的程序占着',
};

/** 停下时给用户看的话：常见的几种换成人话，后面带上原话方便查；别的照原样。restored：库是刚从备份换进来的。 */
export function failureText(error: unknown, restored = false): string {
  if (error instanceof UpgradeFailedError) return upgradeFailedText(error.from, error.step, error.backupPath, error.cause, restored);
  if (error instanceof RepairFailedError) {
    return `${failureText(error.cause)}。${error.untouched ? '数据没有改动' : error.halfway}`;
  }
  const { errcode, code, message } = error as { errcode?: number; code?: string; message: string };
  const text = errcode === undefined ? FILE_TEXT[code ?? ''] : SQLITE_TEXT[errcode & 0xff];
  return text ? `${text}。出错的原话：${message}` : message;
}
