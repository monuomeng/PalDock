import type { Enforcement, GrantAccess, GrantException, GrantOp, GrantTier, ProjectGrant, TaskGrantScope } from '@paldock/contracts';
import type { OperationKind } from './approval-policy.js';
import { maskFilterPatterns, type CommandShell } from './filter-patterns.js';
import { isSystemPowerShell } from './shell-wrapper.js';
import { hasConfusableChars, loneCrAsNewline, msys, optionValue, shellWords, touchesProvider } from './shell-words.js';

/**
 * 项目授权与任务授权（P4-14，2026-11-27 Willem 定）。
 * - 你对整个项目只配置一次：助手可以在哪里工作、需要批准时谁来决定；不再按开发、测试、审阅分别设。
 * - 协调助手派单时从项目授权里给每个子任务划一份范围（任务授权记录）；角色说明、启动参数、宿主审批、团队动态都从这份记录取值。
 * - 换执行器不改范围：范围只来自项目授权和角色，执行器只决定「强制方式」（哪些限制能事前挡住）。
 * 这里只有纯函数和类型；存储在 storage-sqlite，执行在 application。
 */

/** 新项目的默认（2026-11-27 已定）：当前项目 + 协调助手代批，联网可代批。升级来的项目在迁移时写成较严格的一份。 */
export const DEFAULT_PROJECT_GRANT: Omit<ProjectGrant, 'workspaceId' | 'version'> = { access: 'project', approver: 'coordinator', network: 'delegated', externalMcp: [] };

/** 读写角色和只读角色的区别是角色本身的性质（审阅、调研只读），不是你要配置的东西。 */
const READONLY_ROLES = new Set(['reviewer', 'researcher']);

/**
 * 按项目授权和角色算一份任务授权的范围。只读角色和「只读」项目没有写入；
 * 「我来批」时可以代批的一律改为问你；「完全访问」时项目外读写也可以代批，推送、合并、改历史、对外发消息始终问你。
 */
export function deriveScope(
  project: Pick<ProjectGrant, 'access' | 'approver' | 'network'>,
  ctx: { role: string; /** 这一轮本来就是只读的（角色之外的原因）：和只读角色一样没有写入。 */ readonly?: boolean; workspaceMode: 'current' | 'worktree'; cwd: string; projectRoot: string; verify: TaskGrantScope['verify']; artifacts?: TaskGrantScope['artifacts'] },
): TaskGrantScope {
  const readonly = project.access === 'readonly' || ctx.readonly || READONLY_ROLES.has(ctx.role);
  const full = project.access === 'full';
  const tiers: Record<GrantOp, GrantTier> = {
    read: 'allowed',
    write: readonly ? 'ask_user' : 'allowed',
    run_commands: 'allowed',
    inventory_worktrees: 'allowed',
    install_dependencies: readonly ? 'ask_user' : project.network === 'delegated' ? 'delegable' : 'ask_user',
    network: project.network === 'delegated' ? 'delegable' : 'ask_user',
    delete_in_project: readonly ? 'ask_user' : 'delegable',
    read_outside: 'delegable',
    read_sensitive: 'ask_user',
    launch_outside_sandbox: 'ask_user',
    write_outside: full && !readonly ? 'delegable' : 'ask_user',
    push: 'ask_user',
    merge: 'ask_user',
    rewrite_history: 'ask_user',
    send_external: 'ask_user',
    start_process: 'ask_user',
  };
  if (project.approver === 'me') for (const op of Object.keys(tiers) as GrantOp[]) if (tiers[op] === 'delegable') tiers[op] = 'ask_user';
  return {
    role: ctx.role,
    workspaceMode: ctx.workspaceMode,
    cwd: ctx.cwd,
    verify: ctx.verify,
    readDirs: [ctx.projectRoot],
    writeDirs: readonly ? [] : [ctx.cwd],
    tiers,
    network: project.network,
    artifacts: ctx.artifacts ?? [],
  };
}

const STRICTNESS: readonly GrantTier[] = ['allowed', 'delegable', 'ask_user'];

/** 开工时算好的范围按项目现在的授权收紧：每一类取两边更严的；只收紧、不放宽。 */
export function tightenScope(scope: TaskGrantScope, project: Pick<ProjectGrant, 'access' | 'approver' | 'network'>): TaskGrantScope {
  const now = grantScope(project, scope.role);
  const stricter = (a: GrantTier, b: GrantTier) => (STRICTNESS.indexOf(a) >= STRICTNESS.indexOf(b) ? a : b);
  return {
    ...scope,
    tiers: Object.fromEntries((Object.keys(scope.tiers) as GrantOp[]).map((op) => [op, stricter(scope.tiers[op], now.tiers[op])])) as Record<GrantOp, GrantTier>,
    writeDirs: project.access === 'readonly' ? [] : scope.writeDirs,
    network: project.network === 'off' ? 'off' : scope.network,
  };
}

/**
 * 一次审批请求按授权属于哪类操作（P4-15）。在现有分类上补三条：
 * - 只读盘点本仓库已登记的工作树（git worktree list / status / log、Get-Content … 只碰登记过的目录）→ inventory_worktrees；
 * - 只读查看但碰到项目外的路径 → read_outside（敏感路径由调用方再升成 read_sensitive）；
 * - 执行器沙箱外的普通命令（Codex 来审批的命令都是要越过沙箱的）→ launch_outside_sandbox；
 * - 其余按 grantOpOf。
 */
export function grantOpFor(
  operation: OperationKind,
  request: { kind: 'command' | 'file_change' | 'permissions'; command?: string | undefined },
  ctx: { shell?: CommandShell | undefined; sandboxEscape: boolean; worktrees: readonly string[]; isInside(root: string, path: string): boolean },
): GrantOp {
  if (request.kind === 'command') {
    const paths = readOnlyPaths(request.command ?? '', ctx.shell);
    if (paths && isWorktreeInventory(request.command ?? '', ctx.worktrees, ctx.isInside, ctx.shell)) return 'inventory_worktrees';
    // 只读查看但碰到项目外：按项目外读取处理（可以代批），不当成项目外写入
    if (paths && operation === 'write_outside_worktree') return 'read_outside';
    // 每一句都只读、但有变量展开不出来（2026-11-30 Willem 定）：判断不了读的是哪里，交协调助手（按项目外读取分层）
    if (readOnlyCheck(request.command ?? '', ctx.shell).kind === 'uncertain') return 'read_outside';
  }
  if (ctx.sandboxEscape && (operation === 'run_command_in_worktree' || operation === 'run_tests')) return 'launch_outside_sandbox';
  return grantOpOf(operation);
}

