import { readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { DEFAULT_PET, PetSettings } from './pet.js';

/**
 * 生命周期模式（P4-01，2026-11-26 Willem 定默认「托盘常驻」）：
 * - exit：随界面退出，关窗口即退出；
 * - tray：托盘常驻，关窗口只是隐藏，服务和渠道继续；
 * - login：托盘常驻 + 开机启动，登录后直接进托盘（带 --background，不开窗口）。
 * 设置存在 userData 的 desktop-settings.json，只属于这台电脑的桌面外壳，不进本地服务的数据库。
 */
export const LIFECYCLE_MODES = ['exit', 'tray', 'login'] as const;
export type LifecycleMode = (typeof LIFECYCLE_MODES)[number];

const DesktopSettings = z.object({
  lifecycle: z.enum(LIFECYCLE_MODES).catch('tray'),
  /** 第一次关窗口时提示过「还在托盘里运行」。 */
  closeHintShown: z.boolean().catch(false),
  /** 桌宠（P4-03）。 */
  pet: PetSettings.catch(() => ({ ...DEFAULT_PET })),
});
export type DesktopSettings = z.infer<typeof DesktopSettings>;

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = { lifecycle: 'tray', closeHintShown: false, pet: DEFAULT_PET };

/** 读设置；文件不存在或内容坏了按默认值（坏的单项单独回到默认）。 */
export function loadDesktopSettings(path: string): DesktopSettings {
  try {
    return DesktopSettings.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return { ...DEFAULT_DESKTOP_SETTINGS, pet: { ...DEFAULT_PET } };
  }
}

export function saveDesktopSettings(path: string, settings: DesktopSettings): void {
  writeFileSync(path, JSON.stringify(settings, null, 2));
}

export const BACKGROUND_ARG = '--background';
export const LOGIN_ITEM_NAME = 'PalDock';

/** 关窗口时怎么做：随界面退出就退出；其余隐藏到托盘，第一次提示一句。正在退出（托盘菜单「退出」）时不拦。 */
export function onWindowClose(settings: DesktopSettings, quitting: boolean): { action: 'quit' | 'hide'; hint: boolean } {
  if (quitting || settings.lifecycle === 'exit') return { action: 'quit', hint: false };
  return { action: 'hide', hint: !settings.closeHintShown };
}

/** 系统登录项：只在「开机启动」时打开；换成别的模式时关掉，卸载时由安装包删掉同名项。 */
export function loginItemFor(mode: LifecycleMode): { openAtLogin: boolean; name: string; args: string[] } {
  return { openAtLogin: mode === 'login', name: LOGIN_ITEM_NAME, args: [BACKGROUND_ARG] };
}

/** 登录后由系统启动、带 --background 时不开窗口，只进托盘。 */
export const startsHidden = (argv: readonly string[], mode: LifecycleMode) => mode !== 'exit' && argv.includes(BACKGROUND_ARG);

export type TrayState = 'idle' | 'busy' | 'waiting';

/** 托盘图标：有要你处理的事优先，其次有任务在跑，否则空闲。 */
export function trayStateOf(waiting: number, running: number): TrayState {
  if (waiting > 0) return 'waiting';
  return running > 0 ? 'busy' : 'idle';
}

export function trayTooltip(state: TrayState, waiting: number, running: number, connected: boolean): string {
  if (!connected) return 'PalDock · 本地服务未连接';
  if (state === 'waiting') return `PalDock · ${waiting} 件事等你处理${running > 0 ? `，${running} 个任务在跑` : ''}`;
  return state === 'busy' ? `PalDock · ${running} 个任务在跑` : 'PalDock · 空闲';
}
