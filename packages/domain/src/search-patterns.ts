import type { CommandShell } from './filter-patterns.js';

/**
 * 搜索命令要找的内容不是路径：Select-String -Pattern '\d+\s'、grep -rn "//api/v1/x" src 里那段文字，在 Windows 上会被读成盘根目录下的
 * 路径、网络路径。后面按路径判的规则看到的是换成 'x' 的写法；只换加了引号、位置写明是搜索内容、又长得像路径的（有反斜杠，或以 / 开头），
 * 双引号里带变量、替换的不换。要读的文件一个字不动：认不出第几个词是内容时（-f 从文件读、--files 列文件、前面已经有 -e）原样留着。
 */
const POSIX_QUOTES = /'[^']*'|"(?:[^"\\]|\\[\s\S])*"/g;
const POWERSHELL_QUOTES = /'[^']*'|"(?:[^"`]|`[\s\S])*"/g;
const mask = (command: string, quotes: RegExp): string => command.replace(quotes, (q) => q[0] + '_'.repeat(q.length - 2) + q[0]);

const Q = String.raw`(?:"_*"|'_*')(?=[\s;|&),]|$)`;
const START = String.raw`(?:^|[;|&({\n])\s*`;
/** 不带值的短选项（e、f 除外，-Path 这种长名字也不算）、数字值、写明的筛选，以及不会从文件里读内容的长选项。 */
const OPTION = String.raw`(?:-(?:[ABCm]\s*\d+|[gtT]\s+\S+|(?![a-zA-Z]*[efO])[a-zA-Z]{1,6})|--(?:glob|iglob|type|type-not|include|exclude|exclude-dir|max-count|context|after-context|before-context)(?:=|\s+)\S+|--(?!files|file|pre|ignore-file|exclude-from|regexp|open-files)[a-z][\w-]*(?:=\S+)?)\s+`;
const SEARCH = new RegExp(String.raw`${START}(?:git(?:\s+--no-pager)?\s+grep|[ef]?grep|rg)\s+(?:${OPTION})*(?:(?:-e|--regexp)\s+)?(${Q})`, 'dg');
const FINDSTR = new RegExp(String.raw`${START}findstr\s+(?:\/[a-z]{1,2}\s+)*(${Q})`, 'dgi');
const SELECT = String.raw`${START}(?:Select-String|sls)\s+`;
const FIRST = new RegExp(String.raw`${SELECT}(?:-(?:CaseSensitive|SimpleMatch|Quiet|List|AllMatches|NotMatch|Raw)\s+)*(${Q})(?![^;|&\n]*\s-Pattern\b)`, 'dgi');
const NAMED = new RegExp(String.raw`${SELECT}[^;|&\n]*?-Pattern\s+(${Q})`, 'dgi');
const COMPARED = new RegExp(String.raw`\s-[ic]?(?:(?:not)?(?:match|like)|split)\s+(${Q})`, 'dgi');

export function plainPatterns(command: string, shell: CommandShell | undefined): string {
  if (!/["']/.test(command)) return command;
  const masked = mask(command, shell === 'powershell' ? POWERSHELL_QUOTES : POSIX_QUOTES);
  // 引号外面转义了引号或分隔符、不知道是哪种 Shell 而两种读法不一样：分不清引号里外，不换
  if (/[\\`]["'|;&]/.test(masked) || (shell === undefined && masked !== mask(command, POWERSHELL_QUOTES))) return command;
  const spans = [SEARCH, FINDSTR, ...(shell === 'posix' ? [] : [FIRST, NAMED]), ...(shell === 'powershell' ? [COMPARED] : [])]
    .flatMap((re) => [...masked.matchAll(re)].map((m) => m.indices![1]!))
    .sort((a, b) => b[0] - a[0]);
  let out = command;
  for (const [from, to] of spans) {
    const text = command.slice(from + 1, to - 1);
    if (/\\|^\//.test(text) && !(command[from] === '"' && /[$`]/.test(text))) out = `${out.slice(0, from)}${command[from]}x${command[from]}${out.slice(to)}`;
  }
  return out;
}
