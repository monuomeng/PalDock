import type {
  CommandArgsOf,
  CommandName,
  CommandResultOf,
  EphemeralEvent,
  PersistentEvent,
  RendererResult,
} from '@paldock/contracts';
import { perf, perfOn } from './perf.js';

/** preload 暴露的白名单方法（见 apps/desktop/src/preload.cts）。 */
interface Bridge {
  request(name: string, args: unknown): Promise<RendererResult>;
  status(): Promise<HostStatus | undefined>;
  recover(action: string): Promise<void>;
  /** 能选来恢复的备份，新的在前。 */
  backups(): Promise<BackupEntry[]>;
  /** 选一份恢复：主进程先问一次；取消了什么都不做。 */
  restore(name: string): Promise<void>;
  /** 系统的选文件夹对话框；parent：选新项目放在哪个文件夹下（对话框标题不同）。 */
  pickProject(purpose?: 'parent'): Promise<string | undefined>;
  /** 系统的另存对话框加写文件（个人数据导出）：存下了带路径，取消了 saved 为假，写失败带原因。 */
  saveFile(name: string, content: string): Promise<SaveResult>;
  /** 诊断包里的每一份（P6-06）；存的时候只交名字，主进程存的就是这几份。 */
  diagnostics(): Promise<DiagnosticEntry[]>;
  saveDiagnostics(names: string[]): Promise<SaveResult>;
  onEvent(listener: (event: PersistentEvent) => void): () => void;
  onEphemeral(listener: (event: EphemeralEvent) => void): () => void;
  onStatus(listener: (status: HostStatus) => void): () => void;
  /** 点系统通知后跳到原对话（P4-02）。 */
  onNavigate(listener: (hash: unknown) => void): () => void;
  debugCrashService(): Promise<void>;
  /** 桌面外壳的设置（P4-01）：生命周期模式；packaged 为假时不写开机启动项（开发版）。 */
  desktopSettings(): Promise<DesktopView | undefined>;
  setLifecycle(mode: LifecycleMode): Promise<void>;
  /** 长任务运行时不让电脑自动睡眠（AU-14，默认开）。 */
  setKeepAwake(on: boolean): Promise<void>;
  /** 在浏览器里打开 https 网址（主进程先问一次）；打开了返回 true。 */
  openUrl(url: string): Promise<boolean>;
  /** 在文件夹中显示（只放行任务输出目录和项目目录里的）。 */
  reveal(path: string): Promise<void>;
  /** 桌宠设置与形象包（P4-05）。 */
  setPet(change: Partial<PetSettings>): Promise<void>;
  importAvatar(): Promise<{ avatar: AvatarInfo } | { error: string } | null>;
  removeAvatar(id: string): Promise<void>;
  /** 只在桌宠窗口里有用（P4-03）。 */
  pet: {
    hit(over: boolean): void;
    move(x: number, y: number): void;
    moved(): void;
    menu(): void;
    open(hash?: string): void;
    onSettings(listener: (view: PetView) => void): () => void;
    /** 主动打断改走气泡时（P4-04）。 */
    onInterrupt(listener: (event: Extract<EphemeralEvent, { type: 'delivery.interrupt' }> & { link: string }) => void): () => void;
    /** 快捷键叫出来：打开气泡、焦点到输入框。 */
    onSummon(listener: () => void): () => void;
    /** P4-22：走 dx 像素、按速度（像素 / 毫秒）甩出去、停下；主进程夹在工作区里逐帧挪窗口。 */
    walk(dx: number): void;
    fling(vx: number, vy: number): void;
    halt(): void;
    /** 要不要每秒 8 次收到光标位置（相对窗口左上角）。 */
    track(on: boolean): void;
    /** 正画着的气泡（bubble）或状态行占窗口里的哪一块，没有就是 null：露不出来时主进程让窗口让一让。 */
    room(rect: { x: number; y: number; width: number; height: number } | null, bubble: boolean): void;
    toggle(what: 'clickThrough' | 'hide'): void;
    onCursor(listener: (at: { x: number; y: number }) => void): () => void;
    onWalked(listener: () => void): () => void;
    onLanded(listener: (result: { impact: number }) => void): () => void;
  };
}

