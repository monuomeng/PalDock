import { BrowserWindow, ipcMain, Menu, screen, type IpcMainEvent, type MenuItemConstructorOptions } from 'electron';
import { coversDisplay, FullscreenWatch, type Foreground } from './fullscreen-watch.js';
import { bodyRect, clampBody, CRASH_REBUILDS, inView, keepIn, petWindowSize, placePet, reach, recordCrash, rememberPosition, simulateFling, walkFrames, type PetSettings, type PetUpdate, type PetView, type Rect } from './pet.js';
import { lockDown, secureWebPreferences } from './secure-window.js';

export interface PetActions {
  settings(): PetSettings;
  /** 改设置：存下来并调 apply()。 */
  update(change: PetUpdate): void;
  /** 打开主窗口；带 # 开头的地址时跳过去。 */
  open(hash?: string): void;
  /** 右键菜单里的免打扰一项（和托盘共用）。 */
  focusItem(): MenuItemConstructorOptions;
  /** 页面要的显示设置（大小、减少动画、形象、锁屏）；穿透和全屏由这里补上。 */
  view(): Omit<PetView, 'clickThrough' | 'fullscreen'>;
  /** 穿透开关变了（托盘菜单跟着刷新）。 */
  clickThroughChanged(): void;
  /** 页面崩得太频繁、已经把桌宠关掉了：告诉你一声。 */
  crashedOff(): void;
  /** 前台全屏变了（只在全屏观察开着时报；观察停了按不全屏报）。 */
  fullscreenChanged?(on: boolean): void;
}

/** 全屏时变淡到这个不透明度（P4-22）。 */
const FULLSCREEN_OPACITY = 0.35;
/** 打断交给气泡后，最多等这么久看它露出来没有；没露出来就改走系统通知。 */
const POPUP_WAIT_MS = 1_500;
const POPUP_POLL_MS = 100;

/**
 * 桌宠窗口（P4-03）：透明、无边框、不进任务栏，默认置顶。
 * 页面和管理窗口同源（paldock://app/pet.html），用同一个 preload；桌宠专用的 IPC 只认这个窗口发来的。
 * 透明的地方鼠标穿透：页面告诉主进程指针是否在身体或气泡上，不在时 setIgnoreMouseEvents(true, forward)。
 * 拖动由页面算屏幕坐标，主进程挪窗口；松手后按所在显示器记位置。
 * P4-22：走动、甩出去由页面发起、这里按工作区夹住并逐帧挪窗口；页面需要时（眼睛跟鼠标、穿透时让开）每秒 8 次推光标位置；
 * 气泡和状态行画在身体上方：放不下时（桌宠贴着屏幕边）窗口先让一让，收起后回到原处，记的位置始终是原处。
 * 鼠标穿透只在本次运行有效；Windows 上别的程序全屏时按设置变淡或隐藏。
 */
export class PetWindow {
  private window: BrowserWindow | undefined;
  private readonly handlers: [string, (event: IpcMainEvent, ...args: unknown[]) => void][];
  /** 正在走或在滑行的逐帧计时器。 */
  private motion: NodeJS.Timeout | undefined;
  /** 正在放的那段移动收尾要做的事（回报页面、记位置）；被打断时也要做，页面才不会卡在「被拎着」。 */
  private motionDone: ((finished: boolean) => void) | undefined;
  private cursorTimer: NodeJS.Timeout | undefined;
  private lastCursor = '';
  private crashes: number[] = [];
  private ready = false;
  private clickThrough = false;
  private fullscreen = false;
  /** 你放它的地方（窗口左上角）；给气泡让位时窗口暂时不在这里。 */
  private home = { x: 0, y: 0 };
  /** 页面上正画着的气泡或状态行（窗口内坐标）。 */
  private need: { rect: Rect; bubble: boolean } | null = null;
  /** 正被拖着：这时不挪窗口。 */
  private held = false;
  private readonly watch = new FullscreenWatch((fg) => this.onForeground(fg));

