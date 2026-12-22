import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { memoryLaunch } from './memory-launch.js';

describe('项目记忆垫片怎么起', () => {
  it('macOS、Linux 不带运行时：用不了，不报错', () => {
    expect(memoryLaunch({ platform: 'darwin', runtimeDir: '/x', fake: false })).toEqual({ unavailable: 'unsupported_platform' });
    expect(memoryLaunch({ platform: 'linux', runtimeDir: null, fake: false })).toEqual({ unavailable: 'unsupported_platform' });
  });

  it('Windows：目录或文件缺了回 no_runtime；齐了用 -I -B -X utf8，环境变量走白名单', () => {
    const dir = mkdtempSync(join(tmpdir(), 'paldock-memrt-'));
    try {
      expect(memoryLaunch({ platform: 'win32', runtimeDir: null, fake: false })).toEqual({ unavailable: 'no_runtime' });
      writeFileSync(join(dir, 'python.exe'), '');
      expect(memoryLaunch({ platform: 'win32', runtimeDir: dir, fake: false })).toEqual({ unavailable: 'no_runtime' });
      writeFileSync(join(dir, 'memshim.py'), '');
      const launch = memoryLaunch({ platform: 'win32', runtimeDir: dir, fake: false });
      expect(launch).toMatchObject({ file: join(dir, 'python.exe'), args: ['-I', '-B', '-X', 'utf8', join(dir, 'memshim.py')] });
      if ('env' in launch) expect(Object.keys(launch.env).some((k) => k.startsWith('PYTHON') || k.startsWith('PALDOCK'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('假进程：用本进程的 Node 跑仓库里的 fake-memshim.mjs', () => {
    const launch = memoryLaunch({ platform: 'darwin', runtimeDir: null, fake: true });
    expect('args' in launch && launch.args[0]?.endsWith(join('desktop', 'memory', 'fake-memshim.mjs'))).toBe(true);
  });
});
