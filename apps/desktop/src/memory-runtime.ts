import { join } from 'node:path';

/**
 * 项目记忆运行时目录（P5-12）交给本地服务：
 * - Windows 安装版：<resources>/memory-runtime（electron-builder 的 win.extraResources 放进去，不进 asar）；
 * - 没打包的开发构建：只认 PALDOCK_MEMORY_RUNTIME（比如 scripts/memory/assemble-runtime.mjs 拼好的目录），没设就是 null；
 * - macOS 这一期不带运行时：null。
 * 是 null 或目录不全时服务回「用不了」（memory-launch.ts），不报错。
 */
export function memoryRuntimeDir(input: { platform: NodeJS.Platform; packaged: boolean; resourcesPath: string; env: NodeJS.ProcessEnv }): string | null {
  if (input.platform !== 'win32') return null;
  if (input.packaged) return join(input.resourcesPath, 'memory-runtime');
  return input.env.PALDOCK_MEMORY_RUNTIME || null;
}
