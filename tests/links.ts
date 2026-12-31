// 用例里要用的链接，三个平台都建得出来。Windows 上建文件链接要开发者模式或管理员权限：CI 上没权限就让用例失败，本机才跳过（会打印一行）。
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export function fileLink(target: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, 'file');
}

/** 目录链接；Windows 上用目录联接，不要特别的权限，也是那边最常见的一种。 */
export function dirLink(target: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
}

export const NO_FILE_LINKS = (() => {
  if (process.platform !== 'win32' || process.env.CI) return false;
  const dir = mkdtempSync(join(tmpdir(), 'paldock-link-'));
  try {
    writeFileSync(join(dir, 'a'), '');
    fileLink(join(dir, 'a'), join(dir, 'b'));
    return false;
  } catch {
    console.warn('这台 Windows 不让普通用户建文件链接，跳过用到文件链接的用例（打开开发者模式可以跑）');
    return true;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();
