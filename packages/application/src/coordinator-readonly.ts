import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { commandWords, readOnlyCheck, shellWords } from '@paldock/domain';
import { isInsideReal } from '@paldock/platform';
import { SENSITIVE_GIT } from './sensitive-path.js';

/** 命令里像 Windows 盘符路径（C:\、D:/）或 UNC 路径（\\server）的词。 */
const WINDOWS_PATH = /(^|[\s'"=(])([A-Za-z]:[\\/]|\\\\)/;

/**
 * 只读的命令能不能由宿主直接放行：协调助手那一轮（没有任务授权的只读对话 Run，评估开关打开时才用）和答复轮（AU-09 3b）共用。
 * 每一句都确定只读（readOnlyCheck 说 readonly，说不准的照样问；git -c、--output 这类它已经不算只读），不碰 git 凭据，
 * 命令里每个像路径的词按工作目录解析后（真实路径）都在范围里、都不敏感。工作目录本身也要在范围里。
 * 范围：协调助手是项目目录；答复轮是这一轮的工作目录和项目目录。
 */
export function coordinatorReadOnly(command: string, ctx: { cwd: string; roots: readonly string[]; sensitive: (path: string) => boolean }): boolean {
  if (readOnlyCheck(command).kind !== 'readonly' || SENSITIVE_GIT.test(command)) return false;
  // 通配符、~- 这类真实 shell 会读到哪里说不准的：问（2026-12-04 监督线程探测）
  if (shellWords(command).uncertain) return false;
  // 不在 Windows 上时 C:\… 会被当成相对路径解析到工作目录里：一律不放行（用例和真实命令可能跨平台）
  if (process.platform !== 'win32' && WINDOWS_PATH.test(command)) return false;
  const inside = (p: string) => ctx.roots.some((root) => isInsideReal(root, p));
  if (!inside(ctx.cwd)) return false;
  return commandWords(command, ctx.cwd, homedir(), resolve).every((p) => inside(p) && !ctx.sensitive(p));
}
