import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, parse, relative, resolve } from 'node:path';
import type { RuntimeApprovalRequest } from '@paldock/contracts';
import { commandWords, patternOption, segments, wrappedScripts, type CommandShell } from '@paldock/domain';
import { withDriveRoot } from './glob-words.js';
import { statOf } from './script-check.js';

/**
 * 命令、读文件工具会不会把项目里的真实凭据读进模型上下文（2026-12-31 Willem 决定 3：直接读真实 .env 和别的敏感凭据要他批准）。
 * 只看命令写明的东西：点名的文件、通配符现在匹配到的文件、递归搜索的目录。脚本自己打开的文件看不到（已知限制）。
 */
export type CredentialRead =
  /** 点名要读这些文件 */
  | { kind: 'read'; files: string[] }
  /** 递归搜索会扫到这些文件，命令里没排除 */
  | { kind: 'sweep'; files: string[]; hint: string };

export interface CredentialContext {
  /** 执行器报的目录；不知道时留空（Claude 的 Shell 会在两次调用之间保留 cd 后的目录）。 */
  cwd: string | undefined;
  /** 不知道时先从这里找（按放行过的 cd 记的）。 */
  hint?: string | undefined;
  /** 项目目录（或这一轮的工作树）。 */
  root: string;
  shell?: CommandShell | undefined;
  sensitive: (path: string) => boolean;
}

/** 扫目录最多看这么多项；没扫完按「可能有」算。 */
const MAX_ENTRIES = 20_000;
/** 第三方包里的样例证书、测试密钥不是他的凭据，不进去找。 */
const SKIP_DIRS = new Set(['node_modules', '.pnpm-store', '.venv']);

