import { fedText } from './fed-text.js';
import { commandLiterals, inlineCode } from './inline-code.js';
import { typographicReadings } from './shell-words.js';
import { startedCommands } from './start-options.js';
import { wrappedScripts } from './user-only.js';
import type { ApprovalContentFields } from '@paldock/contracts';
import {
  BIN_RUNNERS,
  CLOUD_TOOLS,
  CONTAINER_FLAGS,
  CONTAINER_GLOBAL_VALUES,
  CONTAINER_VALUES,
  CONTAINERS,
  CURL_VALUE_SHORTS,
  DB_CLIENTS,
  DB_ENV,
  DB_URL,
  FORGE_LOCAL,
  FORGE_READ,
  FORGE_VALUE_OPTIONS,
  HELP,
  INVOKE_COMMAND_VALUES,
  KEYWORDS,
  MAIL_TOOLS,
  MAIL_VALUES,
  NPM_ALIASES,
  NPM_COMMANDS,
  NPM_CREDENTIALS,
  NPM_PUBLISH,
  NPM_VALUE_OPTIONS,
  PNPM_RECURSIVE,
  PACKAGE_TOOLS,
  PASSES,
  REMOTE_LOGIN,
  REMOTE_TRANSFER,
  RUNNER_OPTIONS,
  RUNNER_SUBS,
  RUNNERS,
  SOCKET_TOOLS,
  SOCKET_VALUES,
  TOOL_RULES,
  WEB_REQUEST_PARAMS,
  YARN_FOREACH_VALUES,
  type Pass,
  type RemoteChangeKind,
  type ToolRule,
} from './remote-change-tables.js';

/**
 * 远程变更（决定 85，Willem 2026-12-14 09:16Z 定的出厂规则，评估开关外面）：发布、部署、远程登录和执行、远程传输、云平台命令行、
 * 凭据变更、带上传或非 GET 的 HTTP 请求、gh / glab 的写操作、往外发邮件。认出来的一律问你：不受项目网络、谁来批、完全访问、角色影响，
 * 从不交协调助手，本任务内也不复用（每次都问）。只认命令文本；藏在脚本、npm run、make 里的认不出（findings 和指南里写明）。
 *
 * 怎么认（按规则，宁可多问）：
 * - 先把续行（行尾的 \ ` ^ 加换行）接起来，把整词的花括号展开（{npm,publish} → npm publish）。
 * - 三种读法各认一遍：原样（Windows 路径的反斜杠留着）、bash（引号外的反斜杠转义下一个字符：s\sh → ssh）、PowerShell / cmd（去掉 ` 和 ^）。
 * - 引号外的 ; & | 换行 ( ) { } 反引号和 $( 分段；每段按 shell 规则去引号切词（n""pm → npm，$'ssh' → ssh）。
 * - 段首跳过变量赋值、shell 关键字（if then do else …、!）、重定向（2>/dev/null、>out）；再跳过包装和转交（表 PASSES：sudo、env、
 *   timeout、watch、corepack、uv run、bundle exec、nvm exec 20 …），值是一整条命令的选项（env -S、su -c、npx -c）再认一遍。
 * - npx、pnpm dlx 这类后面的包当程序；python -m 后面的模块当程序；find -exec 后面、concurrently 的每个参数、-- 后面（git 除外）再认一遍。
 * - 程序名只看文件名，去掉 .exe / .cmd / .bat / .ps1，不分大小写；npm 的子命令按 npm 自己的规则认缩写和别名（npm pu = npm publish）。
 * - bash / sh -c、cmd /c、powershell -Command（-EncodedCommand 按 UTF-16 解开）、eval、iex 里的字符串再认一遍。
 */

export type { RemoteChangeKind } from './remote-change-tables.js';

export interface RemoteChange {
  kind: RemoteChangeKind;
  /** 认出的是哪个程序的哪一步，例如「npm publish」「ssh」（审批卡片和审计里用）。 */
  what: string;
}

/** 给人看的类别名（审批卡片、矩阵）。 */
export const REMOTE_CHANGE_TEXT: Record<RemoteChangeKind, string> = {
  publish: '发布包或镜像',
  deploy: '部署',
  remote_login: '远程登录或在别的机器上执行',
  remote_transfer: '和别的机器传文件',
  cloud: '云平台命令行',
  credentials: '改登录凭据',
  upload: '向网上发送或上传数据',
  forge_write: '改 GitHub / GitLab 上的东西',
  send_message: '往外发邮件或消息',
  remote_database: '连别的机器上的数据库',
};

/** 远程变更的审批内容：说清是哪一类、为什么只能你批（approval-content.ts 要直接给页面用、不能有 import，所以放这里）。 */
export function remoteChangeContent(
  remote: RemoteChange,
  summary: string,
  goal: string,
  who: string,
  reason?: string | null,
): Pick<ApprovalContentFields, 'background' | 'change' | 'impact' | 'askWhy'> {
  return {
    background: `为了：${goal}。${reason ? `\n${who}说：${reason}` : ''}`,
    change: `${who}要运行命令（${REMOTE_CHANGE_TEXT[remote.kind]}）：${summary}`,
    impact: '会改动别的机器、网上的服务或账号里的东西，做了可能撤不回来。',
    askWhy: '远程变更一律由你决定：不交协调助手，也不按「本任务内同范围」记住。',
  };
}

const MAX_DEPTH = 4;

/** 认出一条命令真正运行的程序以后怎么判：word 是命令里写的那个词（program 只剩小写的文件名）。返回 null 接着往下认。 */
type Judge = (program: string, args: readonly string[], env: readonly string[], word: string, walk: Walk) => RemoteChange | null;
/** 一趟辨认：depth 套了几层，posix 是在 bash / sh -c 的字符串里面，judge 是每个程序怎么判。 */
interface Walk {
  depth: number;
  posix: boolean;
  /** 猜的：-- 后面、包管理器的参数里可能是一条命令，也可能只是参数（npm test -- git）。 */
  guessed: boolean;
  /** 内联代码里的字符串常量看不看。 */
  literals: boolean;
  judge: Judge;
  /** 包装后面（或外壳里面）走到的每个程序，包装自己也算。 */
  seen?: (program: string) => void;
}
const deeper = (walk: Walk, posix = walk.posix): Walk => ({ ...walk, depth: walk.depth + 1, posix });
const guess = (walk: Walk): Walk => ({ ...deeper(walk), guessed: true });

/** 命令里真正运行的一个程序：包装（sudo、env、xargs …）、引号、bash -c 和 powershell -Command 都已经剥掉。 */
export interface ProgramCall {
  program: string;
  word: string;
  args: readonly string[];
  /** 命令前面的赋值（NAME=值）。 */
  env: readonly string[];
  /** 在 bash / sh -c 的字符串里面。 */
  posix: boolean;
  /** 猜的，也可能只是别的程序的参数。 */
  guessed: boolean;
}

