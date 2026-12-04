import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { commandWords, readOnlyCheck } from '@paldock/domain';
import { isInsideReal } from '@paldock/platform';
import { SENSITIVE_GIT } from './sensitive-path.js';

/**
 * 协调助手那一轮（没有任务授权的只读对话 Run）跑的命令能不能由宿主直接放行（评估开关打开时才用）：
 * 每一句都确定只读（readOnlyCheck 说 readonly，说不准的照样问；git -c、--output 这类它已经不算只读），不碰 git 凭据，
 * 命令里每个像路径的词按工作目录解析后（真实路径）都在项目目录里、都不敏感。工作目录本身也要在项目目录里。
 */
export function coordinatorReadOnly(command: string, ctx: { cwd: string; root: string; sensitive: (path: string) => boolean }): boolean {
  if (readOnlyCheck(command).kind !== 'readonly' || SENSITIVE_GIT.test(command)) return false;
  if (!isInsideReal(ctx.root, ctx.cwd)) return false;
  return commandWords(command, ctx.cwd, homedir(), resolve).every((p) => isInsideReal(ctx.root, p) && !ctx.sensitive(p));
}
