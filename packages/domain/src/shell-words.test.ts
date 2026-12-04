import { describe, expect, it } from 'vitest';
import { classifyCommand } from './command-policy.js';
import { commandWords } from './protected-paths.js';
import { shellWords } from './shell-words.js';

const posix = (base: string, path: string) => (path.startsWith('/') ? path : `${base}/${path}`).replace(/\/\.\//g, '/');

describe('shellWords（2026-12-04 监督线程探测）', () => {
  it('相邻的引号段和裸段拼成一个词，引号去掉；反斜杠两种读法都给', () => {
    expect(shellWords('cat /e""tc/passwd').words).toEqual(['cat', '/etc/passwd']);
    expect(shellWords("cat .''./other/secret").words).toEqual(['cat', '../other/secret']);
    expect(shellWords('cat .e\\nv').words).toEqual(['cat', '.env', '.e\\nv']);
    expect(shellWords('git show HEAD:.e""nv').words).toEqual(['git', 'show', 'HEAD:.env']);
    expect(shellWords('echo "a b" c').words).toEqual(['echo', 'a b', 'c']);
    expect(shellWords('cat C:\\Users\\x').words).toContain('C:\\Users\\x');
    expect(shellWords('a;b|c&&d>e').words).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('不在引号里的通配符、~ 开头不是 ~ 或 ~/、$\'…\'、反引号、没闭合的引号：说不准', () => {
    for (const c of ['cat .en*', 'cat .e[n]v', 'cat *', 'cat ?EADME.md', 'cat /{etc,x}/passwd', 'cat ~-/x', 'cat ~root/x', "cat $'/etc/passwd'", 'cat `x`', 'cat "a']) {
      expect(shellWords(c).uncertain, c).toBe(true);
    }
    for (const c of ['cat README.md', 'cat ~/x', 'cat ~', 'cat "*.md"', "cat '~-'", 'git diff HEAD~1 --stat', 'git log --format=%h']) {
      expect(shellWords(c).uncertain, c).toBe(false);
    }
  });
});

describe('commandWords 按 shell 规则取路径', () => {
  it('引号拼接、反斜杠转义后的路径也取出来', () => {
    const words = (c: string) => commandWords(c, '/repo', '/home/u', posix);
    expect(words('cat /e""tc/passwd')).toContain('/etc/passwd');
    expect(words('cat .e""nv')).toContain('/repo/.env');
    expect(words('cat .e\\nv')).toContain('/repo/.env');
    expect(words('git show HEAD:.e""nv')).toContain('/repo/.env');
  });
});

describe('classifyCommand 不被引号骗', () => {
  const isInside = (root: string, path: string) => !path.startsWith('/') || path === root || path.startsWith(`${root}/`);
  const of = (c: string) => classifyCommand(c, { worktree: '/repo', isInside });
  it.each(['cat /e""tc/passwd', "cat /e''tc/passwd", "cat .''./other/secret", "git -C .''./other log", 'cat ~-/x', 'cat .*/secret', 'cat .?/secret'])('%s 算工作目录外', (c) => {
    expect(of(c)).toBe('write_outside_worktree');
  });
  it.each(['cat README.md', 'git status', 'ls src', 'cat ./src/a.ts', 'rm *.log'])('%s 照旧在工作目录里', (c) => {
    expect(of(c)).not.toBe('write_outside_worktree');
  });
});

describe('readOnlyCheck 去引号后再看一遍', () => {
  it('拼出来的上级、~-、能通配到 .. 的写法不算只读；拼出来的绝对路径并进碰到的路径', async () => {
    const { readOnlyCheck } = await import('./task-grant.js');
    for (const c of ["git -C .''./other log", "cat .''./x", 'cat ~-/x', 'cat .*/x']) expect(readOnlyCheck(c).kind, c).toBe('no');
    const check = readOnlyCheck('cat /e""tc/passwd');
    expect(check.kind === 'readonly' && check.paths).toContain('/etc/passwd');
    expect(readOnlyCheck('git status').kind).toBe('readonly');
  });
});
