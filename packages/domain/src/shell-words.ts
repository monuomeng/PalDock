/**
 * 按 shell 规则把命令切成词（只读判断、敏感路径判断用，2026-12-04 监督线程探测：`cat /e""tc/passwd`、`cat .e''nv` 曾被按引号切成几段放行）。
 * - 不在引号里的空白和 ; | & < > ( ) 分词；相邻的引号段和裸段拼成一个词，引号去掉。
 * - 反斜杠有两种读法：bash 里转义下一个字符，Windows 里是路径分隔符。两种都切出来，调用方要求两种都在范围里、都不敏感。
 * - 说不准真实 shell 会读到什么的，记 uncertain：不在引号里的通配符（* ? [ ] { }）、~ 开头但不是 ~ 或 ~/（~- ~+ ~user）、
 *   $'…'（ANSI-C 引号）、反引号、没闭合的引号；
 *   单引号外 $ 后面不是变量名（$@ $* $# $? $- $$ $! $0-9 $_ $"" $''，第二轮探测）；cmd 的转义 ^（git 的 HEAD^、HEAD^2、@{u}^{} 这类除外）。
 * - 特殊变量和 ^ 另外给一种读法：$@ 这类按空串去掉、^x 按 x，免得 .e$@nv、.e^nv 藏住 .env；
 *   再给一种 ^ 全去掉的读法（第三轮探测：cmd 里行尾的 ^ 被吃掉，type .env^ 读的是 .env）。
 * 普通变量（$HOME、$x）原样留在词里，由调用方按环境变量处理（只读判断已经不算只读）。
 */
export interface ShellWords {
  words: string[];
  uncertain: boolean;
}

const SEPARATOR = /[\s;|&<>()]/;
const GLOB = /[*?[\]{}]/;

function split(command: string, escapes: boolean): ShellWords {
  const words: string[] = [];
  let uncertain = false;
  let word = '';
  let started = false;
  let quote: '"' | "'" | null = null;
  const end = () => {
    if (started) words.push(word);
    word = '';
    started = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
      continue;
    }
    if (quote === '"') {
      if (c === '$' && specialDollar(command, i)) uncertain = true;
      if (c === '"') quote = null;
      else if (c === '\\' && escapes && /["\\$`]/.test(command[i + 1] ?? '')) word += command[++i];
      else if (c === '`') uncertain = true;
      else word += c;
      continue;
    }
    if (c === '\\' && escapes) {
      if (i + 1 < command.length) {
        word += command[++i];
        started = true;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      // $'…'：ANSI-C 引号，里面的转义展开成什么不好说；$"…" 在 bash 里就是里面的字符串，$ 去掉
      if (c === "'" && word.endsWith('$') && !escapedDollar(command, i - 1)) uncertain = true;
      if (c === '"' && word.endsWith('$') && !escapedDollar(command, i - 1) && escapes) word = word.slice(0, -1);
      quote = c;
      started = true;
      continue;
    }
    if (SEPARATOR.test(c)) {
      end();
      continue;
    }
    if (c === '`') uncertain = true;
    if (GLOB.test(c)) uncertain = true;
    if (c === '$' && specialDollar(command, i)) uncertain = true;
    if (c === '^' && !GIT_CARET.test(command.slice(i + 1, i + 2))) uncertain = true;
    if (c === '~' && !started && !/^(?:$|[\\/\s;|&<>()])/.test(command[i + 1] ?? '')) uncertain = true;
    word += c;
    started = true;
  }
  if (quote) uncertain = true;
  end();
  return { words, uncertain };
}

/** $ 后面不是变量名的开头（字母、{）：$@ $* $# $? $- $$ $! $0-9 $_ $"" 和词尾的 $。 */
const specialDollar = (command: string, at: number) => !/^[A-Za-z{]/.test(command.slice(at + 1, at + 2));
/** ^ 后面跟这些时是 git 的 rev 写法（HEAD^、HEAD^2、HEAD^^、x^{}、HEAD^@、HEAD^!），不算 cmd 转义。 */
const GIT_CARET = /^(?:$|[\s0-9^{@!:;|&<>()~"'])/;
/** 特殊变量按空串、^x 按 x 读出来的那种读法。 */
const bare = (word: string) => word.replace(/\$[@*#?$!_\-0-9]/g, '').replace(/\^(.)/g, '$1');

/** 这个 $ 前面有没有反斜杠（bash 读法里 \$ 是普通字符）。 */
const escapedDollar = (command: string, at: number) => at > 0 && command[at - 1] === '\\';

/** Windows 绝对路径（盘符、UNC）开头的词：bash 读法会把反斜杠吃掉变成 C:Users…，那是没用的读法，只按 Windows 读。 */
const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:|\\\\)/;

/** 两种反斜杠读法切出来的词合在一起（去重）；任一读法说不准就是说不准。 */
export function shellWords(command: string): ShellWords {
  const bash = split(command, true);
  const windows = split(command, false);
  const fromBash = bash.words.filter((w) => !windows.words.some((x) => WINDOWS_ABSOLUTE.test(x) && x.replace(/\\/g, '') === w && x !== w));
  const words = [...fromBash, ...windows.words];
  return { words: [...new Set([...words, ...words.map(bare), ...words.map((w) => w.replace(/\^/g, ''))])], uncertain: bash.uncertain || windows.uncertain };
}

/** -参数:值、-参数=值、--参数=值 的值（第三轮探测：PowerShell 的 Get-Content -Path:.env）；不是这种写法返回 null。 */
export const optionValue = (word: string): string | null => word.match(/^--?[A-Za-z][\w-]*[:=](.+)$/)?.[1] ?? null;

/** 两个以上字母加冒号开头：PowerShell 的驱动器（Env:、HKCU:、Cert:、Variable:），网址除外。 */
const PROVIDER = /^[A-Za-z]{2,}:(?!\/\/)/;

/**
 * 不是 git 的那几句里有没有 PowerShell 驱动器写法的词（含参数值）：Get-ChildItem Env: 打印全部环境变量，算项目外（第三轮探测）。
 * git 那几句不看：HEAD:x、main:x 是 rev 写法。
 */
export function touchesProvider(command: string): boolean {
  return command.split(/[;|&\n]/).some((segment) => {
    const { words } = shellWords(segment);
    if (/^git(?:\.exe)?$/i.test(words[0] ?? '')) return false;
    return words.some((w) => PROVIDER.test(w) || PROVIDER.test(optionValue(w) ?? ''));
  });
}
