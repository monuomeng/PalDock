import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_PET } from './pet.js';
import { DEFAULT_DESKTOP_SETTINGS, loadDesktopSettings, loginItemFor, loginItemRepair, onWindowClose, quitDialog, saveDesktopSettings, startsHidden, trayStateOf, trayTooltip } from './lifecycle.js';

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
    expect(loadDesktopSettings(path)).toEqual({ lifecycle: 'tray', closeHintShown: true, pet: DEFAULT_PET, keepAwakeForJobs: true });
    saveDesktopSettings(path, { lifecycle: 'login', closeHintShown: false, pet: { ...DEFAULT_PET, size: 'l' }, keepAwakeForJobs: true });
    expect(loadDesktopSettings(path).pet.size).toBe('l');
    expect(loadDesktopSettings(path).lifecycle).toBe('login');
  });

  it('关窗口：随界面退出就退出；托盘常驻隐藏，只有第一次提示；正在退出时不拦', () => {
    expect(onWindowClose({ lifecycle: 'exit', closeHintShown: false }, false)).toEqual({ action: 'quit', hint: false });
    expect(onWindowClose({ lifecycle: 'tray', closeHintShown: false }, false)).toEqual({ action: 'hide', hint: true });
    expect(onWindowClose({ lifecycle: 'login', closeHintShown: true }, false)).toEqual({ action: 'hide', hint: false });
    expect(onWindowClose({ lifecycle: 'tray', closeHintShown: true }, true)).toEqual({ action: 'quit', hint: false });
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

describe('退出时有长任务在跑（AU-14）', () => {
  it('没有在跑的不问；有的先问「等它跑完 / 现在停掉」，按 Esc 等于等它跑完', () => {
    expect(quitDialog(0)).toBeUndefined();
    expect(quitDialog(2)!.detail).toContain('先留在托盘里');
    expect(quitDialog(2, true)!.detail).toContain('这次先别装');
    expect(quitDialog(2)).toMatchObject({ message: '还有 2 个长任务在跑', buttons: ['等它跑完', '现在停掉并退出'], defaultId: 0, cancelId: 0 });
  });

  it('退出时有助手在干活（0.6.0-p6.2）：没有长任务也先问，写明是谁、文件还在、下次不会自己接着做；缺省是不退出', () => {
    const one = quitDialog(0, false, ['「写文档」'])!;
    expect(one).toMatchObject({ message: '还有 1 个助手在干活', buttons: ['等它们做完', '现在停下并退出'], defaultId: 0, cancelId: 0 });
    for (const part of ['「写文档」', '已经改的文件都留着', '不会自己接着做', '先留在托盘里']) expect(one.detail).toContain(part);
    expect(one.detail).not.toContain('长任务');
    const many = quitDialog(2, true, ['「甲」', '「乙」', '「丙」的审阅', '「丁」'])!;
    expect(many.message).toBe('还有 4 个助手在干活、2 个长任务在跑');
    expect(many.detail).toContain('「甲」、「乙」、「丙」的审阅等');
    for (const part of ['记为未达成', '这次先别装']) expect(many.detail).toContain(part);
  });

  it('设了开机启动，系统里那一项没了或指着旧目录就补；对的、没设的不动', () => {
    const exe = 'D:\\software\\PalDock\\PalDock.exe';
    const mine = { name: 'PalDock', path: exe.toLowerCase(), enabled: true };
    expect(loginItemRepair('login', [], exe)).toEqual({ openAtLogin: true, name: 'PalDock', args: ['--background'], enabled: true });
    expect(loginItemRepair('login', [{ ...mine, name: '别的' }], exe)).toBeDefined();
    expect(loginItemRepair('login', [mine], exe)).toBeUndefined();
    // 在任务管理器里关掉过：路径对就不碰；换了目录要改路径，但还是关着
    expect(loginItemRepair('login', [{ ...mine, enabled: false }], exe)).toBeUndefined();
    expect(loginItemRepair('login', [{ ...mine, path: 'C:\\old\\PalDock.exe', enabled: false }], exe)).toMatchObject({ enabled: false });
    expect(loginItemRepair('tray', [], exe)).toBeUndefined();
  });

  it('长任务运行时不让电脑睡眠：默认开，坏值回到默认', () => {
    expect(DEFAULT_DESKTOP_SETTINGS.keepAwakeForJobs).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), 'paldock-keepawake-'));
    try {
      writeFileSync(join(dir, 's.json'), JSON.stringify({ keepAwakeForJobs: 'x' }));
      expect(loadDesktopSettings(join(dir, 's.json')).keepAwakeForJobs).toBe(true);
      writeFileSync(join(dir, 's.json'), JSON.stringify({ keepAwakeForJobs: false }));
      expect(loadDesktopSettings(join(dir, 's.json')).keepAwakeForJobs).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
