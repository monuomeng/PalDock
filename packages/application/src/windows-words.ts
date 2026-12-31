import { existsSync } from 'node:fs';
import { isNetworkPath, type CommandShell } from '@paldock/domain';
import { longPath } from '@paldock/platform';

const TOKEN = /'[^']*'|"[^"]*"|[^\s;|&<>(),='"]+/g;
/** Git Bash 的盘符写法：/c/Users/x。/c 单独一个（cmd /c）不算；那个盘上没有这个目录的也不算（sed 的 /c/p 长得一样）。 */
const MSYS_DRIVE = /^\/([A-Za-z])((?:\/[\p{L}\p{N}_.~@+ -]+)+\/?)$/u;

/** Windows 打开文件时不看每一段名字末尾的点和空格（.env. 就是 .env）；. 和 .. 不动。 */
export const plainNames = (path: string): string => path.replace(/(?<=[^./\\\s:])(?:[. ]+(?=$|[\\/])|\.+(?=\s))/g, '');

/**
 * Windows 上同一个文件的几种写法换成一种，后面按名字、按路径的规则都看这一份：短文件名（RUNNER~1、ENV~1）换成真名，
 * 名字后面的 ::$DATA、点和空格去掉，Git Bash 的 /c/x 换成 C:/x。相对路径在 dirs 里逐个找。网络路径不碰（看一眼就连过去了）。
 */
export function windowsWords(command: string, shell: CommandShell | undefined, dirs: readonly string[], long: typeof longPath = longPath, exists: (path: string) => boolean = existsSync): string {
  return command.replace(TOKEN, (word) => {
    const quote = /^["']/.exec(word)?.[0] ?? '';
    let text = word.slice(quote.length, word.length - quote.length).replace(/::\$DATA$/i, '');
    if (!isNetworkPath(text)) text = plainNames(text);
    if (shell !== 'powershell') text = text.replace(MSYS_DRIVE, (same, drive: string, rest: string) => (exists(`${drive}:/${rest.split('/')[1]}`) ? `${drive.toUpperCase()}:${rest}` : same));
    if (/~\d/.test(text) && !isNetworkPath(text)) text = dirs.map((dir) => long(text, dir)).find((t) => t !== text) ?? text;
    return quote === '' && /[^\p{L}\p{N}_.~@%+=:/\\*?$#!{}[\]^-]/u.test(text) && !/[\s"]/.test(word) ? `"${text}"` : `${quote}${text}${quote}`;
  });
}
