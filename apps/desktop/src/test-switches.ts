import { appendFileSync } from 'node:fs';

/**
 * 脚本在你正用着的电脑上跑时用的开关（scripts/ux/harness.mjs、d-eval.mjs 设环境变量）。只在没打包的开发构建里认，装好的 PalDock 不受影响。
 * - PALDOCK_TEST_INACTIVE_WINDOW=1：主窗口出现但不抢前台；
 * - PALDOCK_TEST_HIDDEN=1：桌面上什么都不露：主窗口不显示（页面照常加载，脚本经调试端口取数据）、不进任务栏和程序坞，
 *   不建桌宠和托盘图标、不发系统通知、不注册全局快捷键、退出时有长任务也不弹框；
 * - PALDOCK_TEST_SURFACE_LOG=文件：真的露到桌面上的动作（显示窗口、通知、托盘、桌宠、快捷键、退出弹框）每次记一行，脚本最后核对。
 */
export interface TestSwitches {
  inactive: boolean;
  hidden: boolean;
  surfaceLog: string | null;
}

export function testSwitches(packaged: boolean, env: NodeJS.ProcessEnv): TestSwitches {
  if (packaged) return { inactive: false, hidden: false, surfaceLog: null };
  const hidden = env.PALDOCK_TEST_HIDDEN === '1';
  return { hidden, inactive: hidden || env.PALDOCK_TEST_INACTIVE_WINDOW === '1', surfaceLog: env.PALDOCK_TEST_SURFACE_LOG || null };
}

/** 露到桌面上的动作。 */
export type Surface = 'window' | 'notification' | 'tray' | 'pet' | 'shortcut' | 'quit-dialog';

/** 记下一次露面（没设记录文件时什么都不做）；写不进去不影响程序。 */
export function surfaceRecorder(path: string | null): (what: Surface) => void {
  return (what) => {
    if (!path) return;
    try {
      appendFileSync(path, `${what}\n`);
    } catch {
      // 记录只给脚本核对用
    }
  };
}
