import { ServiceExitCode, type ServiceToParent } from '@paldock/contracts';
import { NewerDataError, UpgradeFailedError } from '@paldock/storage-sqlite';
import { DataRootLockedError } from './service.js';

type FatalReason = Extract<ServiceToParent, { type: 'fatal' }>['reason'];

/** 启动失败归哪一类、按哪个退出码退：看护程序只看退出码决定要不要重启。 */
export function startFailure(error: unknown): { reason: FatalReason; exitCode: number } {
  if (error instanceof DataRootLockedError) return { reason: 'locked', exitCode: ServiceExitCode.locked };
  if (error instanceof NewerDataError) return { reason: 'newer_data', exitCode: ServiceExitCode.newerData };
  if (error instanceof UpgradeFailedError) return { reason: 'upgrade_failed', exitCode: ServiceExitCode.upgradeFailed };
  return { reason: 'error', exitCode: ServiceExitCode.error };
}
