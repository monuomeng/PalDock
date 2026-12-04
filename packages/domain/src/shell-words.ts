/**
 * 按 shell 规则把命令切成词（只读判断、敏感路径判断用，2026-12-04 监督线程探测：`cat /e""tc/passwd`、`cat .e''nv` 曾被按引号切成几段放行）。
 * - 不在引号里的空白和 ; | & < > ( ) 分词；相邻的引号段和裸段拼成一个词，引号去掉。
 * - 反斜杠有两种读法：bash 里转义下一个字符，Windows 里是路径分隔符。两种都切出来，调用方要求两种都在范围里、都不敏感。
 * - 说不准真实 shell 会读到什么的，记 uncertain：不在引号里的通配符（* ? [ ] { }）、~ 开头但不是 ~ 或 ~/（~- ~+ ~user）、
 *   $'…'（ANSI-C 引号）、反引号、没闭合的引号。
 * 变量（$HOME、$x）原样留在词里，由调用方按环境变量处理（只读判断已经不算只读）。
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
      // $'…'：ANSI-C 引号，里面的转义展开成什么不好说
      if (c === "'" && word.endsWith('$') && !escapedDollar(command, i - 1)) uncertain = true;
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
    if (c === '~' && !started && !/^(?:$|[\\/\s;|&<>()])/.test(command[i + 1] ?? '')) uncertain = true;
    word += c;
    started = true;
  }
  if (quote) uncertain = true;
  end();
  return { words, uncertain };
}

/** 这个 $ 前面有没有反斜杠（bash 读法里 \$ 是普通字符）。 */
const escapedDollar = (command: string, at: number) => at > 0 && command[at - 1] === '\\';

/** Windows 绝对路径（盘符、UNC）开头的词：bash 读法会把反斜杠吃掉变成 C:Users…，那是没用的读法，只按 Windows 读。 */
const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:|\\\\)/;

/** 两种反斜杠读法切出来的词合在一起（去重）；任一读法说不准就是说不准。 */
export function shellWords(command: string): ShellWords {
  const bash = split(command, true);
  const windows = split(command, false);
  const fromBash = bash.words.filter((w) => !windows.words.some((x) => WINDOWS_ABSOLUTE.test(x) && x.replace(/\\/g, '') === w && x !== w));
  return { words: [...new Set([...fromBash, ...windows.words])], uncertain: bash.uncertain || windows.uncertain };
}
