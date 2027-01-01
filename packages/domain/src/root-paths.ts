import { programsOf, type ProgramCall } from './remote-change.js';
import { patternOption } from './search-patterns.js';
import { shellWords } from './shell-words.js';

/**
 * 只有一段的绝对路径（/tmp、/data、/，还有 Git Bash 里当整个盘用的 /c）。两段以上的由 command-policy 的 ABSOLUTE_PATHS 认，这里不管。
 * 拦截类取并集：词长成这样就算路径，只放过写死的几种（监督线程 2026-12-23 定）：Windows 开关、搜索词、分隔符和除号、测试名过滤、
 * 提交说明、纯打印的字。同一个词在一处被放过、在另一处没有，仍然算。
 */
const ONE_SEGMENT = /^\/(?:[^/\\\n]+\/?)?$/;

const set = (names: string): ReadonlySet<string> => new Set(names.split(' '));

/** 开关只有一两个字母的程序（可带 :值）；后面的 /tmp 照算（del /q /tmp）。 */
const SHORT_SWITCHES = set('del erase rd rmdir copy move ren dir type more sort tree attrib fc set mklink cls');
const SHORT_SWITCH = /^\/[a-z?]{1,2}(?::.*)?$/i;
/** 开关也有长名字的程序。 */
const LONG_SWITCHES = set(
  'cmd powershell pwsh findstr xcopy robocopy taskkill tasklist reg sc net schtasks icacls takeown runas where start timeout msbuild dotnet devenv cl link msiexec ipconfig shutdown signtool certutil netsh',
);
const LONG_SWITCH = /^\/[a-z?][a-z-]*(?::.*)?$/i;
/** 长得像开关、但是常见的根目录名：照算（Git Bash 会把 robocopy . /tmp 里的 /tmp 换成真的临时目录）。 */
const ROOT_DIRS = set('tmp etc usr var opt home root mnt dev proc sys bin sbin lib srv run boot media data users volumes library applications private system cygdrive');
const isLongSwitch = (word: string) => LONG_SWITCH.test(word) && !ROOT_DIRS.has(word.slice(1).toLowerCase());

