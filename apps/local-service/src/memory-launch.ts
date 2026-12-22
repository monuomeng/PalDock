import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { childEnv, nodeRuntimeEnv, type MemoryLaunch } from '@paldock/platform';

/** 假进程（云端、日常 CI、离线检查脚本）：和垫片同一套协议，不碰 Python。 */
const FAKE_SHIM = new URL('../../desktop/memory/fake-memshim.mjs', import.meta.url);

/**
 * 项目记忆垫片怎么起（P5-12 M1，设计 §3）：
 * - 只有 Windows 安装版带运行时（<resources>/memory-runtime，python.exe + memshim.py）；macOS 这一期不带，回 unsupported_platform；
 * - 目录或两样文件缺了回 no_runtime（页面说「这台电脑上的记忆组件不全」），不报错；
 * - Python 带 -I（不读用户目录和环境里的 PYTHON*）-B（不写 .pyc）-X utf8；环境变量走白名单；
 * - fake：用假进程（只给开发和检查脚本，安装版不会打开）。
 */
export function memoryLaunch(input: { platform: NodeJS.Platform; runtimeDir: string | null; fake: boolean }): MemoryLaunch {
  if (input.fake) {
    const script = decodeURIComponent(FAKE_SHIM.pathname).replace(/^\/([A-Za-z]:)/, '$1');
    return { file: process.execPath, args: [script], env: childEnv(nodeRuntimeEnv(process.execPath)) };
  }
  if (input.platform !== 'win32') return { unavailable: 'unsupported_platform' };
  const dir = input.runtimeDir;
  if (!dir || !existsSync(join(dir, 'python.exe')) || !existsSync(join(dir, 'memshim.py'))) return { unavailable: 'no_runtime' };
  return { file: join(dir, 'python.exe'), args: ['-I', '-B', '-X', 'utf8', join(dir, 'memshim.py')], env: childEnv() };
}
