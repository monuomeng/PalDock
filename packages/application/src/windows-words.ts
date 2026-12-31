import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { cdTarget, isNetworkPath, ownWords, segments, wrappedScripts, type CommandShell } from '@paldock/domain';
import { longPath } from '@paldock/platform';

const TOKEN = /'[^']*'|"[^"]*"|[^\s;|&<>(),='"]+/g;
/** bash 的双引号里可以转义引号：bash -c "cat \\"a b\\"" 是一个词。 */
const BASH_TOKEN = /'[^']*'|"(?:[^"\\]|\\.)*"|[^\s;|&<>(),='"]+/gs;
/** Git Bash 的盘符写法：/c/Users/x。/c 单独一个（cmd /c）不算；那个盘上没有这个目录的也不算（sed 的 /c/p 长得一样）。 */
const MSYS_DRIVE = /^\/([A-Za-z])((?:\/[\p{L}\p{N}_.~@+ -]+)+\/?)$/u;

/**
 * Windows 打开文件时不看每一段名字末尾的点和空格（.env. 就是 .env）。. 和 .. 不动，包括写在括号、等号、-C 这类选项后面的（{./a}、--dir=./a、-C./a）。
 */
export const plainNames = (path: string): string => path.replace(/(?<=[\p{L}\p{N}_)\]}~^+%*?#-])(?<!^-\w)(?:[. ]+(?=$|[\\/])|\.+(?=\s))/gu, '');

/** 开头像程序名、不像路径的：引号里多半是一整条命令（execSync('rm -rf ..')），后面单独的 . 和 .. 是目录，不是名字末尾的点。 */
const COMMAND = /^(?![.~$/\\]|[A-Za-z]:)\S+ |^\S+ +-/;

/** 命令里的一个词。引号里可能是整条命令（cmd /c "findstr /d:x y"）：斜杠前面的空格是词和词之间的，去掉以后真有这个文件才当成目录名末尾的。 */
function tidy(text: string, found: (path: string) => boolean): string {
  const kept = text.split(COMMAND.test(text) ? /( +(?=[\\/]|\.{1,2} *(?:$|[\\/])))/ : /( +(?=[\\/]))/).map((part, i, all) => (i % 2 ? part : i === all.length - 1 ? plainNames(part) : plainNames(`${part}/`).slice(0, -1))).join('');
  const joined = plainNames(text);
  return joined !== kept && found(joined) ? joined : kept;
}

/**
 * before 正好停在 pnpm 选包的选项后面：值末尾的 ... 是「连同它依赖的包」，不是文件名的一部分，去掉就只看那一个包了。
 * 前面已经有子命令、脚本名或别的程序名的不算：那个选项归它们。
 */
function selectsPackages(before: string): boolean {
  const words = /(?<![\w.-])pnpm(?:\.(?:cmd|exe|ps1))?["']?\s+(.*(?:=|\s))$/i.exec(before)?.[1]!.replace(/["']/g, '').trim().split(/\s+/);
  return !!words && /^(?:-F|--filter(?:-prod)?)=?$/.test(words.at(-1)!) && ownWords(words.slice(0, -1)) === words.length - 1;
}

/** 命令里的相对路径可能从哪几个目录算：给的这几个，和写明 cd 去的。 */
export function dirsFrom(command: string, from: readonly string[]): string[] {
  const dirs = [...from];
  for (const { text } of segments(command) ?? []) {
    const to = cdTarget(text);
    if (to !== null) dirs.push(...dirs.map((d) => resolve(d, to)));
    if (dirs.length > 16) break;
  }
  return [...new Set(dirs)];
}

/** 引号和转义不算，只比字：引号里的这一段是不是外壳带着的那段脚本。 */
const letters = (text: string) => text.replace(/["'\\]/g, '');

/**
 * Windows 上同一个文件的几种写法换成一种，后面按名字、按路径的规则都看这一份：短文件名（RUNNER~1、ENV~1）换成真名，
 * 名字后面的 ::$DATA、点和空格去掉，Git Bash 的 /c/x 换成 C:/x。相对路径在 dirs 里逐个找。网络路径不碰（看一眼就连过去了）。
 * 引号里是一整条命令的（bash -c "…"、cmd /c "…"），里面的词照样逐个换。
 */
export function windowsWords(command: string, shell: CommandShell | undefined, dirs: readonly string[], long: typeof longPath = longPath, exists: (path: string) => boolean = existsSync): string {
  const inner = new Map(wrappedScripts(command).map((w) => [letters(w.script), w.shell ?? 'powershell']));
  return command.replace(shell === 'posix' ? BASH_TOKEN : TOKEN, (word, at: number) => {
    const quote = /^["']/.exec(word)?.[0] ?? '';
    const within = quote && inner.get(letters(word));
    if (within) {
      const script = word.slice(1, -1);
      const escaped = quote === '"' && shell === 'posix';
      const plain = escaped ? script.replace(/\\"/g, '"') : script;
      const changed = windowsWords(plain, within, dirsFrom(plain, dirs), long, exists);
      // 名字带空格的，换的时候会加上引号：不能和外面这一层的混在一起
      return `${quote}${escaped ? changed.replace(/"/g, '\\"') : quote === '"' ? changed.replace(/"/g, "'") : changed}${quote}`;
    }
    let text = word.slice(quote.length, word.length - quote.length).replace(/::\$DATA$/i, '');
    // 「--filter=pa...」整个写在引号里的，选项也算在前面
    const before = command.slice(0, at).split(/[;|&\n]/).pop()! + (/^--filter(?:-prod)?=/.exec(text)?.[0] ?? '');
    const selects = text.endsWith('...') && selectsPackages(before);
    if (!selects && !isNetworkPath(text)) text = tidy(text, (path) => dirs.some((dir) => exists(resolve(dir, path))));
    if (shell !== 'powershell') text = text.replace(MSYS_DRIVE, (same, drive: string, rest: string) => (exists(`${drive}:/${rest.split('/')[1]}`) ? `${drive.toUpperCase()}:${rest}` : same));
    if (/~\d/.test(text) && !isNetworkPath(text)) text = dirs.map((dir) => long(text, dir)).find((t) => t !== text) ?? text;
    return quote === '' && text !== word && /[^\p{L}\p{N}_.~@%+=:/\\*?$#!{}[\]^-]/u.test(text) && !/[\s"]/.test(word) ? `"${text}"` : `${quote}${text}${quote}`;
  });
}