  constructor(
    private readonly url: string,
    private readonly preload: string,
    private readonly actions: PetActions,
  ) {
    this.handlers = [
      ['paldock:pet:hit', (_e, over) => this.window?.setIgnoreMouseEvents(over !== true, { forward: true })],
      [
        'paldock:pet:move',
        (_e, x, y) => {
          this.halt();
          this.held = true;
          if (typeof x === 'number' && typeof y === 'number') this.window?.setPosition(Math.round(x), Math.round(y));
        },
      ],
      ['paldock:pet:walk', (_e, dx) => typeof dx === 'number' && Number.isFinite(dx) && this.walk(dx)],
      ['paldock:pet:fling', (_e, vx, vy) => typeof vx === 'number' && typeof vy === 'number' && Number.isFinite(vx) && Number.isFinite(vy) && this.fling(vx, vy)],
      ['paldock:pet:halt', () => this.halt()],
      ['paldock:pet:track', (_e, on) => this.track(on === true)],
      ['paldock:pet:toggle', (_e, what) => (what === 'clickThrough' ? this.setClickThrough(!this.clickThrough) : what === 'hide' ? this.actions.update({ enabled: false }) : undefined)],
      ['paldock:pet:moved', () => this.remember()],
      ['paldock:pet:room', (_e, rect, bubble) => this.setNeed(rect, bubble === true)],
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
      const moved = (at: { x: number; y: number }) => ({ x: Math.round(at.x + (old.width - size.width) / 2), y: at.y + old.height - size.height });
      this.home = moved(this.home);
      this.window.setBounds({ ...moved(old), ...size });
      this.makeRoom();
    }
    this.style(pet);
    this.send('paldock:pet:settings', this.view());
  }

  /** 页面要的显示设置，加上只在本次运行有效的穿透和全屏状态。 */
  view(): PetView {
    return { ...this.actions.view(), clickThrough: this.clickThrough, fullscreen: this.fullscreen };
  }

  /** 全屏变了：告诉主进程（转给服务算「忙」，P5 第四片）。 */
  private setFullscreen(on: boolean): void {
    if (on === this.fullscreen) return;
    this.fullscreen = on;
    this.actions.fullscreenChanged?.(on);
  }

  /** 鼠标穿透（P4-22）：悬停按钮、右键菜单、托盘都走这里；重启后恢复成关。 */
  setClickThrough(on: boolean): void {
    this.clickThrough = on;
    if (on) this.window?.setIgnoreMouseEvents(true, { forward: true });
    this.send('paldock:pet:settings', this.view());
    this.actions.clickThroughChanged();
  }

  get clickThroughOn(): boolean {
    return this.clickThrough;
  }

  private style(pet: PetSettings): void {
    if (!this.window || this.window.isDestroyed()) return;
    // 只在要用时观察前台窗口：锁屏、设成「不管」时停掉小助手，也不再算全屏
    if (pet.fullscreen !== 'none' && !this.actions.view().locked) this.watch.start();
    else {
      this.watch.stop();
      this.setFullscreen(false);
    }
    const hide = this.fullscreen && pet.fullscreen === 'hide';
    this.window.setOpacity(this.fullscreen && pet.fullscreen === 'fade' ? Math.min(pet.opacity, FULLSCREEN_OPACITY) : pet.opacity);
    this.window.setAlwaysOnTop(pet.alwaysOnTop, 'floating');
    // 窗口第一次显示（ready-to-show）之前不动它，免得没画好就露出来
    if (this.ready && hide && this.window.isVisible()) this.window.hide();
    else if (this.ready && !hide && !this.window.isVisible()) this.window.showInactive();
  }

  /** 前台窗口变了：盖满桌宠所在的屏就算全屏（坐标从物理像素换算成 DIP）。 */
  private onForeground(fg: Foreground | null): void {
    let next = false;
    if (fg && this.window && !this.window.isDestroyed()) {
      const rect = process.platform === 'win32' ? screen.screenToDipRect(null, fg.rect) : fg.rect;
      next = coversDisplay({ ...fg, rect }, this.displayAt(this.window.getBounds()).bounds);
    }
    if (next === this.fullscreen) return;
    this.setFullscreen(next);
    if (next) this.halt();
    this.style(this.actions.settings());
    this.send('paldock:pet:settings', this.view());
  }

