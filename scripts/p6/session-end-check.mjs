/**
 * Windows 关机、重启、注销时，PalDock 来不来得及把数据库关好（P6-03）。先要 pnpm build。
 *   PALDOCK_APP_EXECUTABLE=<PalDock.exe> node scripts/p6/session-end-check.mjs     没达到预期退出码为 1
 * 不真的关机：把系统关机时发给每个窗口的那两条消息（WM_QUERYENDSESSION、WM_ENDSESSION）原样发给它，然后像系统那样结束进程，再打开看算不算正常退出。
 * 开着窗口、开机自动启动（一个窗口都没有）各一次。别的系统上没有这两条消息，改成在主窗口上触发同名事件，只为核对脚本自己。
 * 模拟执行器、临时数据目录，不碰这台电脑上的 PalDock；只结束这个脚本自己带起来的进程。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { harness, removeTemp, sleep, stopApp } from '../ux/harness.mjs';

const windows = process.platform === 'win32';
/** 整段编码后交给 PowerShell：引号、换行都不用再转。 */
const encoded = (script) => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];

/** 给这个进程的每个顶层窗口（不显示的也算）发关机的两条消息，每条最多等 10 秒。
 * 第一个窗口收到第二条消息，PalDock 关好数据库就退了，剩下的窗口跟着没了，发给它们马上失败：
 * 等满了 10 秒的（错误码 1460）、窗口还在却没回的，才算没按时回。错误码都打出来。 */
const SEND = (pid) => `
Add-Type @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class Session {
  delegate bool Each(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each f, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr SendMessageTimeoutW(IntPtr h, uint m, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr result);
  public static string End(uint target) {
    var all = new List<IntPtr>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == target) all.Add(h); return true; }, IntPtr.Zero);
    int agreed = 0, late = 0; IntPtr r; var codes = new List<string>();
    foreach (var h in all) if (SendMessageTimeoutW(h, 0x11, IntPtr.Zero, IntPtr.Zero, 0, 10000, out r) != IntPtr.Zero && r != IntPtr.Zero) agreed++;
    foreach (var h in all) if (SendMessageTimeoutW(h, 0x16, new IntPtr(1), IntPtr.Zero, 0, 10000, out r) == IntPtr.Zero) {
      int code = Marshal.GetLastWin32Error();
      codes.Add(code.ToString());
      if (code == 1460 || IsWindow(h)) late++;
    }
    return all.Count + " " + agreed + " " + late + " " + string.Join(",", codes.ToArray());
  }
}
'@
[Session]::End(${pid})`;

const until = async (ready, ms) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (ready()) return true;
  return ready();
};

async function one(name, args) {
  const h = harness({ prefix: 'pd-session-' });
  const lock = join(h.dataRoot, 'paldock.lock');
  const logs = (prefix) => {
    const dir = join(h.dataRoot, 'logs');
    return existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith(prefix)).map((n) => readFileSync(join(dir, n), 'utf8')).join('') : '';
  };
  const opened = () => logs('service-').split(' migration v').length - 1;
  const seen = {};
  const problems = [];
  const check = (ok, text) => void (ok || problems.push(text));
  let app;
  try {
    app = h.launch({ args });
    if (!(await until(() => opened() === 1 && existsSync(lock), 120_000))) throw new Error(`没起来：${app.output.slice(-800)}`);
    await sleep(3_000);
    const from = Date.now();
    if (windows) {
      const [counts, codes = ''] = execFileSync('powershell.exe', encoded(SEND(app.pid)), { encoding: 'utf8', windowsHide: true }).trim().split(/ (?=\S*$)/);
      const [count, agreed, late] = counts.split(' ').map(Number);
      Object.assign(seen, { 窗口: count, 同意关: agreed, 没按时回: late });
      check(count > 0, '一个窗口都没找到');
      check(agreed === count && late === 0, '有窗口不让关，或者没按时回');
    } else await h.mainWindowEval(`main.emit('session-end'); return true;`);
    Object.assign(seen, { 毫秒: Date.now() - from, 锁还在: existsSync(lock) });
    seen.日志 = /session end: .*/.exec(logs('desktop-'))?.[0] ?? null;
    check(!seen.锁还在, '数据库没赶上关好');
    check(!!seen.日志, '没收到关机的消息');
    // 系统接着就会结束进程
    if (!windows) app.kill('SIGKILL');
    await stopApp(app);
    app = h.launch({ args });
    check(await until(() => opened() === 2, 120_000), `再打开没起来：${app.output.slice(-800)}`);
    check(!logs('service-').includes('last exit was not clean'), '再打开时当成了没正常退出');
  } catch (error) {
    problems.push(error.message);
  } finally {
    if (app) await stopApp(app);
    removeTemp(h.work);
  }
  console.log(JSON.stringify({ case: name, ...seen, problems }));
  return problems.length;
}

let failed = 0;
for (const [name, args] of [['开着窗口', []], ...(windows ? [['开机自动启动，没有窗口', ['--background']]] : [])]) failed += (await one(name, args)) ? 1 : 0;
console.log(failed ? `${failed} 种没达到预期` : '都达到预期');
process.exitCode = failed ? 1 : 0;
