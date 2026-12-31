import { readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { PetSettings } from './pet.js';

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
  pet: PetSettings.catch(() => PetSettings.parse({})),
  /** 长任务运行时不让电脑自动睡眠（AU-14，默认开）。 */
  keepAwakeForJobs: z.boolean().catch(true),
});
export type DesktopSettings = z.infer<typeof DesktopSettings>;

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = DesktopSettings.parse({});

/** 读设置；文件不存在或内容坏了按默认值（坏的单项单独回到默认）。 */
export function loadDesktopSettings(path: string): DesktopSettings {
  try {
    return DesktopSettings.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return DesktopSettings.parse({});
  }
}

export function saveDesktopSettings(path: string, settings: DesktopSettings): void {
  writeFileSync(path, JSON.stringify(settings, null, 2));
}

/**
 * 安装、卸载程序要 PalDock 先退出（P6-08，build/installer.nsh）：再起一次 PalDock.exe 带上它，正开着的那个就走平常的退出。
 * 没有开着的时候带着它起，什么都不做就退。
 */
export const QUIT_FOR_INSTALL_ARG = '--quit-for-install';

const WORKING_SHOWN = 3;

/**
 * 退出时有长任务在跑（AU-14）、有助手在干活（0.6.0-p6.2）：先问你「等它跑完 / 现在停掉」，不默默停。返回对话框内容；都没有的不问。
 * 按钮 0 是「等它跑完」（不退出），也是按 Esc 时的选择。forInstall：是安装或卸载程序要它退出的。
 * working：在干活的都是谁，从服务问来的。
 */
export function quitDialog(running: number, forInstall = false, working: readonly string[] = []): { title: string; message: string; detail: string; buttons: [string, string]; defaultId: 0; cancelId: 0 } | undefined {
  if (working.length > 0) {
    const names = `${working.slice(0, WORKING_SHOWN).join('、')}${working.length > WORKING_SHOWN ? '等' : ''}`;
    return {
      title: 'PalDock',
      message: `还有 ${working.length} 个助手在干活${running > 0 ? `、${running} 个长任务在跑` : ''}`,
      detail:
        `${names}。\n现在退出会停下它们，已经改的文件都留着；下次打开 PalDock 不会自己接着做，会提醒你停着哪几件，由你点了再接着。` +
        (running > 0 ? '长任务会停掉，没跑完的记为未达成，不会自动重新启动。' : '') +
        (forInstall ? '安装或卸载要先退出 PalDock；等它们做完的话，这次先别装，做完再来。' : '等它们做完再退出的话，PalDock 先留在托盘里。'),
      buttons: ['等它们做完', '现在停下并退出'],
      defaultId: 0,
      cancelId: 0,
    };
  }
  if (running === 0) return undefined;
  return {
    title: 'PalDock',
    message: `还有 ${running} 个长任务在跑`,
    detail:
      '现在退出会停掉它们，没跑完的记为未达成；下次打开 PalDock 不会自动重新启动。' +
      (forInstall ? '安装或卸载要先退出 PalDock；等它跑完的话，这次先别装，跑完再来。' : '等它跑完再退出的话，PalDock 先留在托盘里。'),
    buttons: ['等它跑完', '现在停掉并退出'],
    defaultId: 0,
    cancelId: 0,
  };
}

/** 主窗口页面崩了，一分钟内自己重新载入几次；再崩就问。 */
export const PAGE_RELOADS = 1;

/** 主窗口页面反复崩：问重新打开还是退出。按钮 0 是重新打开，也是按 Esc 时的选择。 */
export function pageCrashDialog(): { type: 'warning'; title: string; message: string; detail: string; buttons: [string, string]; defaultId: 0; cancelId: 0 } {
  return {
    type: 'warning',
    title: 'PalDock',
    message: '窗口里的页面一分钟内崩溃了两次',
    detail: '后台的任务不受影响。输入框里没发出去的字已经丢了，要重新写。',
    buttons: ['重新打开窗口', '退出 PalDock'],
    defaultId: 0,
    cancelId: 0,
  };
}

export const BACKGROUND_ARG = '--background';
export const LOGIN_ITEM_NAME = 'PalDock';

/** 关窗口时怎么做：随界面退出就退出；其余隐藏到托盘，第一次提示一句。正在退出（托盘菜单「退出」）时不拦。 */
export function onWindowClose(settings: Pick<DesktopSettings, 'lifecycle' | 'closeHintShown'>, quitting: boolean): { action: 'quit' | 'hide'; hint: boolean } {
  if (quitting || settings.lifecycle === 'exit') return { action: 'quit', hint: false };
  return { action: 'hide', hint: !settings.closeHintShown };
}

/** 系统登录项：只在「开机启动」时打开；换成别的模式时关掉，卸载时由安装包删掉同名项。 */
export function loginItemFor(mode: LifecycleMode): { openAtLogin: boolean; name: string; args: string[] } {
  return { openAtLogin: mode === 'login', name: LOGIN_ITEM_NAME, args: [BACKGROUND_ARG] };
}

/**
 * 设了开机启动，系统里那一项却没有，或者指着别的地方（装新版时老的卸载程序会删掉它，换了安装目录它还指着旧的）：返回该写的，已经对就不写。
 * 你在任务管理器里关掉过的照旧关着。items 是系统里现在的登录项（只有 Windows 给）。
 */
export function loginItemRepair(mode: LifecycleMode, items: readonly { name: string; path: string; enabled: boolean }[], exe: string) {
  if (mode !== 'login') return undefined;
  const mine = items.find((item) => item.name === LOGIN_ITEM_NAME);
  if (mine && mine.path.toLowerCase() === exe.toLowerCase()) return undefined;
  return { ...loginItemFor(mode), enabled: mine?.enabled ?? true };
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
