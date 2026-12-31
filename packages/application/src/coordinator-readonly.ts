import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { commandWords, readOnlyCheck, shellWords, type CommandShell } from '@paldock/domain';
import { isInsideReal } from '@paldock/platform';
import { SENSITIVE_GIT } from './sensitive-path.js';

/** 命令里像 Windows 盘符路径（C:\、D:/）或 UNC 路径（\\server）的词。 */
const WINDOWS_PATH = /(^|[\s'"=(])([A-Za-z]:[\\/]|\\\\)/;

/** 引号外允许的字符：字母、数字（含中文这类 Unicode 字母数字，第四轮探测）和 _ . / \ : @ = + , -；引号里另允许空格和 %。 */
const BARE_CHAR = /[\p{L}\p{N}_./\\:@=+,-]/u;
const QUOTED_CHAR = /[\p{L}\p{N}_./\\:@=+,\- %]/u;

/**
 * 命令只用了白名单里的字符（第三轮探测，监督线程定：黑名单补了三轮还在漏，这里多问一次的代价很小）：
 * 引号外只许 BARE_CHAR、空白、分句的 | || && ;，词首的 ~/（照旧展开后判断），以及 git 的 rev 后缀 HEAD~1、HEAD^、HEAD^2
 * （~ ^ 前面是字母数字，后面是数字、~ ^ :、空白或结尾；判断敏感时 ^ 另外全去掉再看，见 shellWords）；
 * 引号里只许 QUOTED_CHAR，并且 % 不能凑成中间没有空白的一对（cmd 的 %OS:a=b% 这类替换写法，第四轮探测；
 * --format="%h %s" 放行，%h%d 这种连写照样问）。
 * $ ^ ( ) # ! * ? [ ] { } < > 反引号、单个 & 都不放行。
 */
function plainChars(command: string): boolean {
  if (/%[^%\s]+%/.test(command)) return false;
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (!QUOTED_CHAR.test(c)) return false;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '&') {
      if (command[i + 1] !== '&') return false;
      i++;
    } else if ((c === '~' || c === '^') && /[A-Za-z0-9~^]/.test(command[i - 1] ?? '')) {
      if (!/^[0-9~^:\s]?$/.test(command[i + 1] ?? '')) return false;
    } else if (c === '~') {
      if (!/^\s?$/.test(command[i - 1] ?? '') || !/^[\\/\s]?$/.test(command[i + 1] ?? '')) return false;
    } else if (!BARE_CHAR.test(c) && !/[\s|;]/.test(c)) return false;
  }
  return quote === null;
}

/** coordinatorReadOnly 不放行的原因（评估报告里记，不改判断）。按判断的先后，只报第一条。 */
export type ReadOnlyRejection =
  /** 用了白名单外的字符（管道之外的 $ * ( ) > 这类） */
  | 'chars'
  /** readOnlyCheck 说不是只读或说不准 */
  | 'not_readonly'
  /** 碰到 git 凭据 */
  | 'git_sensitive'
  /** 通配符、~- 这类 shell 会读到哪里说不准的 */
  | 'uncertain_words'
  /** 不在 Windows 上却写了盘符路径 */
  | 'windows_path'
  /** 工作目录不在范围里 */
  | 'cwd_outside'
  /** 有路径在范围外 */
  | 'path_outside'
  /** 有路径敏感 */
  | 'path_sensitive';

/**
 * 只读的命令能不能由宿主直接放行：协调助手那一轮（没有任务授权的只读对话 Run，评估开关打开时才用）和答复轮（AU-09 3b）共用。
 * 只用白名单里的字符（plainChars），每一句都确定只读（readOnlyCheck 说 readonly，说不准的照样问；git -c、--output 这类它已经不算只读），不碰 git 凭据，
 * 命令里每个像路径的词按工作目录解析后（真实路径）都在范围里、都不敏感。工作目录本身也要在范围里。
 * 范围：协调助手是项目目录；答复轮是这一轮的工作目录和项目目录。
 */
export function coordinatorReadOnly(command: string, ctx: ReadOnlyContext): boolean {
  return readOnlyRejection(command, ctx) === null;
}

type ReadOnlyContext = { cwd: string; roots: readonly string[]; shell?: CommandShell | undefined; sensitive: (path: string) => boolean };

/** coordinatorReadOnly 为什么不放行；放行时为 null。 */
export function readOnlyRejection(command: string, ctx: ReadOnlyContext): ReadOnlyRejection | null {
  if (!plainChars(command)) return 'chars';
  if (readOnlyCheck(command, ctx.shell).kind !== 'readonly') return 'not_readonly';
  if (SENSITIVE_GIT.test(command)) return 'git_sensitive';
  // 通配符、~- 这类真实 shell 会读到哪里说不准的：问（2026-12-04 监督线程探测）
  if (shellWords(command).uncertain) return 'uncertain_words';
  // 不在 Windows 上时 C:\… 会被当成相对路径解析到工作目录里：一律不放行（用例和真实命令可能跨平台）
  if (process.platform !== 'win32' && WINDOWS_PATH.test(command)) return 'windows_path';
  const inside = (p: string) => ctx.roots.some((root) => isInsideReal(root, p));
  if (!inside(ctx.cwd)) return 'cwd_outside';
  const paths = commandWords(command, ctx.cwd, homedir(), resolve);
  if (!paths.every(inside)) return 'path_outside';
  return paths.some(ctx.sensitive) ? 'path_sensitive' : null;
}
