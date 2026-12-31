import { inlineCode, isInterpreter } from './inline-code.js';

/** 写在命令里、喂给解释器的一段正文：heredoc（python3 - <<EOF）、<<<、echo '…' | node、PowerShell 的 @'…'@。 */
export interface FedText {
  /** code：解释器的代码，和 -e、-c 带的一样看；shell：外壳的脚本；expands：定界词没加引号，里面的替换会先跑。 */
  kind: 'code' | 'shell' | 'expands';
  text: string;
  /** 代码里有能起别的程序的写法。一处都没有的（改文件、算数），字符串里写什么都不会运行。 */
  runs?: boolean;
}
type Programs = (text: string) => readonly { program: string; args: readonly string[] }[];

const HEREDOC = /(?<!<)<<(?!<)(-?)[ \t]*(?:\\([\w.-]+)|(["'])([\w.-]+)\3|([\w.-]+))/g;
const HERE_STRING = /<<<[ \t]*(\$?'[^']*'|\$?"(?:[^"\\]|\\.)*"|[^\s;|&)]+)/g;
const PS_HERE_STRING = /@(['"])[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\1@/g;
/** 占着正文原来的位置：-e 后面就是它的，也算喂进去的。 */
const PLACE = 'FED_TEXT';
/** 有值的选项：后面那个词不是脚本文件。 */
const TAKES_VALUE = /^(?:-[rIWXC]|--(?:require|import|loader|experimental-loader|env-file|conditions|input-type|eval-file|config|tsconfig))$/;
/** 带着这些就不从标准输入读代码：跑模块、只看版本、跑测试。 */
const NOT_STDIN = /^(?:-[A-Za-z]*m|--?version|-[vVh]|--help|--test)$/;
const SHELLS = /^(?:(?:ba|z|da|k)?sh|powershell|pwsh|cmd|iex|invoke-expression)$/;
const SAYS = /^\s*(?:echo|printf|Write-(?:Output|Host))(?=\s)/i;
/** 能起别的程序、能现造代码的写法（名单宽，不分大小写）。一处都没有的（改文件、算数），字符串里写什么都不会运行。 */
const RUNS = /exec|spawn|system|popen|subprocess|child_process|fork|\bpty|open3|proc_open|passthru|startfile|Deno\s*\.\s*(?:Command|run)|\bBun\b|\bzx\b|\$`|shelljs|\beval|import\s*\(|__import__|importlib|getattr|%x|\bqx\b/i;
/** new Function('…')：分大小写，不然每个 function (…) 都算。 */
const MAKES_CODE = /\bFunction\s*\(/;
/** ruby、perl、php 的反引号直接就是一条命令；别的语言里是文字（JS 的模板、文档里的代码）。 */
const BACKTICK = /`/;

/** 解释器从标准输入读代码：没有 -e、-c，也没有脚本文件。 */
function readsStdin(program: string, args: readonly string[]): boolean {
  if (!isInterpreter(program) || inlineCode(program, args) !== null) return false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '-' || arg === '/dev/stdin') return true;
    if (NOT_STDIN.test(arg)) return false;
    if (TAKES_VALUE.test(arg)) i++;
    else if (!arg.startsWith('-') && !(i === 0 && arg === 'run')) return false;
  }
  return program !== 'deno';
}

/** 命令里喂给解释器的每一段正文。喂给别的程序的（cat > notes.md <<EOF、git commit -F -）不算，只留里面会先跑的替换。 */
export function fedText(command: string, programs: Programs): FedText[] {
  const out: FedText[] = [];
  /** head 是同一行里剩下的命令：里面有读标准输入的解释器，或者 -e 后面就是这段正文。 */
  const feed = (head: string, text: string, shells = false) => {
    const line = head.replace(/\d?>>?\s*(?!&)[^\s|;&]+/g, ' ');
    const calls = programs(line);
    const deno = /(?:^|[\s\\/])deno\s+run\s(?:[^|]*\s)?-(?=\s|$)/.test(line);
    const readers = calls.filter(({ program, args }) => readsStdin(program, args) || inlineCode(program, args)?.includes(PLACE));
    if (deno || readers.length > 0) out.push({ kind: 'code', text: text.replace(/^[ \t]*(?:#|\/\/).*$/gm, ''), runs: RUNS.test(text) || MAKES_CODE.test(text) || (BACKTICK.test(text) && readers.some(({ program }) => /^(?:ruby|perl|php)/.test(program))) });
    if (shells && calls.some(({ program }) => SHELLS.test(program))) out.push({ kind: 'shell', text });
  };
  /** 先存进变量再喂的（$c = @'…'@; $c | node）：后面用到这个变量的地方当成就是这段正文。 */
  const stored = (before: string, rest: string, text: string) => {
    const name = /(?:^|[\s;&|({])\$?([A-Za-z_]\w*)\s*=\s*["']?(?:\$\(\s*cat\s*-?\s*)?$/.exec(before)?.[1];
    if (name === undefined) return;
    const used = rest.replace(new RegExp(String.raw`\$(?:${name}\b|\{${name}\})`, 'g'), PLACE);
    for (const line of used.split(/[\n;]|&&/)) if (line.includes(PLACE)) feed(line, text, true);
  };
  const lineAt = (from: number, to: number) => {
    const end = command.indexOf('\n', to);
    return { before: command.slice(command.lastIndexOf('\n', from - 1) + 1, from), after: command.slice(to, end < 0 ? undefined : end), end };
  };

  let last = { line: -1, end: -1 };
  let open = false;
  for (const m of command.matchAll(HEREDOC)) {
    const { before, after, end } = lineAt(m.index, m.index + m[0].length);
    if (end < 0) continue;
    // 同一行有几段的，正文一段接一段
    const at = last.line === end ? last.end : end;
    const rest = command.slice(at);
    const word = (m[2] ?? m[4] ?? m[5])!.replace(/[.-]/g, '\\$&');
    const close = new RegExp(String.raw`\n${m[1] ? '\\t*' : ''}${word}\r?(?=\n|$)`).exec(rest) ?? new RegExp(String.raw`\n[ \t]*${word}(?![\w-])`).exec(rest);
    // 没有结尾的：1 << 2 是算数；真的 heredoc 一直到最后，里面的替换看一遍就够
    if (!close && /^\d+$/.test(word)) continue;
    const text = rest.slice(1, close ? Math.max(close.index, 1) : undefined);
    last = { line: end, end: close ? at + close.index + close[0].length : command.length };
    // 行尾是管道的，正文后面那一行接着读
    const next = /\|\s*$/.test(after) ? (/^[^\n]*\n([^\n]*)/.exec(command.slice(last.end))?.[1] ?? '') : '';
    feed(`${before} ${PLACE} ${after.replace(HEREDOC, ' ')} ${next}`.replace(` ${PLACE} `, /\$\(\s*cat\s*-?\s*$/.test(before) ? ` ${PLACE} ` : ' '), text);
    stored(before, command.slice(last.end), text);
    if (m[5] && (close || !open)) out.push({ kind: 'expands', text });
    open ||= !close;
  }
  for (const m of command.matchAll(HERE_STRING)) {
    const { before, after } = lineAt(m.index, m.index + m[0].length);
    feed(`${before} ${after}`, unquoted(m[1]!));
  }
  for (const m of command.matchAll(PS_HERE_STRING)) {
    const { before, after } = lineAt(m.index, m.index + m[0].length);
    feed(`${before} ${PLACE} ${after}`, m[2]!, true);
    stored(before, command.slice(m.index + m[0].length), m[2]!);
  }
  piped(command, feed);
  return out;
}

/** echo '…' | node、printf '…' | python3、PowerShell 里直接写 '…' | node。 */
function piped(command: string, feed: (head: string, text: string) => void): void {
  const mask = command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (q) => '_'.repeat(q.length));
  for (const m of mask.matchAll(/(?<!\|)\|(?!\|)/g)) {
    const from = Math.max(...[';', '&', '\n', '(', '{', '|'].map((c) => mask.lastIndexOf(c, m.index - 1))) + 1;
    const source = command.slice(from, m.index);
    const said = SAYS.test(source);
    if (!said && !/^\s*["']/.test(source)) continue;
    const strings = [...source.matchAll(/'[^']*'|"(?:[^"\\]|\\.)*"/g)].map((q) => unquoted(q[0]));
    const text = strings.length > 0 ? strings.join('\n') : source.replace(SAYS, '');
    const to = /[;\n]|&&|\|\|/.exec(mask.slice(m.index + 1))?.index;
    feed(command.slice(m.index + 1, to === undefined ? undefined : m.index + 1 + to), text);
  }
}

/** 去掉外面的引号；双引号里的转义、写成 \n 的换行还原。 */
function unquoted(word: string): string {
  const [, quote, inner] = /^\$?(["'])([\s\S]*)\1$/.exec(word) ?? [];
  return (inner === undefined ? word : quote === '"' ? inner.replace(/\\(["\\$`])/g, '$1') : inner).replace(/\\n/g, '\n');
}
