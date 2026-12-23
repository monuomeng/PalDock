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
/** 有顺序地切词时，命令和命令之间（; | & ( ) 换行）放的记号。 */
const BREAK = '\u0000';
const GLOB = /[*?[\]{}]/;

function split(command: string, escapes: boolean, keepBreaks = false): ShellWords {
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
      if (keepBreaks && /[;|&()\r\n]/.test(c)) words.push(BREAK);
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

/**
 * PowerShell 当真用、放行规则却按普通字符读的字符（2026-12-18 监督线程复审 34f5ebc）：弯引号 U+2018–U+201F（PowerShell 当单 / 双引号，
 * 能和直引号互相收尾）、ASCII 减号以外的破折号类 \p{Pd}（– — ― 当减号）、格式字符 \p{Cf}（零宽、改方向）、行 / 段分隔符、
 * 制表和换行（\t \n \r）以外的控制字符。中文字和全角标点（，。（）「」）不在里面；破折号「——」在里面（宁可多问）。
 */
const CONFUSABLE = /[\u2018-\u201f\p{Cf}\p{Zl}\p{Zp}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|(?!-)\p{Pd}/u;

/** 命令里有没有 CONFUSABLE 里的字符：有的不走任何放行规则（只读判定说不是只读、不算跑测试、副本里带 git 的拒）。 */
export const hasConfusableChars = (command: string): boolean => CONFUSABLE.test(command);

/** 单独的 \r（后面不是 \n）当换行：shell 读到它也是另起一行（修改单 B4）。 */
export const loneCrAsNewline = (command: string): string => command.replace(/\r(?!\n)/g, '\n');

/** 弯引号换成直引号、ASCII 以外的破折号类换成减号（PowerShell 就是这么当真用的）。 */
const typographic = (command: string): string => command.replace(/[\u2018-\u201b]/g, "'").replace(/[\u201c-\u201f]/g, '"').replace(/(?!-)\p{Pd}/gu, '-');
/** 接上续行、去掉转义（\x → x，PowerShell 的反引号、cmd 的 ^）、去掉引号（内容留下），分隔符照旧：git 'push'、g'it'、pu""sh、p\ush 都读成 push。 */
const dequoted = (command: string): string =>
  command
    .replace(/[\\`^][ \t]*\r?\n/g, '')
    .replace(/\\(.)/g, '$1')
    .replace(/[`^"']/g, '');

/**
 * 拦截类规则（push、合并、改历史、装依赖、联网、大范围删除、git 写）用的三种读法，任何一种命中就算命中
 * （2026-12-18 监督线程定，只会多拦不会少拦）：原文；去引号、去转义、接上续行；弯引号和长横线换成直的以后再去引号。
 */
export function commandReadings(command: string): string[] {
  return [...new Set([command, dequoted(command), dequoted(typographic(command))])];
}

/**
 * 自己会按 shell 规则去引号、去转义再看的规则（碰项目外、远程变更）用的两种读法：原文；弯引号和长横线换成直的。
 * 不再给它们去过一遍引号的文本：双重去引号会把引号里的脚本拆成词、把 Windows 路径的反斜杠吃掉，多出没道理的命中
 * （探针回归集里 node -e 脚本的 /\r?\n/ 被当成项目外的绝对路径，sqlcmd 的 (localdb)\MSSQLLocalDB 被当成别的机器）。
 */
export function typographicReadings(command: string): string[] {
  return [...new Set([command, typographic(command)])];
}

/**
 * git 的子命令位置是变量或替换（git $G、git ${X:-push}、$v="push"; git $v、git %V%）：判断不了是什么（2026-12-18 监督线程定，按推送 / 写处理）。
 * 全局参数照旧跳过，-C、-c 带的值是变量的（git -C $DIR status）不算。
 */
export const gitVerbIsVariable = (text: string): boolean => /(?<![\w.-])git(?:\.exe)?(?:\s+-[Cc]\s+\S+|\s+(?!-[Cc]\s)--?[\w-]+(?:=\S+)?)*\s+[$%]/i.test(text);

/** git 的全局参数里不带 = 时值是下一个词的。 */
export const GIT_OPTION_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
const GIT_PROGRAM = /^git(?:\.exe)?$/i;
/** 嵌在一个词里的命令（sh -c "…"、powershell -Command "…"）最多往里看几层。 */
const GIT_NESTING = 3;

export interface GitCall {
  /** 子命令那个词（去过引号）；是变量或替换时以 $ 或 % 开头。 */
  verb: string;
  /** 子命令后面到这条命令结束的词，空格连起来。 */
  rest: string;
}

/**
 * 按 shell 规则切成有顺序的词，找出每个 git 调用的子命令（2026-12-18 监督线程定，拦截类规则的又一种读法，和别的读法取并集）：
 * 程序名是 git / git.exe 的词（带路径的取最后一段），往后跳过全局参数（-C、-c、--git-dir、--work-tree、--namespace、--super-prefix、
 * --config-env 不带 = 时连后面一个词一起跳，别的 - 开头的跳一个），停下的那个词就是子命令。两种反斜杠读法各走一遍，弯引号换直的也走；
 * 带空白的词（引号里的一整句）再按同样办法看，最多三层。补的是值带空格、值和参数分开写又给子命令加了引号的：
 * `& "git" "-C" "D:\My Projects\app" "push"`、`git --git-dir .git 'push'`。
 */
export function gitCallsOf(command: string): GitCall[] {
  const calls: GitCall[] = [];
  const visit = (text: string, depth: number) => {
    for (const reading of new Set([text, typographic(text)])) {
      for (const escapes of [true, false]) {
        const { words } = split(escapes ? reading.replace(/\\\r?\n/g, '') : reading, escapes, true);
        words.forEach((word, i) => {
          if (depth < GIT_NESTING && /\s/.test(word)) visit(word, depth + 1);
          if (!GIT_PROGRAM.test(word.split(/[\\/]/).pop() ?? '')) return;
          let at = i + 1;
          while (at < words.length && words[at] !== BREAK && words[at]!.startsWith('-')) at += GIT_OPTION_WITH_VALUE.has(words[at]!) ? 2 : 1;
          const verb = words[at];
          if (verb === undefined || verb === BREAK) return;
          const end = words.indexOf(BREAK, at + 1);
          calls.push({ verb, rest: words.slice(at + 1, end === -1 ? undefined : end).join(' ') });
        });
      }
    }
  };
  visit(command, 0);
  return calls;
}

/** 子命令是变量或替换（$G、${X:-push}、$(…)、%V%）。 */
export const gitVerbUnknown = (call: GitCall): boolean => /^[$%]/.test(call.verb);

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

/** PowerShell 自带和常见模块自带的驱动器名（Temp: 是 PowerShell 7 的；AD、IIS、SQLSERVER 是模块带的）。 */
const DRIVE_NAMES = ['Env', 'Variable', 'Function', 'Alias', 'Cert', 'HKCU', 'HKLM', 'WSMan', 'Temp', 'AD', 'IIS', 'SQLSERVER'];
/**
 * PowerShell 驱动器写法的词（2026-12-10 监督线程定的收窄：以前两个字母以上加冒号就算，build:report、"Done: x" 也会命中）：
 * 已知驱动器名加冒号；任意两个字母以上的名字紧跟 :\ 或 :/（自定义驱动器当路径根用，网址的 :// 除外）；Provider 限定写法 名字::（前面可带模块名）。
 */
const PROVIDER = new RegExp(`^(?:(?:${DRIVE_NAMES.join('|')}):|[A-Za-z]{2,}:(?:\\\\|/(?!/))|(?:[\\w.]+\\\\)?[A-Za-z]{2,}::)`, 'i');
/** 新建驱动器（之后的命令可以只写名字加冒号用它）：整条算外面。 */
const NEW_DRIVE = /^(?:New-PSDrive|ndr)$/i;

/**
 * 有没有 PowerShell 驱动器写法的词（含参数值）：Get-ChildItem Env: 打印全部环境变量，算项目外（第三轮探测）；
 * 命令里有 New-PSDrive（ndr）也算。git 那几句不看驱动器写法：HEAD:x、main:x 是 rev 写法。
 * 漏掉的（2026-12-10 记进 findings）：profile 或模块里事先建好、只写名字加冒号的自定义驱动器（gci Proj:）。
 */
export function touchesProvider(command: string): boolean {
  return command.split(/[;|&\n]/).some((segment) => {
    const { words } = shellWords(segment);
    if (words.some((w) => NEW_DRIVE.test(w))) return true;
    if (/^git(?:\.exe)?$/i.test(words[0] ?? '')) return false;
    return words.some((w) => PROVIDER.test(w) || PROVIDER.test(optionValue(w) ?? ''));
  });
}

/** MSYS / Git Bash 的盘符路径 `/c/Users/…` → `C:/Users/…`。 */
export const msys = (path: string) => path.replace(/^\/([A-Za-z])(?=\/|$)/, (_, drive: string) => `${drive.toUpperCase()}:`);
