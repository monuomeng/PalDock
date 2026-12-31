import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { isNetworkPath, type CommandShell } from '@paldock/domain';
import { longPath } from '@paldock/platform';

const TOKEN = /'[^']*'|"[^"]*"|[^\s;|&<>(),='"]+/g;
/** Git Bash 的盘符写法：/c/Users/x。/c 单独一个（cmd /c）不算；那个盘上没有这个目录的也不算（sed 的 /c/p 长得一样）。 */
const MSYS_DRIVE = /^\/([A-Za-z])((?:\/[\p{L}\p{N}_.~@+ -]+)+\/?)$/u;

/**
 * Windows 打开文件时不看每一段名字末尾的点和空格（.env. 就是 .env）。. 和 .. 不动，包括写在括号、等号、-C 这类选项后面的（{./a}、--dir=./a、-C./a）。
 */
export const plainNames = (path: string): string => path.replace(/(?<=[\p{L}\p{N}_)\]}~^+%*?#-])(?<!^-\w)(?:[. ]+(?=$|[\\/])|\.+(?=\s))/gu, '');

/** 命令里的一个词。引号里可能是整条命令（cmd /c "findstr /d:x y"）：斜杠前面的空格是词和词之间的，去掉以后真有这个文件才当成目录名末尾的。 */
function tidy(text: string, found: (path: string) => boolean): string {
  const kept = text.split(/( +(?=[\\/]))/).map((part, i, all) => (i % 2 ? part : i === all.length - 1 ? plainNames(part) : plainNames(`${part}/`).slice(0, -1))).join('');
  const joined = plainNames(text);
  return joined !== kept && found(joined) ? joined : kept;
}

/** pnpm 选包的选项。值末尾的 ... 是「连同它依赖的包」，不是文件名的一部分，去掉就只看那一个包了。 */
const SELECTS = /(?<![\w.-])pnpm(?:\.(?:cmd|exe|ps1))?["']?\s(?:.*\s)?["']?(?:-F|--filter(?:-prod)?)["']?(?:=|\s+)$/i;
/** 后面跑的是别的程序：-F 是那个程序自己的选项。 */
const RUNS_OTHER = /\s(?:exec|dlx|[ef]?grep|rg|cat|head|tail|less|more|sed|awk|base64|type|findstr|node)\s/i;

/**
 * Windows 上同一个文件的几种写法换成一种，后面按名字、按路径的规则都看这一份：短文件名（RUNNER~1、ENV~1）换成真名，
 * 名字后面的 ::$DATA、点和空格去掉，Git Bash 的 /c/x 换成 C:/x。相对路径在 dirs 里逐个找。网络路径不碰（看一眼就连过去了）。
 */
export function windowsWords(command: string, shell: CommandShell | undefined, dirs: readonly string[], long: typeof longPath = longPath, exists: (path: string) => boolean = existsSync): string {
  return command.replace(TOKEN, (word, at: number) => {
    const quote = /^["']/.exec(word)?.[0] ?? '';
    let text = word.slice(quote.length, word.length - quote.length).replace(/::\$DATA$/i, '');
    // 「--filter=pa...」整个写在引号里的，选项也算在前面
    const before = command.slice(0, at).split(/[;|&\n]/).pop()! + (/^--filter(?:-prod)?=/.exec(text)?.[0] ?? '');
    const selects = text.endsWith('...') && SELECTS.test(before) && !RUNS_OTHER.test(before);
    if (!selects && !isNetworkPath(text)) text = tidy(text, (path) => dirs.some((dir) => exists(resolve(dir, path))));
    if (shell !== 'powershell') text = text.replace(MSYS_DRIVE, (same, drive: string, rest: string) => (exists(`${drive}:/${rest.split('/')[1]}`) ? `${drive.toUpperCase()}:${rest}` : same));
    if (/~\d/.test(text) && !isNetworkPath(text)) text = dirs.map((dir) => long(text, dir)).find((t) => t !== text) ?? text;
    return quote === '' && /[^\p{L}\p{N}_.~@%+=:/\\*?$#!{}[\]^-]/u.test(text) && !/[\s"]/.test(word) ? `"${text}"` : `${quote}${text}${quote}`;
  });
}
