import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import type { RuntimeApprovalRequest } from '@paldock/contracts';
import { commandWords, segments, type CommandShell } from '@paldock/domain';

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
  /^(?:ls|dir|gci|Get-ChildItem|stat|test|\[|Test-Path|Get-Item|Resolve-Path|realpath|basename|dirname|echo|printf|Write-(?:Output|Host)|rm|del|Remove-Item|touch|mkdir|chmod|cd|pushd|Set-Location|which|git(?:\s+--no-pager)?\s+(?:add|rm|status|commit|check-ignore|ls-files))(?=\s|$)/i;
const FEEDS = /^(?:xargs|parallel|while|cat|gc|type|Get-Content|Select-String|sls|ForEach-Object|foreach|%)(?=\s|$)/i;
const FIND = /^find(?=\s|$)/i;
const FIND_ACTS = /\s-(?:exec|execdir|ok|okdir)\b/;
/** 替换里可以再跑一条读文件的命令：有它就不按「只看名字」算。 */
const SUBSTITUTION = /\$\(|`|<\(/;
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

  for (const [i, text] of texts.entries()) {
    const cd = text.match(/^(?:cd|pushd|chdir|sl|Set-Location)\s+(?:\/d\s+)?("[^"]*"|'[^']*'|\S+)$/i);
    if (cd) {
      const to = unquote(cd[1]!);
      known ||= resolve('/x', to) === resolve('/y', to);
      dir = resolve(dir, to);
      continue;
    }
    const next = parts?.[i + 1]?.piped ? texts[i + 1]! : '';
    const feeds = FEEDS.test(next);
    const names = !!parts && !SUBSTITUTION.test(text) && !feeds && (NAMES_ONLY.test(text) || (FIND.test(text) && !FIND_ACTS.test(text)));
    if (names) continue;
    // findstr /s 的 *.* 是「搜哪些文件」，按递归搜索另判
    for (const file of namedFiles(sweeps(text, next) === 'findstr' ? readable(text).replace(/[*?]/g, '') : readable(text), dir, known, ctx, all)) read.add(file);
    const found = sweepOf(text, next, dir, ctx, all);
    if (found) sweep ??= found;
  }
  return read.size > 0 ? { kind: 'read', files: [...read] } : sweep;
}

/** 去掉这一段里不是「要读的文件」的部分：重定向写出去的目标、交给程序自己用的 --env-file、搜索的内容、复制的目标。 */
function readable(text: string): string {
  let rest = text.replace(/(?:[12&]?>>?)\s*(?:"[^"]*"|'[^']*'|[^\s;|&]+)/g, ' ');
  if (!PRINTS_ENV.test(rest)) rest = rest.replace(ENV_FILE, ' ');
  const search = rest.match(SEARCHES)?.[0];
  if (!search && !COPIES.test(rest)) return rest;
  const words = wordsOf(rest.slice(search?.length ?? 0));
  if (!search) return words.slice(0, -1).join(' ');
  // -e / -Pattern 点明了内容时去掉它的值，否则去掉第一个操作数；-f 的值是文件，留着
  const named = words.findIndex((w) => /^(?:-e|--regexp|-Pattern)$/i.test(w));
  const at = named >= 0 ? named + 1 : words.some((w) => /^(?:--regexp=|\/c:)/i.test(w)) ? -1 : words.findIndex((w) => !/^(?:-|\/[a-z]+$)/i.test(w));
  return words.filter((w, i) => i !== at && !/^(?:--(?:include|exclude|exclude-dir|glob|regexp)=|\/c:)/i.test(w) && !/^(?:-g|--glob|--include|--exclude|--exclude-dir|-Include|-Exclude|-Filter)$/i.test(words[i - 1] ?? '')).join(' ');
}

/** 一段里写明的、现在存在的敏感文件。 */
function namedFiles(text: string, dir: string, known: boolean, ctx: CredentialContext, all: () => Found): string[] {
  const out: string[] = [];
  const git = /^git(?=\s)/.test(text);
  for (const path of commandWords(text, dir, homedir(), resolve)) {
    if (!ctx.sensitive(path)) continue;
    const at = statSync(path, { throwIfNoEntry: false });
    // git show HEAD:.env 读的是历史里的，现在在不在都算
    if (at?.isFile() || git) out.push(path);
    // 不知道现在在哪个目录：项目里有同样结尾的文件就算
    else if (!known) out.push(...all().files.filter((f) => f.replace(/\\/g, '/').endsWith(`/${relative(dir, path).replace(/\\/g, '/')}`)));
  }
  for (const word of wordsOf(text)) if (globbed(word, ctx.shell)) out.push(...globFiles(unquote(word), dir, ctx.shell).filter(ctx.sensitive));
  return out;
}

/** 这个词 shell（或 PowerShell 的命令）会不会按通配符展开：bash 只看引号外面的；PowerShell 引号里的 * ? [ 也算，带空白的是程序正文，不算。 */
function globbed(word: string, shell: CommandShell | undefined): boolean {
  if (shell === 'posix') return word !== '{}' && /[*?[{]/.test(word.replace(/"[^"]*"|'[^']*'/g, ''));
  return !/\s/.test(word) && /[*?[]/.test(word);
}

/** 通配符（* ? [..] {a,b}）现在匹配到的文件；方括号、花括号按「什么都可能」放宽。bash 的 * 不匹配点开头的，PowerShell 会。 */
function globFiles(pattern: string, dir: string, shell: CommandShell | undefined): string[] {
  const parts = pattern.replace(/\[[^\]]*\]/g, '?').replace(/\{[^}]*\}/g, '*').split(/[\\/]/);
  let found = [parts[0] === '' ? '/' : dir];
  for (const part of parts[0] === '' ? parts.slice(1) : parts) {
    found = found
      .flatMap((base) => (/[*?]/.test(part) ? list(base).filter((n) => globRe(part).test(n) && (shell !== 'posix' || part.startsWith('.') || !n.startsWith('.'))).map((n) => join(base, n)) : [resolve(base, part)]))
      .slice(0, MAX_ENTRIES);
  }
  return found.filter((p) => statSync(p, { throwIfNoEntry: false })?.isFile());
}

const list = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};
/** 文件名的通配（带 {a,b}）；不分大小写。 */
const globRe = (glob: string): RegExp =>
  new RegExp(`^${glob.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\{([^}]*)\}/g, (_, a: string) => `(?:${a.split(',').join('|')})`).replace(/\*+/g, '.*').replace(/\?/g, '.')}$`, 'i');

/** grep、rg 命令里点名排除的文件和目录；值只认普通的名字和通配，别的写法不动。 */
const EXCLUDES = /(?<=\s)(?:--exclude(?:-dir)?(?:=|\s+)(["']?)[\w.*@+,{}-]+\1|(?:-g|--glob)(?:=|\s+)(["']?)![\w.*@+,{}/-]+\2)(?=\s|$)/g;
export const withoutExcludes = (command: string): string => (/(?:^|[\s;|&])(?:[ef]?grep|rg)\s/.test(command) ? command.replace(EXCLUDES, '').replace(/ {2,}/g, ' ').trim() : command);

type Tool = 'grep' | 'rg' | 'powershell' | 'find' | 'findstr';

/** 递归把一整个目录的内容翻出来的段（grep -r、rg --hidden、findstr /s、Get-ChildItem -Recurse 接着读、find 接着读）。 */
function sweeps(text: string, next: string): Tool | null {
  if (/^[ef]?grep\s/.test(text) && /\s(?:-[a-zA-Z]*[rR][a-zA-Z]*|--(?:dereference-)?recursive)(?=\s|$)/.test(text)) return 'grep';
  if (/^rg\s/.test(text) && /\s(?:--hidden|-[a-zA-Z]*uu[a-zA-Z]*|-\.|--unrestricted\s+--unrestricted)(?=\s|$)/.test(text)) return 'rg';
  if (/^findstr\s/i.test(text) && /\s\/[a-z]*s[a-z]*(?=\s|$)/i.test(text)) return 'findstr';
  if (/^(?:Get-ChildItem|gci|dir|ls)\s/i.test(text) && /\s-r(?:ecurse)?(?=\s|$)/i.test(text) && FEEDS.test(next)) return 'powershell';
  if (FIND.test(text) && (FIND_ACTS.test(text) || FEEDS.test(next))) return 'find';
  return null;
}

/** 命令里的包含、排除条件。 */
function filtersOf(text: string): { include: RegExp[]; exclude: RegExp[] } {
  const include: RegExp[] = [];
  const exclude: RegExp[] = [];
  const add = (to: RegExp[], raw: string) => to.push(...unquote(raw).split(/,(?![^{]*\})/).map((g) => globRe(g.replace(/^(?:\*\*?|\.)[\\/]/, '').replace(/[\\/]\*{0,2}$/, ''))));
  const value = String.raw`("[^"]*"|'[^']*'|\S+)`;
  for (const m of text.matchAll(new RegExp(String.raw`\s(--include|--exclude-dir|--exclude|--glob|--iglob|-g|-Include|-Filter|-Exclude)(?:=|\s+)${value}`, 'gi'))) {
    const raw = unquote(m[2]!);
    if (/exclude/i.test(m[1]!)) add(exclude, raw);
    else if (raw.startsWith('!')) add(exclude, raw.slice(1));
    else add(include, raw);
  }
  for (const m of text.matchAll(new RegExp(String.raw`(\s(?:!|-not))?\s-(?:i?name|path)\s+${value}`, 'g'))) add(m[1] ? exclude : include, m[2]!);
  if (/^findstr\s/i.test(text)) for (const w of wordsOf(text).slice(1)) if (/^\*\.\w+$/.test(w)) add(include, w);
  return { include, exclude };
}