export type LifecycleMode = 'exit' | 'tray' | 'login';

/** 和 apps/desktop/src/pet.ts、avatar.ts 对应（渲染进程不能从主进程代码导入）；PetSettings 不含只由拖动改的位置。 */
export type PetPoseName = 'idle' | 'busy' | 'thinking' | 'waiting' | 'dnd' | 'error';
export interface PetSettings {
  enabled: boolean;
  size: 's' | 'm' | 'l';
  opacity: number;
  alwaysOnTop: boolean;
  reducedMotion: 'system' | 'always';
  avatar: string | null;
  walk: boolean;
  sounds: boolean;
  volume: number;
  bubbleDwell: 'auto' | number;
  fullscreen: 'fade' | 'hide' | 'none';
}
/** 一次性动作（P4-22）；形象包可以给其中任意几个配图，缺的用当前姿态的图。 */
export type PetActionName = 'cheer' | 'worried' | 'raise' | 'poke' | 'happy' | 'lifted' | 'dizzy' | 'doze' | 'sleep' | 'walk' | 'halt';
export interface AvatarInfo {
  id: string;
  name: string;
  author: string | null;
  license: string | null;
  poses: Record<PetPoseName, string>;
  actions: Partial<Record<PetActionName, string>>;
}
/** 桌宠页面的显示设置。 */
export interface PetView {
  size: PetSettings['size'];
  reducedMotion: PetSettings['reducedMotion'];
  avatar: AvatarInfo | null;
  /** 锁着屏：气泡只说有事，不露任何标题和正文。 */
  locked: boolean;
  walk: boolean;
  sounds: boolean;
  volume: number;
  bubbleDwell: PetSettings['bubbleDwell'];
  clickThrough: boolean;
  fullscreen: boolean;
}
export interface DesktopView {
  lifecycle: LifecycleMode;
  packaged: boolean;
  keepAwakeForJobs: boolean;
  pet: PetSettings;
  avatars: AvatarInfo[];
  shortcut: string;
}

export type SaveResult = { saved: true; path: string } | { saved: false; error?: string };

/** 诊断包里的一份（apps/desktop/src/diagnostic-bundle.ts）。 */
export interface DiagnosticEntry {
  name: string;
  about: string;
  text: string;
  log: boolean;
}

/** 停下时的恢复页（apps/desktop/src/recovery.ts）。 */
export interface RecoveryView {
  title: string;
  notice?: string;
  lines: string[];
  steps: string[];
  backups: BackupEntry[];
  actions: { id: string; label: string }[];
}

/** 能选来恢复的一份备份（apps/desktop/src/backups.ts）。 */
export interface BackupEntry {
  name: string;
  kind: 'manual' | 'upgrade' | 'replaced';
  at: string;
  database: number | null;
  bytes: number;
  artifacts: boolean;
  memory: number;
  memoryFailed: number;
  desktopSettings: boolean;
  otherComputer?: string;
  lastGood?: boolean;
}

/** 主进程推送的连接状态（apps/desktop/src/main.ts 的 publishStatus）。 */
export type HostStatus =
  | { state: 'starting' | 'ready'; checking?: boolean; rebuilding?: boolean; restoring?: boolean }
  | { state: 'connected'; interruptedRuns: number; dataRoot?: string }
  | { state: 'restarting'; inMs: number }
  /** 服务还在、和它的连接断了，主进程在重连（重连上会补发断开期间的事件）。 */
  | { state: 'reconnecting' }
  | { state: 'stopped'; reason: string; message?: string; recovery?: RecoveryView };

declare global {
  interface Window {
    paldock: Bridge;
  }
}

/** 调用本地服务命令；失败时抛出带 code 的错误（code 取自 contracts 的 ErrorCode）。 */
export async function call<N extends CommandName>(name: N, args: CommandArgsOf<N>): Promise<CommandResultOf<N>> {
  const at = performance.now();
  const result = await window.paldock.request(name, args);
  if (perfOn) perf({ kind: 'request', name, at, ms: performance.now() - at, ok: result.ok });
  if (!result.ok) throw Object.assign(new Error(result.message), { code: result.code });
  return result.value as CommandResultOf<N>;
}

export const bridge = (): Bridge => window.paldock;