  /** 走动（P4-22）：在当前高度左右走 dx（夹在工作区内），走完回报并记位置。 */
  private walk(dx: number): void {
    if (!this.window || this.window.isDestroyed()) return;
    const bounds = this.window.getBounds();
    const range = reach(this.displayAt(bounds).workArea, bounds, this.need?.rect);
    // 起点在工作区外（刚换过屏、任务栏挪过）时先按范围夹住高度
    const { y } = keepIn(range, bounds);
    const frames = walkFrames(bounds.x, bounds.x + dx, range).map((x) => ({ x, y }));
    // 只左右走：原来的高度照旧（这时可能正给状态行让着位）
    this.play(frames, 33, () => this.send('paldock:pet:walked', null), this.home.y);
  }

  /** 甩出去（P4-22）：按速度滑行、碰边反弹，落定后回报撞击速度并记位置。 */
  private fling(vx: number, vy: number): void {
    if (!this.window || this.window.isDestroyed()) return;
    const bounds = this.window.getBounds();
    this.held = false;
    const area = this.displayAt(bounds).workArea;
    const { frames, impact } = simulateFling({ x: bounds.x, y: bounds.y, vx, vy }, reach(area, bounds));
    // 半路被打断（又被抓住、别的程序全屏了）算没撞到
    this.play(frames, 16, (finished) => this.send('paldock:pet:landed', { impact: finished ? impact : 0 }));
  }

  private play(frames: { x: number; y: number }[], interval: number, done: (finished: boolean) => void, homeY?: number): void {
    this.halt();
    let i = 0;
    this.motionDone = (finished) => {
      if (i > 0) this.remember(homeY);
      else this.makeRoom();
      done(finished);
    };
    this.motion = setInterval(() => {
      const frame = frames[i];
      if (!frame || !this.window || this.window.isDestroyed()) return this.halt(true);
      i++;
      this.window.setPosition(frame.x, frame.y);
    }, interval);
  }

  /** 停下正在放的移动；收尾照做（页面收到 walked / landed），finished 表示是不是放完了。 */
  private halt(finished = false): void {
    if (this.motion) clearInterval(this.motion);
    this.motion = undefined;
    const done = this.motionDone;
    this.motionDone = undefined;
    done?.(finished);
  }

