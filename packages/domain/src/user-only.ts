import type { CommandShell } from './filter-patterns.js';
import { maskFilterPatterns } from './filter-patterns.js';
import { startArguments, startedCommands, startsAsOther } from './start-options.js';

/** 不管哪一轮、哪种写法都只能由用户批的几类命令（2026-12-31）：连网络路径、读剪贴板、换成管理员身份、编码过又解不出来的、删整个项目、删凭据文件的（这两条要看目录，在 application 里认）、改这台电脑或这个账号的设置的（system-settings.ts）。只看文字，不碰文件系统。 */
export type UserOnly = { kind: 'network_path' | 'clipboard' | 'elevated' | 'encoded' | 'delete_root' | 'delete_credential' | 'settings'; note: string };

/** \\主机\共享、//主机/共享，只写主机名的也算（\\?\C:\ 这种长路径前缀不算，\\?\UNC\ 算）：连过去会带上用户的登录信息。 */
const NETWORK = /^(?:\\\\|\/\/)(?![?.][\\/](?!UNC[\\/]))[\w.$@?-]+(?:[\\/](?=[\w$?]|$)|$)/i;
export const isNetworkPath = (path: string): boolean => NETWORK.test(path.trim());
/** 只写了主机名：\\\\d 也可能是正则，//c 也可能是 Git Bash 里写给 Windows 程序的开关，要看这一段是什么命令。 */
const HOST_ONLY = /^(\\\\|\/\/)[^\\/]+[\\/]?$/;
const SEARCHERS = /^(?:git\s+(?:grep|log)|[ef]?grep|rg|ag|ack|sed|awk|findstr|Select-String|sls)(?=\s|$)/i;
const LISTERS = /^(?:ls|dir|cd|pushd|tree|find|du|stat|start|explorer|ii|gci|gi|sl|Get-ChildItem|Get-Item|Set-Location|Push-Location|Invoke-Item|Test-Path|Resolve-Path|net)(?:\.exe)?(?=\s|$)/i;

/** 一段的开头：行首、分隔符、括号、花括号、赋值后面，或前面是 env、then 这类；PowerShell 用点号起的（. gsudo ls）也算。 */
const AT = String.raw`(?:^|[;&|({\n]|(?<![\w-])[A-Za-z_]\w*\s*=|(?<![\w.-])(?:then|do|else|xargs|env|command|exec|nohup|time)\s)\s*(?:\.\s+)?(?:[A-Za-z_]\w*=\S*\s+)*(?:[^\s;&|(){}=]*[\\/])?`;
const CLIPBOARD = new RegExp(String.raw`${AT}(?:(?:Get-Clipboard|gcb|pbpaste|wl-paste)(?:\.exe)?(?![\w.:/\\-])|xclip\s(?:[^;|&]*\s)?-o(?:ut)?(?=\s|[;|&)]|$)|xsel(?=\s|$)(?![^;|&]*\s(?:-[a-z]*[ic]|--(?:input|clear))))|\bClipboard\]::Get`, 'i');
const ELEVATED = new RegExp(String.raw`${AT}(?:g?sudo|doas|runas|su|pkexec)(?:\.exe)?(?=\s|$)|(?<![\w-])-Verb(?:\s+|:)["']?RunAs\b`, 'i');

