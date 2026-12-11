import type { OperationKind } from './approval-policy.js';
import { optionValue, shellWords, touchesProvider } from './shell-words.js';

/**
 * 执行器要运行的命令 → 操作类型（纯函数，只看命令文本和工作目录，不采信执行器给的理由）。
 * 整段文本一起匹配，`a && git push` 这类串起来的命令按最危险的那段归类；判断不了的往高处归。
 * 路径是否在 worktree 内由调用方注入（平台相关：Windows 大小写不敏感），这里不碰文件系统。
 */
export interface CommandContext {
  worktree: string;
  /** 执行器报的工作目录；没有时按 worktree 处理。 */
  cwd?: string | undefined;
  isInside(root: string, path: string): boolean;
}

/** git 子命令：`git` 和子命令之间允许带 `-C 目录` 之类的全局参数；可能误伤 commit 信息里的字样，误伤只会多一次审批。 */
const git = (verbs: string) => new RegExp(`\\bgit\\b[^;|&\\n]*?\\s(?:${verbs})\\b`, 'i');
const PUSH = git('push');
const MERGE = git('merge');
const REWRITE_HISTORY = git('rebase|reset');
const INSTALL = /\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|ci)\b|\bpip3?\s+install\b|\bcargo\s+(?:add|install)\b|\bgo\s+(?:get|install)\b|\bwinget\s+install\b|\bchoco\s+install\b/i;
/** 网络下载：下载工具、PowerShell 的 Web cmdlet、拉代码、临时下载执行包。 */
const NETWORK = new RegExp(
  [
    String.raw`\b(?:curl|wget|aria2c|bitsadmin)\b`,
    String.raw`\b(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm|Start-BitsTransfer)\b`,
    String.raw`\bcertutil\b[^;|&\n]*-urlcache`,
    git('clone|fetch|pull').source,
    String.raw`\b(?:pnpm|yarn)\s+dlx\b|\bbunx\b|\bnpx\s+(?:-y|--yes)\b|\bpip3?\s+download\b`,
  ].join('|'),
  'i',
);
/** 大范围删除：递归删除、通配符删除、git clean。 */
const WIDE_DELETE = new RegExp(
  [
    String.raw`\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b`,
    String.raw`\b(?:Remove-Item|ri|del|erase|rm|rmdir|rd)\b[^;|&\n]*(?:\s-Recurse\b|\s/[sS]\b|\*)`,
    String.raw`\bgit\b[^;|&\n]*?\sclean\b`,
    String.raw`\brimraf\b`,
  ].join('|'),
  'i',
);

const STOP = `\\s'"\`;|&<>`;
/**
 * 命令文本里的绝对路径：Windows 盘符路径（前面不能是字母数字，排除 https:// 之类）、UNC 路径、
 * 至少两段的 posix 路径（排除 cmd 的 /c、/s 等开关）。
 */
