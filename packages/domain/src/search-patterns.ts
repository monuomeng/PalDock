import type { CommandShell } from './filter-patterns.js';
import { hasConfusableChars } from './shell-words.js';

/**
 * 搜索命令要找的内容不是路径：Select-String -Pattern '\d+\s'、grep -rn "//api/v1/x" src 里那段文字，在 Windows 上会被读成盘根目录下的
 * 路径、网络路径。后面按路径判的规则看到的是换成 'x' 的写法；只换加了引号、位置写明是搜索内容、又长得像路径的（有反斜杠，或以 / 开头），
 * 双引号里带变量、替换的不换。要读的文件一个字不动：只有紧跟在 -e、-Pattern 后面的，和整段里别处都没写要找什么时的第一个词才算内容；
 * 后面的词有一个说不准（-e、-f、--files、缩写、变量、替换）就原样留着。
 */
const POSIX_QUOTES = /'[^']*'|"(?:[^"\\]|\\[\s\S])*"/g;
const POWERSHELL_QUOTES = /'[^']*'|"(?:[^"`]|`[\s\S])*"/g;
const mask = (command: string, quotes: RegExp): string => command.replace(quotes, (q) => q[0] + '_'.repeat(q.length - 2) + q[0]);

const Q = String.raw`(?:"_*"|'_*')(?=[\s;|&),]|$)`;
const START = String.raw`(?:^|[;|&({\n])\s*`;
/** 认得的长选项，都不改变「第一个词是要找的内容」；别的长选项（含缩写）不认。 */
const LONG = String.raw`--(?:(?:glob|iglob|type|type-not|include|exclude|exclude-dir|max-count|context|after-context|before-context)(?:=|\s+)\S+|(?:colou?r|line-number|ignore-case|smart-case|case-sensitive|hidden|no-ignore|no-ignore-vcs|heading|no-heading|files-with-matches|files-without-match|count|only-matching|word-regexp|line-regexp|fixed-strings|extended-regexp|perl-regexp|basic-regexp|invert-match|recursive|with-filename|no-filename|no-messages|text|multiline|stats|column|trim|vimgrep|json|untracked|cached|no-index)(?:=\S*)?)(?=\s|$)`;
/** 不带值的短选项（e、f、O 除外，-Path 这种长名字也不算）、数字值、写明的筛选。 */
const OPTION = String.raw`(?:-(?:[ABCm]\s*\d+|[gtT]\s+\S+|(?![a-zA-Z]*[efO])[a-zA-Z]{1,6})|${LONG})\s+`;
const GREP = String.raw`${START}(?:git(?:\s+--no-pager)?\s+grep|[ef]?grep|rg)\s+(?:${OPTION})*`;
const SELECT = String.raw`${START}(?:Select-String|sls)\s+`;
/** 写明了是要找的内容。 */
const NAMED = new RegExp(String.raw`${GREP}(?:-e|--regexp)\s+(${Q})`, 'dg');
const NAMED_SELECT = new RegExp(String.raw`${SELECT}[^;|&\n]*?-Pattern\s+(${Q})`, 'dgi');
/** 比较：左边是变量、括号、下标，或者 where 后面的属性名。 */
const COMPARED = new RegExp(String.raw`(?:\$[\w.:]+|[)\]}"']|(?:\bwhere|\bWhere-Object|\?)\s+[\w.]+)\s+-[ic]?(?:(?:not)?(?:match|like)|split)\s+(${Q})`, 'dgi');
/** 第一个词：后面剩下的词也都认得才算。 */
const FIRST = new RegExp(String.raw`${GREP}(${Q})`, 'dg');
const FIRST_FINDSTR = new RegExp(String.raw`${START}findstr\s+(?:\/[a-z]{1,2}\s+)*(${Q})`, 'dgi');
const FIRST_SELECT = new RegExp(String.raw`${SELECT}(?:-(?:CaseSensitive|SimpleMatch|Quiet|List|AllMatches|NotMatch|Raw)\s+)*(${Q})`, 'dgi');

const REST_GREP = new RegExp(String.raw`^(?:-(?![a-zA-Z0-9]*[efO])[a-zA-Z0-9]+|--(?:glob|iglob|type|type-not|include|exclude|exclude-dir|max-count|context|after-context|before-context)(?:=.*)?|${LONG})$`, 's');
const REST_FINDSTR = /^[-/][bielnrsxvmop]+$/i;
const REST_SELECT = /^-(?:Path|LiteralPath|CaseSensitive|SimpleMatch|Quiet|List|AllMatches|NotMatch|Raw|Include|Exclude|Context|Encoding|NoEmphasis)(?::.*)?$/is;

