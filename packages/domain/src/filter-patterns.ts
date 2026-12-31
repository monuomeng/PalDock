import { segments } from './delegable-shape.js';
import { hasConfusableChars } from './shell-words.js';

/** 命令由哪种 shell 解释。只有执行器说得清时才给。 */
export type CommandShell = 'powershell' | 'posix';

/**
 * PowerShell 过滤块里的匹配模式不是路径（2026-12-31 基线第 8 格：Where-Object { $_.FullName -notmatch '\\(\.git|node_modules)\\' }
 * 里的正则以两个反斜杠开头，被当成网络路径问了 Willem）。
 * 只认结果是真假的运算符，-replace、-split 的结果还能当路径用，不认。整块要完全符合形状才处理：
 * Where-Object（where、?）后面的 { … }，里面只有 $_、$_.属性 和模式串的比较，用 -and / -or / -not / ! 和括号连接。
 * 块里有分号、管道、别的命令或变量的都不处理：bash 里 cat -match '/etc/passwd' 是真的去读那个文件。
 */
const PATTERN = String.raw`(?:'[^'"\r\n]*'|"[^"'$\x60\r\n]*")`;
const NEGATE = String.raw`(?:(?:!|-not\b)\s*)?`;
const TERM = String.raw`${NEGATE}\(?\s*${NEGATE}\$_(?:\.\w+)*\s+-[ic]?(?:not)?(?:match|like)\s+${PATTERN}\s*\)?`;
const FILTER = new RegExp(String.raw`\|\s*(?:Where-Object|where|\?)\s*\{\s*${TERM}(?:\s+-(?:and|or)\s+${TERM})*\s*\}(?=\s*(?:$|[|;]|&&))`, 'iy');
const LITERAL = new RegExp(PATTERN, 'g');
/**
 * 引号从哪开始、到哪结束，bash 和 PowerShell 读法会不一样的写法：反引号、反斜杠接引号、$'…'、$"…"、注释、here-doc、here-string、弯引号。
 * 过滤块前面有这些，就说不准那个 | 是不是真在引号外面。
 */
const QUOTES_UNSURE = /`|\\["']|\$["']|#|<<|@["']/;

/**
 * 只在确知由 PowerShell 解释时处理：同样的字 bash 会当成别的程序的参数，sed s/a/b/ f \| where { $_ -ilike '/etc/hosts' }
 * 真的会改写那个文件（监督线程 2026-12-31 审 39b91bd8）。
 * 过滤块里的模式串换成空串，别的一个字不动。只认引号外面的 |：写在字符串里的
 * echo "a | where { $_ -match '" ; cat /etc/passwd ; echo "' }" 中间那条在 bash 里真的会跑（监督线程 2026-12-31 审 da644a2a）。
 */
export function maskFilterPatterns(command: string, shell: CommandShell | undefined): string {
  if (shell !== 'powershell' || !/\|\s*(?:Where-Object|where|\?)\s*\{/i.test(command) || command.includes('`') || hasConfusableChars(command) || !segments(command)) return command;
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < command.length; ) {
    const ch = command[i]!;
    if (ch === '|' && quote === null && !QUOTES_UNSURE.test(command.slice(0, i))) {
      FILTER.lastIndex = i;
      const block = FILTER.exec(command)?.[0];
      if (block) {
        out += block.replace(LITERAL, "''");
        i += block.length;
        continue;
      }
    }
    if (quote ? ch === quote : ch === '"' || ch === "'") quote = quote ? null : ch;
    out += ch;
    i++;
  }
  return out;
}
