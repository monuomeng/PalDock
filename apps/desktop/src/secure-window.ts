import type { BrowserWindow, WebPreferences } from 'electron';

/** 管理窗口和桌宠共用的加固：隔离上下文、沙箱、没有 Node；页面只能是本地打包的界面。 */
export const secureWebPreferences = (preload: string): WebPreferences => ({ preload, contextIsolation: true, sandbox: true, nodeIntegration: false });

/** 禁止导航和新窗口。 */
export function lockDown(window: BrowserWindow): void {
  window.webContents.on('will-navigate', (e) => e.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
}
