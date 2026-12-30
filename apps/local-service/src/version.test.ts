import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SERVICE_VERSION } from './service.js';

const desktop = JSON.parse(readFileSync(new URL('../../desktop/package.json', import.meta.url), 'utf8')) as { version: string };

/** semver 先后（只比到预发布标识，够核对安装包版本用）：负数 = a 更早。 */
function compare(a: string, b: string): number {
  const split = (v: string) => {
    const [core, pre] = v.split('-', 2) as [string, string | undefined];
    return { core: core.split('.').map(Number), pre: pre?.split('.') };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i]! - y.core[i]!;
  if (!x.pre || !y.pre) return x.pre ? -1 : y.pre ? 1 : 0;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]];
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    if (p === q) continue;
    const [m, n] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (m && n) return Number(p) - Number(q);
    if (m !== n) return m ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

describe('版本号（AU-12）', () => {
  it('本地服务的版本就是 apps/desktop/package.json 的版本（只写在那一处，构建前生成）', () => {
    expect(SERVICE_VERSION).toBe(desktop.version);
  });

  it('这一版比装过的 0.4.0-p4.24.3、0.4.0-ux.2、0.4.0-ux.8、0.4.0-ux.9、0.5.0-p5.1、0.5.0-p5.2、0.5.0-p5.3、0.5.0-p5.4、0.5.0-p5.5、0.5.0-p5.6、0.5.0-p5.7、0.5.0-p5.8、上一个安装包 0.5.0-p5.10 和没打成安装包的 0.5.0-p5.9 都新，也比正式版 0.4.0 新，装上去不算降级；比正式版 0.5.0 早', () => {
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
    expect(compare(desktop.version, '0.5.0')).toBeLessThan(0);
    // 比较本身：数字按大小、数字早于字母、少一段的早
    expect([compare('0.4.0-ux.10', '0.4.0-ux.9'), compare('0.4.0-1', '0.4.0-a'), compare('0.4.0-ux', '0.4.0-ux.1')].map(Math.sign)).toEqual([1, -1, -1]);
  });
});