/** 认程序时会剥掉的外壳和关键字，开关露在外面成了「程序名」：start /wait x、timeout /t 3、if /i、for /f、cmd /d /c x。 */
const PEELED = /\b(?:start|timeout|runas|if|for|cmd|powershell|pwsh)(?:\.exe)?((?:\s+"[^"]*")?(?:\s+(?:\/[a-z?][a-z-]*(?::\S*)?|\d+))+)(?=\s|$)/gi;

const SEARCHES = set('rg grep egrep fgrep findstr select-string sls sed awk gawk');
const PATTERN_OPTION = /^(?:-e|--regexp|--expression|-pattern)$/i;
/** 搜索程序里带值的选项：后面那个词不是模式。 */
const SEARCH_VALUE = /^(?:-[ABCmgtTFvf]|--(?:glob|type|type-not|include|exclude|exclude-dir|max-count|context|after-context|before-context|field-separator|assign|file)|-(?:path|literalpath|context|include|exclude|encoding))$/i;
const PRINTS = set('echo printf write-output');
/** 印出来、搜出来的字被接着当路径或命令用：管道下游那一段里有 xargs、shell、逐行处理的（前面隔着 env、nohup 也算），或者放在替换里。 */
const FED_ON = /\|&?\s*%(?=\s|\{)|\|(?:[^|;&\n]|(?<=\|)&)*?(?<=[\s|&\\/])(?:xargs|parallel|(?:ba|z|da|k|fi)?sh|pwsh|powershell|cmd|iex|invoke-expression|foreach-object|foreach|while|for)\b/i;
const SUBSTITUTED = /(?:\$\(|`|<\()\s*(?:\S*[\\/])?(?:echo|printf|write-output|rg|[ef]?grep|findstr|select-string|sls|sed|g?awk|git)\b/i;

/** 分隔符：这几个程序的这个选项，值恰好是一个 /。 */
const DELIMITERS: Record<string, RegExp> = { cut: /^(?:-d|--delimiter)$/, sort: /^(?:-t|--field-separator)$/, awk: /^(?:-F|--field-separator)$/, gawk: /^(?:-F|--field-separator)$/ };
/** xargs 是外壳，认程序时连选项一起剥掉了，单独看原文。 */
const XARGS_DELIMITER = /\bxargs\s[^|;&\n]*?(?:-d|--delimiter)[\s=]*["']?\/["']?(?=\s|$)/;
const OPERAND = /^(?:\d[\d.]*|\$\{?\w+\}?)$/;

const TESTS = set('vitest jest playwright mocha');
const PACKAGE_MANAGERS = set('npm pnpm yarn bun');
const TEST_FILTER = /^(?:-t|-g|--grep|--testNamePattern)$/;
const runsTests = ({ program, args }: ProgramCall) =>
  TESTS.has(program) || (PACKAGE_MANAGERS.has(program) && (/^(?:t|test(?::[\w-]+)?|vitest|jest|playwright|mocha)$/.test(args[0] ?? '') || (args[0] === 'run' && /^test(?::[\w-]+)?$/.test(args[1] ?? ''))));

/** git 里值是说明、搜索词的选项。 */
const GIT_TEXT: Record<string, RegExp> = { commit: /^(?:-[a-zA-Z]*m|--message)$/, log: /^(?:-S|-G|--grep)$/ };

/** 选项和值连写的（--grep=/x、-Destination:/x、-C/x）拆成名字和值；重定向连写的取目标。 */
function valueOf(word: string): { name: string | null; value: string } {
  const joined = /^(-{1,2}[A-Za-z][\w-]*)[=:](\/.*)$/s.exec(word) ?? /^(-[A-Za-z])(\/.*)$/s.exec(word);
  if (joined) return { name: joined[1]!, value: joined[2]! };
  const target = /^(?:\d+|&)?(?:>>|>&|>\||>|<)(\/.*)$/s.exec(word) ?? /^[A-Za-z_]\w*=(\/.*)$/s.exec(word);
  return { name: null, value: target ? target[1]! : word };
}
const REDIRECTS = /^(?:\d+|&)?(?:>>|>&|>\||>|<)$/;

/** 这个程序的第 i 个参数是写死放过的那几种之一。fed：它的输出会被接着当路径或命令用，搜索词和打印的字就不放过。 */
function isExempt(call: ProgramCall, i: number, fed: boolean): boolean {
  const { program, args } = call;
  const word = args[i]!;
  const { name, value } = valueOf(word);
  const before = args[i - 1] ?? '';
  const option = name ?? before;
  if (REDIRECTS.test(before) || /^(?:\d+|&)?[<>]/.test(word)) return false;
  if (name === null && ((SHORT_SWITCHES.has(program) && SHORT_SWITCH.test(word)) || (LONG_SWITCHES.has(program) && isLongSwitch(word)))) return true;
  // cd /d D:\x 的 /d 是开关；后面没有目标的 cd /d 是去 D 盘
  if (/^(?:cd|chdir)$/.test(program) && /^\/d$/i.test(word) && args[i + 1] !== undefined && !/^[<>]/.test(args[i + 1]!)) return true;
  if (value === '/') {
    if (program === 'tr' || DELIMITERS[program]?.test(option)) return true;
    const left = i === 0 ? (call.word === 'expr' ? '' : call.word) : before;
    if (name === null && (program === 'expr' || OPERAND.test(call.word)) && OPERAND.test(left) && OPERAND.test(args[i + 1] ?? '')) return true;
  }
  if (isText(call, i, fed)) return true;
  const verb = program === 'git' ? args.findIndex((a) => !a.startsWith('-')) : -1;
  if (args[verb] === 'grep' && verb < i) return !fed && isPattern(args.slice(verb + 1), i - verb - 1, 'grep');
  return !fed && SEARCHES.has(program) && isPattern(args, i, program);
}

/** 这个参数是一段文字：测试名、提交说明、git log 要找的字、打印出来的字。 */
const isText = (call: ProgramCall, i: number, fed: boolean): boolean => isLabel(call, i) || (!fed && PRINTS.has(call.program) && valueOf(call.args[i]!).name === null);

/** 测试名、提交说明、git log 要找的字：同一条命令里别的程序怎么用输出，它们都不会被当成命令跑。 */
function isLabel(call: ProgramCall, i: number): boolean {
  const { program, args } = call;
  const option = valueOf(args[i]!).name ?? args[i - 1] ?? '';
  if (runsTests(call) && TEST_FILTER.test(option)) return true;
  const verb = program === 'git' ? args.findIndex((a) => !a.startsWith('-')) : -1;
  return verb >= 0 && verb < i && !!GIT_TEXT[args[verb]!]?.test(option);
}

/** 这段引号里的文字是不是处处都只当测试名、提交说明、git log 要找的字用。 */
export function labelsOf(calls: readonly ProgramCall[]): (text: string) => boolean {
  const all = new Map<string, boolean>();
  for (const call of calls) call.args.forEach((arg, i) => all.set(valueOf(arg).value, (all.get(valueOf(arg).value) ?? true) && isLabel(call, i)));
  return (text) => all.get(text) === true;
}

/** 搜索程序里带值的短选项，分大小写（连写的看最后一个字母）；-f、--files 这几个写了，后面就全是路径，没有搜索词。 */
const SHORT_VALUES: Record<string, RegExp> = { rg: /^-[a-zA-Z0-9]*[ABCdEgjmMrtT]$/, sed: /^-[a-zA-Z]*l$/, awk: /^-[Fvi]$/, gawk: /^-[Fvi]$/ };
const GREP_VALUES = /^-[a-zA-Z0-9]*[ABCdDm]$/;
const NO_PATTERN = /^(?:-[a-zA-Z]*f.*|--(?:file|files|type-list)(?:=.*)?)$/;
const WORD_OPTION = /^(?:-[a-zA-Z]*e|--(?:regexp|expression))$/;
/** 这个参数是不是搜索程序（rg、grep、git grep 这些）的搜索词。比 isPattern 严：分选项的大小写，拿不准的不算。 */
function isSearchWord({ program, args }: ProgramCall, i: number): boolean {
  const verb = program === 'git' ? args.findIndex((a) => !a.startsWith('-')) : -1;
  const grep = args[verb] === 'grep' && verb < i;
  if (!grep && !/^(?:rg|[ef]?grep|sed|g?awk)$/.test(program)) return false;
  const from = grep ? verb + 1 : 0;
  const end = args.indexOf('--', from);
  const options = args.slice(from, end < 0 ? undefined : end);
  if (options.some((a) => NO_PATTERN.test(a))) return false;
  if (options.some((a) => WORD_OPTION.test(a) || /^(?:-e.|--(?:regexp|expression)=)/.test(a))) return WORD_OPTION.test(args[i - 1] ?? '') || /^(?:-e|--regexp|--expression)$/.test(valueOf(args[i]!).name ?? '');
  const values = (!grep && SHORT_VALUES[program]) || GREP_VALUES;
  const takes = (a: string) => values.test(a) || (a.startsWith('--') && SEARCH_VALUE.test(a));
  return i === args.findIndex((a, k) => k >= from && a !== '--' && ((end >= 0 && k > end) || (!a.startsWith('-') && !(k > from && takes(args[k - 1]!)))));
}

const COMPILERS = /^(?:[\w.-]+-)?(?:gcc|g\+\+|cc|c\+\+|clang|clang\+\+|cpp|ld|lld|gfortran|rustc|swiftc|nasm|emcc|em\+\+)(?:-[\d.]+)?$/;
const CODE_PROGRAMS = /^(?:node|deno|bun|tsx|python[\d.]*|ruby|perl|php)$/;
/**
 * 短选项和后面的绝对路径连着写的（-C/srv/repo、-o/tmp/out.txt），哪些不拆开看。返回的函数收整个词（-C/srv/repo）：
 * true 不拆；false 拆；undefined 命令里没有认出这个参数。
 * 不拆的：头文件和库的搜索目录（-I、-L 不分程序，编译器除了 -o 都算）、-e 后面的搜索词和代码、分隔符、测试名、提交说明、要打印的字。
 */
export function attachedTexts(command: string, calls: readonly ProgramCall[]): (word: string) => boolean | undefined {
  const fed = isFedOn(command, calls);
  const all = new Map<string, boolean>();
  const keeps = (call: ProgramCall, i: number) => {
    const { program, args } = call;
    const option = /^-[A-Za-z]+/.exec(args[i]!)![0];
    if (/^-[IL]$/.test(option) || (COMPILERS.test(program) && option !== '-o')) return true;
    if (option.endsWith('e') && (CODE_PROGRAMS.test(program) || SEARCHES.has(program) || program === 'git')) return true;
    return !!DELIMITERS[program]?.test(option) || (PRINTS.has(program) && !fed) || isLabel(call, i);
  };
  for (const call of calls) call.args.forEach((arg, i) => /^-[A-Za-z]+\//.test(arg) && all.set(arg, (all.get(arg) ?? true) && keeps(call, i)));
  return (word) => all.get(word);
}

/** 两个斜杠、只有一段，没有通配和变量。 */
const DOUBLE_SEGMENT = /^\/\/(?:\?|[^/\\*?[\]{}$`%]+)$/;
const WINDOWS_ROOT_DIRS = set('windows programdata temp');
/**
 * Windows 的 Git Bash 里，恰好两个斜杠、只有一段的词（//S、//W4、//DName=1.0、//app）原样留着：它不是本机根目录下的路径，
 * 传给 Windows 程序时是开关，在 cat、rm 这些自带的程序里是主机名。不看是哪个程序，开关的写法列不全。常见的根目录名照样当路径。
 */
export const isGitBashSwitch = (word: string): boolean => DOUBLE_SEGMENT.test(word) && !ROOT_DIRS.has(word.slice(2).toLowerCase()) && !WINDOWS_ROOT_DIRS.has(word.slice(2).toLowerCase());

/** 搜索程序的模式参数：写了 -e、-Pattern 就只有它们的值，没写就是第一个不是选项的词。 */
function isPattern(args: readonly string[], i: number, program: string): boolean {
  if (PATTERN_OPTION.test(valueOf(args[i]!).name ?? '')) return true;
  if (args.some((a) => patternOption(a, program) !== null)) return patternOption(args[i - 1] ?? '', program) === 'next';
  if (args.some((a) => PATTERN_OPTION.test(valueOf(a).name ?? a))) return PATTERN_OPTION.test(args[i - 1] ?? '');
  return i === args.findIndex((a, j) => !a.startsWith('-') && !SEARCH_VALUE.test(args[j - 1] ?? '') && !(program === 'findstr' && isLongSwitch(a) && j < args.length - 2));
}

/** 只在 Windows 上有、开关写成 /x 的程序，上面的名单里没有的。 */
const WINDOWS_ONLY = set('netstat ping tracert pathping systeminfo driverquery wmic whoami gpresult gpupdate chkdsk sfc dism nbtstat getmac setx choice clip nmake lib dumpbin rc csc');
/** 和 PEELED 一样，开关是两个斜杠的：cmd //c、start //wait、timeout //t 3。 */
const PEELED_DOUBLE = /\b(?:start|timeout|runas|cmd|powershell|pwsh)(?:\.exe)?((?:\s+"[^"]*")?(?:\s+(?:\/\/[a-z?][a-z-]*(?::\S*)?|\d+))+)(?=\s|$)/gi;
const isSwitch = (program: string, word: string): boolean => (SHORT_SWITCHES.has(program) && SHORT_SWITCH.test(word)) || ((LONG_SWITCHES.has(program) || WINDOWS_ONLY.has(program)) && isLongSwitch(word));

/**
 * 开头写了两个斜杠的词（//F、//IM、"//x/y"）是不是哪一处都不当路径：Git Bash 里写给 Windows 程序的开关，或者一段文字。
 * 认程序时剥掉的开关（cmd //c）不在参数里，按 cmd 的开关认。搜索词只有一段的才算（"//TODO"、"//"），后面接着 xargs 也一样。
 */
export function doubleSlashTexts(command: string): (word: string) => boolean {
  const calls = programsOf(command).filter((c) => !c.guessed);
  const fed = isFedOn(command, calls);
  const peeled = new Set([...command.matchAll(PEELED_DOUBLE)].flatMap((m) => m[1]!.trim().split(/\s+/)).filter((w) => w.startsWith('//') && isLongSwitch(w.slice(1))));
  const users = new Map<string, { call: ProgramCall; i: number }[]>();
  for (const call of calls) {
    call.args.forEach((arg, i) => {
      const { value } = valueOf(arg);
      if (!value.startsWith('//')) return;
      const found = users.get(value);
      if (found) found.push({ call, i });
      else users.set(value, [{ call, i }]);
    });
  }
  return (word) => {
    // 带通配、变量的会展开成路径
    if (/[*?[\]{}$`]/.test(word)) return false;
    const uses = users.get(word) ?? [];
    if (uses.length === 0) return peeled.has(word);
    return uses.every(({ call, i }) => !REDIRECTS.test(call.args[i - 1] ?? '') && !/^(?:\d+|&)?[<>]/.test(call.args[i]!) && (isSwitch(call.program, word.slice(1)) || isText(call, i, fed) || (/^\/\/[^/]*$/.test(word) && isSearchWord(call, i))));
  };
}
/** 参数是要打印、要搜索的字，不是命令。 */
export const printsOrSearches = (program: string): boolean => PRINTS.has(program) || SEARCHES.has(program);

/** 印出来、搜出来的字会不会被接着当路径或命令用。引号里的管道多半是正则；套了一层 shell 的看原文。 */
function isFedOn(command: string, calls: readonly ProgramCall[]): boolean {
  const nested = calls.some((c) => /^(?:(?:ba|z|da|k|fi)?sh|pwsh|powershell|cmd|eval|iex|invoke-expression)$/.test(c.program));
  return FED_ON.test(nested ? command : command.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '_')) || SUBSTITUTED.test(command.replace(/'[^']*'/g, nested ? '$&' : '_'));
}

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 命令里只有一段的绝对路径（去重）；在不在项目里由调用方看。 */
export function oneSegmentPaths(command: string): string[] {
  if (!command.includes('/')) return [];
  const calls = programsOf(command);
  const fed = isFedOn(command, calls);
  const peeled = new Set([...command.matchAll(PEELED)].flatMap((m) => m[1]!.trim().split(/\s+/)).filter(isLongSwitch));
  if (XARGS_DELIMITER.test(command)) peeled.add('/');
  /** 词 → 是不是处处都被放过。 */
  const seen = new Map<string, boolean>();
  const note = (value: string, exempt: boolean) => {
    if (ONE_SEGMENT.test(value)) seen.set(value, (seen.get(value) ?? true) && exempt);
  };
  for (const call of calls.filter((c) => !c.guessed)) {
    note(call.word, peeled.has(call.word));
    call.args.forEach((arg, i) => note(valueOf(arg).value, isExempt(call, i, fed) || (/^(?:for|if)$/.test(call.program) && peeled.has(arg))));
  }
  // 猜的调用和切出来的别的词：上面没见过的才看
  const rest = [...calls.filter((c) => c.guessed).flatMap((c) => [c.word, ...c.args]), ...calls.flatMap((c) => c.env), ...shellWords(command).words].map((w) => valueOf(w).value);
  for (const value of rest) if (!seen.has(value)) note(value, peeled.has(value));
  // 接在替换、变量后面的（$(npm bin)/eslint、${X}/foo）不是从根开始的
  const glued = (value: string) => new RegExp(`[)}\`]${literal(value)}`).test(command) && !new RegExp(`(?:^|[^)}\`])${literal(value)}(?=$|[\\s'"\`;|&<>)])`).test(command);
  return [...seen].filter(([value, exempt]) => !exempt && !glued(value)).map(([value]) => value);
}