/** 只看名字、属性，或只往里写的段；后面接着把名字交给别的程序读的不算（见 FEEDS）。 */
const NAMES_ONLY =
  /^(?:ls|dir|gci|Get-ChildItem|stat|test|\[|Test-Path|Get-Item|Resolve-Path|realpath|basename|dirname|echo|printf|Write-(?:Output|Host)|rm|unlink|del|erase|ri|Remove-Item|touch|mkdir|chmod|cd|pushd|Set-Location|which|git(?:\s+--no-pager)?\s+(?:add|rm|status|commit|check-ignore|ls-files))(?=\s|$)/i;
const FEEDS = /^(?:xargs|parallel|while|cat|gc|type|Get-Content|Select-String|sls|ForEach-Object|foreach|%)(?=\s|$)/i;
/** 夹在中间、只挑名字或只排序的段：后面接着读的还是前面列出来的那些。 */
const PASSES = /^(?:Where-Object|where|\?|Sort-Object|sort|Select-Object|select|head|tail|uniq|[ef]?grep|sed|awk)(?=[\s{]|$)/i;
/** ForEach 的块里读文件的写法。 */
const READS_IN = /(?<![\w-])(?:gc|cat|type|sls|Get-Content|Select-String|Copy-Item|cp)(?![\w-])|ReadAll|ReadLines|OpenRead|OpenText/i;
const LISTS = /^(?:Get-ChildItem|gci|dir|ls)(?=\s|$)/i;
const FIND = /^find(?=\s|$)/i;
const FIND_ACTS = /\s-(?:exec|execdir|ok|okdir)\b/;
/** 替换里可以再跑一条读文件的命令：有它就不按「只看名字」算。 */
const SUBSTITUTION = /\$\(|`|<\(/;
/** PowerShell 的 cd (gc x)：括号里的先跑。 */
const GROUPED = /\s\(\s*[\w.\\/]/;
/** 第一个操作数是要找的内容，不是文件。 */
const SEARCHES = /^(?:git\s+grep|[ef]?grep|rg|findstr|Select-String|sls)(?=\s|$)/i;
const COPIES = /^(?:cp|copy|Copy-Item|mv|move|Move-Item)(?=\s|$)/i;
/** 程序自己拿 .env 当配置（node --env-file、docker compose --env-file）：不进模型上下文。带内联脚本或打印配置的不算。 */
const ENV_FILE = /\s--env-file(?:-if-exists)?(?:=|\s+)(?:"[^"]*"|'[^']*'|[^\s;|&]+)/g;
const PRINTS_ENV = /\s(?:-[a-z]*[ep]|--eval|--print|config)(?=[\s=]|$)/;

const WORD = /(?:"[^"]*"|'[^']*'|[^\s"'])+/g;
const unquote = (word: string) => word.replace(/["']/g, '');
const wordsOf = (text: string): string[] => text.match(WORD) ?? [];

export function credentialRead(command: string, ctx: CredentialContext): CredentialRead | null {
  const found = readFrom(command, ctx);
  // 目录只是记的、不一定准：从那里看没碰到，再从项目根目录看一遍，漏掉比多拦一次严重
  return found || ctx.cwd !== undefined || !ctx.hint || ctx.hint === ctx.root ? found : readFrom(command, { ...ctx, hint: undefined });
}

function readFrom(command: string, ctx: CredentialContext): CredentialRead | null {
  // 分不出段的（有换行、单个 &）整条当一段看，不按只看名字算
  const parts = segments(command);
  const texts = parts?.map((p) => p.text) ?? [command];
  let dir = ctx.cwd ?? ctx.hint ?? ctx.root;
  let known = ctx.cwd !== undefined;
  const read = new Set<string>();
  let sweep: CredentialRead | null = null;
  const all = lazy(() => sensitiveFiles(ctx.root, ctx.sensitive));

  const vars = new Map<string, string>();
  const nested = INNER_READS.test(command);

  for (const [i, written] of texts.entries()) {
    // 当前目录的变量写法（cat "$PWD/.env"）、前面刚写明的值（f=.env; cat "$f"）和直接写路径一样
    let text = written.replace(/\$\{PWD\}|\$PWD(?!\w)|\$\(pwd\)/g, () => dir).replace(/\$\{(\w+)\}|\$(\w+)/g, (all, a?: string, b?: string) => vars.get(a ?? b!) ?? all);
    const set = /^(?:export\s+)?([A-Za-z_]\w*)=("[^"$`]*"|'[^']*'|[^\s"'$`]*)$/.exec(text);
    if (set) vars.set(set[1]!, unquote(set[2]!));
    const cd = text.match(/^(?:cd|pushd|chdir|sl|Set-Location)\s+(?:\/d\s+)?("[^"]*"|'[^']*'|\S+)$/i);
    if (cd && !SUBSTITUTION.test(cd[1]!)) {
      const to = unquote(cd[1]!);
      known ||= resolve('/x', to) === resolve('/y', to);
      dir = resolve(dir, to);
      continue;
    }
    // 套了一层外壳的（bash -c "cat \\".env\\""）：里面那一段去掉转义再看一遍
    for (const { script, shell, raw } of wrappedScripts(text)) {
      // 没去转义的原样不是真的要跑的：Windows 上转义用的反斜杠会当成目录分隔符，只看名字的（ls -la \".env\"）就成了读。去掉转义的那一份另外看
      // 只在整行由 bash 解析、那一段前面的引号都配好对时才算数：PowerShell 里反斜杠不是转义，字符串到 \" 就结束了
      if (raw && ctx.shell === 'posix' && segments(text.slice(0, text.indexOf(script) - 1)) !== null) {
        text = text.replace(script, () => '');
        continue;
      }
      const inner = credentialRead(script, { ...ctx, cwd: known ? dir : undefined, hint: dir, shell: shell ?? ctx.shell });
      if (inner?.kind === 'read') for (const file of inner.files) read.add(file);
      else sweep ??= inner;
    }
    let to = i + 1;
    while (parts?.[to]?.piped && PASSES.test(texts[to]!) && parts[to + 1]?.piped) to++;
    if (nested) for (const [, inner] of text.matchAll(INNER_LIST)) for (const file of listedFiles(inner!, dir, ctx, true)) read.add(file);
    const next = parts?.[to]?.piped ? texts[to]! : '';
    const feeds = FEEDS.test(next);
    const names = !!parts && !SUBSTITUTION.test(text) && !GROUPED.test(text.replace(/"[^"]*"|'[^']*'/g, '')) && !feeds && (NAMES_ONLY.test(text) || (FIND.test(text) && !FIND_ACTS.test(text)));
    if (names) continue;
    if (readsListed(texts.slice(to).join(' ; '), next, ctx)) for (const file of listedFiles(text, dir, ctx)) read.add(file);
    // findstr /s 的 *.* 是「搜哪些文件」，按递归搜索另判
    const reads = sweeps(text, next) === 'findstr' ? readable(text).replace(/[*?]/g, '') : readable(text);
    for (const from of [dir, ...(findstrDirs(text, dir) ?? [])]) for (const file of namedFiles(reads, from, known, ctx, all)) read.add(file);
    const found = sweepOf(text, next, parts?.[i]?.piped ?? false, dir, ctx, all);
    if (found) sweep ??= found;
  }
  return read.size > 0 ? { kind: 'read', files: [...read] } : sweep;
}

/**
 * 列一个目录、接着读列出来的文件（Get-ChildItem conf | Get-Content、ls conf | xargs cat）：和点名那个目录里的每个文件一样。
 * -Recurse 的按递归搜索另判（sweeps）。bash 的 ls 不带 -a 时列不出点开头的。
 */
function listedFiles(text: string, dir: string, ctx: CredentialContext, tree = false): string[] {
  if (!LISTS.test(text) || (RECURSES.test(text) && !tree)) return [];
  const { include, exclude } = filtersOf(text, 'powershell');
  const operands = wordsOf(text.replace(LIST_OPTIONS, ' ')).slice(1).filter((w) => !w.startsWith('-'));
  const dirs = operands.length === 0 ? [dir] : operands.flatMap((w) => (globbed(w, ctx.shell) ? globMatches(unquote(w), dir, ctx.shell) : [resolve(dir, unquote(w))]));
  const all = ctx.shell !== 'posix' || /\s-[a-zA-Z]*[aAf]|\s--(?:almost-)?all\b/.test(text);
  // 括号里的 -Recurse：整棵都算
  if (tree && (RECURSES.test(text) || (ctx.shell === 'posix' && /\s-[a-zA-Z]*R/.test(text)))) return dirs.flatMap((d) => sensitiveFiles(d, ctx.sensitive).files).filter((p) => (include.length === 0 || include.some((re) => re.test(basename(p)))) && !relative(ctx.root, p).split(/[\\/]/).some((n) => exclude.some((re) => re.test(n))));
  return dirs
    .filter((d) => statOf(d)?.isDirectory())
    .flatMap((d) => list(d).filter((n) => (all || !n.startsWith('.')) && (include.length === 0 || include.some((re) => re.test(n))) && !exclude.some((re) => re.test(n))).map((n) => join(d, n)))
    .filter((p) => ctx.sensitive(p) && statOf(p)?.isFile());
}
/** 接在列目录后面的这一段读不读那些文件的内容；after 是从它起的全部。 */
function readsListed(after: string, next: string, ctx: CredentialContext): boolean {
  if (/^(?:ForEach-Object|foreach|%)/i.test(next)) return READS_IN.test(after);
  // bash 里 ls 直接接 cat 打印的只是名字
  return ctx.shell === 'posix' ? /^(?:xargs|parallel|while)\b/.test(next) : FEEDS.test(next);
}
/** 列目录写在括号、替换、循环里：gc (gci conf)、cat $(ls -a conf)、foreach ($f in gci conf) { gc $f }。 */
const INNER_LIST = /(?:\(|`|\sin\s)\s*((?:Get-ChildItem|gci|dir|ls)(?:\s[^(){};|`]*)?)(?=[(){};|`]|$)/gi;
const INNER_READS = /(?<![\w-])(?:gc|cat|type|sls|head|tail|less|base64|[ef]?grep|sed|awk|Get-Content|Select-String)(?![\w-])/i;
const RECURSES = /\s-(?:r(?:ec\w*)?|Depth)(?=\s|$)/i;
const LEAVES_OUT = /\s-Exclude\s+(?:"[^"]*"|'[^']*'|[^\s"',]+)(?:\s*,\s*(?:"[^"]*"|'[^']*'|[^\s"',]+))*/gi;
/** 带值、值不是目录的选项。 */
const LIST_OPTIONS = /\s-(?:Filter|Include|Exclude|Depth|Attributes|ErrorAction|ea|ErrorVariable|OutVariable)\s+(?:"[^"]*"|'[^']*'|[^\s"',]+)(?:\s*,\s*(?:"[^"]*"|'[^']*'|[^\s"',]+))*/gi;

/** 去掉这一段里不是「要读的文件」的部分：重定向写出去的目标、交给程序自己用的 --env-file、搜索的内容、复制的目标。 */
function readable(text: string): string {
  let rest = text.replace(/(?:[12&]?>>?)\s*(?:"[^"]*"|'[^']*'|[^\s;|&]+)/g, ' ');
  if (!PRINTS_ENV.test(rest)) rest = rest.replace(ENV_FILE, ' ');
  // 列目录时点名排除的不是要读的
  if (LISTS.test(rest)) rest = rest.replace(LEAVES_OUT, ' ');
  const search = rest.match(SEARCHES)?.[0];
  if (!search && !COPIES.test(rest)) return rest;
  const words = wordsOf(rest.slice(search?.length ?? 0));
  if (!search) return words.slice(0, -1).join(' ');
  // -e / -Pattern 点明了内容时去掉它的值，否则去掉第一个操作数；-f 的值是文件，留着
  const program = search.trim().replace(/^git\s+/i, '');
  const given = words.map((w) => patternOption(unquote(w), program));
  const first = given.some((g) => g !== null) ? -1 : firstOperand(words, program);
  return words.filter((w, i) => i !== first && given[i - 1] !== 'next' && given[i] !== 'here' && !/^["']?:(?:[!^]|\(exclude\))/.test(w) && !/^(?:--(?:include|exclude|exclude-dir|glob|regexp)=|\/c:)/i.test(w) && !/^(?:-g|--glob|--include|--exclude|--exclude-dir|-Include|-Exclude|-Filter)$/i.test(words[i - 1] ?? '')).join(' ');
}

/** Select-String 不带值的选项。 */
const SELECT_SWITCH = /^-(?:CaseSensitive|SimpleMatch|Quiet|List|AllMatches|NotMatch|Raw|NoEmphasis)(?::|$)/i;
/** 搜索程序里不写选项的第一个词（要找的内容）。写在它前面的选项的值不算：Select-String -Path a, b KEY、grep -A 3 KEY a。没有、或者前面有不认得的 Select-String 选项（不知道带不带值）返回 -1。 */
function firstOperand(words: readonly string[], program: string): number {
  const select = /^(?:Select-String|sls)$/i.test(program);
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (select && /^-(?:Pa(?:th?)?|Lit\w*|LP|PSPath|Con\w*|Enc\w*|Culture|InputObject|Inc\w*|Exc\w*)(?::|$)/i.test(w)) {
      if (!w.includes(':')) i++;
      // 用逗号连着的几个文件都是这个选项的值
      while (i + 1 < words.length && (words[i]!.endsWith(',') || words[i + 1]!.startsWith(','))) i++;
    } else if (select && w.startsWith('-') && !SELECT_SWITCH.test(w)) return -1;
    else if (!select && /^-[ABCm]$/.test(w) && /^\d+$/.test(words[i + 1] ?? '')) i++;
    else if (!/^(?:-|\/[a-z]+$)/i.test(w) && !(/^findstr$/i.test(program) && /^\/\/?[a-z]+(?::|$)/i.test(w))) return i;
  }
  return -1;
}

/** findstr /d:a;b 先进到那几个目录里再找文件；没写返回 null。 */
function findstrDirs(text: string, dir: string): string[] | null {
  const given = /(?:^|[\s"'])findstr(?:\.exe)?\s(?:.*\s)?["']?\/\/?d:("[^"]*"|'[^']*'|[^\s"']+)/i.exec(text)?.[1];
  return given ? unquote(given).split(';').filter(Boolean).map((d) => resolve(dir, d)) : null;
}

/** path 的结尾是不是 tail 这几段；不区分大小写的系统上大小写不同也算。 */
const endsWith = (path: string, tail: string): boolean => {
  const same = (p: string) => (process.platform === 'linux' ? p : p.toLowerCase()).replace(/\\/g, '/');
  return same(path).endsWith(`/${same(tail)}`);
};

/** 一段里写明的、现在存在的敏感文件。 */
function namedFiles(text: string, dir: string, known: boolean, ctx: CredentialContext, all: () => Found): string[] {
  const out: string[] = [];
  const git = /^git(?=\s)/.test(text);
  for (const path of commandWords(text, dir, homedir(), resolve)) {
    if (!ctx.sensitive(path)) continue;
    const at = statOf(path);
    // git show HEAD:.env 读的是历史里的，现在在不在都算
    if (at?.isFile() || git) out.push(path);
    // 不知道现在在哪个目录：项目里有同样结尾的文件就算
    else if (!known) out.push(...all().files.filter((f) => endsWith(f, relative(dir, path))));
  }
  out.push(...hiddenNames(text, ctx, all));
  for (const word of wordsOf(text)) if (globbed(word, ctx.shell)) out.push(...globFiles(unquote(word), dir, ctx.shell).filter(ctx.sensitive));
  return out;
}

/** 解不出来的开头：变量、替换、主目录。$NAME 后面直接跟点的多半是取属性（$_.Key），只认 .env。 */
const UNRESOLVED = /(\$\{?HOME\}?(?!\w)|\$env:USERPROFILE|(?<=^|[\s=:(])~)([^\s;|&<>(),=`$]*)|(?:\$\{[^{}]*\}|(?:\$env:\w+|\$\w+)(?=[\\/]|\.env)|%\w+%|[)}`](?=[\\/]))([^\s;|&<>(),=`$]*)/gi;
/** 前面是什么解不出来、尾巴对得上敏感名字的（cat "$DIR"/.env、cat ~/.aws/credentials）：都按读那个文件算，不要求现在找得到。 */
function hiddenNames(text: string, ctx: CredentialContext, all: () => Found): string[] {
  const nowhere = join(parse(homedir()).root, 'nowhere');
  return [...text.replace(/["']/g, '').matchAll(UNRESOLVED)].flatMap(([, home, atHome, elsewhere]) => {
    const written = (atHome ?? elsewhere ?? '').replace(/^[\\/]+/, '');
    const base = home ? homedir() : nowhere;
    // 反斜杠可能是分隔符，也可能是转义
    const tail = [written, written.replace(/\\/g, '')].find((t) => t !== '' && ctx.sensitive(join(base, t)));
    const slashed = (p: string) => p.replace(/\\/g, '/');
    if (tail === undefined) {
      if (home || !/[*?[{]/.test(written)) return [];
      const name = globRe(basename(slashed(written)).replace(/\[[^\]]*\]/g, '?'));
      return all().files.filter((f) => name.test(basename(f)));
    }
    const here = home ? [] : all().files.filter((f) => endsWith(f, tail));
    return here.length > 0 ? here : [join(base, tail)];
  });
}

/** 这个词 shell（或 PowerShell 的命令）会不会按通配符展开：bash 只看引号外面的；PowerShell 引号里的 * ? [ 也算，带空白的是程序正文，不算。 */
function globbed(word: string, shell: CommandShell | undefined): boolean {
  if (shell === 'posix') return word !== '{}' && /[*?[{]/.test(word.replace(/"[^"]*"|'[^']*'/g, ''));
  return !/\s/.test(word) && /[*?[]/.test(word);
}

/** 通配符（* ? [..] {a,b}）现在匹配到的文件；方括号、花括号按「什么都可能」放宽。bash 的 * 不匹配点开头的，PowerShell 会。 */
const globFiles = (pattern: string, dir: string, shell: CommandShell | undefined): string[] => globMatches(pattern, dir, shell).filter((p) => statOf(p)?.isFile());
function globMatches(pattern: string, dir: string, shell: CommandShell | undefined): string[] {
  const parts = pattern.replace(/\[[^\]]*\]/g, '?').replace(/\{[^}]*\}/g, '*').split(/[\\/]/);
  let found = [parts[0] === '' ? '/' : dir];
  for (const part of parts[0] === '' ? parts.slice(1) : parts) {
    found = found
      .flatMap((base) => (/[*?]/.test(part) ? list(base).filter((n) => globRe(part).test(n) && (shell !== 'posix' || part.startsWith('.') || !n.startsWith('.'))).map((n) => join(base, n)) : [resolve(base, withDriveRoot(part))]))
      .slice(0, MAX_ENTRIES);
  }
  return found;
}

const list = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};
/** 文件名的通配（带 {a,b}）；不分大小写，除非 exact。 */
const globRe = (glob: string, exact = false): RegExp =>
  new RegExp(`^${glob.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.').replace(/\{([^}]*)\}/g, (_, a: string) => `(?:${a.split(',').join('|')})`)}$`, exact ? 's' : 'is');

/** grep、rg、git grep 命令里点名排除的文件和目录；值只认普通的名字和通配，别的写法不动。 */
const EXCLUDES = /(?<=\s)(?:--exclude(?:-dir)?(?:=|\s+)(["']?)[\w.*@+,{}-]+\1|(?:-g|--glob)(?:=|\s+)(["']?)![\w.*@+,{}/-]+\2|(["']):(?:[!^]|\(exclude\))[\w.*@+,{}/-]+\3)(?=[\s;|&)]|$)/g;
export const withoutExcludes = (command: string): string => (/(?:^|[\s;|&])(?:[ef]?grep|rg)\s/.test(command) ? command.replace(EXCLUDES, '').replace(/ {2,}/g, ' ').trim() : command);

type Tool = 'grep' | 'rg' | 'git grep' | 'Grep' | 'powershell' | 'find' | 'findstr';

/** 把一整个目录的内容翻出来的段（grep -r、rg、git grep、findstr /s、Get-ChildItem -Recurse 接着读、find 接着读）。读得到哪些文件见 reachOf。 */
function sweeps(text: string, next: string): Tool | null {
  if (/^[ef]?grep\s/.test(text) && /\s(?:-[a-zA-Z]*[rR][a-zA-Z]*|--(?:dereference-)?recursive)(?=\s|$)/.test(text)) return 'grep';
  if (/^rg\s/.test(text) && !/\s--files(?=\s|$)/.test(text)) return 'rg';
  if (/^git(?:\s+--no-pager)?\s+grep\s/.test(text)) return 'git grep';
  if (/^findstr\s/i.test(text) && /\s\/[a-z]*s[a-z]*(?=\s|$)/i.test(text)) return 'findstr';
  if (LISTS.test(text) && RECURSES.test(text) && FEEDS.test(next)) return 'powershell';
  if (FIND.test(text) && (FIND_ACTS.test(text) || FEEDS.test(next))) return 'find';
  return null;
}

/**
 * 每种工具默认读得到什么（2026-12-31 实测 ripgrep 14、git、Claude Code 2.1.358 的 Grep 工具）：
 * - grep -r、PowerShell、find、findstr：全读；
 * - rg：跳过点开头的和被忽略的；--hidden 只放开前一种，--no-ignore、-u 只放开后一种，-uu 两种都放开；
 * - Grep 工具：点开头的也读，被忽略的跳过；从子目录搜时，上级目录里的忽略规则不管用；
 * - git grep：只读已跟踪的；--untracked 加上没被忽略的；--no-index、--no-exclude-standard 全读。
 * rg 和 Grep 工具写明要搜的 glob（-g '*.key'）盖过这两种跳过。
 */
interface Reach {
  hidden: boolean;
  /** 只读已跟踪的。 */
  tracked?: true;
  /** all 全读；skip 跳过被忽略的；own 只认搜的那个目录里面写的忽略规则。 */
  ignored: 'all' | 'skip' | 'own';
}

function reachOf(tool: Tool, text: string): Reach {
  if (tool === 'Grep') return { hidden: true, ignored: 'own' };
  if (tool === 'git grep') {
    if (/\s--(?:no-index|no-exclude-standard|recurse-submodules)(?=\s|$)/.test(text)) return { hidden: true, ignored: 'all' };
    return { hidden: true, ignored: 'skip', ...(/\s--untracked(?=\s|$)/.test(text) ? {} : { tracked: true }) };
  }
  if (tool !== 'rg') return { hidden: true, ignored: 'all' };
  const short = wordsOf(text).filter((w) => /^-[^-]/.test(w)).join(' ');
  const us = (short.match(/u/g) ?? []).length + (text.match(/\s--unrestricted(?=\s|$)/g) ?? []).length;
  return { hidden: us > 1 || short.includes('.') || /\s--hidden(?=\s|$)/.test(text), ignored: us > 0 || /\s--no-ignore/.test(text) ? 'all' : 'skip' };
}

interface Filters {
  include: RegExp[];
  exclude: RegExp[];
  /** rg 和 Grep 工具的 glob，按先后；最后一个对得上的算数，path 是带目录的写法。 */
  globs: { re: RegExp; no: boolean; path: boolean }[];
}

/** rg 的一个 glob。方括号：要搜的按「什么都可能」放宽，要排除的当没写。 */
function rgGlob(raw: string, anyCase = false): Filters['globs'] {
  const no = raw.startsWith('!');
  const glob = (no ? raw.slice(1) : raw).replace(/^\*\*\/(?=[^/]*$)/, '').replace(/^\//, './');
  if (no && glob.includes('[')) return [];
  const body = glob.replace(/^\.\//, '').replace(/\/$/, '').replace(/\[[^\]]*\]/g, '?').replace(/[.+^$()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/|\*+|\?/g, (m) => (m === '**/' ? '(?:.*/)?' : m === '?' ? '.' : '.*')).replace(/\{([^}]*)\}/g, (_, a: string) => `(?:${a.split(',').join('|')})`);
  return [{ re: new RegExp(`^${body}$`, no && !anyCase ? 's' : 'is'), no, path: glob.replace(/\/$/, '').includes('/') }];
}

/** 命令里的包含、排除条件。 */
function filtersOf(text: string, tool: Tool): Filters {
  const include: RegExp[] = [];
  const exclude: RegExp[] = [];
  const globs: Filters['globs'] = [];
  // bash 的工具排除名字时分大小写：--exclude=.ENV 排不掉 .env
  const exact = tool !== 'powershell' && tool !== 'findstr';
  const add = (to: RegExp[], raw: string) => to.push(...unquote(raw).split(/,(?![^{]*\})/).map((g) => globRe(g.replace(/^(?:\*\*?|\.)[\\/]/, '').replace(/[\\/]\*{0,2}$/, '').replace(/\[[^\]]*\]/g, to === include ? '?' : '$&'), to === exclude && exact)));
  const value = String.raw`("[^"]*"|'[^']*'|\S+)`;
  if (tool === 'rg') for (const m of text.matchAll(new RegExp(String.raw`\s(?:--(i?)glob(?:=|\s+)|-g\s*)${value}`, 'g'))) globs.push(...rgGlob(unquote(m[2]!), !!m[1]));
  else for (const m of text.matchAll(new RegExp(String.raw`\s(--include|--exclude-dir|--exclude|-Include|-Filter|-Exclude)(?:=|\s+)${value}`, 'gi'))) add(/exclude/i.test(m[1]!) ? exclude : include, m[2]!);
  for (const m of text.matchAll(new RegExp(String.raw`(\s(?:!|-not))?\s-(?:i?name|path)\s+${value}`, 'g'))) add(m[1] ? exclude : include, m[2]!);
  if (/^findstr\s/i.test(text)) for (const w of wordsOf(text).slice(1)) if (/^\*\.\w+$/.test(w)) add(include, w);
  if (tool === 'git grep') {
    const at = text.search(/\s--\s/);
    for (const w of at < 0 ? [] : wordsOf(text.slice(at + 3)).map(unquote)) if (/^[^:/]*\*[^/]*$/.test(w)) add(include, w);
  }
  return { include, exclude, globs };
}

/** git grep 排除的路径（:!x、:^x、:(exclude)x；前面带 / 的从仓库根算）。只认写全的路径，通配的当没写。 */
const gitExcluded = (text: string, dir: string, root: string): string[] =>
  wordsOf(text).map(unquote).flatMap((w) => {
    const m = /^:(?:[!^]|\(exclude\))(\/?)([^*?[]+)$/.exec(w);
    return m ? [resolve(m[1] ? root : dir, m[2]!)] : [];
  });

function sweepOf(text: string, next: string, piped: boolean, dir: string, ctx: CredentialContext, all: () => Found): CredentialRead | null {
  const tool = sweeps(text, next);
  if (!tool) return null;
  // 带通配符的位置看它前面写明的那一截目录
  const operands = wordsOf(readable(text)).map(unquote).filter((w) => !w.startsWith('-')).map((w) => resolve(dir, w.replace(/[^\\/]*[*?{[].*$/, '')));
  const dirs = operands.filter((p) => statOf(p)?.isDirectory());
  // rg 接在管道后面读的是管道；只点名了文件的不翻目录（点名的另外判）
  if (tool === 'rg' && dirs.length === 0 && (piped || (operands.some((p) => statOf(p)?.isFile()) && !/\s(?:-f|--file|--pre)(?=[\s=])/.test(text)))) return null;
  const excluded = tool === 'git grep' ? gitExcluded(text, dir, ctx.root) : [];
  return swept(dirs.length > 0 ? dirs : [dir], filtersOf(text, tool), tool, reachOf(tool, text), ctx, all, excluded, / -- /.test(text));
}

const git = (cwd: string, args: string[], input?: string): string[] | null => {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 5_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'], input: input ?? '' }).split('\0');
  } catch (e) {
    // check-ignore 一条都不忽略时退出码是 1，不是出错
    return (e as { status?: number }).status === 1 ? [] : null;
  }
};

/** 这些文件里 git 忽略的（已跟踪的不算）；own 时只认 dir 里面写的规则。不是仓库、问不出来的都算没忽略。 */
function ignoredIn(dir: string, files: readonly string[], own: boolean): Set<string> {
  const out = files.length > 0 ? git(dir, ['check-ignore', '-v', '-z', '--stdin'], files.join('\0')) : null;
  // 规则写在哪个文件是从仓库根算的
  const top = own ? resolve(dir, git(dir, ['rev-parse', '--show-cdup'])?.[0]?.trim() || '.') : dir;
  const ignored = new Set<string>();
  // 四个一组：规则写在哪个文件、第几行、规则、路径；! 开头的是「不忽略」
  for (let i = 0; out && i + 3 < out.length; i += 4) if (!out[i + 2]!.startsWith('!') && (!own || under(dir, resolve(top, out[i]!)))) ignored.add(resolve(dir, out[i + 3]!));
  return ignored;
}

/** 搜索工具自己的忽略文件里写了「不忽略」：git 说忽略的它也可能读。 */
const reopens = (dir: string): boolean => ['.ignore', '.rgignore'].some((name) => {
  try {
    return /^\s*!/m.test(readFileSync(join(dir, name), 'utf8'));
  } catch {
    return false;
  }
});

/** 工具从 dir 搜起，读得到这些文件里的哪些。 */
function reached(dir: string, files: string[], reach: Reach, globs: Filters['globs'], root: string): string[] {
  const picked = (file: string): boolean | undefined => {
    const parts = relative(dir, file).split(/[\\/]/);
    const top = relative(root, file).replace(/\\/g, '/');
    let verdict: boolean | undefined;
    for (const { re, no, path } of globs) {
      const heads = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
      if (no ? (path ? heads : parts).some((p) => re.test(p)) : path ? re.test(heads.at(-1)!) || re.test(top) : re.test(parts.at(-1)!)) verdict = !no;
    }
    return verdict ?? (globs.some((g) => !g.no) ? false : undefined);
  };
  const open = files.filter((f) => picked(f) === undefined && (reach.hidden || !relative(dir, f).split(/[\\/]/).some((p) => p.startsWith('.'))));
  let rest = open;
  if (reach.tracked) {
    const tracked = open.length > 0 ? git(dir, ['ls-files', '-z', '--', ...open]) : [];
    rest = tracked === null ? open : tracked.filter(Boolean).map((p) => resolve(dir, p));
  } else if (reach.ignored !== 'all' && !reopens(root) && !reopens(dir)) {
    const ignored = ignoredIn(dir, open, reach.ignored === 'own');
    rest = open.filter((f) => !ignored.has(f));
  }
  return [...files.filter((f) => picked(f) === true), ...rest];
}

function swept(dirs: string[], filters: Filters, tool: Tool, reach: Reach, ctx: CredentialContext, all: () => Found, excluded: string[] = [], dashed = false): CredentialRead | null {
  const { include, exclude, globs } = filters;
  let { files, complete } = all();
  // 没扫完的大项目：只读 git 看得见的那些时，直接问 git
  if (!complete && reach.ignored !== 'all' && !globs.some((g) => !g.no)) {
    const listed = git(ctx.root, ['ls-files', '-z', ...(reach.tracked ? [] : ['-co', '--exclude-standard'])]);
    if (listed) [files, complete] = [[...new Set([...files, ...listed.filter(Boolean).map((p) => resolve(ctx.root, p)).filter(ctx.sensitive)])], true];
  }
  const wanted = (file: string) => {
    if (include.length > 0 && !include.some((re) => re.test(basename(file)))) return false;
    if (excluded.some((p) => p === file || under(p, file))) return false;
    // Grep 工具不进 .git
    const parts = relative(ctx.root, file).split(/[\\/]/);
    return !(tool === 'Grep' && parts.includes('.git')) && !parts.some((part) => exclude.some((re) => re.test(part)));
  };
  const hits = [...new Set(dirs.flatMap((d) => reached(d, files.filter((f) => under(d, f) && wanted(f)), reach, globs, ctx.root)))];
  if (hits.length === 0 && (complete || include.length > 0 || globs.some((g) => !g.no || g.re.test('.env')) || exclude.some((re) => re.test('.env')))) return null;
  const names = [...new Set(hits.length > 0 ? hits.map((f) => (/[\\/]\.git[\\/]/.test(f) ? '.git' : basename(f))) : ['.env*'])].slice(0, 8);
  const option = (n: string) =>
    tool === 'grep' ? (n === '.git' ? '--exclude-dir=.git' : `--exclude='${n}'`) : tool === 'rg' ? `-g '!${n}'` : tool === 'find' ? (n === '.git' ? "-not -path './.git/*'" : `-not -name '${n}'`) : null;
  const hint =
    tool === 'powershell' ? `加上 -Exclude ${names.join(',')}`
    : tool === 'findstr' ? '把要搜的文件写明（例如 *.ts），或改用 git grep'
    : tool === 'Grep' ? `在 glob 参数${globs.length > 0 ? '原来的内容后面' : '里'}加上 ${names.map((n) => `!${n}`).join(' ')}`
    : tool === 'git grep' ? `在最后加上 ${dashed ? '' : '-- '}${hits.slice(0, 8).map((f) => `':!/${relative(ctx.root, f).replace(/\\/g, '/')}'`).join(' ')}`
    : `加上 ${names.map(option).join(' ')}`;
  return { kind: 'sweep', files: hits, hint };
}

const under = (dir: string, file: string): boolean => {
  const rel = relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && resolve(dir, rel) === resolve(file);
};

/** 读文件的工具：点名的敏感文件；Grep 要看内容（output_mode 是 content）时，目录里会扫到的。只列名字的（Glob、LS）不算。 */
export function toolRead(request: RuntimeApprovalRequest, ctx: CredentialContext): CredentialRead | null {
  const paths = request.readPaths ?? [];
  const files = paths.filter((p) => ctx.sensitive(p) && !statOf(p)?.isDirectory());
  if (files.length > 0) return { kind: 'read', files };
  let input: Record<string, unknown>;
  try {
    input = JSON.parse(request.detail ?? '') as Record<string, unknown>;
  } catch {
    return null;
  }
  if (input.output_mode !== 'content') return null;
  const dirs = paths.filter((p) => statOf(p)?.isDirectory());
  if (dirs.length === 0) return null;
  // 几个 glob 用空格或逗号隔开都行（花括号里的逗号除外）
  const globs = typeof input.glob === 'string' ? input.glob.split(/\s+|,(?![^{]*\})/).filter(Boolean).flatMap((g) => rgGlob(g)) : [];
  return swept(dirs, { include: [], exclude: [], globs }, 'Grep', reachOf('Grep', ''), ctx, lazy(() => sensitiveFiles(ctx.root, ctx.sensitive)));
}

interface Found {
  files: string[];
  complete: boolean;
}

/** 搜一个目录会不会扫到凭据；太大看不完的也算会。 */
export function holdsCredentials(dir: string, sensitive: (path: string) => boolean): boolean {
  const { files, complete } = sensitiveFiles(dir, sensitive);
  return !complete || files.length > 0;
}

/** 项目里现在有哪些敏感文件。.git 里只有写着凭据的配置才算（每个仓库都有 .git/config，一般没有凭据）。 */
function sensitiveFiles(root: string, sensitive: (path: string) => boolean): Found {
  const files: string[] = [];
  const queue = [root];
  let seen = 0;
  for (let dir = queue.pop(); dir !== undefined; dir = queue.pop()) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++seen > MAX_ENTRIES) return { files, complete: false };
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '.git') files.push(...gitConfigs(path).filter(hasUrlCredentials));
        else if (!SKIP_DIRS.has(entry.name)) queue.push(path);
      } else if (sensitive(path)) files.push(path);
    }
  }
  return { files, complete: true };
}

