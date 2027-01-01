import type { OperationKind } from './approval-policy.js';
import { commandReadings, gitCallsOf, gitVerbIsVariable, gitVerbUnknown, typographicReadings, hasConfusableChars, optionValue, shellWords, touchesProvider } from './shell-words.js';
import { cdAlwaysRuns, cdTarget, segments, type ShapeStep } from './delegable-shape.js';
import { remoteChangeOf } from './remote-change.js';
import { installsGlobally } from './system-settings.js';
import { oneSegmentPaths } from './root-paths.js';
import { maskFilterPatterns, type CommandShell } from './filter-patterns.js';
import { maskLiterals } from './text-tools.js';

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
  /** 命令由哪种 shell 解释；不知道就不给，按 bash 处理。 */
  shell?: CommandShell | undefined;
  /**
   * 从 base 起按真实路径（跟随链接，.. 是真实上级）解析 path；解析不了返回 null。
   * 传了它，留在 worktree 里的 .. 才不算碰外面；不传时一出现 .. 就算。
   */
  realPath?(base: string, path: string): string | null;
}

/** git 子命令：`git` 和子命令之间允许带 `-C 目录` 之类的全局参数；可能误伤 commit 信息里的字样，误伤只会多一次审批。 */
const git = (verbs: string) => new RegExp(`\\bgit\\b[^;|&\\n]*?\\s(?:${verbs})\\b`, 'i');
const PUSH = git('push|send-pack');
/** merge-base、merge-tree 只是算，不合并。 */
const MERGES = 'merge(?!-(?:base|tree)\\b)';
const MERGE = git(MERGES);
const REWRITE_HISTORY = git('rebase|reset');
/**
 * 去过引号的读法只认 git 子命令位置上的词（跳过 -C 目录、-c 值、--参数 这些全局参数后的第一个词）：去掉引号以后提交说明里开头的词
 * 也露出来了（git commit -m "push later" 读成 …-m push later），按原文那种宽松写法会误判成推送（2026-12-18 监督线程定）。
 */
const gitVerb = (verbs: string) => new RegExp(String.raw`(?<![\w.-])git(?:\.exe)?(?:\s+-[Cc]\s+\S+|\s+(?!-[Cc]\s)--?[\w-]+(?:=\S+)?)*\s+(?:${verbs})\b`, 'i');
const PUSH_VERB = gitVerb('push|send-pack');
const MERGE_VERB = gitVerb(MERGES);
const REWRITE_VERB = gitVerb('rebase|reset');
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
/** 大范围删除：递归删除、通配符删除、删一批找出来的、git clean。 */
const WIDE_DELETE = new RegExp(
  [
    String.raw`\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b`,
    String.raw`\b(?:Remove-Item|ri|del|erase|rm|rmdir|rd)\b[^;|&\n]*(?:\s-Recurse\b|\s/[sS]\b|\*)`,
    // del 一个目录：删掉里面所有的文件
    String.raw`(?:^|[;&|("'{])\s*(?:del|erase)\s(?:[^;|&\n]*[\s"'])?(?:\.{1,2}|[^\s;|&"']*[\\/])(?=["']?(?:[\s;|&)}]|$))`,
    String.raw`\bfind\s[^;|&\n]*\s-(?:delete|(?:exec|execdir|ok|okdir)\s+(?:\S*\/)?(?:rm|unlink|shred))\b`,
    String.raw`\bxargs\s(?:[^;|&\n]*\s)?(?:\S*\/)?(?:rm|unlink|shred|rimraf)\b`,
    // 引号去掉以后分不清是不是管道（grep "a|rm"）：两边都没有空格的不算
    String.raw`(?:\s\|\s*|\|\s+)(?:(?:%|ForEach-Object|foreach)\s*\{\s*)?(?:Remove-Item|ri|rm|del|erase|rd|rmdir)\b(?!\s*[|"'])`,
    String.raw`\bgit\b[^;|&\n]*?\sclean\b`,
    String.raw`\brimraf\b`,
  ].join('|'),
  'i',
);