const ABSOLUTE_PATHS = new RegExp(
  `(?<![A-Za-z0-9])[A-Za-z]:[\\\\/][^${STOP}]*|(?<=^|[\\s'"\`=])\\\\\\\\[^${STOP}]+|(?<=^|[\\s'"\`=])/[^${STOP}/]+/[^${STOP}]*`,
  'g',
);
/** 用 .. 跳出当前目录。 */
const PARENT_ESCAPE = /(?:^|[\s'"`=\\/])\.\.(?:[\\/]|$|[\s'"`])/;
/**
 * 明确指向项目外位置的变量名（2026-12-10 监督线程定）：$名字、${名字} 两种写法都认，不分大小写。
 * 不把任意 $变量 都算外面（for f in …; do cat "$f" 这类会满屏卡片）。
 */
const OUTSIDE_VARS = 'USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|HOMEPATH|HOMEDRIVE|PROGRAMFILES|PROGRAMDATA|SYSTEMROOT|WINDIR|PUBLIC|OLDPWD|PSHOME|PROFILE|XDG_\\w+';
/** 由环境决定的位置（家目录、PowerShell 的 $env: 和 ${env:}、cmd 的 %变量%、上面那些变量），一律当成 worktree 外。 */
const ENV_LOCATION = new RegExp(
  String.raw`(?:^|[\s'"\`=])~(?:[\/]|$|[\s'"\`])|\$HOME\b|\$\{HOME\}|\$env:|\$\{env:|%[A-Za-z_][A-Za-z0-9_]*%|\$(?:${OUTSIDE_VARS})\b|\$\{(?:${OUTSIDE_VARS})\}`,
  'i',
);
/** 开头的可执行文件路径（执行器常把命令包成 `C:\…\powershell.exe -Command …`），不算操作对象。 */
const LEADING_PROGRAM = /^\s*(?:"[^"]+\.exe"|'[^']+\.exe'|\S+\.exe)(?=\s|$)/i;

/** 能通配到 .. 的一段（.* .? .[.] 之类）。 */
const DOT_GLOB = /(?:^|[\\/])\.[*?[]/;

/**
 * 宿主为什么把命令判成 worktree 以外（证据用，只有代码）：cwd 执行器报的工作目录在外面；absolute_path、parent、env_location
 * 原文里有外面的绝对路径、.. 跳出、家目录或环境变量；provider PowerShell 驱动器写法的词；tilde_word ~ 开头的词；dot_glob 能通配到 .. 的一段；
 * dequoted 按 shell 规则去引号拼起来以后才看出来的；option_value -参数:值、--参数=值 的值里才看出来的。
 */
export type OutsideReason = 'cwd' | 'absolute_path' | 'parent' | 'env_location' | 'provider' | 'tilde_word' | 'dot_glob' | 'dequoted' | 'option_value';

/** 一段文本里看出的外面：.. 跳出、环境决定的位置、worktree 外的绝对路径（按这个顺序认第一条）。 */
function pathReason(text: string, ctx: CommandContext): OutsideReason | null {
  if (PARENT_ESCAPE.test(text)) return 'parent';
  if (ENV_LOCATION.test(text)) return 'env_location';
  return (text.match(ABSOLUTE_PATHS) ?? []).some((path) => !ctx.isInside(ctx.worktree, path)) ? 'absolute_path' : null;
}

/**
 * 命令是否涉及 worktree 以外的位置，涉及时给出第一条原因：出现 worktree 外的绝对路径、家目录或环境变量路径，或用 .. 跳出（真实 Codex 实测：越界写文件的路径以参数形式出现）。
 * 原文看一遍，按 shell 规则去引号拼起来的词（cat /e""tc/passwd → /etc/passwd，反斜杠两种读法）再看一遍；
 * 词以 ~ 开头（~- ~+ ~user 也算），或有一段能通配到 ..，也算外面（2026-12-04 监督线程探测）。
 * 第三轮探测：-参数:值 的值一起看；不是 git 的句子里 Env:、HKCU: 这类 PowerShell 驱动器也算外面。
 */
function touchesOutside(command: string, ctx: CommandContext): OutsideReason | null {
  const args = command.replace(LEADING_PROGRAM, '');
  const first = pathReason(args, ctx);
  if (first) return first;
  if (touchesProvider(args)) return 'provider';
  const { words } = shellWords(args);
  const all = [...words, ...words.map(optionValue).filter((v): v is string => v !== null)];
  if (all.some((w) => w.startsWith('~'))) return 'tilde_word';
  if (all.some((w) => DOT_GLOB.test(w))) return 'dot_glob';
  // 去引号的词连同参数值一起看（和只看词再看全部是同一个结果：词那一段看出来的，带上值照样看得出）
  if (pathReason(words.join(' '), ctx)) return 'dequoted';
  return pathReason(all.join(' '), ctx) ? 'option_value' : null;
}

/** classifyCommand 判成 worktree 以外写入时的原因（同样的判断、同样的先后）；不是因为碰到外面时为 null。 */
export function outsideReason(command: string, ctx: CommandContext): OutsideReason | null {
  if (ctx.cwd && !ctx.isInside(ctx.worktree, ctx.cwd)) return 'cwd';
  return touchesOutside(command, ctx);
}

export function classifyCommand(command: string, ctx: CommandContext): OperationKind {
  if (ctx.cwd && !ctx.isInside(ctx.worktree, ctx.cwd)) return 'write_outside_worktree';
  if (PUSH.test(command)) return 'push_remote';
  if (MERGE.test(command)) return 'merge_branch';
  if (REWRITE_HISTORY.test(command)) return 'rewrite_git_history';
  if (touchesOutside(command, ctx)) return 'write_outside_worktree';
  if (INSTALL.test(command)) return 'install_dependencies';
  if (NETWORK.test(command)) return 'network_in_worktree';
  if (WIDE_DELETE.test(command)) return 'delete_in_worktree';
  return 'run_command_in_worktree';
}

/**
 * 跑测试的命令（2026-12-04，只读角色的 Claude 跑它照样由宿主放行）：白名单，和只读判断同一个思路。
 * 常见测试入口开头，后面的参数只许普通词，不碰项目外的路径，不带能换掉要跑的东西、能往别处写、开端口的参数。
 * 不算的结果只是按授权走或问用户，多问几次可以接受。
 */
const TEST_ENTRY =
  /^(?:(?:pnpm|npm|yarn)[ \t]+(?:run[ \t]+)?test(?::[\w-]+)?|npx[ \t]+(?:vitest|jest|mocha|playwright[ \t]+test)|(?<node>node)[ \t]+--test|(?:python\d*[ \t]+-m[ \t]+)?pytest|(?<go>go)[ \t]+test|cargo[ \t]+test|(?<dotnet>dotnet)[ \t]+test|(?<build>mvn|gradlew?)[ \t]+test)(?=[ \t]|$)/i;
/** 普通词：字母、数字和 _ . / : = @ , + -（引号、括号、反斜杠、花括号、通配符、$、%、^、~、! 都不算）。 */
const PLAIN_WORD = /^[\w./:=@,+-]+$/;
/** 能换掉要跑的东西（代码、配置、工作目录、环境）、往别处写、联网或开端口的参数名：去掉开头的横线后按片段认，大小写不敏感。 */
const RISKY_OPTION = new RegExp(
  [
    'exec', 'eval', 'print', 'require', 'import', 'loader', 'preload', 'config', 'prefix', 'cwd', 'dir', 'root', 'init', 'home',
    '(?:^|[-_.])out', 'xml', 'html', 'junit', 'report(?!ers?$)', 'basetemp', 'prof', 'snapshot', 'update', 'write', 'export', 'redirect',
    'shell', 'script', 'node-?options?', 'option', 'plugin', 'package', 'pyargs', 'adapter', 'global(?!s$)', 'cache', 'tmp', 'temp\\b',
    'log', 'file', 'env', 'dest', 'diag', 'debug', 'flags', 'tool', 'define', 'install', 'scan', 'inspect', 'settings', 'ini\\b',
    '(?:^|[-_.])(?:ui|api|open|port|host|watchman)(?:$|[-_.])',
  ].join('|'),
  'i',
);
/** 单横线的短参数（也认连写的值）：-e -p -r -c -C -D -o -O -u -I -Z；dotnet 另加 -s -l -d -a（runsettings、logger、diag、adapter）。 */
const RISKY_SHORT = /^[ecprCDoOuIZ]/;
const DOTNET_SHORT = /^[sldaecprCDoOuIZ]/;
/** go test 只认这些参数（单横线、双横线一样，可以带 =值）；-exec、-toolexec、-vettool、-o、-c、-ldflags、-mod 这些都不在里面。 */
const GO_FLAGS = new Set(['run', 'race', 'count', 'cover', 'cpu', 'parallel', 'timeout', 'short', 'bench', 'benchtime', 'failfast', 'json', 'list', 'skip', 'v']);
/** mvn、gradle 后面多写的词是别的目标或任务（install、deploy、publish、clean），只认这几个参数。 */
const BUILD_ARG = /^(?:-[qBi]|--(?:quiet|batch-mode|info|stacktrace|continue|offline|rerun-tasks)|--tests=[\w.]+)$/;

type TestRunner = 'node' | 'go' | 'dotnet' | 'build' | 'other';

function riskyTestArg(arg: string, runner: TestRunner): boolean {
  if (!PLAIN_WORD.test(arg) || arg.startsWith('@')) return true; // @ 开头在 PowerShell 里是展开变量
  // 项目外的路径：绝对路径（含盘符、file:/// 这类）、有一段是 ..（go 的 ./... 不算）；~ 不是普通词，上面已经不算
  const pieces = arg.split(/[=,@+]/);
  if (pieces.some((p) => /^(?:\/|[a-z]:)|:\//i.test(p) || p.split(/[/:]/).includes('..'))) return true;
  if (runner === 'build') return !BUILD_ARG.test(arg);
  const [head = ''] = arg.split('=');
  // 不带横线的词里有 = 的（mocha -n require=x、dotnet 的 -- RunConfiguration.ResultsDirectory=x）：= 前面按参数名认
  if (!arg.startsWith('-')) return arg.includes('=') && RISKY_OPTION.test(head);
  if (arg === '--') return false;
  const name = head.replace(/^--?/, '');
  if (runner === 'go') return !GO_FLAGS.has(name);
  if (runner === 'node' && name === 'run') return true; // node --run 跑的是 package.json 里的别的脚本
  if (RISKY_OPTION.test(name)) return true;
  return !arg.startsWith('--') && (runner === 'dotnet' ? DOTNET_SHORT : RISKY_SHORT).test(name);
}

/**
 * 跑测试的命令前后可以多出的写法（2026-12-10 第四次探针之后放宽，开关外面的宿主规则）：
 * 开头一个 `cd 目录 &&`：不带引号的目录只许字母（含中文等）、数字和 _ . / : @ + -（反斜杠、花括号、~ 这些 shell 会转义或展开的都不算，
 * Windows 带反斜杠的路径要放在引号里）；带引号的不能以 ~ 开头（PowerShell 的 cd 会展开引号里开头的 ~；中间的 ~ 不展开，Windows 的 8.3 短名
 * RUNNER~1 这类要认，2026-12-11 CI），不能有 $、通配符、反引号、% 变量，不能以反斜杠结尾，双引号里另外不能有 !；
 * 结尾 ` 2>&1`，和 / 或 `; echo 一个词`（词里只有字母数字、_ = : - 和 `$?`，可以带双引号）。别的复合写法照旧不算。
 */
const TEST_CD = /^cd[ \t]+(?:"(?!~)([^"$`*?[\]%!]*[^"$`*?[\]%!\\])"|'(?!~)([^'$`*?[\]%]*[^'$`*?[\]%\\])'|([\p{L}\p{N}_./:@+-]+))[ \t]*&&[ \t]*/u;
const ECHO_WORD = String.raw`(?:[\w=:-]|\$\?)+`;
const TEST_TAIL = new RegExp(String.raw`(?:[ \t]+2>&1)?(?:[ \t]*;[ \t]*echo[ \t]+(?:"${ECHO_WORD}"|${ECHO_WORD}))?[ \t]*$`);

/**
 * 跑测试的命令（isTestCommand 的白名单加上 TEST_CD、TEST_TAIL 两种写法）：是的返回 cd 的目录（没有 cd 为 null），不是的返回 null。
 * cd 的目录在不在这一轮自己的工作目录里由调用方按真实路径判断。
 */
export function testCommandOf(command: string): { cd: string | null } | null {
  if (/[\r\n]/.test(command)) return null; // 第二行就是另一条命令
  let text = command.trim();
  const prefix = TEST_CD.exec(text);
  if (prefix) text = text.slice(prefix[0].length);
  const cd = prefix ? (prefix[1] ?? prefix[2] ?? prefix[3]!) : null;
  if (cd?.startsWith('-')) return null; // cd - 回到上一个目录，cd -P 之类是参数
  const tail = TEST_TAIL.exec(text)!;
  return isTestEntry(text.slice(0, tail.index)) ? { cd } : null;
}

/** 跑测试的命令、而且没有 cd（testCommandOf）。 */
export function isTestCommand(command: string): boolean {
  return testCommandOf(command)?.cd === null;
}

/** 测试入口加普通词参数（12-04 的白名单本体）。 */
function isTestEntry(command: string): boolean {
  const text = command.trim();
  const entry = TEST_ENTRY.exec(text);
  if (!entry) return false;
  const g = entry.groups ?? {};
  const runner: TestRunner = g.node ? 'node' : g.go ? 'go' : g.dotnet ? 'dotnet' : g.build ? 'build' : 'other';
  return text.slice(entry[0].length).split(/[ \t]+/).filter(Boolean).every((a) => !riskyTestArg(a, runner));
}

/**
 * 宿主不经审批直接放行的操作（2026-11-25 / 11-26 已定：Windows 上可写角色「不隔离」，不逐条审批）：
 * 改自己 worktree 里的文件；`commandsAreSandboxEscapes` 为假的执行器（Claude）在 worktree 内跑的普通命令。
 * Codex 用 on-request 时来审批的命令都是要越过沙箱的（例如联网），不在此列，照旧审批。
 */
export function isAutoApproved(operation: OperationKind, executor: { commandsAreSandboxEscapes: boolean }): boolean {
  if (operation === 'write_in_worktree') return true;
  return operation === 'run_command_in_worktree' && !executor.commandsAreSandboxEscapes;
}