  /** 光标位置（相对窗口左上角，DIP），每秒 8 次，没变不推。 */
  private track(on: boolean): void {
    if (this.cursorTimer) clearInterval(this.cursorTimer);
    this.cursorTimer = undefined;
    this.lastCursor = '';
    if (!on) return;
    this.cursorTimer = setInterval(() => {
      if (!this.window || this.window.isDestroyed() || !this.window.isVisible()) return;
      const p = screen.getCursorScreenPoint();
      const b = this.window.getBounds();
      const at = { x: p.x - b.x, y: p.y - b.y };
      const key = `${at.x},${at.y}`;
      if (key === this.lastCursor) return;
      this.lastCursor = key;
      this.send('paldock:pet:cursor', at);
    }, 125);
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
    this.halt();
    this.track(false);
    this.watch.stop();
    this.setFullscreen(false);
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
      show: false,
      title: 'PalDock 桌宠',
      backgroundColor: '#00000000',
      webPreferences: secureWebPreferences(this.preload),
    });
    this.window = window;
    this.home = { x: at.x, y: at.y };
    this.need = null;
    this.held = false;
    this.style(pet);
    window.setIgnoreMouseEvents(true, { forward: true });
    lockDown(window);
    // 不抢焦点：出现时不打断正在打字的人
    this.ready = false;
    window.once('ready-to-show', () => {
      this.ready = true;
      if (!(this.fullscreen && this.actions.settings().fullscreen === 'hide')) window.showInactive();
    });
    window.webContents.on('did-finish-load', () => this.send('paldock:pet:settings', this.view()));
    // 渲染进程崩了（Coopanion 在 Windows 上反复遇到）：记一笔，重建窗口；
    // 一分钟内超过 3 次就不再重建，把「显示桌宠」设成关（设置页和托盘照实显示），并发一条系统通知
    window.webContents.on('render-process-gone', (_e, details) => {
      console.warn(`桌宠页面退出：${details.reason}（${details.exitCode}）`);
      const { crashes, rebuild } = recordCrash(this.crashes, Date.now());
      this.crashes = rebuild ? crashes : [];
      // 跟着窗口的计时器、光标采样、全屏小助手一起停，重建时再按设置起
      this.halt();
      this.track(false);
      this.watch.stop();
      this.setFullscreen(false);
      if (this.window === window) this.window = undefined;
      window.destroy();
      if (rebuild) return this.apply();
      console.warn(`桌宠页面一分钟内崩溃超过 ${CRASH_REBUILDS} 次，已关掉桌宠`);
      this.actions.update({ enabled: false });
      this.actions.crashedOff();
    });
    window.on('closed', () => {
      if (this.window === window) this.window = undefined;
    });
    void window.loadURL(this.url);
  }

  /** 拖完、走完、甩完：身体夹回所在屏幕的工作区，记下位置；homeY：高度不按现在的窗口、按这个记。 */
  private remember(homeY?: number): void {
    if (!this.window || this.window.isDestroyed()) return;
    this.held = false;
    const bounds = this.window.getBounds();
    const display = this.displayAt(bounds);
    this.home = clampBody(display.workArea, { x: bounds.x, y: homeY ?? bounds.y }, bounds);
    this.makeRoom();
    this.actions.update({ positions: rememberPosition(this.actions.settings().positions, display.id, this.home) });
  }

  /** 桌宠在哪块屏：看身体那一块。窗口上面几百像素是透明的，按整个窗口算会归到上面那块屏。 */
  private displayAt(bounds: Rect): Electron.Display {
    const body = bodyRect(bounds);
    return screen.getDisplayMatching({ ...body, x: bounds.x + body.x, y: bounds.y + body.y });
  }

  /** 页面报来正画着的气泡或状态行（没有就是 null）。 */
  private setNeed(rect: unknown, bubble: boolean): void {
    const r = rect as Rect | null;
    this.need = r && [r.x, r.y, r.width, r.height].every(Number.isFinite) ? { rect: { x: r.x, y: r.y, width: r.width, height: r.height }, bubble } : null;
    this.makeRoom();
  }

  /** 从原处起，让正画着的气泡或状态行也露在屏幕里；没有要露的就回原处。拖着、走着时不动，停下来再让。 */
  private makeRoom(): void {
    if (!this.window || this.window.isDestroyed() || this.held || this.motion) return;
    const bounds = this.window.getBounds();
    const area = this.displayAt({ ...bounds, ...this.home }).workArea;
    const at = keepIn(reach(area, bounds, this.need?.rect), this.home);
    if (at.x !== bounds.x || at.y !== bounds.y) this.window.setPosition(at.x, at.y);
  }

  /** 把一次主动打断交给气泡；返回气泡是不是真的整个露在屏幕里了（没露出来的，调用方改走系统通知）。 */
  async popup(event: unknown): Promise<boolean> {
    this.send('paldock:pet:interrupt', event);
    for (let waited = 0; waited < POPUP_WAIT_MS; waited += POPUP_POLL_MS) {
      await new Promise((done) => setTimeout(done, POPUP_POLL_MS));
      if (this.bubbleInView()) return true;
    }
    return false;
  }

  private bubbleInView(): boolean {
    if (!this.window || !this.visible || !this.need?.bubble) return false;
    const bounds = this.window.getBounds();
    return inView(this.displayAt(bounds).workArea, bounds, this.need.rect);
  }

  private menu(): void {
    if (!this.window) return;
    const pet = this.actions.settings();
    Menu.buildFromTemplate([
      { label: '打开 PalDock', click: () => this.actions.open() },
      { type: 'separator' },
      this.actions.focusItem(),
      { label: '置顶', type: 'checkbox', checked: pet.alwaysOnTop, click: () => this.actions.update({ alwaysOnTop: !pet.alwaysOnTop }) },
      { label: '走动', type: 'checkbox', checked: pet.walk, click: () => this.actions.update({ walk: !pet.walk }) },
      { label: '鼠标穿透（本次运行）', type: 'checkbox', checked: this.clickThrough, click: () => this.setClickThrough(!this.clickThrough) },
      { label: '桌宠设置…', click: () => this.actions.open('#/settings') },
      { type: 'separator' },
      { label: '隐藏桌宠', click: () => this.actions.update({ enabled: false }) },
    ]).popup({ window: this.window });
  }
}