const STOP = `\\s'"\`;|&<>`;
/**
 * 命令文本里的绝对路径：Windows 盘符路径（前面不能是字母数字，排除 https:// 之类）、UNC 路径、
 * 至少两段的 posix 路径（排除 cmd 的 /c、/s 等开关）；只有一段的（/tmp、/）要看是哪个程序的参数，见 root-paths.ts。
 */
const ABSOLUTE_PATHS = new RegExp(
  `(?<![A-Za-z0-9])[A-Za-z]:[\\\\/][^${STOP}]*|(?<=^|[\\s'"\`=])\\\\\\\\[^${STOP}]+|(?<=^|[\\s'"\`=])/[^${STOP}/]+/[^${STOP}]*`,
  'g',
);
/** 用 .. 跳出当前目录；C:..\x 是那个盘当前目录的上级，也算。 */
const PARENT_ESCAPE = /(?:^|[\s'"`=\\/]|(?<![A-Za-z0-9])[A-Za-z]:)\.\.(?:[\\/]|$|[\s'"`])/;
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
/**
 * 重定向到空设备不算碰项目外（复审 def22bc C5，监督线程 2026-12-18 定）：目标整段恰好是 /dev/null，前面是 >、>>、2>、2>>、1>、&>
 * （操作符前面是开头、空白或 ; & | (），后面是空白、结尾或 ; & | )。/dev/nullx、/dev/null/../x、/dev/tcp/…、别的路径照旧。
 * 输入重定向 <、0< 同样（2026-12-31 基线第 5 格：node … < /dev/null 被当成项目外写入问了 Willem）。
 * 只用在识别碰外面这一处；只读判定和交协调助手判（readonlyDelegateBlock 传 devNullInside false）这两条放行规则不动。PowerShell 里 2>/dev/null 不是空设备，当前盘有 \dev 目录时会留一个叫 null 的文件（已知限制）。
 */
const TO_DEV_NULL = /(?<![^\s;&|(])(?:2>>|2>|1>|&>|>>|>|0<|<)\s*\/dev\/null(?=$|[\s;&|)])/g;

/** 前后是空白、= 或重定向符号的一个普通词（可以整个带引号），里面有 .. 这一段。 */
const PARENT_WORD = /(?<=^|[\s=<>])(["']?)((?:[A-Za-z]:(?=[\\/]))?(?:[\w.@+-]*[\\/])*\.\.(?:[\\/][\w.@+-]*)*)\1(?=\s|$)/g;
/** 会换目录、又不是 cd 写明目录的写法。 */
const MOVES = /\b(?:cd|chdir|pushd|popd|Set-Location|Push-Location|Pop-Location|sl)\b/i;

/**
 * 留在 worktree 里的 .. 换成普通词（cd packages/a && cat ../../README.md，2026-12-31 监督线程同意一起修）：
 * 跟着 cd 逐段走，每个带 .. 的词按当时的目录解析真实路径，都在 worktree 里才换。
 * 命令里有变量、替换、子 shell，目录跟踪不了，或带 .. 的不是普通词，都原样返回，照旧算外面。
 */
function withoutInnerParents(command: string, ctx: CommandContext): string {
  if (!ctx.realPath || !command.includes('..') || /[$`%(){}*?[\]]/.test(command)) return command;
  const parts = segments(command);
  if (!parts) return command;
  let dir = ctx.cwd ?? ctx.worktree;
  const inside = (path: string) => {
    const real = ctx.realPath!(dir, path.replaceAll('\\', '/'));
    return real !== null && ctx.isInside(ctx.worktree, real) ? real : null;
  };
  const out: string[] = [];
  for (const [i, part] of parts.entries()) {
    const target = cdTarget(part.text);
    if (target === null && MOVES.test(part.text)) return command;
    if (target !== null) {
      const next = cdAlwaysRuns(parts, i) ? inside(target) : null;
      if (next === null) return command;
      dir = next;
    }
    const text = target !== null && target.includes('..') ? 'cd .' : part.text.replace(PARENT_WORD, (word, _quote, path: string) => (inside(path) ? 'x' : word));
    if (PARENT_ESCAPE.test(text)) return command;
    out.push(part.op, text);
  }
  return out.join(' ');
}

function touchesOutside(command: string, ctx: CommandContext, devNullInside = true): OutsideReason | null {
  const located = withoutInnerParents(maskFilterPatterns(command, ctx.shell), ctx);
  const args = (devNullInside ? located.replace(TO_DEV_NULL, ' ') : located).replace(LEADING_PROGRAM, '');
  const first = pathReason(args, ctx);
  if (first) return first;
  if (touchesProvider(args)) return 'provider';
  const { words } = shellWords(args);
  const all = [...words, ...words.map(optionValue).filter((v): v is string => v !== null)];
  if (all.some((w) => w.startsWith('~'))) return 'tilde_word';
  if (all.some((w) => DOT_GLOB.test(w))) return 'dot_glob';
  // 去引号的词连同参数值一起看（和只看词再看全部是同一个结果：词那一段看出来的，带上值照样看得出）
  if (pathReason(words.join(' '), ctx)) return 'dequoted';
  if (pathReason(all.join(' '), ctx)) return 'option_value';
  // 开头程序的完整路径换成文件名（C:\…\cmd.exe 按 cmd 认开关）
  const named = located.replace(LEADING_PROGRAM, (path) => path.replace(/["'\s]/g, '').split(/[\\/]/).pop()!);
  return oneSegmentPaths(named).some((path) => !ctx.isInside(ctx.worktree, path)) ? 'absolute_path' : null;
}

/** 原文和弯引号、长横线换成直的那种读法（typographicReadings）里有一种碰到外面就算；原文没碰到、换过的才碰到的，原因码记 dequoted。 */
function touchesOutsideAny(command: string, ctx: CommandContext, devNullInside = true): OutsideReason | null {
  const [original = '', ...others] = typographicReadings(command);
  return touchesOutside(original, ctx, devNullInside) ?? (others.some((r) => touchesOutside(r, ctx, devNullInside)) ? 'dequoted' : null);
}

/** classifyCommand 判成 worktree 以外写入时的原因（同样的判断、同样的先后）；不是因为碰到外面时为 null。devNullInside false：重定向到 /dev/null 也算外面（放行规则用）。 */
export function outsideReason(command: string, ctx: CommandContext, devNullInside = true): OutsideReason | null {
  if (ctx.cwd && !ctx.isInside(ctx.worktree, ctx.cwd)) return 'cwd';
  return touchesOutsideAny(command, ctx, devNullInside);
}

/** 拦截类规则按三种读法认（2026-12-18 监督线程定）：引号包起来、转义拆开、弯引号和长横线写的都认得出。 */
export function classifyCommand(command: string, ctx: CommandContext): OperationKind {
  if (ctx.cwd && !ctx.isInside(ctx.worktree, ctx.cwd)) return 'write_outside_worktree';
  const readings = commandReadings(command);
  const hit = (pattern: RegExp) => readings.some((r) => pattern.test(r));
  // 推送、合并、改历史：原文照旧宽松（会误伤提交说明里的字样，只多一次审批），去过引号的读法只认子命令位置
  const [original = '', ...dequotedReadings] = readings;
  // 再加一种：有顺序地切词找 git 的子命令（全局参数的值带空格、和参数分开写，子命令又加了引号的；监督线程 2026-12-18 复审 71516fc）
  const calls = gitCallsOf(command);
  const gitHit = (loose: RegExp, verb: RegExp, verbs: readonly string[]) =>
    loose.test(original) || dequotedReadings.some((r) => verb.test(r)) || calls.some((c) => verbs.includes(c.verb.toLowerCase()));
  // git stash push 是存暂存，不是推送：把它自己的 push 去掉再看，同一句里另有真的推送照样认得
  const pushLoose = PUSH.test(calls.some((c) => c.verb.toLowerCase() === 'stash') ? original.replace(/\bstash\s+push\b/gi, 'stash') : original);
  if (pushLoose || dequotedReadings.some((r) => PUSH_VERB.test(r)) || calls.some((c) => ['push', 'send-pack'].includes(c.verb.toLowerCase())) || readings.some(gitVerbIsVariable) || calls.some(gitVerbUnknown)) return 'push_remote';
  if (gitHit(MERGE, MERGE_VERB, ['merge'])) return 'merge_branch';
  if (gitHit(REWRITE_HISTORY, REWRITE_VERB, ['rebase', 'reset'])) return 'rewrite_git_history';
  if (touchesOutsideAny(command, ctx)) return 'write_outside_worktree';
  if (hit(INSTALL) || installsGlobally(command)) return 'install_dependencies';
  if (hit(NETWORK)) return 'network_in_worktree';
  if (hit(WIDE_DELETE)) return 'delete_in_worktree';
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
  if (/[\r\n]/.test(command)) return null; // 第二行就是另一条命令（单独的 \r 也算）
  if (hasConfusableChars(command)) return null; // 弯引号、长横线、看不见的字符（2026-12-18 监督线程复审 34f5ebc）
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
export function isTestEntry(command: string): boolean {
  const text = command.trim();
  const entry = TEST_ENTRY.exec(text);
  if (!entry) return false;
  const g = entry.groups ?? {};
  const runner: TestRunner = g.node ? 'node' : g.go ? 'go' : g.dotnet ? 'dotnet' : g.build ? 'build' : 'other';
  return text.slice(entry[0].length).split(/[ \t]+/).filter(Boolean).every((a) => !riskyTestArg(a, runner));
}

/** 交协调助手判的只读角色命令最长多少字（决定 83）：再长就问你，不让它只看前一半就放行。 */
export const READONLY_DELEGATE_MAX = 2000;
/** 交给席位代批的请求，内容最多这么长：唤醒里要能给全文，更长的直接问用户。 */
export const DELEGATE_SHOWN_MAX = 3500;
/** 审批内容里接在请求后面的执行器自述。请求本身带着这几个字的不交席位：分不清哪一段是真的命令。 */
export const REASON_MARK = '\n理由（执行器自述）：';

/**
 * 只读角色要跑的命令为什么不交协调助手判（决定 83，2026-12-14 Willem「协调助手来判吧」，评估开关后面）；能交的返回 null。
 * 宿主照旧自己拦或问你的（按这个顺序认第一类；认得宽，误伤只是照旧问你）：
 * - too_long 超过 READONLY_DELEGATE_MAX；hidden 有 HIDDEN_CHARS 里的字符（看到的和执行的可能不是一回事）；remote 远程变更（决定 85，remoteChangeOf）；
 * - outside 碰到工作目录以外（outsideReason 有任何一条）；git_history 推送、合并、改写历史；
 * - install 装依赖（classifyCommand 认的，加临时装包运行的 npx、npm exec，deno / bun 的 npm: jsr:）；
 * - network 联网（classifyCommand 认的，加网址、ssh 之类，脚本里的 fetch、联网模块）；
 * - delete 删除（单个文件也算）；git 命令里（含脚本字符串里）出现 git 这个词（只读的 git 命令走只读放行，到不了这里）；
 * - message 往外发消息；env 读环境变量（process.env、os.environ、os.getenv：里面可能有密钥，读出来再打印）；write 认得出的写（重定向到文件、tee、sed -i、mv、cp、mkdir、Set-Content，脚本里的 writeFile、open(…, 'w') 之类）；
 * - system 系统类（提权、结束进程、关机、注册表 / 计划任务、容器、另起进程、放到后台）；
 * - indirect 看不到实际执行的内容（eval、Invoke-Expression、source、单引号以外的 $( ) 和反引号、脚本里另起程序、require / import 不是字面量、
 *   process.binding / dlopen、__import__、importlib、ctypes、getattr(、globalThis[）。
 * 这是第二层：第一层是 delegableShape（只交认得的形状），两层都过才交。
 * 这条边界只看文本：拼接出来的写法（"ht"+"tps"）认不出；放行以后脚本实际做什么，宿主管不住。敏感路径由调用方另判（要看数据目录）。
 */
export type DelegateBlock = 'too_long' | 'hidden' | 'remote' | 'outside' | 'git_history' | 'install' | 'network' | 'delete' | 'git' | 'message' | 'env' | 'write' | 'system' | 'indirect';

/**
 * 人看不见、或看着和执行的不一样的字符（监督线程 2026-12-14 审 fb6bcf8 补全）：\p{C}（控制、格式含零宽 / 改方向 / 标签字符 U+E0000–E007F、
 * 私用区、未分配）、行和段分隔符、非 ASCII 的空格、变体选择符、看不见的填充字母（U+034F、韩文填充）。中文等正常文字不在里面。
 */
export const HIDDEN_CHARS = /[\p{C}\p{Zl}\p{Zp}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\u034f\u115f\u1160\u3164\uffa0\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;
const HIDDEN_ALL = new RegExp(HIDDEN_CHARS.source, 'gu');

/** 交给协调助手看的旁白（执行器自述的理由）：换行和看不见的字符都换成空格，压成一行。 */
export const visibleLine = (text: string): string => text.replace(HIDDEN_ALL, ' ').replace(/ {2,}/g, ' ').trim();

/** 处在命令位置的词（开头、; & | ( { 之后，do / then / else 之后）：短命令名（cp、md、kill、start）按这个认，免得误认路径里的 .md。 */
const at = (words: string) => new RegExp(String.raw`(?:^|[;&|({]|\b(?:do|then|else)\b)\s*(?:${words})(?=\s|$|;)`, 'i');
/** 去掉引号里的内容（重定向、替换要在引号外面认）；single 为真时只去单引号（双引号里的 $( ) 和反引号照样展开）。 */
const unquoted = (command: string, single = false) => command.replace(single ? /'[^']*'/g : /"(?:[^"\\]|\\.)*"|'[^']*'/g, ' ');

const MORE_INSTALL = [
  /\b(?:npx|pnpx|bunx|pipx|uvx)\b|\bnpm\s+(?:exec|x|link|update|up|upgrade|uninstall|un|rm|remove)\b|\b(?:pnpm|yarn)\s+(?:exec|dlx|up|upgrade|update|remove|rm|link)\b/i,
  /\bpip3?\b|\buv\s+(?:add|pip|sync|tool)\b|\b(?:gem|brew|apt|apt-get|dnf|yum|scoop|Install-Module|Install-Package)\b|\b(?:npm|jsr):/i,
];
const MORE_NETWORK = [
  /[a-z][\w+.-]*:\/\/|\b(?:ssh|scp|sftp|rsync|nc|ncat|telnet|ftp|ping|nslookup|Test-NetConnection|Resolve-DnsName)\b|\bfetch\s*\(/i,
  /\b(?:WebSocket|XMLHttpRequest|EventSource|WebClient|HttpClient|TcpClient|urllib\d?|requests|httpx|aiohttp|socket|ftplib|paramiko|undici|axios|node-fetch)\b|\bhttp\.(?:client|server)\b/i,
  /['"`](?:node:)?(?:https?|http2|net|dgram|tls|dns|got|ws)['"`]/i,
];
const DELETE = /\b(?:rm|rmdir|rd|del|erase|unlink|Remove-Item|ri|rimraf|shred|trash)\b|\b(?:rmSync|rmdirSync|unlinkSync|unlink|rmtree|remove)\s*\(|\s-delete\b/i;
/** 命令里（含脚本字符串里）出现 git 这个词：这条路上一律不交，不靠 git 写命令的清单（config、remote、gc、branch 之类列不全）。 */
const GIT = /\bgit\b/i;
const MESSAGE = /\b(?:gh|glab|hub|mail|mailx|sendmail|msmtp|Send-MailMessage|smtplib|nodemailer|lark|feishu|telegram|slack)\b/i;
/** 重定向到文件：> >> 2> &> 后面不是 &1 这类、不是 /dev/null、$null、NUL；=> >= -> 不算（脚本里的箭头函数和比较）。只在引号外面认。 */
const REDIRECT = /(?<![=>-])(?:\d|&)?>>?(?![>=&])\s*(?!(?:\/dev\/null|\$null|nul)(?:\s|$|;|\|))\S/i;
const WRITE = [
  at(String.raw`tee|mv|move|ren|rename|cp|copy|xcopy|robocopy|truncate|touch|mkdir|md|ln|mklink|patch|unzip|chmod|chown|icacls|attrib|mi|cpi|ni|sc|ac`),
  /\b(?:sed|perl)\b[^;|&]*\s(?:-[a-z]*i|--in-place)/i,
  /\btar\b\s+-?[a-z]*x/i,
  /\b(?:Move-Item|Rename-Item|Copy-Item|New-Item|Set-Content|Add-Content|Clear-Content|Out-File|Export-\w+|Expand-Archive|Compress-Archive)\b/i,
  /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|copyFile|copyFileSync|rename|renameSync|mkdir|mkdirSync|cpSync|write_text|write_bytes|makedirs|symlink|symlinkSync|truncateSync)\b/i,
  /\bopen\s*\([^)]*,\s*(?:mode\s*=\s*)?['"`][^'"`]*[wax+]/i,
  // 监督线程 2026-12-14 第二批：openSync、writeSync、truncate、chmod、chown、utimes、link、fs.cp，python 的 shutil.、os.replace 之类、sqlite3.connect，PowerShell 的 [IO.File]::
  /\b(?:openSync|writeSync|truncate|truncateSync|ftruncate|chmod|chmodSync|chown|chownSync|lchown|utimes|utimesSync|link|linkSync|cp)\s*\(|\bfs\.cp\b/i,
  /\bshutil\.|\bos\.(?:replace|rename|renames|remove|unlink|rmdir|makedirs|mkdir|chmod|chown|link|symlink|truncate|utime)\b|\bsqlite3\.connect\b|\bsetup\.py\b|\[(?:System\.)?IO\.\w+\]::/i,
];
const SYSTEM = [
  at(String.raw`sudo|runas|kill|pkill|killall|taskkill|shutdown|reboot|reg|schtasks|crontab|setx|sc|systemctl|launchctl|start|nohup|disown|docker|podman|kubectl`),
  /\b(?:Stop-Process|Restart-Computer|Stop-Computer|Set-ItemProperty|New-ItemProperty|Set-ExecutionPolicy|Start-Process|Start-Job|Register-ScheduledTask|process\.kill)\b/i,
  /(?<!&)&\s*$/,
];
// new Function 区分大小写：小写的 function 是脚本里普通的函数
const INDIRECT = [
  at(String.raw`source|\.|iex|xargs`),
  // --eval 是 node 的选项（允许的写法），不算 eval
  /(?<![-\w])(?:eval|Invoke-Expression)\b|-EncodedCommand\b|\s-enc\b/i,
  /\bnew\s+Function\b/,
  // 脚本里另起程序（监督线程 2026-12-14 第二批）：child_process、spawn、exec(、execSync、execFile、fork、subprocess、os.system、popen
  /\b(?:child_process|spawn|spawnSync|execSync|execFile|execFileSync|subprocess|popen|Popen|xargs)\b|\b(?:exec|fork)\s*\(|\bos\.(?:system|exec\w*|spawn\w*)\b/i,
  // require( / import( 后面不是引号字面量：加载的是什么看不出来
  /\b(?:require|import)\s*\(\s*(?!['"])/,
  // 监督线程 2026-12-14 第三批：绕开 require / import 加载、按拼出来的名字取属性
  /\bprocess\.(?:binding|_linkedBinding|dlopen)\b|\b__import__\b|\bimportlib\b|\bctypes\b|\bgetattr\s*\(|\bglobalThis\s*\[/,
];
/** 读环境变量（监督线程 2026-12-14 第三批）：里面可能有密钥，读出来再打印就泄露了。 */
const ENV_READ = /\bprocess\.env\b|\bos\.(?:environ|getenv|environb)\b/;

const any = (patterns: readonly RegExp[], text: string) => patterns.some((p) => p.test(text));
/** 引号里的 LF、CRLF、Tab 换成空格（按 delegableShape 分段同样的引号规则：单引号里没有转义，双引号里反斜杠带下一个字符）。 */
function quotedBreaksAsSpaces(command: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const inside = quote !== null;
    if (quote === '"' && ch === '\\' && i + 1 < command.length) {
      out += ch;
      const next = command[++i]!;
      out += next === '\n' || next === '\t' ? ' ' : next;
      continue;
    }
    if (quote ? ch === quote : ch === '"' || ch === "'") quote = quote ? null : ch;
    if (inside && ch === '\r' && command[i + 1] === '\n') {
      out += ' ';
      i++;
    } else out += inside && (ch === '\n' || ch === '\t') ? ' ' : ch;
  }
  return out;
}

export function readonlyDelegateBlock(original: string, ctx: CommandContext, steps: readonly ShapeStep[] = []): DelegateBlock | null {
  if (original.length > READONLY_DELEGATE_MAX) return 'too_long';
  // 引号里的换行（LF、CRLF）和 Tab 是多行内联脚本、程序的正常写法（探针 5），换成空格再查，各类按一行的写法判；
  // 引号外的、单独的 CR 和别的控制字符照旧拦
  const command = quotedBreaksAsSpaces(original);
  if (HIDDEN_CHARS.test(command) || hasConfusableChars(command)) return 'hidden';
  // 远程变更（决定 85，出厂规则）：一律问你，从不交协调助手
  if (remoteChangeOf(command)) return 'remote';
  // 决定 84：第一层认出的文本工具字面量（awk 程序、sed 脚本、grep 模式、分隔符）里的 ~ 和 /正则/ 会被当成家目录和绝对路径；
  // 这些字面量不会被当成路径去读写（读文件只从核对过的文件操作数，getline、system、重定向、w / r 命令都不认），
  // 所以只有「项目外」这一类把它们换成空串再查，别的类都照原文查（steps 是第一层 delegableShape 的结果，单独用这个函数时不传）
  const located = quotedBreaksAsSpaces(maskLiterals(original, steps.flatMap((s) => (s.kind === 'text' ? s.literals : []))));
  if (outsideReason(located, ctx, false)) return 'outside';
  const operation = classifyCommand(located, ctx);
  if (operation === 'push_remote' || operation === 'merge_branch' || operation === 'rewrite_git_history') return 'git_history';
  if (operation === 'install_dependencies' || any(MORE_INSTALL, command)) return 'install';
  if (operation === 'network_in_worktree' || any(MORE_NETWORK, command)) return 'network';
  if (operation === 'delete_in_worktree' || DELETE.test(command)) return 'delete';
  // 第一层按 readOnlyCheck 认成只读的段（只读的 git 子命令、过了 unsafeGit）不算这一类（监督线程 2026-12-14：git status --short && node -e 很自然）；
  // 内联脚本正文、文本工具和别的段里的 git 字样照旧拦
  if (GIT.test(maskLiterals(command, steps.flatMap((s) => (s.kind === 'readonly' ? [s.text] : []))))) return 'git';
  if (MESSAGE.test(command)) return 'message';
  if (ENV_READ.test(command)) return 'env';
  if (REDIRECT.test(unquoted(command)) || any(WRITE, command)) return 'write';
  if (any(SYSTEM, command)) return 'system';
  if (any(INDIRECT, command) || /\$\(|`|<\(/.test(unquoted(command, true))) return 'indirect';
  return operation === 'run_command_in_worktree' ? null : 'outside';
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
