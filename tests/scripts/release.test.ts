import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { changesOf, checkBefore, compareVersions, isSigned, releaseNotes } from '../../scripts/release.mjs';

const LOG = `# 变更记录\n\n开头的话\n\n## 0.6.0（还没发布）\n\n- 新的\n\n## 0.5.0（2027-01-02）\n\n- 旧的\n\n## 0.4.0\n`;
const READY = { version: '0.6.0', tags: ['v0.5.0', '别的标签'], changes: '- 新的', dirty: [] as string[], commit: 'abc', node: '24', electronNode: '24', runtime: true };
const failed = (facts: Partial<typeof READY>) => checkBefore('0.6.0', { ...READY, ...facts }).filter(([ok]) => !ok).map(([, text]) => text);

/** 只有文件头的假 exe：magic 是 64 位（0x20b）或 32 位（0x10b），size 是证书表多大。 */
function exe(magic: number, size: number): Buffer {
  const file = Buffer.alloc(512);
  file.write('MZ', 0, 'latin1');
  file.writeUInt32LE(0x80, 0x3c);
  file.write('PE\0\0', 0x80, 'latin1');
  file.writeUInt16LE(magic, 0x98);
  file.writeUInt32LE(size, 0x98 + (magic === 0x20b ? 112 : 96) + 36);
  return file;
}

describe('发布前后查一遍', () => {
  it('版本先后：正式版比它的试用版新，数字按大小、比字母早，少一段的早', () => {
    const sorted = ['0.5.0-1', '0.5.0-p5', '0.5.0-p5.8', '0.5.0-p5.10', '0.5.0', '0.6.0-p6.1', '0.6.0-rc.1', '0.6.0', '0.10.0'];
    expect([...sorted].reverse().sort(compareVersions)).toEqual(sorted);
    expect(() => compareVersions('0.6', '0.6.0')).toThrow('版本号不对');
  });

  it('变更记录：找到这一版的一节，试用版用正式版那一节；空的算没写', () => {
    expect(changesOf(LOG, '0.6.0')).toBe('- 新的');
    expect(changesOf(LOG, '0.5.0-p5.9')).toBe('- 旧的');
    expect(changesOf(LOG, '0.4.0')).toBeUndefined();
    expect(changesOf(LOG, '0.6')).toBeUndefined();
  });

  it('都对就放行；差哪一样说哪一样', () => {
    expect(failed({})).toEqual([]);
    expect(failed({ version: '0.5.0' })).toEqual(['apps/desktop/package.json 的版本是 0.5.0']);
    expect(failed({ tags: ['v0.6.0', 'v0.7.0-p7.1', 'v0.5.0'] })).toEqual(['已经有一样或更新的标签：0.6.0、0.7.0-p7.1']);
    expect(failed({ dirty: [' M a.ts'], electronNode: '26', runtime: false })).toHaveLength(3);
  });

  it('签没签名看文件头；不是 exe 的报错', () => {
    expect([exe(0x20b, 0), exe(0x20b, 9000), exe(0x10b, 0), exe(0x10b, 9000)].map(isSigned)).toEqual([false, true, false, true]);
    expect(() => isSigned(Buffer.alloc(512))).toThrow('不是 Windows 的安装包');
  });

  it('发布说明：没签名的写明，带校验值和怎么核对', () => {
    const made = { version: '0.6.0', commit: 'abc', name: 'PalDock-Setup-0.6.0.exe', bytes: 5, sha256: 'ff00', changes: '- 新的' };
    const text = releaseNotes({ ...made, signed: false });
    expect(text).toContain('未签名');
    expect(text).toContain('| PalDock-Setup-0.6.0.exe | 5 | `ff00` |');
    expect(text).toContain('Get-FileHash');
    expect(releaseNotes({ ...made, signed: true })).not.toContain('未签名');
  });

  it('仓库里的变更记录有要发的这一版', () => {
    expect(changesOf(readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8'), '0.6.0')).toBeTruthy();
  });
});
