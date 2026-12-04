import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { surfaceRecorder, testSwitches } from './test-switches.js';

describe('脚本用的测试开关（只在开发构建里认）', () => {
  const all = { PALDOCK_TEST_HIDDEN: '1', PALDOCK_TEST_INACTIVE_WINDOW: '1', PALDOCK_TEST_SURFACE_LOG: '/tmp/x.log' };

  it('打包版一个都不认', () => {
    expect(testSwitches(true, all)).toEqual({ inactive: false, hidden: false, surfaceLog: null });
  });

  it('开发构建：什么都不露也就不抢前台；只要不抢前台的照常显示；没设的都关', () => {
    expect(testSwitches(false, { PALDOCK_TEST_HIDDEN: '1' })).toEqual({ inactive: true, hidden: true, surfaceLog: null });
    expect(testSwitches(false, { PALDOCK_TEST_INACTIVE_WINDOW: '1' })).toEqual({ inactive: true, hidden: false, surfaceLog: null });
    expect(testSwitches(false, all).surfaceLog).toBe('/tmp/x.log');
    expect(testSwitches(false, { PALDOCK_TEST_HIDDEN: 'yes' })).toEqual({ inactive: false, hidden: false, surfaceLog: null });
  });

  it('露面记录：设了文件每次记一行，没设什么都不做，写不进去不抛', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pd-surfaces-'));
    try {
      const file = join(dir, 'surfaces.log');
      const record = surfaceRecorder(file);
      record('window');
      record('notification');
      expect(readFileSync(file, 'utf8')).toBe('window\nnotification\n');
      expect(() => surfaceRecorder(null)('tray')).not.toThrow();
      expect(() => surfaceRecorder(join(dir, '没有的目录', 'a.log'))('tray')).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
