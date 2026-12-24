import { NewerDataError } from '@paldock/storage-sqlite';
import { describe, expect, it } from 'vitest';
import { DataRootLockedError } from './service.js';
import { startFailure } from './start-failure.js';

describe('服务起不来时告诉桌面什么（P5.10）', () => {
  it('数据比程序新、数据目录被占用、别的错误：各自的原因和退出码', () => {
    expect(startFailure(new NewerDataError(73, 72))).toEqual({ reason: 'newer_data', exitCode: 76 });
    expect(startFailure(new DataRootLockedError(1234))).toEqual({ reason: 'locked', exitCode: 75 });
    expect(startFailure(new Error('别的'))).toEqual({ reason: 'error', exitCode: 1 });
  });
});
