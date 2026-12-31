/**
 * PowerShell 过滤块里的匹配模式不是路径（2026-12-31 基线第 8 格：Where-Object { $_.FullName -notmatch '\\(\.git|node_modules)\\' }
 * 里的正则以两个反斜杠开头，被当成网络路径问了 Willem）。
 * 只认结果是真假的运算符，-replace、-split 的结果还能当路径用，不认。整块要完全符合形状才处理：
 * Where-Object（where、?）后面的 { … }，里面只有 $_、$_.属性 和模式串的比较，用 -and / -or / -not / ! 和括号连接。
 * 块里有分号、管道、别的命令或变量的都不处理：bash 里 cat -match '/etc/passwd' 是真的去读那个文件。
 */
const PATTERN = String.raw`(?:'[^'\r\n]*'|"[^"$\x60\r\n]*")`;
const NEGATE = String.raw`(?:(?:!|-not\b)\s*)?`;
const TERM = String.raw`${NEGATE}\(?\s*${NEGATE}\$_(?:\.\w+)*\s+-[ic]?(?:not)?(?:match|like)\s+${PATTERN}\s*\)?`;
const FILTER = new RegExp(String.raw`(?<=\|\s*)(?:Where-Object|where|\?)\s*\{\s*${TERM}(?:\s+-(?:and|or)\s+${TERM})*\s*\}`, 'gi');
const LITERAL = new RegExp(PATTERN, 'g');

/** 只有「不匹配」、没有再取反的过滤块：写在里面的名字是要排除的。 */
const EXCLUDES_ONLY = (block: string) => {
  const rest = block.replace(LITERAL, "''");
  return !/!|-not\b|-[ic]?(?:match|like)\b/i.test(rest);
};

/** 过滤块里的模式串换成空串，别的一个字不动；没有这种过滤块时原样返回。excluding 为真时只处理全是「不匹配」的块。 */
export const maskFilterPatterns = (command: string, excluding = false): string =>
  command.replace(FILTER, (block) => (excluding && !EXCLUDES_ONLY(block) ? block : block.replace(LITERAL, "''")));