const gitConfigs = (gitDir: string): string[] => [join(gitDir, 'config'), ...list(join(gitDir, 'modules')).map((m) => join(gitDir, 'modules', m, 'config'))].filter((p) => existsSync(p));
const hasUrlCredentials = (path: string): boolean => {
  try {
    const text = readFileSync(path, 'utf8');
    return /extraheader|password|token/i.test(text) || (text.match(/\S+:\/\/\S+/g) ?? []).some((url) => redactRemote(url) !== url);
  } catch {
    return true;
  }
};

const lazy = <T>(make: () => T): (() => T) => {
  let value: { v: T } | undefined;
  return () => (value ??= { v: make() }).v;
};

/** 一个 .env 里的变量名，不带值。跨行的引号值、-----BEGIN 开头的整块都跳过，免得把值的一行当成名字。 */
export function envNames(path: string): string[] {
  let text: string;
  try {
    if (statSync(path).size > 256 * 1024) return [];
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const names = new Set<string>();
  let until: string | null = null;
  let loose = false;
  for (const line of text.split(/\r?\n/)) {
    if (until) {
      if (line.includes(until)) until = null;
      continue;
    }
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]{0,63})\s*=\s*(.*)$/);
    const value = m?.[2] ?? line;
    if (/-----BEGIN/.test(value) && !/-----END/.test(value)) until = '-----END';
    else if (/^["'`]/.test(value) && !value.slice(1).includes(value[0]!)) until = value[0]!;
    // 值是空的（或只有 =）：可能是没加引号、折成多行的密钥的最后一行，上一行没写 = 的不给，别的也要名字像变量名才给
    if (m && (!/^=*\s*$/.test(value) || (!loose && m[1]!.length <= 40 && /^(?:[A-Z][A-Z0-9_]*|[a-z][a-z0-9_]*)$/.test(m[1]!)))) names.add(m[1]!);
    // 还在一段折行的值里：没写 = 的行开始，到空行、注释或有值的变量为止
    if (/^\s*(?:#|$)/.test(line) || (m && !/^=*\s*$/.test(value))) loose = false;
    else if (!m) loose = true;
    if (names.size >= 100) break;
  }
  return [...names];
}

/** 是不是 .env 这一类（只有它们有变量名可给）。 */
export const isEnvFile = (path: string): boolean => /^\.env(?:\..*)?$/i.test(basename(path));

/** 远端地址去掉用户名、口令、查询串；SSH 的 git@ 不是凭据，留着。没有可去的原样返回。 */
export const redactRemote = (text: string): string =>
  text.replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/@]*(?:@[^\s/@]*)*@)?([^\s?#]*)([?#]\S*)?/gi, (_, scheme: string, user: string | undefined, rest: string) => `${scheme}${user === 'git@' ? user : ''}${rest}`);

const REMOTE_LOOK = /(?<![\w./\\-])git(\s+--no-pager)?\s+remote\s+(?:-v|--verbose|get-url\s+[\w.-]+)(?=\s*(?:$|[;|&]|2>&1))/g;

/**
 * 看远端地址的点名写法（git remote -v、--verbose、get-url 名字）由宿主先在它会跑的目录里跑一遍：
 * 去掉凭据前后一字不差，说明没有凭据，返回换成 git remote（只列名字）的命令去走别的规则；有凭据的返回去掉凭据后的结果。
 * 执行器没报目录时按记下的位置和项目根各跑一遍，项目里别的仓库（子模块、嵌套的仓库）有一份配置带凭据也算有；这时 others 是那几份配置，
 * dir 是给出的结果来自哪个目录。
 * 别的写法、换了目录或环境变量的、宿主跑不成的返回 null，照旧按读 git 凭据问。
 */
export function remoteLook(command: string, root: string, cwd?: string, hint?: string): { command: string } | { redacted: string; dir: string; others: string[] } | null {
  const plain = command.replace(REMOTE_LOOK, 'git$1 remote');
  if (plain === command || /\bGIT_|\bHOME=|\bexport\b|\$env:|(?:^|[;&|]\s*)(?:cd|pushd|chdir|sl|Set-Location)\s/i.test(command)) return null;
  const outs: string[] = [];
  const dirs = [...new Set(cwd !== undefined ? [cwd] : [hint ?? root, root])];
  for (const dir of dirs) {
    try {
      outs.push(execFileSync('git', ['remote', '-v'], { cwd: dir, encoding: 'utf8', timeout: 5_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }));
    } catch {
      return null;
    }
  }
  const leaks = outs.findIndex((out) => redactRemote(out) !== out);
  const others = leaks >= 0 || cwd !== undefined ? [] : sensitiveFiles(root, () => false).files;
  if (leaks < 0 && others.length === 0) return { command: plain };
  const at = Math.max(leaks, 0);
  return { redacted: redactRemote(outs[at]!).trim(), dir: dirs[at]!, others };
}
