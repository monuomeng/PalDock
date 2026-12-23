import { ServiceExitCode } from '@paldock/contracts';
import { NewerDataError, UpgradeFailedError } from '@paldock/storage-sqlite';
import { describe, expect, it } from 'vitest';
import { DataRootLockedError } from './service.js';
import { startFailure } from './start-failure.js';

describe('启动失败的归类', () => {
  it('重启没用的三种各有退出码，其余照旧按出错退出', () => {
    expect(startFailure(new DataRootLockedError(1))).toEqual({ reason: 'locked', exitCode: ServiceExitCode.locked });
    expect(startFailure(new NewerDataError(71, 70))).toEqual({ reason: 'newer_data', exitCode: ServiceExitCode.newerData });
    expect(startFailure(new UpgradeFailedError(70, 71, undefined, new Error('x')))).toEqual({ reason: 'upgrade_failed', exitCode: ServiceExitCode.upgradeFailed });
    expect(startFailure(new Error('x'))).toEqual({ reason: 'error', exitCode: ServiceExitCode.error });
  });
});