/**
 * 从第一个词后面到这一段结束，每个词都看得出不是在另外写要找的内容。raw 和 masked 一样长，引号里的字在 masked 里是 _。
 * 选项只认 known 里的；词的开头看不出来的（变量、替换、花括号、反斜杠）一律算说不准。
 */
function restIsPlain(raw: string, masked: string, known: RegExp, powershell: boolean): boolean {
  // 2>&1、&> 里的 & 不分段；行尾续行接着看
  const joined = masked.replace(/[\\`]\r?\n/g, (m) => ' '.repeat(m.length));
  const end = /(?<![<>])&(?!>)|[;|\n)]/.exec(powershell ? joined.replace(/\}/g, ';') : joined)?.index ?? joined.length;
  const select = known === REST_SELECT;
  for (const word of joined.slice(0, end).matchAll(/\S+/g)) {
    const text = raw.slice(word.index, word.index + word[0].length);
    if (!select && text === '--') return true;
    if (/[(`]/.test(word[0]) || (!select && /[$`%]/.test(text.replace(/'[^']*'/g, '')))) return false;
    const start = text.replace(/^["']+/, '');
    if (/^[{}@]/.test(start) || /^\\/.test(start) && (!powershell || /^\\[-"']/.test(start))) return false;
    if ((/^[-–—―]/.test(start) || (known === REST_FINDSTR && start[0] === '/')) && !known.test(text)) return false;
  }
  return true;
}

/**
 * 这个词（引号去掉以后）是不是在写要找的内容：next 是下一个词，here 是连着写在这个词里，file 是从文件里读。
 * 命令里有一个这样的词，别的操作数就都是要读的文件，写在它前面的也是。
 */
export function patternOption(word: string, program: string): 'next' | 'here' | 'file' | null {
  if (/^(?:Select-String|sls)$/i.test(program)) return /^[-–—―]patt\w*$/i.test(word) ? 'next' : /^[-–—―]patt\w*:/i.test(word) ? 'here' : null;
  if (/^findstr$/i.test(program)) return /^(?:-|\/{1,2})[a-z]*c:/i.test(word) ? 'here' : /^(?:-|\/{1,2})[a-z]*g:/i.test(word) ? 'file' : null;
  if (/^--reg\w*$/.test(word)) return 'next';
  if (/^--reg\w*=/.test(word)) return 'here';
  if (/^--file(?:=|$)/.test(word)) return 'file';
  const short = /^-[a-zA-Z0-9]*?([ef])(.*)$/s.exec(word);
  return short ? (short[1] === 'f' ? 'file' : short[2] === '' ? 'next' : 'here') : null;
}

export function plainPatterns(command: string, shell: CommandShell | undefined): string {
  if (!/["']/.test(command)) return command;
  const masked = mask(command, shell === 'powershell' ? POWERSHELL_QUOTES : POSIX_QUOTES);
  // 引号外面转义了引号或分隔符、有弯引号、注释、here-doc、不知道是哪种 Shell 而两种读法不一样：分不清引号里外，不换
  if (hasConfusableChars(command) || /[\\`]["'|;&]|(?:^|\s)#|<<|[@$]["']/.test(masked) || (shell === undefined && masked !== mask(command, POWERSHELL_QUOTES))) return command;
  const found = (re: RegExp) => [...masked.matchAll(re)].map((m) => m.indices![1]!);
  const first = (re: RegExp, known: RegExp) => found(re).filter(([, to]) => restIsPlain(command.slice(to), masked.slice(to), known, shell === 'powershell'));
  const spans = [
    ...found(NAMED),
    ...first(FIRST, REST_GREP),
    ...first(FIRST_FINDSTR, REST_FINDSTR),
    ...(shell === 'posix' ? [] : [...found(NAMED_SELECT), ...first(FIRST_SELECT, REST_SELECT)]),
    ...(shell === 'powershell' ? found(COMPARED) : []),
  ]
    .sort((a, b) => b[0] - a[0]);
  let out = command;
  for (const [from, to] of spans) {
    const text = command.slice(from + 1, to - 1);
    if (/\\|^\//.test(text) && !(command[from] === '"' && /[$`]/.test(text))) out = `${out.slice(0, from)}${command[from]}x${command[from]}${out.slice(to)}`;
  }
  return out;
}
