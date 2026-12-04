import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultDataRoot, installDirOf, rejectDataRoot } from './data-root.js';

const base = process.platform === 'win32' ? 'D:\\software' : '/opt/software';
const install = join(base, 'PalDock');
// 按安装目录旁边算的那套规则（Windows，和 macOS 以外的系统）：在 macOS 上跑测试时也按这套测，macOS 自己的规则下面单独测
const sideBySide: NodeJS.Platform = process.platform === 'win32' ? 'win32' : 'linux';

describe('数据目录', () => {
  it('默认放在安装目录旁边；开发模式没有默认值', () => {
    expect(installDirOf(join(install, 'PalDock.exe'), true, sideBySide)).toBe(install);
    expect(defaultDataRoot(install, sideBySide)).toBe(join(base, 'PalDockData'));
    expect(defaultDataRoot(installDirOf('electron.exe', false))).toBeUndefined();
  });

  it('拒绝安装目录及其子目录，旁边的目录可用', () => {
    const reject = (chosen: string) => rejectDataRoot(chosen, install, process.env, sideBySide);
    expect(reject(install)).toMatch(/安装目录/);
    expect(reject(join(install, 'data'))).toMatch(/安装目录/);
    expect(reject(join(base, 'PalDockData'))).toBeUndefined();
    expect(reject(join(base, 'PalDockCache'))).toBeUndefined();
    // 名字前缀相同的兄弟目录不算在安装目录里
    expect(reject(`${install}Data`)).toBeUndefined();
  });

  it('macOS：.app 包算安装目录，默认放在个人文件夹 ~/PalDockData，不按 .app 的位置算', () => {
    const exe = '/Applications/PalDock.app/Contents/MacOS/PalDock';
    expect(installDirOf(exe, true, 'darwin')).toBe('/Applications/PalDock.app');
    expect(defaultDataRoot('/Applications/PalDock.app', 'darwin', '/Users/me')).toBe('/Users/me/PalDockData');
    // 从下载目录或 dmg 直接打开时系统把应用挪到随机的只读路径（App Translocation）：默认位置照样在个人文件夹
    const moved = '/private/var/folders/x1/abc/T/AppTranslocation/0A1B2C3D-0000/d/PalDock.app/Contents/MacOS/PalDock';
    const movedApp = installDirOf(moved, true, 'darwin');
    expect(movedApp).toBe('/private/var/folders/x1/abc/T/AppTranslocation/0A1B2C3D-0000/d/PalDock.app');
    expect(defaultDataRoot(movedApp, 'darwin', '/Users/me')).toBe('/Users/me/PalDockData');
    // Windows 不变
    expect(installDirOf('D:\\software\\PalDock\\PalDock.exe', true, 'win32')).toBe('D:\\software\\PalDock');
    expect(defaultDataRoot('D:\\software\\PalDock', 'win32')).toBe('D:\\software\\PalDockData');
  });

  it('macOS：选到 .app 包里面拦下（原来按 Contents/MacOS 算，Contents/PalDockData 拦不住）', () => {
    const app = join(base, 'PalDock.app');
    expect(rejectDataRoot(join(app, 'Contents', 'PalDockData'), app, process.env, 'darwin')).toMatch(/PalDock\.app 里面/);
    expect(rejectDataRoot(join(base, 'PalDockData'), app, process.env, 'darwin')).toBeUndefined();
  });

  it('拒绝系统与程序目录', () => {
    const programFiles = process.platform === 'win32' ? 'C:\\Program Files' : '/Applications';
    expect(rejectDataRoot(join(programFiles, 'PalDockData'), undefined, { ProgramFiles: 'C:\\Program Files' }, sideBySide)).toMatch(/系统或程序目录/);
    if (process.platform === 'darwin') {
      // macOS 认 /Applications、/System、/Library；提示里不写「D 盘」
      for (const dir of ['/Applications', '/System', '/Library']) expect(rejectDataRoot(join(dir, 'PalDockData'), undefined, process.env, 'darwin')).toMatch(/个人文件夹/);
    } else {
      expect(rejectDataRoot(join(programFiles, 'PalDockData'), undefined, { ProgramFiles: 'C:\\Program Files' }, 'win32')).toMatch(/D 盘/);
    }
  });
});
