import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { copyWithLinks, linksInto, nodeModulesDirs, removeWithLinks } from './link-tree.js';

/**
 * 认链接的复制和删除（审阅副本用，第二段原型）。Windows 上目录链接用 junction（和 pnpm 一样），macOS / Linux 用符号链接：
 * CI 两个平台都跑这里的金丝雀，看删副本时会不会顺着链接删掉外面的东西。
 */
const windows = process.platform === 'win32';
let root: string;
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const dirLink = (target: string, at: string) => symlinkSync(target, at, windows ? 'junction' : 'dir');
function write(path: string, content = 'x'): void {
  mkdirSync(resolve(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

/** 像 pnpm 那样的 node_modules：.pnpm 里放真身，外面一层是链接（Windows 上是绝对路径的 junction），各包下面的 node_modules 指回根上的 .pnpm。 */
function pnpmLike(project: string, outside: string): void {
  write(join(project, 'node_modules/.pnpm/a@1/node_modules/a/index.js'), 'module.exports = 1;\n');
  dirLink(join(project, 'node_modules/.pnpm/a@1/node_modules/a'), join(project, 'node_modules/a'));
  mkdirSync(join(project, 'packages/p/node_modules'), { recursive: true });
  if (windows) dirLink(join(project, 'node_modules/.pnpm/a@1/node_modules/a'), join(project, 'packages/p/node_modules/a'));
  else symlinkSync('../../../node_modules/.pnpm/a@1/node_modules/a', join(project, 'packages/p/node_modules/a'));
  // 指到项目外面的（比如全局仓库）：复制后仍指那里
  write(join(outside, 'store/b/index.js'), 'module.exports = 2;\n');
  dirLink(join(outside, 'store/b'), join(project, 'node_modules/b'));
}

describe('认链接的复制和删除', () => {
  it('复制：指到来源里面的链接改指到副本里，指到外面的原样保留并计数；副本里没有链接指回来源', async () => {
    root = mkdtempSync(join(tmpdir(), 'paldock-links-'));
    const project = join(root, 'project');
    const outside = join(root, 'outside');
    pnpmLike(project, outside);
    expect(await nodeModulesDirs(project)).toEqual(['node_modules', join('packages', 'p', 'node_modules')]);

    const copy = join(root, 'copy');
    const stats = await copyWithLinks(project, copy, await nodeModulesDirs(project));
    expect(stats).toMatchObject({ links: 3, relinked: 2, outsideKept: 1, files: 1 });
    expect(await linksInto(copy, project)).toEqual([]);
    expect(readFileSync(join(copy, 'node_modules/a/index.js'), 'utf8')).toBe('module.exports = 1;\n');
    expect(readFileSync(join(copy, 'packages/p/node_modules/a/index.js'), 'utf8')).toBe('module.exports = 1;\n');
    // 改写成的是真实路径（临时目录在 Windows 上可能是 8.3 短名，在 macOS 上经过一层链接）
    expect(resolve(copy, 'node_modules', readlinkSync(join(copy, 'node_modules/b')))).toBe(realpathSync.native(join(outside, 'store/b')));
    // 经副本里的链接写东西，写进副本，不写进来源
    writeFileSync(join(copy, 'node_modules/a/cache.txt'), 'c');
    expect(existsSync(join(project, 'node_modules/.pnpm/a@1/node_modules/a/cache.txt'))).toBe(false);
  });

  it('来源用另一种写法（经过一层链接的上级目录）给进来：指到真实路径的链接也认得是来源里面的', async () => {
    root = mkdtempSync(join(tmpdir(), 'paldock-links-'));
    const real = join(root, 'real');
    pnpmLike(join(real, 'project'), join(root, 'outside'));
    dirLink(real, join(root, 'alias'));
    const copy = join(root, 'copy');
    await copyWithLinks(join(root, 'alias', 'project'), copy, ['node_modules', join('packages', 'p', 'node_modules')]);
    expect(await linksInto(copy, join(real, 'project'))).toEqual([]);
    expect(await linksInto(copy, join(root, 'alias', 'project'))).toEqual([]);
  });

  it('来源和副本互相包含时不复制；只能复制来源下面的相对路径', async () => {
    root = mkdtempSync(join(tmpdir(), 'paldock-links-'));
    const project = join(root, 'project');
    write(join(project, 'node_modules/x.js'));
    await expect(copyWithLinks(project, join(project, 'copy'), ['node_modules'])).rejects.toThrow(/互相包含/);
    await expect(copyWithLinks(join(project, 'node_modules'), project, ['x.js'])).rejects.toThrow(/互相包含/);
    await expect(copyWithLinks(project, join(root, 'copy'), ['../outside'])).rejects.toThrow(/相对路径/);
  });

  it('金丝雀：删掉装着链接的副本，链接指向的外面的目录和文件原样还在', async () => {
    root = mkdtempSync(join(tmpdir(), 'paldock-links-'));
    const canary = join(root, 'canary');
    write(join(canary, 'keep.txt'), 'keep');
    write(join(canary, 'deep/keep.txt'), 'keep');
    const copy = join(root, 'copy');
    write(join(copy, 'a/b.txt'));
    dirLink(canary, join(copy, 'a/link'));
    symlinkSync(join(canary, 'keep.txt'), join(copy, 'file-link'), windows ? 'file' : undefined);
    expect(lstatSync(join(copy, 'a/link')).isSymbolicLink()).toBe(true);

    expect(await removeWithLinks(copy)).toBe(2);
    expect(existsSync(copy)).toBe(false);
    expect(readFileSync(join(canary, 'keep.txt'), 'utf8')).toBe('keep');
    expect(readFileSync(join(canary, 'deep/keep.txt'), 'utf8')).toBe('keep');
    // 不存在的目录：什么都不做
    expect(await removeWithLinks(copy)).toBe(0);
  });

  it('给的路径本身是链接：只删这个链接，不碰目标；是文件：删这个文件（监督复审 a5ce68c 第 3 条）', async () => {
    root = mkdtempSync(join(tmpdir(), 'paldock-links-'));
    const canary = join(root, 'canary');
    write(join(canary, 'keep.txt'), 'keep');
    const link = join(root, 'copy-link');
    dirLink(canary, link);
    expect(await removeWithLinks(link)).toBe(1);
    expect(existsSync(link)).toBe(false);
    expect(readFileSync(join(canary, 'keep.txt'), 'utf8')).toBe('keep');
    const file = join(root, 'stray.txt');
    write(file, 'x');
    expect(await removeWithLinks(file)).toBe(0);
    expect(existsSync(file)).toBe(false);
  });
});
