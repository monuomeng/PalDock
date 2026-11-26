import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_PET } from './pet.js';
import { DEFAULT_DESKTOP_SETTINGS, loadDesktopSettings, loginItemFor, onWindowClose, saveDesktopSettings, startsHidden, trayStateOf, trayTooltip } from './lifecycle.js';

const dirs: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'paldock-lifecycle-'));
  dirs.push(dir);
  return join(dir, 'desktop-settings.json');
};
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('生命周期模式（P4-01）', () => {
  it('默认托盘常驻；文件缺失、坏掉或某项非法时回到默认', () => {
    const path = tmp();
    expect(loadDesktopSettings(path)).toEqual(DEFAULT_DESKTOP_SETTINGS);
    writeFileSync(path, '{坏的');
    expect(loadDesktopSettings(path)).toEqual(DEFAULT_DESKTOP_SETTINGS);
    writeFileSync(path, JSON.stringify({ lifecycle: 'forever', closeHintShown: true }));
    expect(loadDesktopSettings(path)).toEqual({ lifecycle: 'tray', closeHintShown: true, pet: DEFAULT_PET });
    saveDesktopSettings(path, { lifecycle: 'login', closeHintShown: false, pet: { ...DEFAULT_PET, size: 'l' } });
    expect(loadDesktopSettings(path).pet.size).toBe('l');
    expect(loadDesktopSettings(path).lifecycle).toBe('login');
  });

  it('关窗口：随界面退出就退出；托盘常驻隐藏，只有第一次提示；正在退出时不拦', () => {
    expect(onWindowClose({ lifecycle: 'exit', closeHintShown: false, pet: DEFAULT_PET }, false)).toEqual({ action: 'quit', hint: false });
    expect(onWindowClose({ lifecycle: 'tray', closeHintShown: false, pet: DEFAULT_PET }, false)).toEqual({ action: 'hide', hint: true });
    expect(onWindowClose({ lifecycle: 'login', closeHintShown: true, pet: DEFAULT_PET }, false)).toEqual({ action: 'hide', hint: false });
    expect(onWindowClose({ lifecycle: 'tray', closeHintShown: true, pet: DEFAULT_PET }, true)).toEqual({ action: 'quit', hint: false });
  });

  it('登录项只在开机启动时打开，带 --background；带这个参数启动时不开窗口（随界面退出除外）', () => {
    expect(loginItemFor('login')).toEqual({ openAtLogin: true, name: 'PalDock', args: ['--background'] });
    expect(loginItemFor('tray').openAtLogin).toBe(false);
    expect(loginItemFor('exit').openAtLogin).toBe(false);
    expect(startsHidden(['PalDock.exe', '--background'], 'login')).toBe(true);
    expect(startsHidden(['PalDock.exe'], 'login')).toBe(false);
    expect(startsHidden(['PalDock.exe', '--background'], 'exit')).toBe(false);
  });

  it('托盘图标：等你处理优先，其次有任务在跑', () => {
    expect(trayStateOf(2, 1)).toBe('waiting');
    expect(trayStateOf(0, 1)).toBe('busy');
    expect(trayStateOf(0, 0)).toBe('idle');
    expect(trayTooltip('waiting', 2, 1, true)).toBe('PalDock · 2 件事等你处理，1 个任务在跑');
    expect(trayTooltip('idle', 0, 0, false)).toBe('PalDock · 本地服务未连接');
  });
});
