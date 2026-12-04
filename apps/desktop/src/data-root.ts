import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { isInside, isSystemDirectory } from '@paldock/platform';

/**
 * 数据目录的默认位置与校验（不依赖 Electron，便于测试）。
 * Windows：默认放在安装目录旁边（同一个盘，例如装在 D:\software\PalDock 时为 D:\software\PalDockData），
 * 不放进安装目录里：卸载会删除整个安装目录，升级时安装程序也会先卸载旧版本，数据会一起被删。
 * macOS：安装目录是 PalDock.app 整个包（可执行文件在 Contents/MacOS 里），默认放在个人文件夹 ~/PalDockData。
 * 不按 .app 的位置算：/Applications 普通用户不一定能写；从下载目录或 dmg 里直接打开时，系统可能把应用挪到随机的只读路径
 * （App Translocation）下运行，按可执行文件的位置算会落到那里。
 */
export const DATA_DIR_NAME = 'PalDockData';

const pathOf = (platform: NodeJS.Platform) => (platform === 'win32' ? win32 : posix);

/** 打包后的安装目录：Windows 是可执行文件所在目录，macOS 是外层的 .app 包；开发模式没有安装目录。 */
export function installDirOf(exePath: string, packaged: boolean, platform: NodeJS.Platform = process.platform): string | undefined {
  if (!packaged) return undefined;
  const bundle = platform === 'darwin' ? /^(.*?\.app)(?=\/|$)/.exec(exePath)?.[1] : undefined;
  return bundle ?? pathOf(platform).dirname(exePath);
}

export function defaultDataRoot(installDir: string | undefined, platform: NodeJS.Platform = process.platform, home = homedir()): string | undefined {
  if (!installDir) return undefined;
  const path = pathOf(platform);
  return platform === 'darwin' ? path.join(home, DATA_DIR_NAME) : path.join(path.dirname(installDir), DATA_DIR_NAME);
}

/** 不能选的位置：安装目录（macOS 是 .app 包）及其子目录、系统与程序目录。返回拒绝原因，可用时返回 undefined。 */
export function rejectDataRoot(chosen: string, installDir: string | undefined, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  if (installDir && isInside(installDir, chosen)) {
    return platform === 'darwin'
      ? '数据目录不能放在 PalDock.app 里面：替换或删除应用时会一起丢失，也会破坏应用的签名。请选择个人文件夹下的位置，例如 ~/PalDockData。'
      : '数据目录不能放在安装目录里：卸载或升级时安装目录会被整个删除，数据会一起丢失。请选择安装目录旁边或其他位置。';
  }
  if (isSystemDirectory(chosen, env)) {
    return platform === 'darwin'
      ? '数据目录不能放在系统或应用程序目录里（通常没有写权限）。请选择个人文件夹下的位置，例如 ~/PalDockData。'
      : '数据目录不能放在系统或程序目录里（通常没有写权限）。请选择其他位置，例如 D 盘。';
  }
  return undefined;
}
