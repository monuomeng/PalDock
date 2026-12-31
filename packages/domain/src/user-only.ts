import type { CommandShell } from './filter-patterns.js';
import { maskFilterPatterns } from './filter-patterns.js';

/** 不管哪一轮、哪种写法都只能由用户批的几类命令（2026-12-31）：连网络路径、读剪贴板、换成管理员身份。只看文字，不碰文件系统。 */
export type UserOnly = { kind: 'network_path' | 'clipboard' | 'elevated'; note: string };

/** \\主机\共享、//主机/共享（\\?\C:\ 这种长路径前缀不算，\\?\UNC\ 算）：连过去会带上用户的登录信息。 */
const NETWORK = /^(?:\\\\|\/\/)(?![?.][\\/](?!UNC[\\/]))[\w.$@?-]+[\\/](?=[\w$?]|$)/i;
export const isNetworkPath = (path: string): boolean => NETWORK.test(path.trim());

/** 一段的开头：行首、分隔符、括号、花括号、赋值后面，或前面是 env、then 这类。 */
const AT = String.raw`(?:^|[;&|({\n]|(?<![\w-])[A-Za-z_]\w*\s*=|(?<![\w.-])(?:then|do|else|xargs|env|command|exec|nohup|time)\s)\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:[^\s;&|(){}=]*[\\/])?`;
const CLIPBOARD = new RegExp(String.raw`${AT}(?:(?:Get-Clipboard|gcb|pbpaste|wl-paste)(?:\.exe)?(?![\w.:/\\-])|xclip\s(?:[^;|&]*\s)?-o(?:ut)?(?=\s|[;|&)]|$)|xsel(?=\s|$)(?![^;|&]*\s(?:-[a-z]*[ic]|--(?:input|clear))))|\bClipboard\]::Get`, 'i');
const ELEVATED = new RegExp(String.raw`${AT}(?:sudo|doas|runas)(?:\.exe)?(?=\s|$)|(?<![\w-])-Verb(?:\s+|:)["']?RunAs\b`, 'i');

/** 引号里的文字不是命令；双引号里带替换的留着。 */
const code = (command: string) => command.replace(/'[^']*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, (q) => (/\$\(|`/.test(q) ? q.replace(/"/g, ' ') : '""'));

export function userOnly(command: string, shell?: CommandShell, windows = false): UserOnly | null {
  // bash 里 \\ 是转义出来的一个反斜杠，//a/b 只有在 Windows 上才是网络路径
  if (shell !== 'posix' || windows) {
    const words = maskFilterPatterns(command, shell).match(/"[^"]*"|'[^']*'|[^\s;|&<>(),='"]+/g) ?? [];
    const found = words.map((w) => w.replace(/^["']|["']$/g, '').replace(/^FileSystem::/i, '')).find((w) => isNetworkPath(w) && !/\s/.test(w.split(/[\\/]/)[2] ?? '') && (shell !== 'posix' || w.startsWith('//')));
    if (found) return networkNote(found);
  }
  const bare = code(command);
  if (CLIPBOARD.test(bare)) return { kind: 'clipboard', note: '要读你的剪贴板，里面可能是刚复制的口令。' };
  if (ELEVATED.test(bare) || /(?<![\w-])-Verb(?:\s+|:)["']?RunAs\b/i.test(command)) return { kind: 'elevated', note: '要换成管理员身份运行。' };
  return null;
}

export const networkNote = (path: string): UserOnly => ({ kind: 'network_path', note: `要连网络路径 ${path}，会带上你的登录信息。` });

/**
 * PowerShell 里 \\ 是分隔符，在哪个系统上都是（2026-12-31 审查第 31 条）；宿主不在 Windows 上时换成 / 再按路径看。
 * 只换看着像路径的词：正则（'\\d+'、过滤条件）不动，\\\\主机 另按网络路径判。
 */
export function powershellPaths(command: string): string {
  return command.replace(/"[^"]*"|'[^']*'|[^\s;|&<>(),='"]+/g, (word) => {
    const text = word.replace(/^["']|["']$/g, '');
    return /^(?:[\w.~$@{}:*-]+[\\/])+[\w.~$@{}:*? -]*$/.test(text) || /^\\[A-Za-z][\w.-]+/.test(word) ? word.replace(/\\/g, '/') : word;
  });
}

/** [Environment]::GetEnvironmentVariable('X') 和 $env:X 是一回事：换成后一种写法再判。 */
export const environmentCalls = (command: string): string =>
  command.replace(/\[(?:System\.)?Environment\]::GetEnvironmentVariable\(\s*(["'])(\w+)\1\s*(?:,\s*(?:(["'])\w+\3|\[[\w.]+\]::\w+)\s*)?\)/gi, '$env:$2');

/** 单引号外面的反引号是 PowerShell 的转义符：.en`v 就是 .env。没有时返回 null。 */
export function withoutBackticks(command: string): string | null {
  const out = command.replace(/'[^']*'|`(?!\r?\n)/g, (m) => (m === '`' ? '' : m));
  return out === command ? null : out;
}
