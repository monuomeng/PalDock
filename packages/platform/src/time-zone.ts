/**
 * 电脑的时区改了（设置里改的、坐飞机到了别处）：开着的进程不会自己知道，当地钟点还按启动时的时区算。
 * Node 只在 process.env.TZ 被改动时重新问系统，删一个本来就没有的 TZ 也算（2026-12-24 在 Linux 的 Electron 45 上量过，一次约 0.02 毫秒）。
 */

const zoneName = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * 每隔一会儿问一次系统，时区名真变了才回调（先前的名字、现在的名字）。带着 TZ 的（自己指定的、测试里换的）按它算，不去问系统。
 * 返回停掉它的函数。
 */
export function watchTimeZone(changed: (from: string, to: string) => void, everyMs = 30_000): () => void {
  let known = zoneName();
  const timer = setInterval(() => {
    if (process.env.TZ === undefined) delete process.env.TZ;
    const now = zoneName();
    if (now === known) return;
    const before = known;
    known = now;
    changed(before, now);
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