/** 引号里的文字不是命令；双引号里带替换的留着。 */
const code = (command: string) => command.replace(/'[^']*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, (q) => (/\$\(|`/.test(q) ? q.replace(/"/g, ' ') : '""'));

/** 引号里的字换成等长的占位，位置和原文对得上。 */
const masked = (command: string) => command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (q) => q[0] + '_'.repeat(q.length - 2) + q[0]);
/**
 * 整个词都是普通的字、只是加了引号（"sudo"、s""udo）：和不加一样。引号前面有反斜杠的有两种读法，都给：
 * cmd 和 PowerShell 里是路径分隔符（bin\"runas" 就是 bin\runas），bash 里是转义，那个引号不能去。
 */
const plainQuotes = (command: string): string[] => [...new Set([...[UNQUOTED, UNESCAPED].map((word) => command.replace(word, (w) => w.replace(/["']/g, ''))), command.replace(ESCAPED_NAME, (w) => w.replace(/\\/g, ''))])];
/** 段开头的程序名里夹着反斜杠：bash 里 su\\do 就是 sudo。 */
const ESCAPED_NAME = /(?<=^|[;&|({\n]\s*)\w[\w\\]*\\\w+(?=\s)/g;
const UNQUOTED = /(?<=^|[\s;&|({])(?:[\w./\\-]|"[\w./\\-]*"|'[\w./\\-]*')+(?=$|[\s;&|)}])/g;
const UNESCAPED = /(?<=^|[\s;&|({])(?:[\w./-]|\\(?!["'])|"[\w./\\-]*"|'[\w./\\-]*')+(?=$|[\s;&|)}])/g;

const STARTS = new RegExp(String.raw`${AT}(saps|start|Start-Process)(?:\.exe)?(?=\s)`, 'gi');
/** Start-Process 换一个身份去跑。start 在 cmd、bash 里是另一条命令，选项不一样，只看点明换身份的。 */
const startedAsOther = (command: string, shell: CommandShell | undefined): boolean => {
  const text = command.replace(/(["'])(saps|start|Start-Process)\1/gi, '$2').replace(/"(?:[^"\\]|\\.)*"/g, (q) => (/\$\(/.test(q) ? q.replace(/"/g, ' ') : q));
  return [...masked(text).matchAll(STARTS)].some((m) => startsAsOther(text.slice(m.index + m[0].length), shell === 'powershell' || !/^start$/i.test(m[1]!)));
};

/** 外壳带着一段脚本：bash -c '…'、bash -euo pipefail -c '…'、eval '…'、trap '…' EXIT、powershell -Command …、iex '…'、cmd /c "…"。 */
const WRAPPED = new RegExp(
  String.raw`${AT}(?:(?<posix>(?:ba|z|da)?sh)(?:\.exe)?\s+(?:[-+](?!\w*c\b)[\w-]+\s+(?:(?![-+])\w+\s+)?)*-\w*c(?:\s+--)?|(?<eval>eval|trap(?:\s+--)?)|iex|Invoke-Expression|(?:powershell|pwsh)(?:\.exe)?(?:\s+-(?:nologo|noprofile|nop|noninteractive|sta|mta|(?:executionpolicy|ep|ex|windowstyle|w)\s+\w+))*(?:\s+-c(?:ommand)?)?(?!\s+-)|cmd(?:\.exe)?\s+(?:\/{1,2}[a-bd-jl-z]\S*\s+)*\/{1,2}[ck])\s+`,
  'gi',
);
/** 引号里带空格的外壳路径（"C:\\Program Files\\Git\\bin\\bash.exe" -c …）只留文件名。 */
const SHELL_PATH = /(?<=^|[\s;&|({])(["'])[^"']*[\\/]((?:(?:ba|z|da)?sh|powershell|pwsh|cmd)(?:\.exe)?)\1(?=\s)/gi;

/** Start-Process 起的那条命令：Start-Process powershell -ArgumentList "-Command …"。 */
const startedIn = (text: string): string[] => [...masked(text).matchAll(STARTS)].flatMap((m) => startedCommands(startArguments(text.slice(m.index + m[0].length))));

/** started：Start-Process 起的，是照选项拼出来的，不一定拼得全，原文还要照旧看。 */
export interface WrappedScript {
  script: string;
  shell: CommandShell | undefined;
  started?: true;
  /** bash 双引号里没去转义的原样。外面确定是 bash 时跑的不是它，另有去掉转义的那一份。 */
  raw?: true;
}

/** 外壳带着的每一段脚本（Start-Process 起的那条命令也算），和解释它的 shell（看不出是 bash 还是别的时不给）。 */
export function wrappedScripts(command: string): WrappedScript[] {
  const found: WrappedScript[] = [...plainQuotes(command.replace(SHELL_PATH, '$2')).flatMap(scriptsIn), ...startedIn(command).map((script) => ({ script, shell: undefined, started: true as const }))];
  return found.filter((one, i) => found.findIndex((o) => o.script === one.script && o.shell === one.shell && o.started === one.started && o.raw === one.raw) === i);
}

function scriptsIn(text: string): WrappedScript[] {
  const mask = masked(text);
  return [...mask.matchAll(WRAPPED)].flatMap((m) => {
    const at = m.index + m[0].length;
    const rest = mask.slice(at);
    const word = /^(["'])_*\1/.exec(rest)?.[0];
    const script = word ? text.slice(at + 1, at + word.length - 1) : text.slice(at, at + (/^[^;|&\n]*/.exec(rest)?.[0].length ?? 0));
    const shell = m.groups?.posix || m.groups?.eval ? 'posix' : undefined;
    // bash 双引号里的转义去掉再给一份，原样的也留着：两份都要看，少看哪一份都可能漏
    const plain = shell && word?.startsWith('"') ? script.replace(/\\(["\\$`])/g, '$1') : script;
    // cmd、PowerShell 的双引号外壳里又有引号：里面那段到最后一个引号为止，写成两个的、`" 的就是一个引号
    const whole = !shell && word?.startsWith('"') ? /^"([^\n]*)"/.exec(text.slice(at))?.[1] : undefined;
    const inner = whole !== undefined && (/^[^\s;|&)}]/.test(rest.slice(word!.length)) || whole.includes('`"')) ? [whole, whole.replace(/""|`"/g, '"')] : [];
    return [...new Set([plain, script, ...inner])].map((s) => ({ script: s, shell, ...(s === script && s !== plain ? { raw: true as const } : {}) }));
  });
}

/** bash 读出来的词：单引号里原样，双引号里和引号外的反斜杠是转义。 */
const unescaped = (word: string, quote: string): string => (quote === "'" ? word : word.replace(quote === '"' ? /\\(["\\$`])/g : /\\(.)/g, '$1'));

