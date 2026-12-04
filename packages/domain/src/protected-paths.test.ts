import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commandWords } from './protected-paths.js';

const words = (command: string) => commandWords(command, '/p', '/home/u', posix.resolve);

describe('commandWords', () => {
  it('相对路径按工作目录解析，参数开关不算', () => {
    expect(words('cat .env')).toEqual(['/p/cat', '/p/.env']);
    expect(words('git log -p -- .env')).toContain('/p/.env');
  });

  it('git 的 <rev>:<path> 另外取出冒号后面的路径（2026-12-04）；盘符不算', () => {
    expect(words('git show HEAD:.env')).toContain('/p/.env');
    expect(words('git show HEAD~1:src/.env')).toContain('/p/src/.env');
    expect(words('git show main:config/secrets.pem')).toContain('/p/config/secrets.pem');
    expect(commandWords('type C:\\p\\a.txt', 'C:\\p', 'C:\\u', (base, p) => (/^[A-Za-z]:/.test(p) ? p : `${base}\\${p}`))).toEqual(['C:\\p\\type', 'C:\\p\\a.txt']);
  });
});
