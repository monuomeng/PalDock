import { join } from 'node:path';
import type { FocusView } from '@paldock/contracts';
import { Menu, nativeImage, Tray, type MenuItemConstructorOptions } from 'electron';
import { LIFECYCLE_MODES, trayStateOf, trayTooltip, type LifecycleMode, type TrayState } from './lifecycle.js';

const MODE_LABEL: Record<LifecycleMode, string> = { exit: '关窗口时退出', tray: '关窗口后留在托盘', login: '开机启动（进托盘）' };

export interface TrayActions {
  open(): void;
  quit(): void;
  mode(): LifecycleMode;
  setMode(mode: LifecycleMode): void;
  focus(): FocusView | undefined;
  /** 开始（分钟数）或结束（null）免打扰。 */
  setFocus(minutes: number | null): void;
  /** 桌宠开着没有；点了切换。 */
  pet(): boolean;
  togglePet(): void;
  /** 桌宠的鼠标穿透（P4-22）：穿透时点不到桌宠本身，托盘这里能关。 */
  petClickThrough(): boolean;
  togglePetClickThrough(): void;
}

const FOCUS_CHOICES = [
  { label: '1 小时', minutes: 60 },
  { label: '2 小时', minutes: 120 },
  { label: '4 小时', minutes: 240 },
];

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
        focusMenuItem(this.actions.focus(), this.actions.setFocus),
        { label: '显示桌宠', type: 'checkbox', checked: this.actions.pet(), click: () => this.actions.togglePet() },
        ...(this.actions.pet() ? [{ label: '桌宠鼠标穿透', type: 'checkbox' as const, checked: this.actions.petClickThrough(), click: () => this.actions.togglePetClickThrough() }] : []),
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

/** 免打扰（托盘和桌宠右键菜单共用）：没开时选时长（要设例外请在对话里说）；开着时显示到几点，点了结束（规则在管时是「这次先关掉」）。 */
export function focusMenuItem(focus: FocusView | undefined, setFocus: (minutes: number | null) => void): MenuItemConstructorOptions {
  if (focus?.active && focus.until) {
    const until = new Date(focus.until).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    // 偏好里的通知规则在管时只关这一段，下次照常（P5-04 K5）
    return { label: `${focus.rules.length ? '这次先关掉' : '结束免打扰'}（到 ${until}）`, click: () => setFocus(null) };
  }
  return { label: '免打扰', submenu: FOCUS_CHOICES.map((c) => ({ label: c.label, click: () => setFocus(c.minutes) })) };
}