/** 管道里的过滤 cmdlet（脚本块在别的分句里单独看）。 */
const PIPELINE_FILTER = /^(?:ForEach-Object|Where-Object|%|\?)$/i;
const OPERAND = `(?:"[^"]*"|'[^']*'|\\$?[\\w.]+)`;
/**
 * $_ / $PSItem 上能调的方法只认这张写死的清单，都不改东西（2026-12-18 监督线程实测：原来允许任意调用，
 * Get-ChildItem … | ForEach-Object { $_.Delete() }、$_.Parent.Delete($true)、$_.Create()、$_.CopyTo(…) 都被当成只读盘点放行了）。
 * 不放 Replace（FileInfo.Replace 会替换文件；字符串替换用 -replace 运算符）。参数只许字符串（双引号里不许 $）、数字、$true / $false / $null。
 */
const READ_METHODS = 'ToString|Trim|TrimStart|TrimEnd|ToLower|ToUpper|Substring|Split|StartsWith|EndsWith|Contains|IndexOf|PadLeft|PadRight|GetType';
const METHOD_ARG = `(?:"[^"$]*"|'[^']*'|-?\\d+(?:\\.\\d+)?|\\$(?:true|false|null)\\b)`;
/** 一段成员访问：清单里的方法调用，或者取属性（后面不许跟括号）。 */
const MEMBER = `\\.(?:(?:${READ_METHODS})\\(\\s*(?:${METHOD_ARG}(?:\\s*,\\s*${METHOD_ARG})*)?\\s*\\)|\\w+\\b(?!\\s*\\())`;
/** 脚本块里只对管道变量做的表达式：$_ / $PSItem 取属性、调清单里的方法、比较、替换、分割；不许赋值。算出来的属性（@{Expression={…}}）也走这里。 */
const PIPELINE_EXPRESSION = new RegExp(
  `^\\$(?:_|PSItem)\\b(?:${MEMBER})*(?:\\s+-(?:replace|ireplace|creplace|like|notlike|match|notmatch|eq|ne|gt|lt|ge|le|split|contains|notcontains|startswith)\\s+${OPERAND}(?:\\s*,\\s*${OPERAND})?)*$`,
  'i',
);
/** 带引号的参数或一个词。 */
const QUOTED_OR_WORD = `(?:"[^"]+"|'[^']+'|\\S+)`;
/** git branch 列表形态允许的选项；--contains 这几个可以带一个 rev，--sort、--format 带一个值。 */
const BRANCH_LIST = `(?:\\s+(?:-[arvl]+|--(?:list|all|remotes|verbose|show-current|column|no-column|color|no-color)|--(?:no-)?(?:contains|merged)(?:=\\S+|\\s+[^\\s-]\\S*)?|--points-at(?:=\\S+|\\s+[^\\s-]\\S*)|--(?:sort|format)(?:=|\\s+)${QUOTED_OR_WORD}))*`;
/** 一串选项和位置参数，别的都不许。 */
const only = (options: string, operand = '[^\\s-]\\S*') => `(?=(?:\\s+(?:${options}|--|${operand}))*\\s*$)`;
const WHEN = '--(?:date|format|pretty|since|until|after|before|author|abbrev)=\\S+';
const READONLY_GIT_MORE = [
  // blame 不带 --contents、--ignore-revs-file、-S（读另外的文件）
  `blame${only(`-[wslftnepMC\\d]+|-L\\s*\\S+|--(?:date|abbrev|since)=\\S+|--(?:line-)?porcelain|--show-(?:name|number|email|stats)|--root|--first-parent`)}`,
  // tag 只认列出来的写法：没有名字，或者写了 -l
  `tag(?=(?:\\s+(?:-n\\d*|--(?:sort|format)=\\S+|--(?:contains|no-contains|merged|no-merged|points-at)(?:=\\S+|\\s+[^\\s-]\\S*)?))*\\s*$|(?:\\s+-n\\d*|\\s+--sort=\\S+)*\\s+(?:-l|--list)(?:\\s+(?:-n\\d*|--(?:sort|format)=\\S+|[^\\s-]\\S*))*\\s*$)`,
  `describe${only('--(?:tags|always|all|long|dirty|exact-match|contains|first-parent)|--(?:abbrev|match|exclude|candidates)=\\S+')}`,
  // 不写 rev 的 shortlog 从标准输入读，会一直等
  `shortlog(?=.*\\s[^\\s-])${only(`-[sne]+|-\\d+|--(?:summary|numbered|email|no-merges|merges|all)|${WHEN}`)}`,
  `reflog${only(`-\\d+|-n\\s*\\d+|--(?:oneline|all|no-abbrev)|${WHEN}`, '(?!(?:expire|delete|drop|write|exists)(?:\\s|$))[^\\s-]\\S*')}`,
  'cat-file(?=\\s+-[pts]\\s+[^\\s-]\\S*\\s*$)',
  `check-ignore${only('-[vnq]+|--(?:verbose|non-matching|quiet|no-index)')}`,
];
/** 只读的 git 子命令（盘点用）；branch 带删除、改名参数的不算。 */
const READONLY_GIT = new RegExp(
  [
    '^git(?:\\.exe)?',
    // 全局参数先认掉再看子命令（2026-12-01 P4-08 F2：Claude 盘点时常带 --no-optional-locks）；-c、--git-dir 这类见 UNSAFE_GIT
    `(?:\\s+-C\\s+${QUOTED_OR_WORD}|\\s+(?:--no-pager|--no-optional-locks|--no-replace-objects|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|-P|--paginate))*`,
    '\\s+(?:',
    [
      'worktree\\s+list',
      'status',
      'log',
      'rev-parse',
      'show',
      'diff',
      'for-each-ref',
      'ls-files',
      'stash\\s+list',
      // 选项按白名单来，认不全的不算（2026-12-31 审查第 22 条）
      ...READONLY_GIT_MORE,
      // git branch 只认列表形态（第四轮探测：-f 挪分支、新建分支、-u、--unset-upstream、--edit-description 都曾被当成只读）：没有位置参数，选项只许 BRANCH_LIST
      `branch(?=${BRANCH_LIST}\\s*$)`,
      // git config 只读形态：带 --get / --get-all / --get-regexp / --get-urlmatch / --list / -l，且没有写参数（含 --file / --local / --global）。
      // 它确实只读（禁止写路径的判断靠这个不直接拒）；第三轮探测定的「所有 git config 都问用户」由宿主的 SENSITIVE_GIT 管
      'config(?=[^;|&<>`]*\\s(?:--get(?:-all|-regexp|-urlmatch)?|--list|-l)\\b)(?![^;|&<>`]*\\s(?:--unset(?:-all)?|--add|--replace-all|--rename-section|--remove-section|-e|--edit)\\b)',
    ].join('|'),
    ')\\b[^;|&<>`]*$',
  ].join(''),
  'i',
);
/**
 * 只读子命令里也会执行别的程序、写文件或换掉仓库位置的 git 参数（2026-12-04 监督线程实测：-c core.fsmonitor=… status、
 * -c diff.external=… diff 真的跑了命令，diff --output 写了文件；--git-dir、--work-tree 让项目外的路径不算进碰到的路径）。
 * 带这些的不算只读。区分大小写：-C 换目录照旧认（目录在不在登记范围里另外判断）。按 shell 规则还原后的词判（见 unsafeGit）。
 */
