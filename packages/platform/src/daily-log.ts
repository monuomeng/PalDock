import { appendFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** 日志保留几天（2026-11 定：日志 14 天）。 */
export const LOG_RETENTION_DAYS = 14;

const localDay = (at: Date) => `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;

/**
 * 按天落盘的日志：<dir>/<prefix>-YYYY-MM-DD.log（本地日期），每行前面是 UTC 时间。打开时删掉 days 天前的同名前缀文件。
 * 同步追加：进程马上要退出（未捕获的异常）时也写得进去；写不进去（盘满、没权限）不影响调用方。
 * 写什么由调用方负责：沿用 log() 的口径，只写事件类型、命令名、结果和错误，不写对话、任务、提示词正文。
 */
export function dailyLog(dir: string, prefix: string, now: () => Date = () => new Date(), days = LOG_RETENTION_DAYS): (message: string) => void {
  try {
    mkdirSync(dir, { recursive: true });
    pruneDailyLogs(dir, prefix, now(), days);
  } catch {
    // 建不了目录：后面每次追加也会失败，照样不影响调用方
  }
  return (message) => {
    const at = now();
    try {
      appendFileSync(join(dir, `${prefix}-${localDay(at)}.log`), `${at.toISOString()} ${message}\n`);
    } catch {
      // 只是日志
    }
  };
}

/** 删掉 days 天前的日志（按文件名里的日期，不按修改时间）；返回删了几个。 */
export function pruneDailyLogs(dir: string, prefix: string, at: Date, days = LOG_RETENTION_DAYS): number {
  const cutoff = localDay(new Date(at.getFullYear(), at.getMonth(), at.getDate() - days));
  const pattern = new RegExp(`^${prefix}-(\\d{4}-\\d{2}-\\d{2})\\.log$`);
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const day = pattern.exec(name)?.[1];
    if (day && day < cutoff) rmSync(join(dir, name), { force: true }), removed++;
  }
  return removed;
}
