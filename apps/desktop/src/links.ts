import { isAbsolute } from 'node:path';
import { isInsideReal } from '@paldock/platform';

/**
 * 页面里的链接（research-task-analysis.md 3.6）：渲染进程不能自己打开，经主进程这两条 IPC，参数在这里校验。
 * 网址只放行 https（不带账号密码），打开前主进程再问一次、显示完整地址。
 */
export function httpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/** 「在文件夹中显示」：只放行任务输出目录和项目目录下的绝对路径；按真实路径比，经链接指到外面的不算。 */
export function revealable(raw: unknown, roots: readonly string[]): string | null {
  if (typeof raw !== 'string' || raw.length > 4096 || !isAbsolute(raw)) return null;
  return roots.some((root) => isInsideReal(root, raw)) ? raw : null;
}
