import { ServiceExitCode } from '@paldock/contracts';
import { NewerDataError } from '@paldock/storage-sqlite';
import { DataRootLockedError } from './service.js';

/** 服务起不来：告诉桌面的原因和退出码。数据目录被占用、数据比程序新，桌面据退出码不再重启。 */
export function startFailure(error: unknown): { reason: 'locked' | 'newer_data' | 'error'; exitCode: number } {
  if (error instanceof DataRootLockedError) return { reason: 'locked', exitCode: ServiceExitCode.locked };
  if (error instanceof NewerDataError) return { reason: 'newer_data', exitCode: ServiceExitCode.newerData };
  return { reason: 'error', exitCode: ServiceExitCode.error };
}
