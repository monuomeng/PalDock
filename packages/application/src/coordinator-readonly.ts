import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { commandWords, readOnlyCheck } from '@paldock/domain';
import { isInsideReal } from '@paldock/platform';
import { SENSITIVE_GIT } from './sensitive-path.js';

/**
 * 只读判断放过、但会执行别的程序或写文件的 git 写法（research-task-analysis.md 2.5，监督线程 2026-12-04 列的必须问清单）：
 * -c / --config-env 临时改配置（alias.x='!cmd'、core.pager=…），--output 写文件，--ext-diff / --textconv 调外部程序，
 * --exec / --upload-pack 指定要跑的程序，--open-files-in-pager 开分页器。只在协调助手这条放行路径上拦，不改 readOnlyCheck。
 */
const RISKY_GIT = /\bgit\b[^;&|\n]*?\s(?:-c|--config-env)(?:\s|=|$)|\s--(?:output|ext-diff|textconv|exec|upload-pack|open-files-in-pager)(?:\s|=|$)/i;

/**
 * 协调助手那一轮（没有任务授权的只读对话 Run）跑的命令能不能由宿主直接放行（评估开关打开时才用）：
 * 每一句都确定只读（readOnlyCheck 说 readonly，说不准的照样问），不碰 git 凭据、不带上面那些写法，
 * 命令里每个像路径的词按工作目录解析后（真实路径）都在项目目录里、都不敏感。工作目录本身也要在项目目录里。
 */
export function coordinatorReadOnly(command: string, ctx: { cwd: string; root: string; sensitive: (path: string) => boolean }): boolean {
  if (readOnlyCheck(command).kind !== 'readonly' || SENSITIVE_GIT.test(command) || RISKY_GIT.test(command)) return false;
  if (!isInsideReal(ctx.root, ctx.cwd)) return false;
  return commandWords(command, ctx.cwd, homedir(), resolve).every((p) => isInsideReal(ctx.root, p) && !ctx.sensitive(p));
}
