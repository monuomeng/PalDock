import { BrowserWindow, ipcMain, Menu, screen, type IpcMainEvent, type MenuItemConstructorOptions } from 'electron';
import { clampTo, petWindowSize, placePet, rememberPosition, type PetSettings } from './pet.js';

export interface PetActions {
  settings(): PetSettings;
  save(pet: PetSettings): void;
  /** 打开主窗口；带 # 开头的地址时跳过去。 */
  open(hash?: string): void;
  /** 右键菜单里的免打扰一项（和托盘共用）。 */
  focusItem(): MenuItemConstructorOptions;
  /** 页面要的显示设置（大小、减少动画、形象）。 */
  view(): unknown;
}

/**
 * 桌宠窗口（P4-03）：透明、无边框、不进任务栏，默认置顶。
 * 页面和管理窗口同源（paldock://app/pet.html），用同一个 preload；桌宠专用的 IPC 只认这个窗口发来的。
 * 透明的地方鼠标穿透：页面告诉主进程指针是否在身体或气泡上，不在时 setIgnoreMouseEvents(true, forward)。
 * 拖动由页面算屏幕坐标，主进程挪窗口；松手后按所在显示器记位置。
 */
export class PetWindow {
  private window: BrowserWindow | undefined;
  private readonly handlers: [string, (event: IpcMainEvent, ...args: unknown[]) => void][];

  constructor(
    private readonly url: string,
    private readonly preload: string,
    private readonly actions: PetActions,
  ) {
    this.handlers = [
      ['paldock:pet:hit', (_e, over) => this.window?.setIgnoreMouseEvents(over !== true, { forward: true })],
      ['paldock:pet:move', (_e, x, y) => typeof x === 'number' && typeof y === 'number' && this.window?.setPosition(Math.round(x), Math.round(y))],
      ['paldock:pet:moved', () => this.remember()],
      ['paldock:pet:menu', () => this.menu()],
      ['paldock:pet:open', (_e, hash) => this.actions.open(typeof hash === 'string' && hash.startsWith('#') ? hash : undefined)],
    ];
    for (const [channel, handler] of this.handlers) {
      ipcMain.on(channel, (event, ...args) => {
        if (this.window && !this.window.isDestroyed() && event.sender === this.window.webContents) handler(event, ...args);
      });
    }
  }

  get visible(): boolean {
    return !!this.window && !this.window.isDestroyed() && this.window.isVisible();
  }

  /** 按设置开或关；尺寸、透明度、置顶变了直接套用。 */
  apply(): void {
    const pet = this.actions.settings();
    if (!pet.enabled) return this.close();
    const size = petWindowSize(pet.size);
    if (!this.window || this.window.isDestroyed()) return this.create(pet, size);
    // 换大小时身体的底边中点不动
    const old = this.window.getBounds();
    if (old.width !== size.width || old.height !== size.height) {
      this.window.setBounds({ x: Math.round(old.x + (old.width - size.width) / 2), y: old.y + old.height - size.height, ...size });
    }
    this.window.setOpacity(pet.opacity);
    this.window.setAlwaysOnTop(pet.alwaysOnTop, 'floating');
    this.send('paldock:pet:settings', this.actions.view());
  }

  /** 快捷键叫出来：显示、拿到焦点、打开气泡和输入框（P4-05 键盘可达）。 */
  summon(): boolean {
    if (!this.window || this.window.isDestroyed()) return false;
    this.window.show();
    this.window.focus();
    this.send('paldock:pet:summon', null);
    return true;
  }

  send(channel: string, payload: unknown): void {
    if (this.window && !this.window.isDestroyed()) this.window.webContents.send(channel, payload);
  }

  close(): void {
    if (this.window && !this.window.isDestroyed()) this.window.destroy();
    this.window = undefined;
  }

  destroy(): void {
    this.close();
    for (const [channel] of this.handlers) ipcMain.removeAllListeners(channel);
  }

  private create(pet: PetSettings, size: { width: number; height: number }): void {
    const area = (d: Electron.Display) => ({ id: d.id, workArea: d.workArea });
    const at = placePet(pet, screen.getAllDisplays().map(area), area(screen.getPrimaryDisplay()), size);
    const window = new BrowserWindow({
      ...size,
      x: at.x,
      y: at.y,
      transparent: true,
      frame: false,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: pet.alwaysOnTop,
      show: false,
      title: 'PalDock 桌宠',
      backgroundColor: '#00000000',
      webPreferences: { preload: this.preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    this.window = window;
    window.setOpacity(pet.opacity);
    if (pet.alwaysOnTop) window.setAlwaysOnTop(true, 'floating');
    window.setIgnoreMouseEvents(true, { forward: true });
    window.webContents.on('will-navigate', (e) => e.preventDefault());
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // 不抢焦点：出现时不打断正在打字的人
    window.once('ready-to-show', () => window.showInactive());
    window.webContents.on('did-finish-load', () => this.send('paldock:pet:settings', this.actions.view()));
    window.on('closed', () => {
      if (this.window === window) this.window = undefined;
    });
    void window.loadURL(this.url);
  }

  /** 拖完：夹回所在屏幕的工作区，记下位置。 */
  private remember(): void {
    if (!this.window) return;
    const bounds = this.window.getBounds();
    const display = screen.getDisplayMatching(bounds);
    const pos = clampTo(display.workArea, bounds, bounds);
    if (pos.x !== bounds.x || pos.y !== bounds.y) this.window.setPosition(pos.x, pos.y);
    const pet = this.actions.settings();
    this.actions.save({ ...pet, positions: rememberPosition(pet.positions, display.id, pos) });
  }

  private menu(): void {
    if (!this.window) return;
    const pet = this.actions.settings();
    Menu.buildFromTemplate([
      { label: '打开 PalDock', click: () => this.actions.open() },
      { type: 'separator' },
      this.actions.focusItem(),
      { label: '置顶', type: 'checkbox', checked: pet.alwaysOnTop, click: () => this.update({ alwaysOnTop: !pet.alwaysOnTop }) },
      { label: '桌宠设置…', click: () => this.actions.open('#/settings') },
      { type: 'separator' },
      { label: '隐藏桌宠', click: () => this.update({ enabled: false }) },
    ]).popup({ window: this.window });
  }

  private update(change: Partial<PetSettings>): void {
    this.actions.save({ ...this.actions.settings(), ...change });
    this.apply();
  }
}
