import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compareVersions as compare } from '../../../scripts/release.mjs';
import { SERVICE_VERSION } from './service.js';

const desktop = JSON.parse(readFileSync(new URL('../../desktop/package.json', import.meta.url), 'utf8')) as { version: string };

describe('版本号（AU-12）', () => {
  it('本地服务的版本就是 apps/desktop/package.json 的版本（只写在那一处，构建前生成）', () => {
    expect(SERVICE_VERSION).toBe(desktop.version);
  });

  it('这一版比装过的 0.4.0-p4.24.3、0.4.0-ux.2、0.4.0-ux.8、0.4.0-ux.9、0.5.0-p5.1、0.5.0-p5.2、0.5.0-p5.3、0.5.0-p5.4、0.5.0-p5.5、0.5.0-p5.6、0.5.0-p5.7、0.5.0-p5.8，和 0.5.0-p5.9 到 0.5.0-p5.12、0.6.0-p6.0、0.6.0-p6.1 都新，也比正式版 0.4.0、0.5.0 新，装上去不算降级；比后面审批那一包 0.6.0-p6.3 和正式版 0.6.0 早', () => {
    expect(compare(desktop.version, '0.4.0-p4.24.3')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.4.0-ux.2')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.4.0-ux.8')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.4.0-ux.9')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.4.0')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.5.0-p5.1')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.5.0-p5.2')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.5.0-p5.3')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.5.0-p5.4')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.5.0-p5.5')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.5.0-p5.6')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.5.0-p5.7')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.5.0-p5.8')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.5.0-p5.9')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.5.0-p5.10')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.5.0-p5.11')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.5.0-p5.12')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.5.0')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.6.0-p6.0')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.6.0-p6.1')).toBeGreaterThan(0);
    expect(compare(desktop.version, '0.6.0-p6.3')).toBeLessThan(0);
    expect(compare(desktop.version, '0.6.0')).toBeLessThan(0);
  });
});
