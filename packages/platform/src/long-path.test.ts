import { basename, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { longPath } from './paths.js';

const REAL: Record<string, string> = { 'RUNNER~1': 'runneradmin', 'ENV~1': '.env', 'LONG-D~1.JS': 'long-directory.json' };
const seen: string[] = [];
const nameOf = (path: string) => (seen.push(path), REAL[/[^\\/]+$/.exec(path)![0]]);

describe('短文件名换成真名', () => {
  it('只换写着 ~数字、现在存在的那几段，分隔符和别的字不动', () => {
    expect.soft(longPath('C:\\Users\\RUNNER~1\\AppData\\ENV~1', '', nameOf)).toBe('C:\\Users\\runneradmin\\AppData\\.env');
    expect.soft(longPath('C:/Users/RUNNER~1/x', '', nameOf)).toBe('C:/Users/runneradmin/x');
    expect.soft(longPath('./LONG-D~1.JS', '', nameOf)).toBe('./long-directory.json');
    for (const same of ['a~1.txt', 'C:/x/NOPE~1', 'backup~', '~/x', '~2x', 'README.md']) expect.soft(longPath(same, '', nameOf), same).toBe(same);
  });

  it('相对路径从 base 找', () => {
    seen.length = 0;
    expect.soft(longPath('ENV~1', resolve('/work/repo'), nameOf)).toBe('.env');
    expect.soft(seen).toEqual([resolve('/work/repo/ENV~1')]);
  });

  it.skipIf(process.platform === 'win32')('没有短文件名的系统上原样返回', () => {
    expect.soft(longPath('/tmp/RUNNER~1/x')).toBe('/tmp/RUNNER~1/x');
    expect.soft(basename(longPath('ENV~1', '/tmp'))).toBe('ENV~1');
  });
});