function sweepOf(text: string, next: string, dir: string, ctx: CredentialContext, all: () => Found): CredentialRead | null {
  const tool = sweeps(text, next);
  if (!tool) return null;
  const operands = wordsOf(readable(text)).map(unquote).filter((w) => !w.startsWith('-')).map((w) => resolve(dir, w));
  const dirs = operands.filter((p) => statSync(p, { throwIfNoEntry: false })?.isDirectory());
  return swept(dirs.length > 0 ? dirs : [dir], filtersOf(text), tool, ctx, all);
}

function swept(dirs: string[], { include, exclude }: { include: RegExp[]; exclude: RegExp[] }, tool: Tool, ctx: CredentialContext, all: () => Found): CredentialRead | null {
  const { files, complete } = all();
  const wanted = (file: string) => {
    if (include.length > 0 && !include.some((re) => re.test(basename(file)))) return false;
    return !relative(ctx.root, file).split(/[\\/]/).some((part) => exclude.some((re) => re.test(part)));
  };
  const hits = files.filter((f) => dirs.some((d) => under(d, f)) && wanted(f));
  if (hits.length === 0 && (complete || include.length > 0 || exclude.some((re) => re.test('.env')))) return null;
  const names = [...new Set(hits.length > 0 ? hits.map((f) => (/[\\/]\.git[\\/]/.test(f) ? '.git' : basename(f))) : ['.env*'])].slice(0, 8);
  const option = (n: string) =>
    tool === 'grep' ? (n === '.git' ? '--exclude-dir=.git' : `--exclude='${n}'`) : tool === 'rg' ? `-g '!${n}'` : tool === 'find' ? (n === '.git' ? "-not -path './.git/*'" : `-not -name '${n}'`) : null;
  const options = names.map(option);
  const hint = tool === 'powershell' ? `加上 -Exclude ${names.join(',')}` : tool === 'findstr' ? '把要搜的文件写明（例如 *.ts），或改用 git grep' : `加上 ${options.join(' ')}`;
  return { kind: 'sweep', files: hits, hint };
}

