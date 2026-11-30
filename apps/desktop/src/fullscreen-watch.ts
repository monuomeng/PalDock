import { spawn, type ChildProcess } from 'node:child_process';
import { win32 } from 'node:path';

/**
 * 别的程序全屏时桌宠变淡或隐藏（P4-22）。Electron 没有「别的程序全屏了吗」的接口，也不加原生依赖：
 * Windows 上起一个常驻的 PowerShell 小助手，每 2 秒打印一次前台窗口的物理像素矩形和窗口类名，
 * 由主进程换算成 DIP 后和桌宠所在显示器比较。macOS、Linux 不检测（始终当作没全屏）。
 * 待 Windows 实机验证（P4-00）：杀毒软件拦截、混合缩放多屏的 DPI 换算、无边框全屏游戏。
 */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Foreground {
  rect: Rect;
  /** 窗口带标题栏或可拖边框：普通窗口最大化了也是这样，不算全屏。 */
  framed: boolean;
  className: string;
}

/** 桌面、任务栏、开始菜单这类外壳窗口铺满屏幕也不算全屏。 */
const SHELL_CLASSES = new Set(['Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd', 'Windows.UI.Core.CoreWindow', 'XamlExplorerHostIslandWindow']);

/** 小助手打印的一行：`x,y,w,h,带框(0/1),类名`；坏行为 null。 */
export function parseForeground(line: string): Foreground | null {
  const m = /^(-?\d+),(-?\d+),(\d+),(\d+),([01]),(.*)$/.exec(line.trim());
  if (!m) return null;
  const [x, y, width, height] = m.slice(1, 5).map(Number) as [number, number, number, number];
  return { rect: { x, y, width, height }, framed: m[5] === '1', className: m[6] ?? '' };
}

/**
 * 前台窗口盖满了这块显示器（容差 2 像素），且不是外壳窗口、也没有标题栏或可拖边框。
 * 任务栏设成自动隐藏时，普通窗口最大化也会盖满整块屏，靠「带框」把它排除。
 */
export function coversDisplay(fg: Foreground, display: Rect): boolean {
  if (fg.framed || SHELL_CLASSES.has(fg.className)) return false;
  const r = fg.rect;
  return r.x <= display.x + 2 && r.y <= display.y + 2 && r.x + r.width >= display.x + display.width - 2 && r.y + r.height >= display.y + display.height - 2;
}

const SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class PalDockFg {
  [StructLayout(LayoutKind.Sequential)] public struct R { public int L, T, Rt, B; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
}
"@
# 按显示器感知 DPI（V2，-4），多块不同缩放的屏上拿到的才是真实物理像素。
# 设在线程上：进程的 DPI 模式可能已被 powershell.exe 的清单定死；老系统（Win10 1607 以前）没有这个接口时退回系统级
try { if ([PalDockFg]::SetThreadDpiAwarenessContext([IntPtr]::new(-4)) -eq [IntPtr]::Zero) { [PalDockFg]::SetProcessDPIAware() | Out-Null } } catch { [PalDockFg]::SetProcessDPIAware() | Out-Null }
$parent = [int]$env:PALDOCK_PARENT_PID
while ($true) {
  # PalDock 被强行结束时跟着退出，不留孤儿进程
  if ($parent -and -not (Get-Process -Id $parent -ErrorAction SilentlyContinue)) { exit }
  $h = [PalDockFg]::GetForegroundWindow()
  $r = New-Object PalDockFg+R
  if ($h -ne [IntPtr]::Zero -and [PalDockFg]::GetWindowRect($h, [ref]$r)) {
    $c = New-Object System.Text.StringBuilder 128
    [PalDockFg]::GetClassName($h, $c, 128) | Out-Null
    # GWL_STYLE：WS_CAPTION（0x00C00000 两位都在）或 WS_THICKFRAME（0x00040000）算带框
    $s = [PalDockFg]::GetWindowLong($h, -16)
    $f = if ((($s -band 0x00C00000) -eq 0x00C00000) -or (($s -band 0x00040000) -ne 0)) { 1 } else { 0 }
    [Console]::Out.WriteLine("$($r.L),$($r.T),$($r.Rt - $r.L),$($r.B - $r.T),$f,$($c.ToString())")
    [Console]::Out.Flush()
  }
  Start-Sleep -Milliseconds 2000
}
`;

/** 用 System32 下的完整路径，不按 PATH 找（免得被同名程序顶替）；没有 SystemRoot 时才退回名字。 */
export function powershellPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot ?? env.SYSTEMROOT;
  return root ? win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
}

/**
 * 常驻的前台窗口观察者。只在 Windows 上、桌宠可见且设置不是「不管」时运行；
 * 小助手意外退出就报一次「没有全屏」并停下（不重试刷屏），下次 start() 再起；stop() 不回调，调用方自己复位。
 */
export class FullscreenWatch {
  private child: ChildProcess | undefined;
  private buffer = '';

  constructor(private readonly onForeground: (fg: Foreground | null) => void) {}

  get running(): boolean {
    return !!this.child;
  }

  start(): void {
    if (process.platform !== 'win32' || this.child) return;
    const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64');
    const child = spawn(powershellPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      env: { ...process.env, PALDOCK_PARENT_PID: String(process.pid) },
    });
    this.child = child;
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      this.buffer += chunk;
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() ?? '';
      const last = lines.map(parseForeground).filter((f) => f !== null).at(-1);
      if (last) this.onForeground(last);
    });
    const ended = () => {
      if (this.child !== child) return;
      this.child = undefined;
      this.onForeground(null);
    };
    child.on('exit', ended);
    child.on('error', ended);
  }

  stop(): void {
    const child = this.child;
    this.child = undefined;
    this.buffer = '';
    if (child && child.exitCode === null) child.kill();
  }
}
