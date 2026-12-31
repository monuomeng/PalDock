import { isAbsolute, resolve } from 'node:path';
import { CD_WORD, cdTarget, fedCommands, fedText, inlineCode, programsOf, segments, wrappedScripts } from '@paldock/domain';
import { isInsideReal } from '@paldock/platform';
import { statOf } from './script-check.js';

/**
 * 命令要删的是不是整个项目：根目录本身（. ./ "$PWD" ../项目名）、它的上级，或根目录下的全部（* ./* *.*）。
 * 只看命令里写出来的目标；from 是起跑的目录，说不准的几个都给。项目里别的目录（src、dist）不算。
 */
export const deletesRoot = (command: string, own: string, from: readonly string[]): boolean => deletes(command, from, (word, dir) => coversRoot(word, dir, own));

/** 命令里直接点名要删真实的凭据文件（读它要用户批的那一类；样例文件不算）。通配、整个目录、名字写在变量里的看不出来（已知限制）。 */
export const deletesCredentials = (command: string, from: readonly string[], sensitive: (path: string) => boolean): boolean =>
  deletes(command, from, realCredential(sensitive));

/**
 * 命令会不会改写已有的真实凭据文件：输出重定向写到它（> .env、>> .env），cp、mv 盖掉它。和删是同一条规矩：原来的内容一般不在 git 里，找不回来。
 * tee、sed -i、truncate、dd 这些点了名的，读凭据的规则已经会问；还没有这个文件的（第一次从样例复制出 .env）不算。
 */
export const overwritesCredentials = (command: string, from: readonly string[], sensitive: (path: string) => boolean): boolean =>
  deletes(command.replace(HEREDOC_BODY, (all, head: string) => (SHELL_READS.test(head) ? all : head)).replace(REDIRECTS_ALL, '>'), from, realCredential(sensitive), true) || fedCommands(command).some((fed) => overwritesCredentials(fed, from, sensitive));