const under = (dir: string, file: string): boolean => {
  const rel = relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && resolve(dir, rel) === resolve(file);
};

/** 读文件的工具：点名的敏感文件；Grep 要看内容（output_mode 是 content）时，目录里会扫到的。只列名字的（Glob、LS）不算。 */
export function toolRead(request: RuntimeApprovalRequest, ctx: CredentialContext): CredentialRead | null {
  const paths = request.readPaths ?? [];
  const files = paths.filter((p) => ctx.sensitive(p) && !statSync(p, { throwIfNoEntry: false })?.isDirectory());
  if (files.length > 0) return { kind: 'read', files };
  let input: Record<string, unknown>;
  try {
    input = JSON.parse(request.detail ?? '') as Record<string, unknown>;
  } catch {
    return null;
  }
  if (input.output_mode !== 'content') return null;
  const dirs = paths.filter((p) => statSync(p, { throwIfNoEntry: false })?.isDirectory());
  if (dirs.length === 0) return null;
  const filters = typeof input.glob === 'string' ? filtersOf(` -g "${input.glob}"`) : { include: [], exclude: [] };
  return swept(dirs, filters, 'rg', ctx, lazy(() => sensitiveFiles(ctx.root, ctx.sensitive)));
}

interface Found {
  files: string[];
  complete: boolean;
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
  for (const line of text.split(/\r?\n/)) {
    if (until) {
      if (line.includes(until)) until = null;
      continue;
    }
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]{0,63})\s*=\s*(.*)$/);
    const value = m?.[2] ?? line;
    if (/-----BEGIN/.test(value) && !/-----END/.test(value)) until = '-----END';
    else if (/^["'`]/.test(value) && !value.slice(1).includes(value[0]!)) until = value[0]!;
    if (m) names.add(m[1]!);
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
 * 看远端地址的点名写法（git remote -v、--verbose、get-url 名字）由宿主先跑一遍：
 * 去掉凭据前后一字不差，说明没有凭据，返回换成 git remote（只列名字）的命令去走别的规则；有凭据的返回去掉凭据后的结果。
 * 别的写法、换了目录或环境变量的、宿主跑不成的返回 null，照旧按读 git 凭据问。
 */
export function remoteLook(command: string, root: string): { command: string } | { redacted: string } | null {
  const plain = command.replace(REMOTE_LOOK, 'git$1 remote');
  if (plain === command || /\bGIT_|\bHOME=|\bexport\b|\$env:|(?:^|[;&|]\s*)(?:cd|pushd|chdir|sl|Set-Location)\s/i.test(command)) return null;
  let out: string;
  try {
    out = execFileSync('git', ['remote', '-v'], { cwd: root, encoding: 'utf8', timeout: 5_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
  const redacted = redactRemote(out);
  // 执行器可能停在子模块里：项目里任何一份 git 配置带凭据，都不按没有凭据算
  if (redacted === out && !gitConfigs(join(root, '.git')).some(hasUrlCredentials)) return { command: plain };
  return { redacted: redacted.trim() };
}
