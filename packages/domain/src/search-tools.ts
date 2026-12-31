/**
 * 在项目里找东西、看概况的命令（2026-12-31：审阅、调研最常用的 grep -rn、rg、find 以前一条都不算只读，全来问用户）。
 * 按名字和选项白名单认，不认得的选项一律返回 null：会跑别的程序（rg --pre、find -exec、git grep -O）、跟着链接走出去（grep -R、rg -L、find -L）、写文件（find -fprint、tree -o）、
 * 从文件读模式（-f）的都在外面。认得时返回要看的位置，空数组是当前目录或管道；在不在项目里、敏不敏感由调用方按真实路径核对。
 */
interface Tool {
  /** 不带值的选项。 */
  flags: RegExp;
  /** 带值的选项：值连着写（-A3、--include=x）或是下一个词。 */
  valued: RegExp;
  /** 第一个操作数是要找的内容（用 -e 给了内容、--files 只列名字时没有）。 */
  pattern?: true;
}

const GREP: Tool = {
  flags:
    /^(?:-[rnilLwxcovEFPGHhsqaIzT]+|--(?:recursive|line-number|ignore-case|files-with(?:out)?-match(?:es)?|word-regexp|line-regexp|count|only-matching|invert-match|extended-regexp|fixed-strings|perl-regexp|with-filename|no-filename|no-messages|text|color(?:=\w+)?))$/,
  valued: /^(?:-[rnilwcovEFPHhsI]*[ABCme]|--(?:include|exclude|exclude-dir|regexp|max-count|context|after-context|before-context))$/,
  pattern: true,
};
const RG: Tool = {
  flags:
    /^(?:-[nNilwxcovFPSsHIuUp.]+|--(?:files|hidden|no-heading|heading|line-number|no-line-number|ignore-case|smart-case|case-sensitive|files-with-matches|files-without-match|word-regexp|count|count-matches|only-matching|invert-match|fixed-strings|pcre2|multiline|no-ignore|no-filename|with-filename|stats|trim|color=\w+|column|vimgrep|json))$/,
  valued: /^(?:-[nilwcovFPSs]*[ABCmegtTM]|--(?:glob|iglob|type|type-not|regexp|max-count|context|after-context|before-context|max-depth|max-columns|sort))$/,
  pattern: true,
};
const GIT_GREP: Tool = {
  flags: /^(?:-[nilLwcovEFPHhqaIpW]+|--(?:cached|untracked|heading|break|line-number|ignore-case|files-with-matches|name-only|count|word-regexp|show-function))$/,
  valued: /^(?:-[nilwcovEFPHhI]*[ABCme]|--(?:max-depth|context|after-context|before-context))$/,
  pattern: true,
};
const TOOLS = new Map<string, Tool>([
  ['grep', GREP],
  ['egrep', GREP],
  ['fgrep', GREP],
  ['rg', RG],
  ['git grep', GIT_GREP],
  ['find', { flags: /^(?:-(?:not|o|or|a|and|print|print0|prune|empty)|!)$/, valued: /^-(?:name|iname|path|ipath|type|maxdepth|mindepth|size|mtime|mmin|newer)$/ }],
  ['tree', { flags: /^-[adfhsDFi]+$/, valued: /^-[LIP]$/ }],
  ['du', { flags: /^-[shacmk]+$/, valued: /^(?:-d|--max-depth)$/ }],
  ['diff', { flags: /^(?:-[uqwbBiNyp]+|--brief|--side-by-side|--ignore-all-space)$/, valued: /^-U$/ }],
  // 不许 -m（拿任意文件当规则读，报错带出内容）、-f（每一行当文件名）
  ['file', { flags: /^-[bi]+$/, valued: /(?!)/ }],
]);
const VERSION = /^(?:node|npm|pnpm|yarn|git|tsc|python3?|go|cargo|rustc|java|dotnet)\s+(?:-v|-V|--version)$/;

/** 只说一句现状的命令，不碰文件。 */
const PLAIN = /^(?:date|whoami|hostname|true|uname(?:\s+-[a-z]+)?|(?:which|command -v|type)\s+[\w.-]+|git(?:\s+--no-pager)?\s+remote|sleep\s+\d+)$/;

/** 引号外允许的字符；双引号里不许替换（反引号、$ 只许在正则的结尾）。 */
const BARE = /[\w.,:=/@+^{}*?!%-]/;

/** 切成词；有不认得的字符、替换、引号没配对的返回 null。glob 是引号外面有没有通配符（shell 会展开成文件名，可能变成选项）。 */
function wordsOf(text: string): { value: string; glob: boolean }[] | null {
  const words: { value: string; glob: boolean }[] = [];
  let word: { value: string; glob: boolean } | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === ' ' || c === '\t') {
      if (word) words.push(word);
      word = null;
      continue;
    }
    word ??= { value: '', glob: false };
    if (c === "'" || c === '"') {
      const end = closing(text, i);
      if (end < 0) return null;
      const body = text.slice(i + 1, end);
      if (c === '"' && /`|\$(?![|)]|$)/.test(body)) return null;
      word.value += body;
      i = end;
    } else if (BARE.test(c)) {
      word.value += c;
      if (/[*?{]/.test(c)) word.glob = true;
    } else return null;
  }
  if (word) words.push(word);
  return words;
}

/** 这个引号在哪里收尾；双引号里的反斜杠跳过下一个字符。 */
function closing(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[start] === '"' && text[i] === '\\') i++;
    else if (text[i] === text[start]) return i;
  }
  return -1;
}

export function searchStepOf(text: string): string[] | null {
  if (VERSION.test(text) || PLAIN.test(text)) return [];
  const words = wordsOf(text);
  if (!words || words.length === 0) return null;
  const git = words[0]!.value === 'git' && words[1]?.value === 'grep';
  const tool = TOOLS.get(git ? 'git grep' : words[0]!.value);
  if (!tool) return null;
  const paths: string[] = [];
  // 要找的内容可以写在后面（grep a.txt -e x）：看完全部的词才知道第一个操作数是不是它
  let needsPattern = tool.pattern === true;
  let options = true;
  for (let i = git ? 2 : 1; i < words.length; i++) {
    const { value, glob } = words[i]!;
    if (options && value === '--') options = false;
    else if (options && tool.flags.test(value)) {
      if (value === '--files') needsPattern = false;
    } else if (options && value.startsWith('-')) {
      const long = value.startsWith('--') && value.includes('=');
      const key = long ? value.slice(0, value.indexOf('=')) : value.replace(/^(-[a-zA-Z]*[A-Za-z])\d+$/, '$1');
      if (!tool.valued.test(key)) return null;
      if (/^(?:-\w*e|--regexp)$/.test(key)) needsPattern = false;
      // 值连着写的（-A3、--include=*.ts）；分开写的下一个词是值，不能带会展开的通配符
      if (key !== value) continue;
      const next = words[++i];
      if (!next || next.glob) return null;
    } else if (glob) return null;
    else if (paths.length > 0 && (value === '' || value.startsWith('-'))) return null;
    else paths.push(value);
  }
  if (!needsPattern) return paths.some((p) => p === '' || p.startsWith('-')) ? null : paths;
  return paths.length === 0 ? null : paths.slice(1);
}