const realCredential = (sensitive: (path: string) => boolean) => (written: string, dir: string): boolean => {
  // 目录写在变量里、名字写明了的（"$ROOT/.env"）：变量可能就是这个目录，按这里的那一份看
  const word = written.replace(/^.*[$`%][^\\/]*[\\/](?=[^\\/]+$)/, '');
  return !/[*?$`%]/.test(word) && existingCredential(resolve(dir, word), sensitive);
};

/** 这个位置现在有一个真实的凭据文件。改文件工具写明的路径直接用它判。 */
export const existingCredential = (path: string, sensitive: (path: string) => boolean): boolean => sensitive(path) && statOf(path)?.isFile() === true;

/** 命令里写出来的删除目标（writes 时是改写的目标），从 from 起的哪个目录算上符合 hits 就算。 */
function deletes(command: string, from: readonly string[], hits: (word: string, dir: string) => boolean, writes = false): boolean {
  let dirs = [...from];
  const covers = (word: string): boolean => dirs.some((dir) => hits(word, dir));
  const walk = (part: string): boolean => {
    const parts = segments(part) ?? part.split(/[\r\n;|&]+/).map((text) => ({ text: text.trim(), piped: false }));
    let source: string | null = null;
    for (const { text: written, piped } of parts) {
      let text = written;
      for (const { script, started } of wrappedScripts(written)) {
        const before = dirs;
        const hit = walk(script);
        dirs = before;
        if (hit) return true;
        if (!started && segments(script) !== null) text = text.replace(script, '');
      }
      const cd = cdTarget(text);
      if (cd !== null) {
        dirs = dirs.map((dir) => resolve(dir, cd));
        continue;
      }
      if (inSegment(text, piped ? source : null)) return true;
      // 列出来的整批往后传；中间筛过一道的不算全部
      source = !piped ? text : /^(?:xargs|sort|uniq|tac|%|ForEach-Object|foreach)(?![\w-])/i.test(text) ? source : null;
    }
    return false;
  };
  const inSegment = (text: string, source: string | null): boolean => {
    for (const { program, args } of programsOf(text)) {
      if (CD_WORD.test(program)) {
        // 写在括号、循环里的 cd 说不准管到哪：去的目录也看
        const to = args.find((a) => !/^(?:-|\/d$)/i.test(a));
        if (to !== undefined && !/[$`%*?]/.test(to) && dirs.length <= 16) dirs = [...new Set([...dirs, ...dirs.map((dir) => resolve(dir, to))])];
        continue;
      }
      if (writes) {
        if (COPIERS.test(program) && copiedTo(args).some(covers)) return true;
        continue;
      }
      if (program === 'find' && FIND_DELETES.test(args.join(' ')) && listed(program, args).some(covers)) return true;
      const code = inlineCode(program, args);
      if (code !== null && codeDeletes(code, covers)) return true;
      if (!DELETERS.test(program)) continue;
      const targets = operands(args);
      if (targets.some(covers)) return true;
      if (source !== null && targets.every((t) => /^(?:\{\}|\$_.*|\$PSItem.*)$/i.test(t)) && programsOf(source).some((s) => listed(s.program, s.args).some(covers))) return true;
    }
    if (writes) return redirectedTo(text).some(covers);
    return [...text.matchAll(DOTNET_DELETES)].some((m) => covers(m[2]!));
  };
  const text = command.replace(HERE, '.');
  if (walk(text)) return true;
  if (writes) return false;
  // 喂给解释器的正文：代码里的删除，和它去跑的命令
  return fedText(text, programsOf).some((fed) => fed.kind === 'code' && codeDeletes(fed.text, covers)) || fedCommands(text).some(walk);
}

const DELETERS = /^(?:rm|rmdir|rd|del|erase|remove-item|ri|rimraf|del-cli|trash|unlink|shred)$/;
const COPIERS = /^(?:cp|copy|copy-item|cpi|mv|move|move-item|mi)$/;
/** cp、mv 写到哪：点明的 -Destination、-t，否则是最后一个操作数；那是个目录时，写的是里面同名的文件。 */
function copiedTo(args: readonly string[]): string[] {
  const redirected = args.findIndex((a) => /^(?:\d|&)?[<>]/.test(a));
  const valueOf = (option: RegExp) => args.flatMap((a, i) => (a.replace(option, '') === '' ? [args[i + 1] ?? ''] : option.test(a) && /[:=]/.test(a) ? [a.replace(option, '').slice(1)] : []));
  const named = valueOf(/^-Dest\w*/i);
  const words = operands(args.slice(0, redirected < 0 ? undefined : redirected));
  const names = words.map((w) => w.split(/[\\/]/).at(-1)!);
  return (named.length > 0 ? named : [...valueOf(/^(?:-t$|--target-directory)/), ...words.slice(1).slice(-1)]).flatMap((to) => [to, ...names.map((name) => `${to.replace(/[\\/]+$/, '')}/${name}`)]);
}
/**
 * 输出重定向写到的文件。引号有几种读法，都算：bash（反斜杠转义，反引号是替换）、PowerShell（反引号转义）、
 * 只按引号两两配对（引号本身不成对时靠它）。前两种会走进双引号里的 $(…)，出来以后还在原来的引号里。
 */
const redirectedTo = (text: string): string[] => [...redirects(text, '\\'), ...redirects(text, '`'), ...[...text.matchAll(REDIRECTED)].flatMap((m) => m[1] ?? [])].map((word) => word.replace(/["']/g, ''));
function redirects(text: string, escape: '\\' | '`'): string[] {
  const out: string[] = [];
  /** 还没合上的引号、括号、反引号，记的是合上它的那个字符。 */
  const open: string[] = [];
  let word: { from: number; depth: number } | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const top = open.at(-1);
    if (ch === escape && top !== "'") {
      i++;
      continue;
    }
    const quoted = top === '"' || top === "'";
    if (word && !quoted && open.length === word.depth && /[\s;|&()<>]/.test(ch)) {
      out.push(text.slice(word.from, i));
      word = null;
    }
    if (ch === top) open.pop();
    else if (top === "'") continue;
    else if (ch === '"' || ch === '`') open.push(ch);
    else if (ch === '$' && text[i + 1] === '(') {
      open.push(')');
      i++;
    } else if (quoted) continue;
    else if (ch === "'") open.push(ch);
    else if (ch === '(') open.push(')');
    else if (ch === '>') {
      i += /^>>?\s*/.exec(text.slice(i))![0].length - 1;
      word = { from: i + 1, depth: open.length };
    }
  }
  if (word) out.push(text.slice(word.from));
  return out.filter(Boolean);
}
const REDIRECTED = /"(?:[^"\\$`]|\\.|\$(?!\())*"|'[^']*'|>>?\s*((?:"[^"]*"|'[^']*'|[^\s;|&()<>"'])+)/g;
/** &>、>&、>|、PowerShell 的 *>：按普通的重定向看，免得里面的 & 和 | 被当成分隔符。2>&1 不是写文件。 */
const REDIRECTS_ALL = /&>>?|\*>>?|>\||>&(?!\s*[\d-])/g;
/** heredoc：打开它的那一行和正文。写进文件的正文不是命令，喂给 shell 的是。 */
const HEREDOC_BODY = /^(.*(?<!<)<<-?[ \t]*(["']?)([\w.-]+)\2.*\r?\n)(?:[\s\S]*?\n)??[ \t]*\3(?=[ \t]*(?:\r?\n|$(?![\s\S])))/gm;
const SHELL_READS = /(?:^|[\s|;&(])(?:\S*\/)?(?:ba|z|da|k)?sh(?=\s|$)/;
/** 现在所在的目录，几种写法。 */
const HERE = /\$\(\s*pwd\s*\)|`pwd`|\$\{PWD\}|\$PWD(?:\.Path)?\b|\(\s*(?:Get-Location|gl|pwd)\s*\)(?:\.Path)?|%CD%/gi;
const FIND_DELETES = /(?:^|\s)-(?:delete|(?:exec|execdir|ok|okdir)\s+(?:\S*\/)?(?:rm|rmdir|unlink|shred))(?=\s|$)/;
/** 内联代码里删目录的调用，目标是写死的字符串或当前目录。光一个 sync 不算：glob.sync 是找文件，rimraf.sync、del.sync 才是删。 */
const CODE_DELETES = /\b(?:rm|rmSync|rmdir|rmdirSync|rmtree|rm_rf|rm_r|remove_dir|remove|removeSync|unlink|unlinkSync|emptyDir|emptyDirSync|rimraf|rimrafSync|(?:rimraf|del)(?:["'`]\s*\))?\s*\.\s*sync|deleteSync|deleteAsync)\s*\(\s*\[?\s*(?:(["'`])(.*?)\1|process\.cwd\(\)|os\.getcwd\(\)|Dir\.pwd)/g;
const codeDeletes = (code: string, covers: (word: string) => boolean): boolean => [...code.matchAll(CODE_DELETES)].some((m) => covers(m[2] ?? '.'));
const DOTNET_DELETES = /\bDirectory\]::Delete\(\s*(["'])(.*?)\1/gi;

/** 不是选项的词，和写在冒号后面的值（-Path:a）；PowerShell 用逗号写几个目标，-Include、-Filter 限定了只删一部分。 */
function operands(args: readonly string[]): string[] {
  if (args.some((a) => /^-(?:Include|Filter)$/i.test(a))) return [];
  return args.filter((a, i) => !/^(?:-|\/[a-z](?:$|[:/]))/i.test(a) && !/^-(?:Exclude|ErrorAction|ea|Stream)$/i.test(args[i - 1] ?? '')).concat(args.flatMap((a) => /^-(?:Path|LiteralPath|LP|PSPath):(.+)$/i.exec(a)?.[1] ?? [])).flatMap((a) => a.split(',')).filter(Boolean);
}

/** 列目录的命令会把哪些目录下的东西全列出来；按名字、大小、时间筛过的不算。 */
function listed(program: string, args: readonly string[]): string[] {
  if (program === 'find') {
    if (args.some((a, i) => FILTER.test(a) && !/^(?:!|-not)$/.test(args[i - 1] ?? '') && !everything(args[i + 1] ?? ''))) return [];
    const end = args.findIndex((a) => /^[-(!]/.test(a));
    const paths = args.slice(0, end < 0 ? undefined : end);
    return paths.length > 0 ? paths : ['.'];
  }
  if (program === 'echo' || program === 'printf' || program === 'write-output') return args.filter((a) => !a.startsWith('-'));
  if (!/^(?:ls|dir|gci|get-childitem)$/.test(program) || args.some((a) => /^-(?:Include|Filter)$/i.test(a))) return [];
  const paths = operands(args);
  return paths.length > 0 ? paths : ['.'];
}
const FILTER = /^-(?:i?name|i?path|i?wholename|i?regex|i?lname|size|[acm]time|[acm]min|newer\w*|empty|user|group|perm|links|inum)$/;

/** 一层名字全是通配符：*、*.*、.[!.]*、[a-z]*、{*,.*}。 */
const everything = (name: string): boolean => /^[*?.{},]*[*?][*?.{},]*$/.test(name.replace(/\[[^\]]*\]/g, '?'));

function coversRoot(word: string, dir: string, own: string): boolean {
  const parts = word.replace(/\\/g, '/').replace(/\/+$/, (m, at: number) => (at === 0 ? m : '')).split('/');
  while (parts.length > 0 && everything(parts.at(-1)!)) parts.pop();
  const base = parts.join('/');
  if (/[*?$`%{}]/.test(base) || word === '') return false;
  const target = word.startsWith('/') && base === '' ? '/' : isAbsolute(base) ? base : resolve(dir, base || '.');
  return isInsideReal(target, own);
}