/** 按远程变更同一套辨认规则，列出命令里运行的每个程序（几种读法各认一遍，会有重复）。literals：内联代码的字符串常量里写着的也算（标成猜的）。 */
export function programsOf(command: string, literals = false): ProgramCall[] {
  const calls: ProgramCall[] = [];
  const judge: Judge = (program, args, env, word, walk) => {
    calls.push({ program, word, args, env: [...env], posix: walk.posix, guessed: walk.guessed });
    return null;
  };
  for (const reading of typographicReadings(command)) scan(reading, { depth: 0, posix: false, guessed: false, literals, judge });
  return calls;
}

const ELEVATES = new Set(['sudo', 'gsudo', 'doas', 'runas', 'su', 'pkexec']);
/** 换成管理员身份的写在包装后面（timeout 30 sudo ls、xvfb-run sudo ls）：能跳过哪些包装和远程变更用同一份表。写在开头的由 userOnly 认。 */
export function elevatesBehind(command: string): boolean {
  let found = false;
  scan(command, { depth: 0, posix: false, guessed: false, literals: false, judge: () => null, seen: (program) => void (found ||= ELEVATES.has(program)) });
  return found;
}

/** 命令里有没有远程变更；有的返回第一处。 */
export function remoteChangeOf(command: string, depth = 0): RemoteChange | null {
  // 原文和弯引号、长横线换成直的两种读法，任何一种认出来就算（scan 自己还会按 shell 规则去引号、去转义再看；2026-12-18 监督线程定）
  for (const reading of typographicReadings(command)) {
    const found = scan(reading, { depth: 0, posix: false, guessed: false, literals: true, judge: classify });
    if (found) return found;
  }
  // 双引号外壳里又有引号的，按切词的规矩分不对：里面那段单独再认一遍
  for (const { script } of depth < 2 ? wrappedScripts(command) : []) {
    const found = remoteChangeOf(script, depth + 1);
    if (found) return found;
  }
  return null;
}

/** 参数可能写在脚本块后面的（Invoke-Command { … } -ComputerName x）：整段文字看。 */
const WHOLE: readonly [RegExp, RemoteChange][] = [
  [/\b(?:Invoke-Command|icm)\b[\s\S]*\s-(?:ComputerName|Cn|Session|HostName|VMName|ContainerId|ConnectionUri|SSHConnection)\b/i, { kind: 'remote_login', what: 'Invoke-Command（远程）' }],
];

function scan(command: string, walk: Walk): RemoteChange | null {
  if (walk.depth > MAX_DEPTH) return null;
  const text = expandBraces(command.replace(/[\\`^]\r?\n/g, ''));
  for (const [pattern, found] of WHOLE) if (pattern.test(text)) return found;
  const readings = [
    { text, escapes: false },
    { text, escapes: true },
    { text: text.replace(/[`^]/g, ''), escapes: false },
  ];
  for (const reading of readings) {
    for (const words of commandsOf(reading.text, reading.escapes)) {
      const found = ofWords(words, walk);
      if (found) return found;
    }
  }
  for (const script of walk.literals ? fedCommands(command) : []) {
    const found = scan(script, guess(walk));
    if (found) return found;
  }
  return null;
}

