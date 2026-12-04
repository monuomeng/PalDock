import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { httpsUrl, revealable } from './links.js';

describe('网页链接', () => {
  it('只放行 https，不带账号密码；别的都拒绝', () => {
    expect(httpsUrl('https://example.com/a?b=1#c')).toBe('https://example.com/a?b=1#c');
    for (const bad of ['http://example.com', 'file:///C:/Windows', 'javascript:alert(1)', 'https://u:p@example.com', 'ftp://x', '不是网址', 42, null, `https://example.com/${'a'.repeat(3000)}`]) expect(httpsUrl(bad)).toBeNull();
  });
});

describe('在文件夹中显示', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pd-reveal-'));
    for (const dir of ['outputs/t1', 'project/src', 'elsewhere']) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, 'outputs/t1/结论.md'), 'x');
    writeFileSync(join(root, 'elsewhere/secret.txt'), 'x');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('输出目录和项目目录下的放行；外面的、相对路径、.. 穿越、经链接指出去的都拒绝', () => {
    const roots = [join(root, 'outputs'), join(root, 'project')];
    expect(revealable(join(root, 'outputs/t1/结论.md'), roots)).toBe(join(root, 'outputs/t1/结论.md'));
    expect(revealable(join(root, 'project/src'), roots)).toBe(join(root, 'project/src'));
    expect(revealable(join(root, 'elsewhere/secret.txt'), roots)).toBeNull();
    expect(revealable(join(root, 'outputs/../elsewhere/secret.txt'), roots)).toBeNull();
    expect(revealable('outputs/t1/结论.md', roots)).toBeNull();
    expect(revealable(undefined, roots)).toBeNull();
    symlinkSync(join(root, 'elsewhere'), join(root, 'project/link'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(revealable(join(root, 'project/link/secret.txt'), roots)).toBeNull();
  });
});