function networkIn(command: string, shell: CommandShell | undefined): string | undefined {
  const text = maskFilterPatterns(command, shell);
  for (const m of text.matchAll(/"[^"]*"|'[^']*'|[^\s;|&<>(),='"]+/g)) {
    const written = m[0].replace(/^["']|["']$/g, '');
    const word = shell === 'posix' && /\\/.test(written) ? unescaped(written, m[0][0]!) : written.replace(/^(?:[\w.]+\\)?FileSystem::/i, '');
    if (shell === 'posix' && word.startsWith('\\')) {
      // 搜索词、要打印的格式里也常有反斜杠：只认别的命令的参数，还要写到共享名
      const program = text.slice(0, m.index).split(/[;|&\n({]/).at(-1)!.trimStart();
      if (isNetworkPath(word) && !HOST_ONLY.test(word) && !/\s/.test(word.split('\\')[2]!) && !SEARCHERS.test(program) && !/^(?:echo|printf|node|python[\d.]*|perl|ruby|php)\b/i.test(program)) return word;
      continue;
    }
    if (!isNetworkPath(word) || /\s/.test(word.split(/[\\/]/)[2] ?? '') || (shell === 'posix' && !word.startsWith('//'))) continue;
    if (HOST_ONLY.test(word)) {
      const head = text.slice(0, m.index).split(/[;|&\n({]/).at(-1)!.trimStart();
      if (word.startsWith('//') ? !LISTERS.test(head) || /^\/\/\w$/.test(word) : SEARCHERS.test(head) || /-[ic]?(?:not)?(?:match|replace|split|like)\s*$/i.test(head)) continue;
    }
    return word;
  }
  return undefined;
}

/** network 为 false：项目自己就在网络路径上，那一类不问，剪贴板和提权照旧。 */
export function userOnly(command: string, shell?: CommandShell, windows = false, network = true, depth = 0): UserOnly | null {
  // bash 写的网络路径（//a/b、'\\\\a\\b'）只有在 Windows 上才是，Linux 上是本机的位置
  const found = network && (shell !== 'posix' || windows) ? networkIn(command, shell) : undefined;
  if (found) return networkNote(found);
  const readings = plainQuotes(command).map(code);
  if (readings.some((bare) => CLIPBOARD.test(bare))) return { kind: 'clipboard', note: '要读你的剪贴板，里面可能是刚复制的口令。' };
  if (readings.some((bare) => ELEVATED.test(bare)) || /(?<![\w-])-Verb(?:\s+|:)["']?RunAs\b|\bShellExecute\([^)]*["']runas/i.test(command)) return { kind: 'elevated', note: '要换成管理员身份运行。' };
  if (startedAsOther(command, shell)) return { kind: 'elevated', note: '要换一个身份去跑，或者带了认不出的启动选项。' };
  if (depth >= 2) return null;
  for (const inner of wrappedScripts(command)) {
    const hit = userOnly(inner.script, inner.shell, windows, network, depth + 1);
    if (hit) return hit;
  }
  return null;
}

export const networkNote = (path: string): UserOnly => ({ kind: 'network_path', note: `要连网络路径 ${path}，会带上你的登录信息。` });

/** [Environment]::GetEnvironmentVariable('X') 和 $env:X 是一回事：换成后一种写法再判。 */
export const environmentCalls = (command: string): string =>
  command.replace(/\[(?:System\.)?Environment\]::GetEnvironmentVariable\(\s*(["'])(\w+)\1\s*(?:,\s*(?:(["'])\w+\3|\[[\w.]+\]::\w+)\s*)?\)/gi, '$env:$2');

/** 单引号外面的反引号是 PowerShell 的转义符：.en`v 就是 .env。没有时返回 null。 */
export function withoutBackticks(command: string): string | null {
  const out = command.replace(/'[^']*'|`(?!\r?\n)/g, (m) => (m === '`' ? '' : m));
  return out === command ? null : out;
}
