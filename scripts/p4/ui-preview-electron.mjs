/**
 * 没装 playwright 时的入口：`apps/desktop/node_modules/electron/dist/electron.exe scripts/p4/ui-preview-electron.mjs <输出目录> [dark] [宽度列表]`。
 * Electron 主进程里顶层 await app.whenReady() 会等不到（ready 要等入口模块执行完），所以先等 ready 再加载 ui-preview.mjs。
 */
import { app } from 'electron';

// 每截完一个宽度会关掉离屏窗口，别让「窗口全关了」把程序提前退掉
app.on('window-all-closed', () => {});
app.whenReady().then(() => import('./ui-preview.mjs'));