/** 喂给解释器的正文里可能是一条命令的文字（和 -e、-c 带的代码一样看），和正文里会先跑的替换。 */
export const fedCommands = (command: string): string[] =>
  /<<|\||@["']/.test(command) ? fedText(command, programsOf).flatMap(({ kind, text, runs }) => (kind === 'code' ? (runs ? commandLiterals(text) : []) : kind === 'expands' ? substitutionsIn(text) : [text])) : [];

/** 整词的花括号展开：{npm,publish} → npm publish（a{b,c} 这种半个词的不展开）。 */
const expandBraces = (text: string): string =>
  text.replace(/(^|[\s;&|(])\{([^\s{}'"`$]*,[^\s{}'"`$]*)\}(?=$|[\s;&|)])/g, (_, before: string, body: string) => `${before}${body.split(',').join(' ')}`);

/** 切成一条条命令、每条去引号切词。escapes：引号外的反斜杠转义下一个字符（bash 读法）。 */
function commandsOf(text: string, escapes: boolean): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = '';
  let started = false;
  let quote: string | null = null;
  const endWord = () => {
    if (started) words.push(word);
    word = '';
    started = false;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1] ?? '';
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === '\\' && /["\\$`]/.test(next)) word += text[++i];
      else if (quote === '"' && SUBSTITUTES.test(text.slice(i, i + 2))) {
        const inner = substitution(text, i);
        for (const part of inner.scripts) commands.push(...commandsOf(part, escapes));
        word += text.slice(i, inner.end);
        i = inner.end - 1;
      }
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (ch === '$' && (next === '"' || next === "'")) {
      started = true; // $'…'、$"…" 就是引号
    } else if (escapes && ch === '\\' && next) {
      word += text[++i];
      started = true;
    } else if (separates(ch, next, word)) {
      endWord();
      if (words.length) commands.push(words);
      words = [];
    } else if (/\s/.test(ch)) endWord();
    else {
      word += ch;
      started = true;
    }
  }
  endWord();
  if (words.length) commands.push(words);
  return commands;
}

const SUBSTITUTES = /^(?:\$\((?!\()|`)/;
/** $(cat <<EOF … EOF)：只是一段文字（提交说明常这样写）；定界词没加引号的，里面的替换照样会跑。定界词后面还有别的（| sh、; npm publish）就不只是文字。 */
const HEREDOC_TEXT = /^\$\(\s*cat\s+<<-?\s*(\\|["']?)(\w+)\1?[ \t]*\r?\n([\s\S]*?)\n\s*\2\s*\)/;

/** 双引号里从 at 开始的一处替换（$(…)、`…`）：里面会跑的命令，和它在哪结束。 */
function substitution(text: string, at: number): { scripts: string[]; end: number } {
  const rest = text.slice(at);
  const heredoc = HEREDOC_TEXT.exec(rest);
  if (heredoc) return { scripts: heredoc[1] ? [] : substitutionsIn(heredoc[3]!), end: at + heredoc[0].length };
  const body = /^`((?:[^`\\]|\\.)*)`/s.exec(rest);
  if (body) return { scripts: [body[1]!], end: at + body[0].length };
  let depth = 0;
  let quote = '';
  for (let i = 1; rest[0] === '$' && i < rest.length; i++) {
    const ch = rest[i]!;
    if (ch === '\\' && quote !== "'") i++;
    else if (quote) quote = ch === quote ? '' : quote;
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return { scripts: [rest.slice(2, i)], end: at + i + 1 };
  }
  // 没配对：后面的都当命令看
  return { scripts: [rest.replace(SUBSTITUTES, '')], end: at + 1 };
}

/** 一段文字里的每处替换。 */
function substitutionsIn(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (SUBSTITUTES.test(text.slice(i, i + 2))) {
      const inner = substitution(text, i);
      out.push(...inner.scripts);
      i = inner.end - 1;
    }
  }
  return out;
}

/** 引号外的分段符；重定向里的 & 和 |（2>&1、&>、>|）不算。 */
const separates = (ch: string, next: string, word: string): boolean => {
  if (ch === '&') return !/[<>]$/.test(word) && next !== '>';
  if (ch === '|' && word.endsWith('>')) return false;
  return /[;|\r\n(){}`]/.test(ch) || (ch === '$' && next === '(');
};

/** 程序名：只看文件名，去掉扩展名，小写。 */
const programOf = (word: string): string =>
  word
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(?:exe|cmd|bat|ps1)$/i, '')
    .toLowerCase();

const ASSIGNMENT = /^[A-Za-z_][\w]*=/;
/** PowerShell 把命令的输出存进变量（$r = npm publish）：等号后面照样是一条命令。连着写的（$r=npm publish）见 ofWords。 */
const POWERSHELL_VARIABLE = /^\$[\w:]+$/;
const POWERSHELL_ASSIGNMENT = /^\$[\w:]+\+?=(?=.)/;
const REDIRECT = /^(?:\d+|&)?(?:>>|>&|>\||>|<<<|<<|<&|<>|<)(.*)$/s;

/** 段首可以跳过的词：变量赋值、shell 关键字、重定向（目标没连写的连目标一起跳）。 */
function leading(words: readonly string[], i: number): number {
  const word = words[i]!;
  if (ASSIGNMENT.test(word) || KEYWORDS.has(word)) return 1;
  if (POWERSHELL_VARIABLE.test(word) && /^\+?=$/.test(words[i + 1] ?? '')) return 2;
  const redirect = REDIRECT.exec(word);
  return redirect ? (redirect[1] ? 1 : 2) : 0;
}

/** 跳过包装以后接着认（next），换成另一串词接着认（then：npx 跑的包、python -m 的模块），或者已经有结论（found）。 */
type Skip = { next: number } | { found: RemoteChange | null };
type Step = Skip | { then: readonly string[] };

/** env 是外层已经看到的命令前赋值：一路带到最后认出的程序（DATABASE_URL=… npx prisma db push）。 */
function ofWords(input: readonly string[], walk: Walk, outer: readonly string[] = []): RemoteChange | null {
  const env = [...outer];
  let words = input;
  let i = 0;
  let wrapped = walk.depth > 0;
  while (i < words.length) {
    if (walk.depth > MAX_DEPTH) return null;
    const skip = leading(words, i);
    if (skip) {
      if (ASSIGNMENT.test(words[i]!)) env.push(words[i]!);
      i += skip;
      continue;
    }
    const joined = POWERSHELL_ASSIGNMENT.exec(words[i]!);
    if (joined) {
      [words, i] = [[words[i]!.slice(joined[0].length), ...words.slice(i + 1)], 0];
      continue;
    }
    if (wrapped && !walk.guessed) walk.seen?.(programOf(words[i]!));
    const step = passOf(words, i, walk);
    wrapped = true;
    if (!step) return runAt(words, i, env, walk);
    if ('found' in step) return step.found;
    if ('then' in step) [words, i, walk] = [step.then, 0, deeper(walk)];
    else i = step.next;
  }
  return null;
}

/** 这个词是包装、转交或跑包的：跳过它；不是的返回 undefined。 */
function passOf(words: readonly string[], i: number, walk: Walk): Step | undefined {
  const name = programOf(words[i]!);
  const special = (PYTHON.test(name) ? pythonModule : SPECIAL[name])?.(words, i, walk);
  if (special) return special;
  const pass = PASSES[name];
  if (pass) {
    if (pass.counts) walk.judge(name, words.slice(i + 1), [], words[i]!, walk);
    return passOver(pass, words, i + 1, walk);
  }
  if (RUNNERS.has(name)) return runPackage(words, i + 1, walk);
  const at = firstOperand(words, i + 1, NPM_VALUE_OPTIONS);
  return RUNNER_SUBS[name]?.includes(words[at] ?? '') ? runPackage(words, at + 1, walk) : undefined;
}

function passOver(pass: Pass, words: readonly string[], from: number, walk: Walk): Step | undefined {
  let j = from;
  if (pass.subs) {
    j = firstOperand(words, j, pass.values ?? [], pass.slash);
    const path = pass.subs.map((sub) => sub.split(' ')).find((parts) => parts.every((part, k) => words[j + k] === part));
    if (!path) return undefined;
    j += path.length;
  }
  const options = optionsFrom(words, j, pass, walk);
  if ('found' in options || !pass.skip || options.next >= words.length || !pass.skip.test(words[options.next]!)) return options;
  // 跳过的那个词后面还可以有选项（start "" /wait npm publish）
  return optionsFrom(words, options.next + 1, pass, walk);
}

/** 跳过选项（和选项带的值）；值是一整条命令的（env -S、su -c、npx -c）把值再认一遍；command 里的选项后面剩下的就是命令。 */
function optionsFrom(words: readonly string[], from: number, pass: Pass, walk: Walk): Skip {
  let j = from;
  while (j < words.length && isOption(words[j]!, pass.slash)) {
    const [name, inline] = splitOption(words[j]!);
    if (pass.strings?.includes(name)) return { found: scan(inline ?? words[j + 1] ?? '', deeper(walk)) };
    if (pass.command?.includes(name)) return { next: j + 1 };
    j += inline === undefined && pass.values?.includes(name) ? 2 : 1;
  }
  return { next: j };
}

const isOption = (word: string, slash = false): boolean => word.startsWith('-') || (slash && /^\/\w/.test(word));
const splitOption = (word: string): [string, string | undefined] => {
  const at = word.indexOf('=');
  return word.startsWith('--') && at > 0 ? [word.slice(0, at), word.slice(at + 1)] : [word, undefined];
};

/** 跳过选项（和选项带的值）以后的第一个词的位置。 */
function firstOperand(words: readonly string[], from: number, valueOptions: readonly string[], slash = false): number {
  let i = from;
  while (i < words.length && isOption(words[i]!, slash)) i += valueOptions.includes(words[i]!) ? 2 : 1;
  return i;
}

/** npx 这类：选项以后的第一个包名当程序，后面照常认（npx cross-env X=1 npm publish 也认得）。 */
function runPackage(words: readonly string[], from: number, walk: Walk): Step {
  const options = optionsFrom(words, from, RUNNER_OPTIONS, walk);
  if ('found' in options) return options;
  const spec = words[options.next];
  return spec ? { then: [packageProgram(spec), ...words.slice(options.next + 1)] } : { found: null };
}

/** 包名当程序名：去掉 npm: / jsr:、@版本和 @scope/，几个常见包名换成工具名。 */
function packageProgram(spec: string): string {
  const name = spec.replace(/^(?:npm|jsr):/, '').replace(/(.)@[^@/]*$/, '$1').toLowerCase();
  const bare = name.replace(/^@[^/]+\//, '');
  return PACKAGE_TOOLS[name] ?? PACKAGE_TOOLS[bare] ?? bare.replace(/-cli$/, '');
}

type Special = (words: readonly string[], i: number, walk: Walk) => Step | undefined;

const PYTHON = /^(?:python[\d.]*|py|pypy3?)$/;

/** python -m 模块：模块当程序（python -m twine upload）。-c 的内联脚本认不出。 */
const pythonModule: Special = (words, i, walk) => {
  for (let j = i + 1; j < words.length && words[j]!.startsWith('-'); j++) {
    const word = words[j]!;
    if (word === '-m') return { next: j + 1 };
    if (word.startsWith('-m')) return { then: [word.slice(2), ...words.slice(j + 1)] };
    if (word === '-c') return undefined;
    if (word === '-X' || word === '-W') j++;
  }
  return undefined;
};

/** Start-Process -FilePath x -ArgumentList "a b"：程序和参数拼起来再认。 */
const startProcess: Special = (words, i, walk) => ({
  found: startedCommands(words.slice(i + 1)).map((command) => scan(command, deeper(walk))).find(Boolean) ?? null,
});
/** start 在 PowerShell 里就是 Start-Process，在 cmd 里是另一条命令：没认出来的接着按 cmd 的规矩认。 */
const startEither: Special = (words, i, walk) => {
  const step = startProcess(words, i, walk) as { found: RemoteChange | null };
  return step.found ? step : undefined;
};

/** find -exec / -execdir / -ok / -okdir 后面到 ; 或 + 为止是一条命令；find 自己也算一个。 */
const findExec: Special = (words, i, walk) => {
  for (let j = i + 1; j < words.length; j++) {
    if (!/^-(?:exec|execdir|ok|okdir)$/.test(words[j]!)) continue;
    const end = words.findIndex((w, k) => k > j && /^\\?[;+]$/.test(w));
    const found = ofWords(words.slice(j + 1, end < 0 ? undefined : end), deeper(walk));
    if (found) return { found };
  }
  return undefined;
};

/** concurrently "a" "b"：每个参数是一条命令。 */
const concurrently: Special = (words, i, walk) => {
  for (const command of operands(words.slice(i + 1), ['-n', '--names', '-c', '--prefix-colors', '-p', '--prefix', '-s', '--success', '-m', '--max-processes', '--restart-tries', '--restart-after', '-t', '--timestamp-format'])) {
    const found = scan(command, deeper(walk));
    if (found) return { found };
  }
  return { found: null };
};

/** deno run npm:vercel / jsr:…：包当程序；跑本地文件的认不出。 */
const denoRun: Special = (words, i, walk) => {
  if (!['run', 'x'].includes(words[i + 1] ?? '')) return undefined;
  const at = firstOperand(words, i + 2, ['--config', '-c', '--import-map', '--location', '--cert', '--lock', '--env-file']);
  return /^(?:npm|jsr):/.test(words[at] ?? '') ? runPackage(words, at, walk) : { found: null };
};

/** minikube kubectl -- …：就是 kubectl。 */
const minikube: Special = (words, i) => (words[i + 1] === 'kubectl' ? { then: ['kubectl', ...words.slice(words[i + 2] === '--' ? i + 3 : i + 2)] } : undefined);

const SPECIAL: Record<string, Special> = {
  minikube,
  // . <(…)、. /dev/stdin 是 bash 的 source；别的 . 照旧跳过
  '.': (words, i) => (/^(?:<|\/dev\/stdin)$/.test(words[i + 1] ?? '') ? { then: ['source', ...words.slice(i + 1)] } : undefined),
  command: (words, i) => (/^-[vV]$/.test(words[i + 1] ?? '') ? { found: null } : undefined), // command -v x 是查找，不运行
  'start-process': startProcess,
  saps: startProcess,
  start: startEither,
  find: findExec,
  concurrently,
  deno: denoRun,
};

/** 真正要运行的程序：套了一层 shell 的再认里面；认不出时看 -- 后面（git 的 -- 后面是路径，不看）。 */
function runAt(words: readonly string[], i: number, env: readonly string[], walk: Walk): RemoteChange | null {
  const word = words[i]!;
  const program = programOf(word);
  const args = words.slice(i + 1);
  const dash = args.indexOf('--');
  return (
    nested(program, args, walk) ??
    walk.judge(program, args, env, word, walk) ??
    (dash >= 0 && program !== 'git' ? ofWords(args.slice(dash + 1), guess(walk), env) : null) ??
    binOf(program, args, walk, env) ??
    inContainer(program, args, walk) ??
    // 包装后面整条命令写在一个引号里（runas /user:x "ssh host"、watch "ssh host"）
    (i > 0 && /\s/.test(word) ? scan(words.slice(i).join(' '), deeper(walk)) : null)
  );
}

/** yarn / pnpm / bun 不认识的子命令、run 后面的名字，可能是项目装的程序（yarn vercel --prod、bun run vercel）：当程序再认。 */
function binOf(program: string, args: readonly string[], walk: Walk, env: readonly string[]): RemoteChange | null {
  if (!BIN_RUNNERS.has(program)) return null;
  let at = firstOperand(args, 0, NPM_VALUE_OPTIONS);
  if (program === 'pnpm' && PNPM_RECURSIVE.test(args[at] ?? '')) at = firstOperand(args, at + 1, NPM_VALUE_OPTIONS);
  // yarn workspace <名字> …、yarn workspaces foreach [选项] …：后面照样是 yarn 的子命令或项目里的程序
  if (args[at] === 'workspace') at = firstOperand(args, at + 2, NPM_VALUE_OPTIONS);
  else if (args[at] === 'workspaces' && args[at + 1] === 'foreach') at = firstOperand(args, at + 2, YARN_FOREACH_VALUES);
  const target = args[at] === 'run' || args[at] === 'exec' ? firstOperand(args, at + 1, NPM_VALUE_OPTIONS) : at;
  return args[target] ? ofWords(args.slice(target), guess(walk), env) : null;
}

/**
 * 镜像、服务的名字后面是容器里要跑的命令；--entrypoint 换掉程序的，拼在前面。
 * 连数据库的不算：容器里写的主机多半是旁边那个服务的名字（docker compose exec db psql -h db），分不出是不是别的机器。
 */
function inContainer(program: string, args: readonly string[], walk: Walk): RemoteChange | null {
  if (!CONTAINERS.has(program)) return null;
  let i = firstOperand(args, 0, CONTAINER_GLOBAL_VALUES);
  if (args[i] === 'compose' || args[i] === 'container') i = firstOperand(args, i + 1, CONTAINER_GLOBAL_VALUES);
  if (args[i] !== 'run' && args[i] !== 'exec') return null;
  const names = new Set<number>();
  const tried = new Set<number>();
  const from = (at: number): void => {
    for (let j = at; j < args.length && !tried.has(j); j++) {
      tried.add(j);
      const word = args[j]!;
      if (!word.startsWith('-')) return void names.add(j);
      if (word === '--' || /^--[\w-]+=/.test(word) || CONTAINER_FLAGS.test(word)) continue;
      // 不认得的选项：带值、不带值都试
      if (!CONTAINER_VALUES.includes(word) && word !== '--entrypoint') from(j + 1);
      j++;
    }
  };
  from(i + 1);
  const judge: Judge = (...call) => {
    const found = walk.judge(...call);
    return found?.kind === 'remote_database' ? null : found;
  };
  const entry = args.findIndex((a) => /^--entrypoint(?:=|$)/.test(a));
  for (const at of names) {
    const inner = args.slice(at + 1);
    const program = entry >= 0 && entry < at ? (splitOption(args[entry]!)[1] ?? args[entry + 1]!) : '';
    const found = ofWords(program ? [program, ...inner] : inner, { ...guess(walk), judge });
    if (found) return found;
  }
  return null;
}

/** 套了一层 shell 的：里面的字符串再认一遍。内联代码里的字符串常量也可能是一条命令，按猜的认。 */
function nested(program: string, args: readonly string[], walk: Walk): RemoteChange | null {
  const code = walk.literals ? inlineCode(program, args) : null;
  if (code !== null) {
    for (const text of commandLiterals(code)) {
      const found = scan(text, guess(walk));
      if (found) return found;
    }
    return null;
  }
  if (['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'wsl'].includes(program)) {
    const at = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a) || a === '-e' || a === '--exec');
    if (at >= 0) return scan(args.slice(at + 1).join(' '), deeper(walk, true));
    return program === 'wsl' ? scan(args.filter((a) => !a.startsWith('-')).join(' '), deeper(walk)) : null;
  }
  if (program === 'cmd') {
    const at = args.findIndex((a) => /^\/[ckCK]$/.test(a));
    return at >= 0 ? scan(args.slice(at + 1).join(' '), deeper(walk)) : null;
  }
  if (program === 'powershell' || program === 'pwsh') {
    const encoded = args.findIndex((a) => /^-(?:e|ec|enc|encodedcommand|encodedc\w*)$/i.test(a));
    if (encoded >= 0 && args[encoded + 1]) return scan(utf16Base64(args[encoded + 1]!), deeper(walk));
    const at = args.findIndex((a) => /^-(?:c|command|com\w*)$/i.test(a));
    if (at >= 0) return scan(args.slice(at + 1).join(' '), deeper(walk));
    return scan(args.filter((a) => !a.startsWith('-')).join(' '), deeper(walk));
  }
  // trap '命令' 信号：收到信号时在当前 shell 里跑
  if (program === 'trap') return scan(args.find((a) => !a.startsWith('-')) ?? '', deeper(walk, true));
  if (['eval', 'iex', 'invoke-expression'].includes(program)) return scan(args.join(' '), deeper(walk));
  return null;
}

/** -EncodedCommand 的值：UTF-16LE 的 base64；解不开的当空串（认不出）。 */
function utf16Base64(value: string): string {
  try {
    const bytes = atob(value);
    let out = '';
    for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode(bytes.charCodeAt(i) | (bytes.charCodeAt(i + 1) << 8));
    return out;
  } catch {
    return '';
  }
}

/** 位置参数（跳过选项和选项带的值）。 */
function operands(args: readonly string[], valueOptions: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('-')) out.push(a);
    else if (valueOptions.includes(a)) i++;
  }
  return out;
}

const at = (kind: RemoteChangeKind, what: string): RemoteChange => ({ kind, what });

type Classifier = (program: string, args: readonly string[], env: readonly string[]) => RemoteChange | null;

function classify(program: string, args: readonly string[], env: readonly string[]): RemoteChange | null {
  if (DB_CLIENTS[program]) return database(program, args, env);
  const classifier = CLASSIFIERS[program];
  if (classifier) return classifier(program, args, env);
  const rules = TOOL_RULES[program];
  if (rules) return byRules(program, args, rules);
  const first = args[0];
  if (program.startsWith('git-credential')) return at('credentials', program);
  if (CLOUD_TOOLS.has(program)) return first !== undefined && HELP.has(first) ? null : at('cloud', [program, first].filter(Boolean).join(' '));
  if (REMOTE_LOGIN.has(program)) return program === 'ssh' && args.length === 1 && first === '-V' ? null : at('remote_login', program);
  if (REMOTE_TRANSFER.has(program)) return at('remote_transfer', program);
  if (SOCKET_TOOLS.has(program)) return operands(args, SOCKET_VALUES).length && !args.some((a) => HELP.has(a)) ? at('upload', program) : null;
  if (MAIL_TOOLS.has(program)) return mail(program, args);
  return null;
}

/** 按表认：有 subs 的看子命令路径；没有的整个命令行都算，除了帮助、版本和表里写的本机子命令。 */
function byRules(program: string, args: readonly string[], rules: readonly ToolRule[]): RemoteChange | null {
  const words = operands(args, []).map((w) => w.toLowerCase());
  for (const rule of rules) {
    if (rule.subs) {
      const path = rule.subs.find((sub) => sub.split(' ').every((part, k) => words[k] === part));
      if (path) return at(rule.kind, `${program} ${path}`);
      continue;
    }
    const local = (word: string | undefined) => word !== undefined && (HELP.has(word) || rule.local!.some((l) => (l.endsWith(':') ? word.startsWith(l) : l === word)));
    if (local(args[0]?.toLowerCase()) || local(words[0])) return null;
    return at(rule.kind, [program, words[0]].filter(Boolean).join(' '));
  }
  return null;
}

/** npm 的子命令：先认别名，再认命令和别名里唯一的前缀（npm 自己的规则）。 */
const NPM_NAMES = [...NPM_COMMANDS, ...Object.keys(NPM_ALIASES)];
function npmCommand(word: string): string {
  const exact = NPM_ALIASES[word] ?? (NPM_COMMANDS.includes(word) ? word : undefined);
  if (exact) return exact;
  const hits = NPM_NAMES.filter((name) => name.startsWith(word));
  return hits.length === 1 ? (NPM_ALIASES[hits[0]!] ?? hits[0]!) : word;
}

/** yarn workspace x …、yarn workspaces foreach …、yarn npm …：里面那条按 yarn 再认。 */
function yarnInner(args: readonly string[], at0: number): readonly string[] | null {
  const sub = args[at0];
  if (sub === 'npm') return [...args.slice(at0 + 1)];
  if (sub === 'workspace') return args.slice(firstOperand(args, at0 + 1, []) + 1);
  const foreach = firstOperand(args, at0 + 1, []);
  if (sub === 'workspaces' && args[foreach] === 'foreach') return args.slice(firstOperand(args, foreach + 1, ['--from', '--include', '--exclude', '-j', '--jobs']));
  return null;
}

const npmFamily: Classifier = (program, args) => {
  const first = firstOperand(args, 0, NPM_VALUE_OPTIONS);
  const at0 = program === 'pnpm' && PNPM_RECURSIVE.test(args[first] ?? '') ? firstOperand(args, first + 1, NPM_VALUE_OPTIONS) : first;
  const raw = args[at0]?.toLowerCase();
  if (!raw) return null;
  const inner = program.startsWith('yarn') ? yarnInner(args, at0) : null;
  if (inner) return npmFamily('yarn', inner, []);
  const sub = program === 'npm' ? npmCommand(raw) : raw;
  if (sub === 'tag' && program.startsWith('yarn')) return at('publish', `${program} tag`);
  if (NPM_PUBLISH.has(sub)) return at('publish', `${program} ${sub}`);
  if (NPM_CREDENTIALS.has(sub)) return at('credentials', `${program} ${sub}`);
  // npm config set //registry…/:_authToken=…
  if ((sub === 'config' || sub === 'set') && args.some((a) => /_auth/i.test(a))) return at('credentials', `${program} config（令牌）`);
  return null;
};

/** docker / podman 连的是别的机器：DOCKER_HOST、-H、--context（default 除外）、podman --remote / --connection / --url。 */
const DOCKER_GLOBAL_VALUES = ['--config', '-c', '--context', '-H', '--host', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey', '--connection', '--url', '--identity'];
function dockerRemote(args: readonly string[], env: readonly string[]): string | null {
  if (env.some((e) => /^(?:DOCKER_HOST|CONTAINER_HOST)=(?!unix:|npipe:)./i.test(e))) return 'DOCKER_HOST';
  if (env.some((e) => /^(?:DOCKER_CONTEXT|CONTAINER_CONNECTION)=(?!default$)./i.test(e))) return 'DOCKER_CONTEXT';
  const host = args.findIndex((a) => a === '-H' || a === '--host' || a.startsWith('--host='));
  if (host >= 0 && !/^(?:unix|npipe):/.test(args[host]!.startsWith('--host=') ? args[host]!.slice(7) : (args[host + 1] ?? ''))) return '-H';
  for (let k = 0; k < args.length && args[k]!.startsWith('-'); k++) {
    const [name, inline] = splitOption(args[k]!);
    if (name === '--remote' || name === '-r') return '--remote';
    const value = inline ?? (DOCKER_GLOBAL_VALUES.includes(name) ? args[++k] : undefined);
    if (['-c', '--context', '--connection'].includes(name) && value !== 'default') return '--context';
    if (name === '--url') return '--url';
  }
  return null;
}

const container: Classifier = (program, args, env) => {
  const remote = dockerRemote(args, env);
  if (remote) return at('remote_login', `${program} ${remote}`);
  const words = args.filter((a) => !a.startsWith('-'));
  const [a, b] = words;
  if (a === 'push' || (a && ['image', 'manifest', 'compose', 'plugin'].includes(a) && b === 'push')) return at('publish', `${program} ${a === 'push' ? '' : `${a} `}push`);
  if (a === 'trust' && b === 'sign') return at('publish', `${program} trust sign`);
  if (a === 'stack' && b === 'deploy') return at('deploy', `${program} stack deploy`);
  if (a === 'login' || a === 'logout') return at('credentials', `${program} ${a}`);
  if (a === 'buildx' && (args.includes('--push') || args.some((x) => /^--output=.*push=true/.test(x)) || (b === 'imagetools' && words[2] === 'create'))) return at('publish', `${program} buildx --push`);
  if (a === 'build' && args.includes('--push')) return at('publish', `${program} build --push`);
  return null;
};

const terraform: Classifier = (program, args) => {
  const lower = args.map((a) => a.toLowerCase());
  const change = lower.find((a) => ['apply', 'destroy', 'import', 'refresh', 'taint', 'untaint', 'force-unlock', 'login', 'logout'].includes(a));
  if (change) return at(change === 'login' || change === 'logout' ? 'credentials' : 'deploy', `${program} ${change}`);
  if (lower.includes('state') && lower.some((a) => ['rm', 'mv', 'push', 'replace-provider'].includes(a))) return at('deploy', `${program} state`);
  if (lower.includes('workspace') && lower.some((a) => ['new', 'delete'].includes(a))) return at('deploy', `${program} workspace`);
  return null;
};

/** gh / glab：读的（list、view、status…）照旧按联网走；auth 是凭据；api 不是 GET / HEAD 的（没写方法、带字段的按 POST）、别的动作都算写。 */
const forge: Classifier = (program, args) => {
  const words = operands(args, FORGE_VALUE_OPTIONS);
  const [group, action] = words;
  if (!group || FORGE_LOCAL.has(group)) return null;
  if (group === 'auth') return at('credentials', `${program} auth`);
  if (group === 'api') return forgeApi(program, args);
  if (group === 'release' && action && ['create', 'upload', 'edit', 'delete', 'delete-asset'].includes(action)) return at('publish', `${program} release ${action}`);
  if (!action || FORGE_READ.has(action)) return null;
  return at('forge_write', `${program} ${group} ${action}`);
};

function forgeApi(program: string, args: readonly string[]): RemoteChange | null {
  // 方法写了几次的，gh 用最后一次（-X GET … -X POST 是 POST）
  const method = args.findLastIndex((a) => a === '-X' || a === '--method' || a.startsWith('--method=') || /^-X[A-Za-z]/.test(a));
  const value = method < 0 ? 'GET' : /^-X[A-Za-z]/.test(args[method]!) ? args[method]!.slice(2) : args[method]!.includes('=') ? args[method]!.split('=')[1]! : (args[method + 1] ?? '');
  // 明写了 GET / HEAD 的，带字段也是读（字段变成查询参数）；没写方法、带字段的 gh 按 POST 发
  const explicit = method >= 0;
  const fields = args.some((a) => /^(?:-[fF]|--field|--raw-field|--input)(?:=|$)/.test(a) || /^-[fF]./.test(a));
  const reads = /^(?:GET|HEAD)$/i.test(value) && (explicit || !fields);
  return reads ? null : at('forge_write', `${program} api ${explicit ? value.toUpperCase() : 'POST'}`);
}

/** git：凭据（credential、config credential.*）、发邮件（send-email）、lfs / subtree 推送；普通推送、合并照旧按原来的规则。 */
const git: Classifier = (_, args) => {
  const words = operands(args, ['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
  const [a, b] = words;
  if (a === 'credential' || a?.startsWith('credential-')) return at('credentials', `git ${a}`);
  if (a === 'config' && words.some((w) => /^credential\./i.test(w))) return at('credentials', 'git config credential');
  if (a === 'send-email') return at('send_message', 'git send-email');
  return (a === 'lfs' || a === 'subtree') && b === 'push' ? at('remote_transfer', `git ${a} push`) : null;
};

/** curl：上传（-T、-F、-d、--data*、--json，连写的短选项也认：-sST、-sd）或不是 GET / HEAD 的方法（-X POST、-sXPOST、-sSLX DELETE）。 */
const curl: Classifier = (program, args) => {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const found = a.startsWith('--') ? curlLong(a, args[i + 1]) : /^-[a-zA-Z]/.test(a) && !webRequestParam(a) ? curlShorts(a.slice(1), args[i + 1]) : null;
    if (found) return found;
  }
  return webRequest(program, args, []);
};

function curlLong(option: string, next: string | undefined): RemoteChange | null {
  if (/^--(?:upload-file|form|form-string|data(?:-\w+)?|json)(?:=|$)/.test(option)) return at('upload', 'curl（发送数据）');
  const [name, inline] = splitOption(option);
  const method = name === '--request' ? (inline ?? next ?? '') : null;
  return method !== null && !/^(?:GET|HEAD)$/i.test(method) ? at('upload', `curl ${method.toUpperCase()}`) : null;
}

/** 连写的短选项：遇到要值的选项为止，后面连着的（或下一个词）是它的值。 */
function curlShorts(flags: string, next: string | undefined): RemoteChange | null {
  for (let k = 0; k < flags.length; k++) {
    const flag = flags[k]!;
    if (!CURL_VALUE_SHORTS.has(flag)) continue;
    if ('TFd'.includes(flag)) return at('upload', 'curl（发送数据）');
    const value = flags.slice(k + 1) || (next ?? '');
    return flag === 'X' && !/^(?:GET|HEAD)$/i.test(value) ? at('upload', `curl ${value.toUpperCase()}`) : null;
  }
  return null;
}

/** PowerShell 里 curl 是 Invoke-WebRequest 的别名：-TimeoutSec、-OutFile 这类参数名不当 curl 的连写短选项。 */
const webRequestParam = (option: string): boolean => {
  const name = option.slice(1);
  return name.length >= 3 && /^[A-Z][a-z]/.test(name) && WEB_REQUEST_PARAMS.some((p) => p.startsWith(name.toLowerCase()));
};

/** PowerShell 的 Invoke-WebRequest / Invoke-RestMethod：-Method 不是 GET / HEAD、-Body、-InFile、-Form。 */
const webRequest: Classifier = (program, args) => {
  for (let i = 0; i < args.length; i++) {
    const [name, inline] = args[i]!.split(/:(.*)/s) as [string, string | undefined];
    if (/^-(?:Body|Bod|InFile|InF|InFi|InFil|Form|Fo|For)$/i.test(name)) return at('upload', `${program}（发送数据）`);
    if (/^-(?:Method|Met|Meth|Metho|CustomMethod|Cu\w*)$/i.test(name)) {
      const value = inline ?? args[i + 1] ?? '';
      if (!/^(?:GET|HEAD|Default)$/i.test(value)) return at('upload', `${program} ${value.toUpperCase()}`);
    }
  }
  return null;
};

const wget: Classifier = (_, args) => {
  const lower = args.map((a) => a.toLowerCase());
  const sends = lower.some(
    (a, k) => /^--(?:post-data|post-file|body-data|body-file)\b/.test(a) || (/^--method=/.test(a) && !/=(?:get|head)$/.test(a)) || (a === '--method' && !/^(?:get|head)$/.test(lower[k + 1] ?? '')),
  );
  return sends ? at('upload', 'wget（发送数据）') : null;
};

/** HTTPie / xh：方法写在前面（POST、PUT…），或带数据项（a=b、a:=1、@文件、--form）。 */
const httpie: Classifier = (program, args) => {
  const words = args.filter((a) => !a.startsWith('-'));
  if (/^(?:POST|PUT|PATCH|DELETE)$/i.test(words[0] ?? '')) return at('upload', `${program} ${words[0]!.toUpperCase()}`);
  if (args.some((a) => a === '--form' || a === '-f') || words.slice(1).some((w) => /^[^=:@\s]+(?::=|=(?!=)|@)/.test(w))) return at('upload', `${program}（发送数据）`);
  return null;
};

/**
 * 数据库客户端连的是不是别的机器（决定 85，Willem 12:14Z）：主机选项、选项里粘着的连接串、命令前的赋值，psql 族和 mongosh / mongo 还有位置参数，
 * 任何一处不是本机就算；主机写成变量、看不出来的也算（他的原话：无法明确判断的远程操作交给我）；完全没给主机的是本机。
 */
function database(program: string, words: readonly string[], env: readonly string[]): RemoteChange | null {
  const client = DB_CLIENTS[program]!;
  const args = withoutRedirects(words);
  const connection = client.connection ?? [];
  const named = [...client.host, ...connection, ...client.values];
  const hosts = [...envHosts(env), ...optionHosts(args, client.host), ...connectionOptionHosts(args, connection), ...inlineHosts(args, named)];
  if (client.positional) for (const a of operands(args, named)) hosts.push(...positionalHosts(program, a));
  return hosts.some((h) => !isLocalHost(h)) ? at('remote_database', program) : null;
}

/** 重定向和它的目标不是参数（pg_dump app > $OUT 的 $OUT）。 */
function withoutRedirects(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const redirect = REDIRECT.exec(args[i]!);
    if (!redirect) out.push(args[i]!);
    else if (!redirect[1]) i++;
  }
  return out;
}

const VARIABLE = /\$|%\w+%/;
const CONNINFO_HOST = /(?:^|[\s?&])host(?:addr)?\s*=/i;
const isConnection = (value: string): boolean => DB_URL.test(value) || CONNINFO_HOST.test(value);

/** 主机选项的值：-h x、--host x、--host=x、粘连的 -hx；值是连接串的（redis-cli -u、mongo --uri）取里面的主机。 */
const optionHosts = (args: readonly string[], names: readonly string[]): string[] =>
  optionValues(args, names).flatMap((value) => (isConnection(value) || VARIABLE.test(value) ? connectionHosts(value) : [value]));

/** 值可以是连接串的选项（psql -d）：连接串和变量看主机，普通的值是库名。 */
const connectionOptionHosts = (args: readonly string[], names: readonly string[]): string[] =>
  optionValues(args, names).flatMap((value) => (isConnection(value) || VARIABLE.test(value) ? connectionHosts(value) : []));

function optionValues(args: readonly string[], names: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const name = names.find((n) => a === n || (n.startsWith('--') ? a.startsWith(`${n}=`) : a.startsWith(n) && a.length > n.length && !a.startsWith('--')));
    if (name) out.push(a === name ? (args[++i] ?? '') : a.slice(name.length).replace(/^=/, ''));
  }
  return out;
}

/** 别的选项等号后面粘着的连接串（psql --dbname=postgres://…、--dbname="host=…"）；主机选项和带普通值的选项（-v name=value）不看。 */
const inlineHosts = (args: readonly string[], skip: readonly string[]): string[] =>
  args.flatMap((a) => {
    const [name, value] = splitOption(a);
    return value !== undefined && !skip.includes(name) && isConnection(value) ? connectionHosts(value) : [];
  });

/** 位置参数：连接串、conninfo、变量（psql $DB 分不清是库名还是连接串，交给 Willem）；mongosh / mongo 还有不带协议头的地址（db.example.com:27017/app）。 */
function positionalHosts(program: string, arg: string): string[] {
  if (isConnection(arg) || VARIABLE.test(arg)) return connectionHosts(arg);
  const mongo = program === 'mongosh' || program === 'mongo';
  return mongo && !/\.(?:js|mjs|cjs|mongodb)$/i.test(arg) && /[/:.]/.test(arg) ? [arg.split('/')[0]!] : [];
}

/** 写库地址的赋值：PGHOST 这类是主机，DATABASE_URL 这类是连接串。 */
const envHosts = (env: readonly string[]): string[] =>
  env.flatMap((e) => {
    const m = DB_ENV.exec(e);
    return !m ? [] : /URL|URI/.test(m[1]!) ? urlHosts(m[2]!) : [m[2]!];
  });

/** DATABASE_URL、prisma --url 的值：SQLite（file:、sqlite:、普通路径）是本机；数据库连接串看主机；变量、认不出的协议算不是本机。 */
function urlHosts(value: string): string[] {
  if (VARIABLE.test(value)) return [value];
  const path = !/^[a-z][\w+.-]*:/i.test(value) || /^[a-z]:[\\/]/i.test(value);
  if (path || /^(?:file|sqlite):/i.test(value)) return [];
  return isConnection(value) ? connectionHosts(value) : [value];
}

/**
 * 连接串里的主机，全部列出：postgres://u:p@db:5432/x 的 db、mongodb://a,b/x 的 a 和 b、查询参数 ?host= / &hostaddr=、
 * conninfo 的 host= / hostaddr=（可以逗号分开写几台）。写成变量的原样返回（不是本机）。
 */
function connectionHosts(value: string): string[] {
  if (VARIABLE.test(value)) return [value];
  const params = [...value.matchAll(/(?:^|[\s?&])host(?:addr)?\s*=\s*['"]?([^\s&'"]*)/gi)].flatMap((m) => decoded(m[1]!).split(','));
  if (!DB_URL.test(value)) return params;
  // 主机段到 / ? 或 ;（sqlserver://host:1433;database=x）为止；postgres 主机段空着是本机默认（postgresql:///app），由 ?host= 决定
  const authority = value.replace(DB_URL, '').split(/[/?;]/)[0]!.split('@').pop()!;
  const hosts = authority === '' && /^postgres/i.test(value) ? [] : authority.split(',');
  return [...hosts, ...params];
}

const decoded = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/** 本机：localhost、127.0.0.0/8、::1、0.0.0.0、套接字路径，sqlcmd 的 . 、(local)、(localdb)\…；可以带端口、sqlcmd 的 tcp: 前缀和 ,端口。空的看不出来，不算本机。 */
function isLocalHost(raw: string): boolean {
  const host = raw.trim().replace(/^tcp:/i, '').replace(/,\d+$/, '');
  if (host.startsWith('/')) return true;
  const name = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : /^[^:]*:\d+$/.test(host) ? host.split(':')[0]! : host;
  return /^(?:localhost|127(?:\.\d{1,3}){3}|::1|0\.0\.0\.0|\.|\(local\)|\(localdb\)\\.*)$/i.test(name);
}

/** prisma：migrate deploy 一律算；别的子命令只在命令行自己带了非本机的 DATABASE_URL= 或 --url 时算。 */
const prisma: Classifier = (_, args, env) => {
  const words = operands(args, ['--url', '--schema']);
  if (words[0] === 'migrate' && words[1] === 'deploy') return at('remote_database', 'prisma migrate deploy');
  const hosts = [...envHosts(env), ...optionValues(args, ['--url']).flatMap(urlHosts)];
  return hosts.some((h) => !isLocalHost(h)) ? at('remote_database', `prisma ${words.slice(0, 2).join(' ')}`.trim()) : null;
};

/** 带收件人就是发邮件；mail -f 是读邮箱。 */
function mail(program: string, args: readonly string[]): RemoteChange | null {
  if (args.includes('-f') || args.includes('--file')) return null;
  return operands(args, MAIL_VALUES).length || (program === 'msmtp' && args.includes('-t')) ? at('send_message', program) : null;
}

/** Invoke-Command：-ComputerName 这类参数，或者位置参数（第一个位置参数就是机器名：Invoke-Command server01 { … }）。 */
const invokeCommand: Classifier = (_, args) => {
  const remote = args.some((a) => /^-(?:ComputerName|Cn|Session|HostName|VMName|ContainerId|ConnectionUri|SSHConnection)/i.test(a));
  const positional = operands(args.map((a) => (a.startsWith('-') ? a.toLowerCase() : a)), INVOKE_COMMAND_VALUES).length > 0;
  return remote || positional ? at('remote_login', 'Invoke-Command（远程）') : null;
};

const has = (pattern: RegExp, result: RemoteChange): Classifier => (_, args) => (args.some((a) => pattern.test(a)) ? result : null);

const CLASSIFIERS: Record<string, Classifier> = {
  prisma,
  npm: npmFamily,
  pnpm: npmFamily,
  yarn: npmFamily,
  yarnpkg: npmFamily,
  bun: npmFamily,
  poetry: (_, args) =>
    args[0] === 'publish' ? at('publish', 'poetry publish') : args[0] === 'config' && args.some((a) => /^(?:pypi-token|http-basic)\./.test(a)) ? at('credentials', 'poetry config（令牌）') : null,
  docker: container,
  podman: container,
  nerdctl: container,
  mvn: has(/^(?:deploy|deploy:.*|release:.*)$/i, at('publish', 'mvn deploy')),
  mvnw: has(/^(?:deploy|deploy:.*|release:.*)$/i, at('publish', 'mvnw deploy')),
  gradle: has(/^(?::[\w-]+)*:?(?:publish|uploadarchives)/i, at('publish', 'gradle publish')),
  gradlew: has(/^(?::[\w-]+)*:?(?:publish|uploadarchives)/i, at('publish', 'gradlew publish')),
  dotnet: (_, args) => (args[0] === 'nuget' && ['push', 'delete'].includes(args[1] ?? '') ? at('publish', `dotnet nuget ${args[1]}`) : null),
  nuget: (_, args) => {
    const first = args[0]?.toLowerCase() ?? '';
    return ['push', 'delete'].includes(first) ? at('publish', `nuget ${first}`) : first === 'setapikey' ? at('credentials', 'nuget setapikey') : null;
  },
  terraform,
  tofu: terraform,
  terragrunt: terraform,
  gh: forge,
  glab: forge,
  git,
  curl,
  wget,
  'invoke-webrequest': webRequest,
  'invoke-restmethod': webRequest,
  iwr: webRequest,
  irm: webRequest,
  http: httpie,
  https: httpie,
  xh: httpie,
  'invoke-command': invokeCommand,
  icm: invokeCommand,
  'copy-item': has(/^-(?:ToSession|FromSession)/i, at('remote_transfer', 'Copy-Item（远程会话）')),
  cp: has(/^-(?:ToSession|FromSession)/i, at('remote_transfer', 'Copy-Item（远程会话）')),
  copy: has(/^-(?:ToSession|FromSession)/i, at('remote_transfer', 'Copy-Item（远程会话）')),
  cpi: has(/^-(?:ToSession|FromSession)/i, at('remote_transfer', 'Copy-Item（远程会话）')),
  rsync: (_, args) =>
    args.some((a) => !a.startsWith('-') && (/^[^\s\\/:]{2,}:/.test(a) || a.startsWith('rsync://'))) || args.some((a) => /^(?:-e|--rsh)/.test(a)) ? at('remote_transfer', 'rsync（远端）') : null,
  'ssh-keygen': (program) => at('credentials', program),
  'ssh-add': (program) => at('credentials', program),
  cmdkey: (program) => at('credentials', program),
  security: (_, args) => (/^(?:add|delete|set)-/.test(args[0] ?? '') ? at('credentials', `security ${args[0]}`) : null),
  gpg: has(/^--send-keys?$/, at('credentials', 'gpg --send-keys')),
  gpg2: has(/^--send-keys?$/, at('credentials', 'gpg --send-keys')),
  socat: has(/(?:^|[,!])(?:tcp|udp|openssl|ssl|socks|proxy|sctp|dccp)[\w-]*:/i, at('upload', 'socat（连到别的机器）')),
  'electron-builder': (_, args) => {
    const at0 = args.findIndex((a) => a === '--publish' || a === '-p' || a.startsWith('--publish='));
    const value = at0 < 0 ? undefined : args[at0]!.includes('=') ? args[at0]!.split('=')[1] : args[at0 + 1];
    return value !== undefined && value !== 'never' ? at('publish', 'electron-builder --publish') : null;
  },
};
