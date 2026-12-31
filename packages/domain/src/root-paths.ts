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
  if (runsTests(call) && TEST_FILTER.test(option)) return true;
  if (program === 'git') {
    const verb = args.findIndex((a) => !a.startsWith('-'));
    if (verb >= 0 && verb < i && GIT_TEXT[args[verb]!]?.test(option)) return true;
    if (args[verb] === 'grep' && verb < i) return !fed && isPattern(args.slice(verb + 1), i - verb - 1, 'grep');
  }
  if (fed) return false;
  return (PRINTS.has(program) && name === null) || (SEARCHES.has(program) && isPattern(args, i, program));
}

/** 搜索程序的模式参数：写了 -e、-Pattern 就只有它们的值，没写就是第一个不是选项的词。 */
function isPattern(args: readonly string[], i: number, program: string): boolean {
  if (PATTERN_OPTION.test(valueOf(args[i]!).name ?? '')) return true;
  if (args.some((a) => patternOption(a, program) !== null)) return patternOption(args[i - 1] ?? '', program) === 'next';
  if (args.some((a) => PATTERN_OPTION.test(valueOf(a).name ?? a))) return PATTERN_OPTION.test(args[i - 1] ?? '');
  return i === args.findIndex((a, j) => !a.startsWith('-') && !SEARCH_VALUE.test(args[j - 1] ?? '') && !(program === 'findstr' && isLongSwitch(a) && j < args.length - 2));
}

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 命令里只有一段的绝对路径（去重）；在不在项目里由调用方看。 */
export function oneSegmentPaths(command: string): string[] {
  if (!command.includes('/')) return [];
  const bare = command.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '_');
  const calls = programsOf(command);
  // 引号里的管道多半是正则；套了一层 shell 的看原文
  const nested = calls.some((c) => /^(?:(?:ba|z|da|k|fi)?sh|pwsh|powershell|cmd|eval|iex|invoke-expression)$/.test(c.program));
  const fed = FED_ON.test(nested ? command : bare) || SUBSTITUTED.test(command.replace(/'[^']*'/g, nested ? '$&' : '_'));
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