const UNSAFE_GIT = /(?:^|\s)(?:-c|--config-env|--exec-path|--git-dir|--work-tree|--namespace|--output|--ext-diff|--textconv|--exec|--upload-pack|--open-files-in-pager|-O|--no-index)(?=[\s=]|$)|(?:^|\s)-[cO]\S/;
/** 一个 shell 词（引号、$'…'、$"…"、反斜杠转义连在一起的算一个词）。 */
const SHELL_WORD = /(?:\$'(?:[^'\\]|\\.)*'|\$"[^"]*"|"[^"]*"|'[^']*'|\\.|[^\s"'\\])+/g;
const C_ESCAPES: Readonly<Record<string, string>> = { n: '\n', t: '\t', r: '\r', e: '\x1b', a: '\x07', b: '\b', f: '\f', v: '\v' };
/** bash 的 $'…' 里的转义：\xHH、\NNN、\uHHHH、\n 这类。 */
const ansiC = (body: string) =>
  body.replace(/\\x([0-9a-fA-F]{1,2})|\\([0-7]{1,3})|\\u([0-9a-fA-F]{1,4})|\\(.)/g, (_, hex?: string, oct?: string, uni?: string, ch?: string) =>
    hex ? String.fromCharCode(parseInt(hex, 16)) : oct ? String.fromCharCode(parseInt(oct, 8)) : uni ? String.fromCharCode(parseInt(uni, 16)) : (C_ESCAPES[ch!] ?? ch!),
  );
/** 按 shell 规则还原一个词：$'…'（按转义解码）和 $"…" 去壳、去引号、去反斜杠转义、去 cmd 的 ^。 */
const unshell = (word: string) =>
  word
    .replace(/\$'((?:[^'\\]|\\.)*)'|\$"([^"]*)"|"([^"]*)"|'([^']*)'|\\(.)/g, (_, c?: string, d?: string, q?: string, sq?: string, esc?: string) => (c !== undefined ? ansiC(c) : (d ?? q ?? sq ?? esc ?? '')))
    .replace(/\^/g, '');

/** git 参数名（到 = 或词尾）只许字母、数字和 -（白名单，2026-12-04 监督线程定：黑名单加还原补了三轮还在漏）。 */
const PLAIN_OPTION = /^-[A-Za-z0-9-]*$/;
/** log、blame 看哪几行：-L1,3:文件、-L1,+3。 */
const LINE_RANGE = /^-L\d*(?:,[+-]?\d+)?(?::[\w./-]+)?$/;
/** $ 后面不是变量名（$@ $* $! $# $? $- $$ $0…、$' $"）：特殊参数、引号写法，判断不了展开成什么。 */
const SPECIAL_DOLLAR = /\$(?![A-Za-z_{])/;
/** 只读判断放过的 PowerShell 自动变量；出现在参数里就判断不了参数是什么。 */
const AUTO_VAR = /\$\{?(?:null|true|false|_|PSItem|LASTEXITCODE|\?)\b/i;
/**
 * 会一直等下去的读法（第四轮探测：答复轮会一直卡到超时）：tail -f / -F / --follow、Get-Content -Wait、
 * 一句开头不带参数的 cat / type / Get-Content（接在管道后面的 git log | cat 是读管道，不算）。
 */
const WAITS = /^tail\b.*\s(?:-[A-Za-z0-9]*[fF][A-Za-z0-9]*|--follow\S*)(?=\s|$)|^(?:Get-Content|gc|cat|type)\b.*\s-Wait\b|^(?:Get-Content|gc|cat|type)\s*$/i;
/** 能拼进路径里的写法（第三轮探测：gc .e$null""nv 读到 .env）：$null、$true 这类自动变量，或 $ 紧跟在词里的字符后面。 */
const SPLICED_VAR = /\$\{?(?:null|true|false|_|PSItem)\b|[\w.-]\$/i;

/**
 * git 那一句有没有藏着会跑别的程序、写文件的参数（2026-12-04 监督线程实测 --out$'p'ut、--out\put、--out$@put、--out$!put、续行都绕过过）。
 * 按白名单判，任何一条不满足都不算只读：
 * - 原文以 - 开头的词（单独的 -- 之前），参数名（到 = 或词尾）只能是字母、数字和 -；参数值（= 后面）照旧宽松，但不能带 PowerShell 自动变量；
 * - 原文不以 - 开头、但展开变量或按 shell 规则还原后以 - 开头的词，不算只读（变量里的 --output、$'\x2d…'）；
 * - 单独的 -- 之前有不加引号的通配符（git diff *：目录里有叫 --output=x 的文件就会展开成参数）；
 * - 出现 $ 后面不是变量名的写法（$@ $! $' 之类）。
 * 第二道：还原后带 UNSAFE_GIT 里的参数。参数值里的引号（--format='%h %s'）、-- 之后的路径、Windows 路径的反斜杠不受影响。
 */
function unsafeGit(part: string, expand: (s: string) => string[]): boolean {
  if (SPECIAL_DOLLAR.test(part)) return true;
  const raws: string[] = part.match(SHELL_WORD) ?? [];
  const end = raws.indexOf('--');
  const options = end < 0 ? raws : raws.slice(0, end);
  const bad = options.some((raw) => {
    if (raw.startsWith('-')) return !(LINE_RANGE.test(raw) || PLAIN_OPTION.test(raw.split('=')[0]!)) || AUTO_VAR.test(raw);
    // 不加引号的 * ? [，以及展开、还原后变成参数的
    return /[*?[]/.test(raw.replace(/"[^"]*"|'[^']*'/g, '')) || expand(raw).some((value) => unshell(value).startsWith('-'));
  });
  return bad || UNSAFE_GIT.test(raws.flatMap((raw) => expand(raw).map(unshell)).join(' '));
}

/** 只读的 shell / PowerShell 命令（看文件、列目录、格式化输出）。 */
const READONLY_SHELL = /^(?:Get-Item|Get-ChildItem|Get-Content|Get-Location|Test-Path|Resolve-Path|Select-Object|Select-String|Format-List|Format-Table|Measure-Object|Sort-Object|Out-String|Write-Output|Write-Host|echo|ls|dir|cat|type|gci|gi|gc|pwd|head|tail|wc|stat)(?:\s[^=]*)?$/i;
/**
 * 这些写法可能藏着别的动作（子表达式、调用运算符、重定向、转义、执行字符串），一律不算只读。
 * iex 和改东西的命令名只在单独成词时算：前面紧挨着字母数字、- . / \ : 的是路径或名字的一部分（2026-12-18 云上全量里临时目录 paldock-grant-iEX3g4 被当成 iex，
 * git -C 那个目录的只读盘点判成了不是只读）；iex 后面也要断开（iEX3g4 不算）。
 */
const HIDDEN_ACTION = /[`>]|\$\(|@\(|(?:^|[^&])&(?!&)|(?<![\w./\\:-])(?:iex\b|Invoke-|Start-Process|Set-|New-|Remove-|Move-|Copy-|Rename-|Add-Content|Clear-|Out-File|Tee-Object)/i;
/** 执行器常把命令包成 `"…\powershell.exe" -Command "…"`：取出里面的命令；只认系统自带位置的 PowerShell（isSystemPowerShell）。 */
const WRAPPER = /^\s*(?<program>"[^"]+\.exe"|'[^']+\.exe'|\S+\.exe)\s+(?:-NoProfile\s+|-NonInteractive\s+)*-Command\s+(?:"(?<double>[\s\S]*)"|'(?<single>[\s\S]*)'|(?<bare>[\s\S]*))$/i;
const STRING = /"([^"]*)"|'([^']*)'/g;
const ABSOLUTE = /^(?:[A-Za-z]:)?[\\/]/;
/** 能通配到 .. 的一段（.* .? .[.] 之类）。 */
const DOT_GLOB = /(?:^|[\\/])\.[*?[]/;
const PARENT = /(?:^|[\s'"=\\/])\.\.(?:[\\/]|$|[\s'"])/;

/** 只读判断的结果：readonly 带碰到的绝对路径；uncertain 是每一句都只读、但有变量展开不出来（交协调助手）；no 不是只读。 */
export type ReadOnlyCheck = { kind: 'readonly'; paths: string[] } | { kind: 'uncertain'; reason: string } | { kind: 'no' };

/** bash 赋值：`NAME=值`，值是字面量或已知变量拼起来的（不允许 $(…)、反引号，前面的 HIDDEN_ACTION 已经拦了）。 */
const BASH_ASSIGN = /^([A-Za-z_]\w*)=("[^"]*"|'[^']*'|[^\s'"]*)$/;
/** bash 循环头：`for NAME in 项 …`（do 可能跟在同一句后面，由分句时拆开）。 */
const BASH_FOR = /^for\s+([A-Za-z_]\w*)\s+in\s+(.+)$/;
/** 由环境决定的位置：家目录、环境变量。展开不了也不算「确定不了」，照旧不是只读（可能是凭据）。 */
const ENV_VAR = /\$env:|\$\{?(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|PWD|OLDPWD)\b\}?|%[A-Za-z_]\w*%|(?:^|[\s'"=])~(?:[\\/]|$)/i;
/** 输出一段文字的字符串（PowerShell 里单独一句字符串就是输出）：不带路径分隔符，并且以非字母数字开头或带空格 / 等号，免得在 bash 里被当成要运行的程序。 */
const OUTPUT_STRING = /^(?:"(?:[^"\\/\w][^"\\/]*|[^"\\/]*[\s=][^"\\/]*)"|'(?:[^'\\/\w][^'\\/]*|[^'\\/]*[\s=][^'\\/]*)')$/;

/**
 * 命令是不是只读查看（P4-18 实测：Claude 盘点时写成 PowerShell 循环 `$b='…'; foreach ($w in 'a','b') { git -C "$b/$w" status }`，
 * 或 bash `B=/c/…; for w in a b; do git -C $B/$w status; done`）。只认变量赋值字面量、foreach / for 列表、输出字符串、
 * 只读 git、只读查看命令；变量按赋值展开，循环变量取列表里的每一项，MSYS 盘符路径换成 Windows 写法。
 * 展开后的目标和每一句都能确定是只读才算 readonly（2026-11-30 Willem 定）；每一句都只读但有变量展开不出来是 uncertain。不碰文件系统。
 */
export function readOnlyCheck(raw: string, shell?: CommandShell): ReadOnlyCheck {
  // 弯引号、长横线、看不见的字符：PowerShell 当真用，下面的规则只认直引号和减号，一律不算只读（2026-12-18 监督线程复审 34f5ebc）
  if (hasConfusableChars(raw)) return { kind: 'no' };
  // 过滤块里的正则不是路径，也不能按里面的 | 断句
  const command = maskFilterPatterns(loneCrAsNewline(raw), shell);
  const wrapped = command.match(WRAPPER)?.groups;
  if (wrapped && !isSystemPowerShell(wrapped.program!.replace(/["']/g, ''))) return { kind: 'no' };
  const text = (wrapped ? (wrapped.double ?? wrapped.single ?? wrapped.bare ?? '') : command).trim();
  // 续行（行尾的 \ 或 `）：下一行接在这一句后面，按行拆开就看错了（2026-12-04 实测 git diff --out\⏎put=x）
  if (!text || HIDDEN_ACTION.test(text) || PARENT.test(text) || ENV_VAR.test(text) || /[\\`][ \t]*\r?\n/.test(text)) return { kind: 'no' };
  // 按 shell 规则去引号拼起来再看一遍（2026-12-04 监督线程探测：.''./other 是 ../other，/e""tc 是 /etc）：
  // 跳出上级、家目录和 ~- 这类写法、能通配到 .. 的一段都不算只读；拼出来的绝对路径最后并进碰到的路径
  const dequoted = shellWords(text).words;
  const plain = dequoted.join(' ');
  if (PARENT.test(plain) || ENV_VAR.test(plain) || dequoted.some((w) => w.startsWith('~') || DOT_GLOB.test(w))) return { kind: 'no' };
  // 第三轮探测：Env:、HKCU: 这类 PowerShell 驱动器（不是 git 的句子里）算项目外，不算只读
  if (touchesProvider(text)) return { kind: 'no' };
  const vars = new Map<string, string[]>();
  const unresolved = new Set<string>();
  const expand = (s: string): string[] => {
    let out = [s];
    for (const m of s.matchAll(/\$\{?(\w+)\}?/g)) {
      const values = vars.get(m[1]!.toLowerCase());
      if (!values) continue;
      out = out.flatMap((o) => values.map((v) => o.split(m[0]).join(v)));
    }
    return out.map(msys);
  };
  const paths: string[] = [];
  const literals = (s: string) => {
    for (const m of s.matchAll(STRING)) for (const v of expand(m[1] ?? m[2] ?? '')) if (ABSOLUTE.test(v)) paths.push(v);
    // 不加引号的路径：绝对路径，或以变量开头、展开后是绝对路径的（bash 的 $B/old-dirty）
    for (const m of s.matchAll(/(?<=\s|^)((?:[A-Za-z]:)?[\\/][^\s'";|]+|\$\{?\w+\}?[^\s'";|]*)/g)) for (const v of expand(m[1]!)) if (ABSOLUTE.test(v)) paths.push(v);
  };
  const values = (list: string) => [...list.matchAll(STRING)].flatMap((m) => expand(m[1] ?? m[2] ?? ''));
  /** bash 的循环列表：空格分开的词，可以带引号、可以用变量。 */
  const words = (list: string) => [...list.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].flatMap((m) => expand(m[1] ?? m[2] ?? m[3] ?? ''));
  // 分隔符也留下（单数下标）：判断一句是不是接在管道后面
  const pieces = text.split(/\s*(&&|\|\||;|\||\{|\}|\n)\s*/);
  for (let i = 0; i < pieces.length; i += 2) {
    const raw = pieces[i]!;
    // bash 的 do / done / then：去掉关键字后按普通命令看
    const part = raw.trim().replace(/^(?:do|then|else)\s+/, '');
    if (!part || /^(?:do|done|then|fi|else)$/.test(part)) continue;
    const assign = part.match(/^\$(\w+)\s*=\s*((?:"[^"]*"|'[^']*')(?:\s*,\s*(?:"[^"]*"|'[^']*'))*)$/);
    if (assign) {
      // 赋值本身不碰路径（常见写法是先存公共上级目录），用到变量时再按展开后的路径判断
      vars.set(assign[1]!.toLowerCase(), values(assign[2]!));
      continue;
    }
    const bashAssign = part.match(BASH_ASSIGN);
    if (bashAssign) {
      const value = bashAssign[2]!.replace(/^(["'])([\s\S]*)\1$/, '$2');
      vars.set(bashAssign[1]!.toLowerCase(), expand(value));
      continue;
    }
    const loop = part.match(/^foreach\s*\(\s*\$(\w+)\s+in\s+(.+)\)$/i);
    if (loop) {
      const list = loop[2]!.trim();
      const items = /^\$(\w+)$/.test(list) ? (vars.get(list.slice(1).toLowerCase()) ?? null) : /^(?:(?:"[^"]*"|'[^']*')\s*,?\s*)+$/.test(list) ? values(list) : null;
      if (!items) return { kind: 'no' };
      vars.set(loop[1]!.toLowerCase(), items);
      continue;
    }
    const forLoop = part.match(BASH_FOR);
    if (forLoop) {
      vars.set(forLoop[1]!.toLowerCase(), words(forLoop[2]!));
      continue;
    }
    if (OUTPUT_STRING.test(part)) continue;
    // PowerShell 管道里的过滤和改写（2026-12-01 P4-08：Claude 读 .git/config 时用 ForEach-Object { $_ -replace … } 遮盖凭据）：
    // 过滤 cmdlet 本身、以及脚本块里只对 $_ 取属性 / 做比较和替换的表达式算只读（前面已经整段排除了 $( )、重定向、Set- / Remove- 之类）
    if (PIPELINE_FILTER.test(part) || PIPELINE_EXPRESSION.test(part)) continue;
    // 判断是不是只读命令时不看引号里的内容（echo "=== $w" 里的等号不是赋值）
    const bare = part.replace(/"[^"]*"|'[^']*'/g, '""');
    // 第三轮探测：参数位置的 ( 是 PowerShell 表达式（Get-Content ('.e'+'nv')），$ 拼在词里（.e$null""nv）：都判断不了读的是哪里
    if (bare.includes('(') || SPLICED_VAR.test(part) || WAITS.test(bare)) {
      // 管道后面的 cat：只有那句没有参数时才放过（tail -f、-Wait 在哪都算）
      if (!(pieces[i - 1] === '|' && /^(?:Get-Content|gc|cat|type)\s*$/i.test(bare))) return { kind: 'no' };
    }
    if (!READONLY_GIT.test(bare) && !READONLY_SHELL.test(bare)) return { kind: 'no' };
    if (READONLY_GIT.test(bare) && unsafeGit(part, expand)) return { kind: 'no' };
    // 用到没定义的变量（$LASTEXITCODE 这类自动变量除外）就判断不了碰的是哪里
    for (const m of part.matchAll(/\$\{?(\w+)\}?/g)) {
      if (!vars.has(m[1]!.toLowerCase()) && !/^(?:LASTEXITCODE|true|false|null|_|PSItem|\?)$/i.test(m[1]!)) unresolved.add(m[1]!);
    }
    literals(part);
  }
  if (unresolved.size > 0) return { kind: 'uncertain', reason: `变量 ${[...unresolved].map((v) => `$${v}`).join('、')} 展开不出来，判断不了读的是哪里` };
  // PowerShell 的逗号是数组分隔（"a","b" 拼起来是 a,b），按逗号拆开再取
  for (const w of dequoted.flatMap((x) => [x, optionValue(x) ?? '']).flatMap((x) => x.split(','))) if (!w.includes('$') && ABSOLUTE.test(w) && !paths.includes(msys(w))) paths.push(msys(w));
  return { kind: 'readonly', paths };
}

/** 是只读时返回碰到的绝对路径（展开后），否则 null（确定不了的也算 null）。 */
export function readOnlyPaths(command: string, shell?: CommandShell): string[] | null {
  const check = readOnlyCheck(command, shell);
  return check.kind === 'readonly' ? check.paths : null;
}

/** 命令是不是只读盘点：只读 git 或只读查看，碰到的绝对路径都在登记过的工作树（含项目目录）里。 */
export function isWorktreeInventory(command: string, worktrees: readonly string[], isInside: (root: string, path: string) => boolean, shell?: CommandShell): boolean {
  if (worktrees.length === 0) return false;
  const paths = readOnlyPaths(command, shell);
  // 要么是 git 盘点，要么看的是工作树里的具体路径；`echo x` 这类什么都没碰的不算盘点（Codex 来审批它是要越过沙箱）
  if (paths === null || (paths.length === 0 && !/(?<![\w.-])git\b/i.test(command))) return false;
  return paths.every((p) => worktrees.some((root) => isInside(root, p)));
}

/** 命令里有没有上传（把本机内容发出去）：新增上传要重新判断（2026-11-27 已定）。 */
const UPLOAD = /\bcurl\b[^;|&\n]*(?:\s-T\b|\s--upload-file\b|\s-F\b|\s--form\b|\s-d\b|\s--data(?:-binary|-raw)?\b|\s-X\s*(?:POST|PUT)\b)|\b(?:scp|rsync|sftp)\b|\bgh\s+(?:release\s+upload|gist\s+create)\b|\bInvoke-(?:WebRequest|RestMethod)\b[^;|&\n]*-(?:Method\s+(?:Post|Put)|InFile|Body)\b|\b(?:upload|publish)\b/i;
export function hasUpload(command: string): boolean {
  return UPLOAD.test(command);
}

/** 命令要运行的程序：第一个 .exe（或 .app / 可执行脚本）路径；找不到时就是整条命令。 */
export function launchTarget(command: string): string {
  const exe = command.match(/"([^"]+\.(?:exe|app|bat|cmd|ps1))"|'([^']+\.(?:exe|app|bat|cmd|ps1))'|((?:[A-Za-z]:)?[^\s'"]*\.(?:exe|app|bat|cmd|ps1))\b/i);
  return (exe?.[1] ?? exe?.[2] ?? exe?.[3] ?? command).trim();
}

/** 现有的操作分类 → 授权里的操作。 */
export function grantOpOf(operation: OperationKind): GrantOp {
  switch (operation) {
    case 'read':
      return 'read';
    case 'write_in_worktree':
      return 'write';
    case 'run_tests':
    case 'run_command_in_worktree':
      return 'run_commands';
    case 'install_dependencies':
      return 'install_dependencies';
    case 'network_in_worktree':
      return 'network';
    case 'delete_in_worktree':
      return 'delete_in_project';
    case 'push_remote':
      return 'push';
    case 'merge_branch':
      return 'merge';
    case 'rewrite_git_history':
      return 'rewrite_history';
    case 'write_outside_worktree':
    case 'delete_outside_worktree':
    case 'expand_permissions':
      return 'write_outside';
    case 'send_external_message':
      return 'send_external';
  }
}

/** 批过的例外在这一档下还算不算数：你批的一直算；协调助手批的只在这类仍可代批时算（授权收紧成「问我」后不再借它放行）。 */
export const exceptionHonored = (tier: GrantTier, exception: Pick<GrantException, 'decidedBy'>): boolean => exception.decidedBy === 'you' || tier === 'delegable';

/**
 * 一次请求按授权怎么处理：已在范围内 → 宿主放行；有同指纹的例外 → 宿主放行；
 * 可以代批 → 交协调助手（独立协调回合）；其余问你。
 */
export function routeByGrant(scope: TaskGrantScope, exceptions: readonly GrantException[], op: GrantOp, fingerprint: string | null): 'allow' | 'coordinator' | 'user' {
  const tier = scope.tiers[op];
  if (tier === 'allowed') return 'allow';
  // 协调助手代批的例外只在这类操作仍可代批时有效（授权收紧成「问我」后不再借它放行）
  if (fingerprint && exceptions.some((e) => e.op === op && e.fingerprint === fingerprint && exceptionHonored(tier, e))) return 'allow';
  return tier === 'delegable' ? 'coordinator' : 'user';
}

/** 放得最宽的授权：这时还要问你的，就是「按规则总是问你」，和你的设置无关。 */
const WIDEST: Pick<ProjectGrant, 'access' | 'approver' | 'network'> = { access: 'full', approver: 'coordinator', network: 'delegated' };

/** 只看各类操作归谁时的授权范围（不关心目录，预览和规则判断用）。 */
export const grantScope = (project: Pick<ProjectGrant, 'access' | 'approver' | 'network'>, role: string): TaskGrantScope =>
  deriveScope(project, { role, workspaceMode: 'worktree', cwd: '', projectRoot: '', verify: null });

/** 这一类操作不管项目授权怎么设都问你吗（只读角色的写入也算）。 */
export const alwaysAsks = (op: GrantOp, role = 'developer'): boolean => grantScope(WIDEST, role).tiers[op] === 'ask_user';

/**
 * 一类操作为什么这样走（设置页预览和审批卡片「为什么要你决定」共用，AU-07）：
 * 直接做；协调助手按授权判断；按规则总是问你；按你的项目设置问你。
 */
export function routeReason(op: GrantOp, tier: GrantTier, role = 'developer'): string {
  const name = `「${OP_TEXT[op]}」`;
  if (tier === 'allowed') return `${name}助手直接做`;
  if (tier === 'delegable') return `${name}由协调助手按授权判断，拿不准或它不在时直接问你`;
  return alwaysAsks(op, role) ? `${name}按规则总是问你` : `${name}按你的项目设置问你`;
}

export interface GrantAskInput {
  op: GrantOp;
  tier: GrantTier;
  /** 发起的角色（只读角色的写入问你是规则，不是你的设置）；缺省按开发助手。 */
  role?: string;
  goal: string;
  who: string;
  target: string;
  upload: boolean;
  /** 本任务里同类操作批过的例外（范围不同才会走到这里）。 */
  previous: readonly GrantException[];
}

/**
 * 按授权要问你时的结构化内容（AU-06）：背景（为了什么）、改动内容（谁要做什么）、为什么要你决定（含和上次有何不同）、影响。
 * 命令和路径不在这里，放在可展开的详情里。
 */
export function grantContent(input: GrantAskInput): { background: string; change: string; askWhy: string; impact: string } {
  const { why, diff } = grantReasons(input);
  return {
    background: `为了：${input.goal}。`,
    change: `${grantAction(input)}。`,
    askWhy: `${why}；和上次比：${diff}。`,
    impact: `${IMPACT[input.op] ?? '只影响这个任务'}。`,
  };
}

/**
 * 要问你时第一屏的说明（2026-11-27 已定）：为了完成什么、为什么现在要你决定、和上次有何不同、会造成什么影响。
 * 命令和路径不在这里，放在可展开的详情里。
 */
export function grantPurpose(input: GrantAskInput): string {
  const { why, diff } = grantReasons(input);
  const impact = IMPACT[input.op] ?? '只影响这个任务';
  return [`为了：${input.goal}。${grantAction(input)}。`, `为什么现在问你：${why}。`, `和上次比：${diff}。`, `影响：${impact}。`].join('\n');
}

function grantAction(input: GrantAskInput): string {
  return `${input.who}要${OP_TEXT[input.op]}${input.op === 'launch_outside_sandbox' || input.op === 'network' || input.op === 'install_dependencies' ? `（${shortTarget(input.target)}）` : ''}`;
}

function grantReasons(input: GrantAskInput): { why: string; diff: string } {
  // 「问你」的原因和设置页的预览同一句（routeReason，AU-07）；可代批转来的、首次在沙箱外运行，说的是这一次的具体原因
  const why =
    input.tier === 'delegable'
      ? '项目授权里这类操作由协调助手判断，它拿不准或不在时问你'
      : input.op === 'launch_outside_sandbox'
        ? '第一次在沙箱外运行这个程序，按规则要你决定'
        : routeReason(input.op, input.tier, input.role);
  const diff =
    input.previous.length === 0
      ? '本任务里第一次'
      : `和你批过的「${input.previous.at(-1)!.label}」不同：${input.upload ? '新增了上传步骤' : '运行目标、产物或读写范围变了'}，旧授权不能放行`;
  return { why, diff };
}

const IMPACT: Partial<Record<GrantOp, string>> = {
  launch_outside_sandbox: '程序在沙箱外运行，能读写这台电脑上你能访问的文件',
  install_dependencies: '会联网下载并改动依赖目录',
  network: '会联网，可能把请求内容发到外部',
  write_outside: '会改项目外的文件',
  read_sensitive: '助手会看到凭据或密钥',
  push: '远端分支会更新，别人能看到',
  merge: '你的分支会合进改动',
  rewrite_history: '提交历史会被改写，可能丢提交',
  send_external: '消息会发给项目外的人',
  delete_in_project: '项目里的一批文件会被删掉',
  start_process: '程序由 PalDock 启动，任务结束后还在运行，能读写这台电脑上你能访问的文件',
};

function shortTarget(target: string): string {
  const name = target.replaceAll('\\', '/').split('/').pop() ?? target;
  return name.length > 60 ? `${name.slice(0, 57)}…` : name;
}

/** 范围例外给人看的一句话。 */
export function exceptionLabel(op: GrantOp, target: string): string {
  return `${OP_TEXT[op]}：${shortTarget(target)}`;
}

/**
 * 范围指纹：同一个产物（哈希）、同一个运行目标、同一组目录、同样的网络、没有新增上传，才算「同范围」。
 * 给了的话还绑定项目授权的版本、脚本或包配置的哈希（2026-12-31）。
 * exact 是按原样比的文字：target 不分大小写、斜杠，那是给路径用的，命令和内联脚本差一个大小写就是另一件事。
 * 只凭脚本文件名相同不算（2026-11-27 已定）。字段按键排序后拼接，调用方负责算好哈希。
 */
export function scopeFingerprint(parts: { target: string; artifactSha256?: string | null; dirs?: readonly string[]; network?: string; upload?: boolean; grantVersion?: number; configSha256?: string | null; exact?: string }): string {
  const dirs = [...(parts.dirs ?? [])].map((d) => d.replaceAll('\\', '/').toLowerCase()).sort();
  return JSON.stringify({ a: parts.artifactSha256 ?? null, d: dirs, n: parts.network ?? 'none', t: parts.target.replaceAll('\\', '/').toLowerCase(), u: parts.upload ?? false, ...(parts.grantVersion === undefined ? {} : { v: parts.grantVersion }), ...(parts.configSha256 ? { c: parts.configSha256 } : {}), ...(parts.exact === undefined ? {} : { x: parts.exact }) });
}

export const OP_TEXT: Record<GrantOp, string> = {
  read: '读项目文件',
  write: '改项目文件',
  run_commands: '运行构建和测试',
  inventory_worktrees: '只读盘点项目里登记的工作目录',
  install_dependencies: '联网安装依赖',
  network: '其他联网',
  delete_in_project: '在项目里大范围删除',
  read_outside: '读项目外的文件',
  read_sensitive: '读敏感路径（凭据、密钥）',
  launch_outside_sandbox: '首次在沙箱外运行程序',
  write_outside: '项目外写入',
  push: '推送远端',
  merge: '合并分支',
  rewrite_history: '改写提交历史',
  send_external: '对外发消息',
  start_process: '启动常驻进程或长任务',
};

const ACCESS_TEXT: Record<GrantAccess, string> = { readonly: '只读', project: '当前项目', full: '完全访问' };

/** 项目页上的一句话规则（2026-11-27 已定：用户能看懂、能改）。按开发角色算。 */
export function projectGrantRule(project: Pick<ProjectGrant, 'access' | 'approver' | 'network'>): string {
  const scope = deriveScope(project, { role: 'developer', workspaceMode: 'current', cwd: '', projectRoot: '', verify: null });
  const pick = (tier: GrantTier) => (Object.keys(scope.tiers) as GrantOp[]).filter((op) => scope.tiers[op] === tier).map((op) => OP_TEXT[op]);
  const who = project.approver === 'coordinator' ? '由协调助手代批' : '由我来批';
  const parts = [`${ACCESS_TEXT[project.access]}，${who}。`, `允许${pick('allowed').join('、')}。`];
  const delegable = pick('delegable');
  if (delegable.length > 0) parts.push(`${delegable.join('、')}由协调助手按任务判断。`);
  parts.push(`${pick('ask_user').join('、')}时问我。`);
  return parts.join('');
}

/**
 * 发给助手的说法：界面上统一叫「工作目录」（AU-07），给助手的提示词仍按 git 的说法写「工作树」——
 * 提示词改动要走评估，这里不跟着界面变。
 */
const BRIEF_OP_TEXT: Record<GrantOp, string> = { ...OP_TEXT, inventory_worktrees: '只读盘点本仓库已登记的工作树' };

/** 发给助手的授权说明：它知道什么不用申请、什么会被问。 */
export function scopeBrief(scope: TaskGrantScope): string {
  const pick = (tier: GrantTier) => (Object.keys(scope.tiers) as GrantOp[]).filter((op) => scope.tiers[op] === tier).map((op) => BRIEF_OP_TEXT[op]);
  const lines = [`- 可以直接做：${pick('allowed').join('、')}。`];
  const delegable = pick('delegable');
  if (delegable.length > 0) lines.push(`- 需要时直接去做，由 PalDock 按授权判断（拿不准再问用户）：${delegable.join('、')}。`);
  lines.push(`- 会停下来问用户：${pick('ask_user').join('、')}。确实需要时说清为了完成什么、为什么现在需要。`);
  return lines.join('\n');
}

/**
 * 各执行器在各平台上能把哪些限制挡在执行前（P4-13 能力表，docs/phases/team-delegation/plan.md §5）。
 * 只列实测过的；没列的一律 unverified。实测更新后改这里，界面和派单前的差异提示跟着变。
 */
const GRANT_ENFORCEMENT: Record<string, Partial<Record<GrantOp, Enforcement>>> = {
  // P4-13（2026-11-27，Codex 0.166.0）：项目外写入（命令里写明、脚本内部、脱离的子进程）都被沙箱挡住（%TEMP% 例外）；
  // 外网被沙箱挡住，本机回环（127.0.0.1）挡不住；被挡时 PalDock 收不到请求，只有文件工具的写入会来审批。
  // P3-00 的「不限制写入」是写在 %TEMP% 造成的误判。
  'codex/win32': { write_outside: 'sandbox', launch_outside_sandbox: 'sandbox', network: 'none', read: 'sandbox' },
  // P4-13（2026-11-27，Claude Code 2.1.325）：文件工具和命令里写明的越界都在执行前被 PalDock 拦住；
  // 脚本内部的写入、联网和启动程序挡不住（宿主只看得到命令文本）
  'claude/win32': { write_outside: 'host_text', install_dependencies: 'host_text', network: 'host_text', launch_outside_sandbox: 'host_text', push: 'host_text', merge: 'host_text', rewrite_history: 'host_text' },
};

/** 一个级别说不清的组合：给人看的实际效果（项目页、派单前的提示用这句）。 */
const GRANT_NOTES: Record<string, Partial<Record<GrantOp, string>>> = {
  // 2026-12-01 Willem 定：把能强制执行的边界写清楚，不为脚本另加审批；以后确实需要隔离任意脚本，再单独评估系统级方案
  'claude/win32': {
    write_outside:
      'Claude 没有沙箱：命令文本、文件工具和权限请求里看得到的路径由 PalDock 事前拦住（同仓库其他工作树和 git 管理目录直接拒绝，不问你）；脚本文件内部、运行时拼出来的路径挡不住',
  },
  'codex/win32': {
    network: '外网由执行器沙箱挡住，但不会来申请，所以没法按任务代批联网；访问本机（127.0.0.1）挡不住，PalDock 也收不到请求',
    install_dependencies: '沙箱整轮关网，装依赖会直接失败而不是来申请；需要联网装依赖时请换 Claude 或手动装好',
  },
};

export function grantEnforcementOf(executor: string, platform: string, op: GrantOp): Enforcement {
  // 托管进程（AU-14）不经执行器：一律由宿主启动，启动前就要过审批
  if (op === 'start_process') return 'host_pre';
  return GRANT_ENFORCEMENT[`${executor}/${platform}`]?.[op] ?? 'unverified';
}

const WEAK: ReadonlySet<Enforcement> = new Set(['host_text', 'host_post', 'none', 'unverified']);
const ENFORCEMENT_TEXT: Record<Enforcement, string> = {
  sandbox: '执行器沙箱事前挡住',
  host_pre: 'PalDock 事前拦住',
  host_text: '命令里写明的能事前拦住，脚本内部做的挡不住',
  host_post: '只能事后核对',
  none: '挡不住，PalDock 也收不到请求',
  unverified: '还没实测',
};

/**
 * 派单前要告诉你的差异（2026-11-27 已定）：范围里要问人的操作，在这个执行器、这个平台上不能确定事前挡住的。
 * 返回给人看的句子；空表示没有要提醒的。enforcementOf 缺省查现在的能力表；成员资料（AU-05）传那次 Run 记下的。
 */
export function enforcementGaps(
  executor: string,
  platform: string,
  scope: TaskGrantScope,
  enforcementOf: (op: GrantOp) => Enforcement = (op) => grantEnforcementOf(executor, platform, op),
): string[] {
  return (Object.keys(scope.tiers) as GrantOp[])
    .filter((op) => scope.tiers[op] !== 'allowed')
    .map((op) => [op, enforcementOf(op)] as const)
    .map(([op, e]) => [op, e, GRANT_NOTES[`${executor}/${platform}`]?.[op]] as const)
    .filter(([, e, note]) => note !== undefined || (WEAK.has(e) && e !== 'unverified'))
    .map(([op, e, note]) => `${OP_TEXT[op]}：${note ?? ENFORCEMENT_TEXT[e]}`);
}
