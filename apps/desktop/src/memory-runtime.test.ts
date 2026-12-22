import { join } from 'node:path';
import { ParentToService } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { memoryRuntimeDir } from './memory-runtime.js';

describe('项目记忆运行时目录交给本地服务（P5-12）', () => {
  const res = join('C:', 'Program Files', 'PalDock', 'resources');

  it('Windows 安装版：resources 下的 memory-runtime；开发构建只认 PALDOCK_MEMORY_RUNTIME', () => {
    expect(memoryRuntimeDir({ platform: 'win32', packaged: true, resourcesPath: res, env: {} })).toBe(join(res, 'memory-runtime'));
    // 安装版不认环境变量
    expect(memoryRuntimeDir({ platform: 'win32', packaged: true, resourcesPath: res, env: { PALDOCK_MEMORY_RUNTIME: 'D:/x' } })).toBe(join(res, 'memory-runtime'));
    expect(memoryRuntimeDir({ platform: 'win32', packaged: false, resourcesPath: res, env: {} })).toBeNull();
    expect(memoryRuntimeDir({ platform: 'win32', packaged: false, resourcesPath: res, env: { PALDOCK_MEMORY_RUNTIME: 'D:/rt' } })).toBe('D:/rt');
  });

  it('macOS、Linux：不给目录（服务回「这一版 macOS 上没有项目记忆」）', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      expect(memoryRuntimeDir({ platform, packaged: true, resourcesPath: res, env: {} })).toBeNull();
      expect(memoryRuntimeDir({ platform, packaged: false, resourcesPath: res, env: { PALDOCK_MEMORY_RUNTIME: '/rt' } })).toBeNull();
    }
  });

  it('init 消息带上目录或 null 都合法；空串不合法', () => {
    const init = { type: 'init', dataRoot: '/d', ipcPath: '/p', token: 'x'.repeat(43) };
    expect(ParentToService.safeParse({ ...init, memoryRuntimeDir: join(res, 'memory-runtime') }).success).toBe(true);
    expect(ParentToService.safeParse({ ...init, memoryRuntimeDir: null }).success).toBe(true);
    expect(ParentToService.safeParse(init).success).toBe(true);
    expect(ParentToService.safeParse({ ...init, memoryRuntimeDir: '' }).success).toBe(false);
  });
});
