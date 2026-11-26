import type {
  CommandArgsOf,
  CommandName,
  CommandResultOf,
  EphemeralEvent,
  PersistentEvent,
  RendererResult,
} from '@paldock/contracts';

/** preload 暴露的白名单方法（见 apps/desktop/src/preload.cts）。 */
interface Bridge {
  request(name: string, args: unknown): Promise<RendererResult>;
  status(): Promise<HostStatus | undefined>;
  pickProject(): Promise<string | undefined>;
  onEvent(listener: (event: PersistentEvent) => void): () => void;
  onEphemeral(listener: (event: EphemeralEvent) => void): () => void;
  onStatus(listener: (status: HostStatus) => void): () => void;
  /** 点系统通知后跳到原对话（P4-02）。 */
  onNavigate(listener: (hash: unknown) => void): () => void;
  debugCrashService(): Promise<void>;
  /** 桌面外壳的设置（P4-01）：生命周期模式；packaged 为假时不写开机启动项（开发版）。 */
  desktopSettings(): Promise<{ lifecycle: LifecycleMode; packaged: boolean } | undefined>;
  setLifecycle(mode: LifecycleMode): Promise<void>;
  /** 只在桌宠窗口里有用（P4-03）。 */
  pet: {
    hit(over: boolean): void;
    move(x: number, y: number): void;
    moved(): void;
    menu(): void;
    open(hash?: string): void;
    onSettings(listener: (settings: unknown) => void): () => void;
    /** 主动打断改走气泡时（P4-04）。 */
    onInterrupt(listener: (event: unknown) => void): () => void;
  };
}

export type LifecycleMode = 'exit' | 'tray' | 'login';

/** 主进程推送的连接状态（apps/desktop/src/main.ts 的 publishStatus）。 */
export type HostStatus =
  | { state: 'starting' | 'ready' }
  | { state: 'connected'; interruptedRuns: number; dataRoot?: string }
  | { state: 'restarting'; inMs: number }
  | { state: 'stopped'; reason: string; message?: string };

declare global {
  interface Window {
    paldock: Bridge;
  }
}

/** 调用本地服务命令；失败时抛出带 code 的错误（code 取自 contracts 的 ErrorCode）。 */
export async function call<N extends CommandName>(name: N, args: CommandArgsOf<N>): Promise<CommandResultOf<N>> {
  const result = await window.paldock.request(name, args);
  if (!result.ok) throw Object.assign(new Error(result.message), { code: result.code });
  return result.value as CommandResultOf<N>;
}

export const bridge = (): Bridge => window.paldock;
