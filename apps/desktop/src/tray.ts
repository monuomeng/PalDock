import { join } from 'node:path';
import { Menu, nativeImage, Tray } from 'electron';
import { LIFECYCLE_MODES, trayStateOf, trayTooltip, type LifecycleMode, type TrayState } from './lifecycle.js';

const MODE_LABEL: Record<LifecycleMode, string> = { exit: '关窗口时退出', tray: '关窗口后留在托盘', login: '开机启动（进托盘）' };

export interface TrayActions {
  open(): void;
  quit(): void;
  mode(): LifecycleMode;
  setMode(mode: LifecycleMode): void;
}

/** 托盘图标和菜单（P4-01）。图标按状态换：空闲、有任务在跑、有事等你；提示文字写明数量。 */
export class AppTray {
  private readonly tray: Tray;
  private readonly icons: Record<TrayState, Electron.NativeImage>;

  constructor(
    staticDir: string,
    private readonly actions: TrayActions,
  ) {
    const load = (name: string) => nativeImage.createFromPath(join(staticDir, 'tray', `${name}.png`));
    this.icons = { idle: load('idle'), busy: load('busy'), waiting: load('waiting') };
    this.tray = new Tray(this.icons.idle);
    this.tray.setToolTip('PalDock');
    this.tray.on('click', () => actions.open());
    this.rebuildMenu();
  }

  update(waiting: number, running: number, connected: boolean): void {
    const state = trayStateOf(waiting, running);
    this.tray.setImage(this.icons[state]);
    this.tray.setToolTip(trayTooltip(state, waiting, running, connected));
  }

  /** 第一次关窗口时提示一次：服务还在跑。 */
  hint(): void {
    this.tray.displayBalloon({ title: 'PalDock 还在托盘里运行', content: '任务和飞书、Telegram 会继续。要完全退出，右键托盘图标选「退出」；也可以在设置里改成关窗口时退出。', iconType: 'info' });
  }

  rebuildMenu(): void {
    const current = this.actions.mode();
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '打开 PalDock', click: () => this.actions.open() },
        { type: 'separator' },
        ...LIFECYCLE_MODES.map((mode) => ({
          label: MODE_LABEL[mode],
          type: 'radio' as const,
          checked: mode === current,
          click: () => {
            this.actions.setMode(mode);
            this.rebuildMenu();
          },
        })),
        { type: 'separator' },
        { label: '退出 PalDock', click: () => this.actions.quit() },
      ]),
    );
  }

  destroy(): void {
    this.tray.destroy();
  }
}
