import type { ApprovalContentFields } from '@paldock/contracts';
import { programsOf, type ProgramCall } from './remote-change.js';
import { commandReadings, GIT_OPTION_WITH_VALUE } from './shell-words.js';

/**
 * git 命令认不认得（独立审查第 4 条，2026-12-23 监督线程定；评估开关外面）。以前是一张写操作的黑名单，名单外的一律当读：
 * 用别名推送（git -c alias.p=push p）、git http-push、g=git; $g push 都自动放行。现在分三层：
 * - 读：照旧；认得的本地写（commit、stash、新建分支……）：照旧，独立 worktree 里放行，当前工作区方式下拒绝；
 * - 强改或删分支、标签、引用：问你（当前工作区方式下拒绝）；
 * - 其余都问你：不认得的子命令、git config 写入、带进来的配置不在无害名单里、命令名或子命令是变量或替换。
 * 只看写在明面上的命令：脚本文件、npm run 里面调的 git 认不出（guide 和 findings 里写明）。
 */
export type GitFindingKind = 'config' | 'variable' | 'hidden' | 'unknown' | 'elsewhere' | 'refs' | 'write';

export interface GitFinding {
  kind: GitFindingKind;
  /** 认出的是哪一处，例如「git p」「-c core.pager」（审批卡片和审计里用）。 */
  what: string;
}

type ReadCheck = (args: readonly string[]) => boolean;
const always: ReadCheck = () => true;
const reads = (verbs: string): Record<string, ReadCheck> => Object.fromEntries(verbs.split(' ').map((verb) => [verb, always]));
const options = (args: readonly string[]) => args.filter((a) => a.startsWith('-'));
const operands = (args: readonly string[]) => args.filter((a) => !a.startsWith('-'));
/** 第一个词是这几个之一；bare 是一个词都没有也算。 */
const sub = (names: string, bare = true): ReadCheck => {
  const allowed = new Set(names.split(' '));
  return (args) => (args[0] === undefined ? bare : allowed.has(args[0]));
};

/** 长选项写全了，或者是它的前缀（git 接受任何不歧义的缩写：--upl、--forc）；带不带 =值 都算。 */
const abbreviates = (arg: string, ...names: string[]): boolean => {
  const name = arg.split('=')[0]!;
  return /^--\w/.test(name) && names.some((full) => full.startsWith(name));
};

const CONFIG_READ = /^(?:--get(?:-all|-regexp|-urlmatch|-color|-colorbool)?|--list|-l)$/;
/** 只影响读哪一份、怎么显示的选项；后面一组带值。别的（含缩写）都不当读。 */
const CONFIG_DISPLAY =
  /^(?:--(?:global|local|system|worktree|bool|int|bool-or-int|bool-or-str|path|expiry-date|null|name-only|includes|no-includes|show-origin|show-scope|show-names|no-show-names|fixed-value|all|regexp|no-type)|-z)$/;
const CONFIG_VALUE = new Set(['--file', '-f', '--blob', '--type', '--default', '--value', '--url']);
/** git config 是读：选项都认得，而且是 --get、--list、get / list 子命令，或者只写了一个键名（键名都带点，config edit 不是）。 */
const configReads: ReadCheck = (args) => {
  const names = options(args).map((a) => a.split('=')[0]!);
  if (!names.every((n) => CONFIG_READ.test(n) || CONFIG_DISPLAY.test(n) || CONFIG_VALUE.has(n))) return false;
  const words = args.filter((a, i) => !a.startsWith('-') && !CONFIG_VALUE.has(args[i - 1] ?? ''));
  return names.some((n) => CONFIG_READ.test(n)) || words[0] === 'get' || words[0] === 'list' || (words.length === 1 && words[0]!.includes('.'));
};

/** 带一个 rev、排序方式之类的值的 branch / tag 列表选项。 */
const LIST_VALUE = new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format']);
const LIST_ONLY = /^(?:--list|--contains|--no-contains|--merged|--no-merged|--points-at|--sort|--format|--show-current|--all|--remotes|-[viq]*[arl][arlviq]*|-n\d*)$/;
const LIST_DISPLAY = /^(?:-[viq]+|--(?:verbose|quiet|color|no-color|column|no-column|abbrev|no-abbrev|ignore-case|omit-empty))$/;
/** branch / tag 是列表：选项都是列表和显示用的，而且没有名字，或者带了只有列表才有的选项。 */
const listsRefs: ReadCheck = (args) => {
  const isValue = (i: number) => LIST_VALUE.has(args[i - 1] ?? '');
  const names = options(args.filter((_, i) => !isValue(i))).map((a) => a.split('=')[0]!);
  if (!names.every((n) => LIST_ONLY.test(n) || LIST_DISPLAY.test(n))) return false;
  return names.some((n) => LIST_ONLY.test(n)) || args.every((a, i) => a.startsWith('-') || isValue(i));
};

/** fetch、pull 里带冒号的引用规格（第一个词是远端，网址里的冒号不算），会改本地的分支、标签。 */
const FETCH_VALUE = new Set(['--depth', '--deepen', '--shallow-since', '--shallow-exclude', '--negotiation-tip', '--filter', '--jobs', '-j', '--server-option', '-o']);
const refspecs = (args: readonly string[]) => [
  ...operands(args.filter((_, i) => !FETCH_VALUE.has(args[i - 1] ?? ''))).slice(1).filter((a) => a.includes(':') && !a.includes('://')),
  ...options(args).filter((a) => /^--refmap=.*:/.test(a)).map((a) => a.slice('--refmap='.length)),
];
const forcedFetch: ReadCheck = (args) => {
  const specs = refspecs(args);
  if (specs.some((s) => s.startsWith('+'))) return true;
  // --prune-tags 会删远端没有的本地标签；--prune 只清远端跟踪分支，不算
  if (options(args).some((a) => /^-[a-zA-Z]*P/.test(a) || (a.startsWith('--prune-') && abbreviates(a, '--prune-tags')))) return true;
  const force = options(args).some((a) => /^-[a-zA-Z]*[fu]/.test(a) || abbreviates(a, '--force', '--update-head-ok'));
  return force && (specs.length > 0 || options(args).some((a) => /^-[a-zA-Z]*t/.test(a) || abbreviates(a, '--tags')));
};
/** 强行改、改名、删掉引用的写法，按子命令分开：tag 的 -m 是说明，branch 的 -m 是改名。 */
const FORCES_REFS: Record<string, ReadCheck> = {
  // --sort、--format 后面那个词是它们的值（--sort -committerdate）
  branch: (args) => args.some((a, i) => (/^-[a-tv-z]*[fdDmMcC]/.test(a) || abbreviates(a, '--force', '--delete', '--move', '--copy')) && !/^--(?:sort|format)$/.test(args[i - 1] ?? '')),
  tag: (args) => args.some((a, i) => (/^-[asvilq]*[fd]/.test(a) || abbreviates(a, '--force', '--delete')) && !/^(?:--(?:sort|format|message|file)|-[asvilq]*[mFu])$/.test(args[i - 1] ?? '')),
  checkout: (args) => options(args).some((a) => /^-[a-zA-Z]*B/.test(a)),
  switch: (args) => options(args).some((a) => /^-[a-zA-Z]*C/.test(a) || abbreviates(a, '--force-create')),
  worktree: (args) => args[0] === 'add' && options(args).some((a) => /^-[a-zA-Z]*B/.test(a)),
  fetch: forcedFetch,
  pull: forcedFetch,
  // 暂存是主目录和各个副本共用的，删了找不回来
  stash: sub('drop clear', false),
  'update-ref': always,
  'symbolic-ref': always,
  'filter-branch': always,
};
const forcesRefs = (verb: string, args: readonly string[]) => Object.hasOwn(FORCES_REFS, verb) && FORCES_REFS[verb]!(args);

/** 只读的子命令（按参数再看一遍的写成函数）。联网取东西的（fetch、clone）归联网那条规则，这里不重复问。 */
const READS: Record<string, ReadCheck> = {
  ...reads(
    'status log show diff ls-files ls-tree ls-remote rev-parse rev-list cat-file blame annotate grep describe shortlog merge-base name-rev ' +
      'for-each-ref show-ref show-branch check-ignore check-attr check-ref-format check-mailmap count-objects diff-tree diff-index diff-files ' +
      'cherry range-diff whatchanged merge-tree interpret-trailers version help var verify-commit verify-tag fsck clone',
  ),
  // 只把内容写成一个文件或一批对象，不动分支、暂存区和工作树里已有的文件；写到项目外的由碰外面那条规则管
  ...reads('format-patch hash-object'),
  // 带冒号的引用规格会改本地分支，--tags --force 会改本地标签
  fetch: (args) => refspecs(args).length === 0 && !forcedFetch(args),
  archive: (args) => !options(args).some((a) => abbreviates(a, '--remote', '--exec')),
  bundle: sub('create verify list-heads', false),
  config: configReads,
  branch: listsRefs,
  tag: listsRefs,
  stash: sub('list show', false),
  worktree: sub('list', false),
  remote: (args) => sub('show get-url')(operands(args)),
  reflog: (args) => args[0] === undefined || !/^(?:expire|delete|drop|write)$/.test(args[0]),
  notes: sub('list show'),
  submodule: sub('status summary'),
  bisect: sub('log view visualize', false),
  'symbolic-ref': (args) => operands(args).length === 1 && !options(args).some((a) => /^(?:-d|--delete|-m)$/.test(a)),
  'sparse-checkout': sub('list', false),
  // pull、fetch 和 git fetch 一样归联网那条规则
  lfs: sub('ls-files status env version pull fetch'),
};
/** 能让 git 另起程序的参数，写全或缩写都算；-O 是 grep 的（show、log 的 -O 是排序文件，log、diff 放过）。返回命中的那个。 */
function runsProgram(verb: string, args: readonly string[]): string | undefined {
  if (verb === 'diff' || verb === 'log') return undefined;
  return options(args).find(
    (a) =>
      abbreviates(a, '--open-files-in-pager', '--upload-pack', '--receive-pack', '--exec') ||
      (READS[verb] !== undefined && a.startsWith('-O')) ||
      (verb === 'clone' && /^-[a-tv-z]*u/.test(a)) ||
      (verb === 'rebase' && /^-[a-zA-Z]*x/.test(a)) ||
      // 模板目录里的钩子会被带进新仓库
      ((verb === 'clone' || verb === 'init') && abbreviates(a, '--template') && !/=$/.test(a)),
  );
}
/** 这几个子命令的地址写成 <名字>::<地址> 时，git 会去运行 git-remote-<名字>；ext:: 就是运行一句命令。 */
const TAKES_REMOTE = new Set(['fetch', 'clone', 'ls-remote', 'pull', 'push', 'remote', 'submodule']);
const HELPER_REMOTE = /^\+?[a-z][\w+.-]*::/i;

/** clone 自己的 -c / --config（键=值，写进新仓库的设置）：不在无害名单里的那个键。 */
function cloneConfig(args: readonly string[]): string | undefined {
  for (const [i, a] of args.entries()) {
    const pair = a === '-c' ? args[i + 1] : /^-c./.test(a) ? a.slice(2) : abbreviates(a, '--config') ? (a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[i + 1]) : undefined;
    const [key = '', value = ''] = pair?.split(/=(.*)/s) ?? [];
    if (pair !== undefined && !harmless(key, value)) return key;
  }
  return undefined;
}

/** 认得的本地写：不因为这条规则多问。commit、merge、push 这些在 command-policy 和 git-hunks 里各有各的规则。 */
const LOCAL_WRITES = new Set(
  ('add commit checkout switch restore stash apply am cherry-pick revert rm mv clean tag branch init update-index read-tree worktree ' +
    'pull fetch merge rebase reset push send-pack notes submodule').split(' '),
);
const BISECT_WRITES = sub('start good bad new old skip reset terms replay', false);

/**
 * -c、--config-env、GIT_CONFIG_* 带进来的配置里，确定只影响显示和这一条命令的（2026-12-23 监督线程定）；不在里面的一律问你：
 * 别名、core.pager、core.editor、core.sshCommand、diff.external、core.hooksPath、filter、credential.helper、url.insteadOf 这类能执行命令或改远端去向。
 */
const BOOLEAN = /^(?:true|false|yes|no|on|off|0|1)?$/i;
const HARMLESS_CONFIG: readonly (readonly [RegExp, RegExp])[] = [
  [/^core\.(?:quotepath|longpaths|precomposeunicode|ignorecase|filemode)$/i, BOOLEAN],
  [/^core\.(?:autocrlf|safecrlf)$/i, /^(?:true|false|input|warn)?$/i],
  [/^core\.fsmonitor$/i, /^false$/i],
  [/^core\.pager$/i, /^(?:cat)?$/],
  [/^pager\.[\w-]+$/i, /^(?:true|false)$/i],
  [/^color\.[\w.-]+$/i, /^[\w# -]*$/],
  [/^advice\.\w+$/i, BOOLEAN],
  [/^user\.(?:name|email)$/i, /^[^$`%]*$/],
  [/^(?:commit|tag)\.gpgsign$/i, /^false$/i],
  [/^init\.defaultbranch$/i, /^[\w./-]+$/],
  [/^gc\.auto$/i, /^0$/],
  [/^(?:core|sequence)\.editor$/i, /^(?:true|:)$/],
  [/^diff\.renames$/i, /^(?:true|false|copies|copy)$/i],
  [/^diff\.algorithm$/i, /^(?:default|myers|minimal|patience|histogram)$/i],
  [/^core\.abbrev$/i, /^(?:\d{1,2}|auto|no|false)$/i],
  [/^log\.showsignature$/i, BOOLEAN],
  [/^i18n\.(?:logoutput|commit)encoding$/i, /^(?:utf-?8|gbk|gb2312|gb18030|big5|ascii|iso-8859-\d{1,2}|cp\d{3,5})$/i],
  [/^merge\.conflictstyle$/i, /^(?:merge|z?diff3)$/i],
  [/^(?:merge|pull)\.ff$/i, /^(?:true|false|only)$/i],
  [/^pull\.rebase$/i, /^(?:true|false|merges)$/i],
  [/^(?:fetch\.prune|rebase\.auto(?:stash|squash))$/i, BOOLEAN],
];
const harmless = (key: string, value: string) => HARMLESS_CONFIG.some(([k, v]) => k.test(key) && v.test(value));

/** 带进配置的、让 git 另起程序或带钩子的环境变量。 */
const CONFIG_NAME = 'GIT_CONFIG(?:_(?:COUNT|KEY_\\d+|VALUE_\\d+|PARAMETERS|GLOBAL|SYSTEM))?';
const PROGRAM_NAME = 'GIT_(?:PAGER|EDITOR|SEQUENCE_EDITOR|EXTERNAL_DIFF|SSH|SSH_COMMAND|ASKPASS|PROXY_COMMAND|EXEC_PATH|TEMPLATE_DIR)';
/** 赋值，值不是无害的那几个。等号两边只有 PowerShell 的 $env:名字 = 值 才能有空格：bash 里 GIT_PAGER= git log 是空值。 */
const assigns = (name: string, harmlessValue: string) => new RegExp(String.raw`(?:\$\{?env:(${name})\}?\s*=(?!\s*(?=\S|$)${harmlessValue})|\b(${name})["']?=(?!${harmlessValue}))`, 'i');
/** 指向空设备的带不进东西。 */
const CONFIG_ENV = assigns(CONFIG_NAME, String.raw`["']?(?:\/dev\/null|nul)\b`);
/** 空的、cat、true、: 不算（GIT_PAGER=cat、GIT_EDITOR=true 是常见写法）。 */
const PROGRAM_ENV = assigns(PROGRAM_NAME, String.raw`(?:(?:"\s*"|'\s*'|["']?(?:cat|true|:)["']?)["')]*)?(?:[\s;&|]|$)`);
/** 名字出现了，但不是「名字=」也不是取它的值：Set-Item Env:GIT_SSH_COMMAND、SetEnvironmentVariable('GIT_…')、setx GIT_… 都是在设它。 */
const NAMED_ENV = new RegExp(String.raw`(?<!\benv\s[^;&|\n]*(?:-u\s*|--unset[= ]))(?<!\$|\$\{|%|\$env:|\$\{env:)\b(${CONFIG_NAME}|${PROGRAM_NAME})\b(?!["']?=)`, 'gi');
/** 只是搜、打印、取消这些名字，或者当测试名传的程序：都设不了它。 */
const NAMES_ONLY = new Set([
  'rg', 'grep', 'egrep', 'fgrep', 'findstr', 'select-string', 'sls', 'echo', 'write-output', 'write-host', 'printenv', 'unset', 'sed', 'awk', 'cat', 'git', 'gh', 'npm', 'pnpm', 'yarn', 'vitest',
  'remove-item', 'ri', 'get-item', 'gi', 'get-childitem', 'gci', 'dir', 'ls', 'test-path',
]);
function setsNamedEnv(command: string, calls: readonly ProgramCall[]): string | undefined {
  return [...command.matchAll(NAMED_ENV)].map((m) => m[1]!).find((name) => !calls.some((c) => NAMES_ONLY.has(c.program) && c.args.some((a) => a.includes(name))));
}
/** GIT_CONFIG_KEY_n / VALUE_n 一对对都在无害名单里（GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.quotepath GIT_CONFIG_VALUE_0=false）。 */
function harmlessEnv(env: readonly string[]): boolean {
  const values = new Map(env.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
  const names = [...values.keys()].filter((n) => /^GIT_CONFIG/i.test(n));
  const keys = names.filter((n) => n.startsWith('GIT_CONFIG_KEY_'));
  return keys.length > 0 && names.every((n) => /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(n)) && keys.every((n) => harmless(values.get(n)!, values.get(n.replace('KEY', 'VALUE')) ?? '$'));
}

/** 变量、%变量%、替换：展开成什么看不出来。 */
const EXPANDS = /[$`]|%\w+%/;
const VARIABLE_NAME = /^\$\{?[\w:]+\}?$|^%\w+%$/;
/** 整个都是一个变量或一处替换（bash -c "$CMD"、sh -c "$(cat x)"）。 */
const WHOLLY_EXPANDED = /^\s*(?:\$|\$\{?[\w:@*]+[^\s{}]*\}?|\$\([\s\S]*\)|`[^`]*`|%\w+%)\s*$/;
/** PowerShell 的运算符和 foreach ($x in …)：前面的变量是值，不是命令名。 */
const AFTER_VALUE = /^(?:[-+*/%]?=|\+\+|--|[-+*/%?,]|in|-(?:[ic]?(?:eq|ne|gt|lt|ge|le|like|notlike|match|notmatch|replace|contains|notcontains|split|in|notin)|join|is|isnot|as|and|or|xor|f))$/i;
/** 替换出来的东西当命令运行：$(echo git) push、`echo git` push。if ($(…)) 这类条件不算。 */
const SUBSTITUTED_COMMAND = /(?:^|[;&|\n{]|\b(?:do|then|else)\s|(?<!\b(?:if|elseif|while|until|switch|foreach|for)\s*)\()\s*(?:"?\$\((?!\()|`(?=\S))/i;

/** 用 & 或 . 运行一个变量或表达式（& $c、. $c、& (Get-Command git)）：文件名写明的（. $HOME/.profile）不算。 */
const INVOKES_VARIABLE = /(?:^|[;|\n({=]|&&)\s*(?:&(?!&)\s*|\.\s+)(?:["']?(\$\{?[\w:]+\}?)(?=["'\s;&|)}]|$)|\()/;

/** eval、iex 的参数里有替换：eval $(cat x)、iex (irm x)。 */
const EVALUATES = /(?:^|[;&|\n({]|\b(?:do|then|else|builtin|command)\s)\s*(?:eval\s[^;&|\n]*?(?:\$\(|`)|(?:iex|invoke-expression)\s[^;&|\n]*?(?:\$?\(|`))/i;

/** 命令名是变量、替换的：返回那个词。PowerShell 的赋值、比较、取属性、把变量单独写一行（输出它）都不算。 */
function variableProgram(call: ProgramCall, assigned: ReadonlySet<string>): string | null {
  const { word } = call;
  if (!EXPANDS.test(word) || /\s/.test(word)) return null;
  // 变量只是目录，文件名是写明的（$PWD/node_modules/.bin/vitest）；文件名是 git 的另外按 git 判
  if (/[\\/][\w.@+-]+$/.test(word)) return null;
  if (/^\$[\w:]+(?:\.|\[|::)/.test(word)) return null;
  const next = call.args[0];
  if (next !== undefined) return AFTER_VALUE.test(next) ? null : word;
  if (!VARIABLE_NAME.test(word)) return word;
  return call.posix || word.startsWith('%') || assigned.has(word.replace(/[${}]/g, '')) ? word : null;
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'cmd', 'powershell', 'pwsh']);
const SCRIPT_OPTION = /^(?:-[a-z]*c|\/[ck]|-command)$/i;
/** 没给脚本的 shell，脚本从管道、here-string、<(…) 来。bash x.sh、bash < x.sh 是写明的边界，不算。 */
function fedScript(args: readonly string[], piped: boolean): boolean {
  if (args.some((a) => a.startsWith('<<<')) || args.at(-1) === '<') return true;
  if (!piped || args.some((a) => /^(?:--version|--help|<.*)$/.test(a))) return false;
  return args.every((a) => a.startsWith('-')) || args.some((a) => a === '-' || a === '-s');
}

/** 交给另一个 shell 的脚本整个是变量或替换；eval、iex 的参数里只要有展开就算，没有参数的（irm x | iex）也算。 */
function hiddenScript({ program, args }: ProgramCall, piped: boolean): string | null {
  if (['eval', 'iex', 'invoke-expression'].includes(program)) return args.length === 0 || args.some((a) => EXPANDS.test(a)) ? `${program} ${args.join(' ')}` : null;
  if (program === 'source') return args.at(-1) === '<' || args.includes('/dev/stdin') ? 'source（脚本从管道来）' : null;
  if (!SHELLS.has(program)) return null;
  const at = args.findIndex((a) => SCRIPT_OPTION.test(a)) + 1;
  if (args[at] === '-') return `${program} -`;
  if (at === 0) return fedScript(args, piped) ? `${program}（脚本从管道来）` : null;
  const script = args.slice(at).join(' ');
  return WHOLLY_EXPANDED.test(script) || SUBSTITUTED_COMMAND.test(script) || EVALUATES.test(script) || INVOKES_VARIABLE.test(script) ? `${program} ${script}` : null;
}

/** 仓库写在看不出或者在项目外的地方：变量，或者只有一段的绝对路径（/other）；两段以上的由碰项目外那条规则问。 */
const ELSEWHERE = /[$`%]|^\/[^/]+\/?$/;

/** 决定仓库、暂存区、对象库在哪的环境变量；值只有空的、不带 .. 的相对路径算在项目里。 */
const REPOSITORY_NAME = 'GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR)';
const INSIDE_VALUE = /^(?![\\/~]|[a-z]:)(?!.*\.\.)[^$`%]*$/i;
/** 整句里设这些变量的写法：命令前面、export、set、$env:名字 = 值，还有 Set-Item Env:、setx、SetEnvironmentVariable（这几种不看值）。 */
const REPOSITORY_ENV = new RegExp(String.raw`(?:(?:^|[;&|\n({"']|\b(?:export|set|env|declare|typeset|local|readonly|do|then|else)\s)\s*(?:-\w+\s+)*(?:\w+=\S*\s+)*|\$\{?env:)${REPOSITORY_NAME}\}?\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;&|"']*))`, 'gi');
const REPOSITORY_NAMED = new RegExp(String.raw`(?:\b(?:set|new)-\w+\s[^;&|\n]*\benv:[\\/]?|\bSetEnvironmentVariable\(\s*["']|\bsetx\s+["']?)${REPOSITORY_NAME}\b`, 'i');
const movesRepository = (command: string): boolean =>
  REPOSITORY_NAMED.test(command) || [...command.matchAll(REPOSITORY_ENV)].some((m) => !INSIDE_VALUE.test(m[1] ?? m[2] ?? m[3] ?? ''));

/** 新建仓库、副本的子命令：目标写成只有一段的绝对路径。 */
const CREATES_AT = new Set(['init', 'clone', 'worktree']);

/** 一次 git 调用：先看全局参数，再看子命令。 */
function ofGit(args: readonly string[], env: readonly string[], moved: boolean): GitFinding | null {
  let elsewhere = moved || env.some((e) => new RegExp(`^${REPOSITORY_NAME}=`, 'i').test(e) && !INSIDE_VALUE.test(e.slice(e.indexOf('=') + 1)));
  let i = 0;
  for (; i < args.length && args[i]!.startsWith('-'); i++) {
    const [name = '', inline] = args[i]!.startsWith('--') ? args[i]!.split(/=(.*)/s) : [args[i]!];
    const value = GIT_OPTION_WITH_VALUE.has(name) && inline === undefined ? (args[++i] ?? '') : (inline ?? '');
    if (name === '-c' || /^-c./.test(name)) {
      const pair = name === '-c' ? value : name.slice(2);
      const [key = '', set = ''] = pair.split(/=(.*)/s);
      if (!harmless(key, set)) return { kind: 'config', what: `git -c ${key}` };
    } else if (name === '--config-env') return { kind: 'config', what: `git --config-env ${value.split('=')[0]}` };
    else if (name === '--exec-path' && inline !== undefined) return { kind: 'config', what: 'git --exec-path' };
    else if (name === '--version' || name === '--help' || name === '-h' || name === '-v' || name === '--exec-path') return null;
    else if (/^(?:-C|--git-dir|--work-tree)$/.test(name) && ELSEWHERE.test(value)) elsewhere = true;
  }
  const verb = args[i]?.toLowerCase();
  if (verb === undefined) return { kind: 'hidden', what: 'git（子命令不在这句里）' };
  if (EXPANDS.test(verb)) return { kind: 'hidden', what: `git ${args[i]}` };
  const rest = args.slice(i + 1);
  const runs = runsProgram(verb, rest) ?? (TAKES_REMOTE.has(verb) ? rest.find((a) => HELPER_REMOTE.test(a)) : undefined);
  if (runs) return { kind: 'unknown', what: `git ${verb} ${runs}` };
  const configured = verb === 'clone' ? cloneConfig(rest) : undefined;
  if (configured !== undefined) return { kind: 'config', what: `git clone -c ${configured}` };
  if (CREATES_AT.has(verb) && rest.some((a) => /^(?:--separate-git-dir=)?\/[^/]+\/?$/.test(a))) return { kind: 'elsewhere', what: `git ${verb}` };
  if (verb === 'apply' && rest.some((a) => abbreviates(a, '--unsafe-paths'))) return { kind: 'elsewhere', what: 'git apply --unsafe-paths' };
  if (Object.hasOwn(READS, verb) && READS[verb]!(rest)) return null;
  if (forcesRefs(verb, rest)) return { kind: 'refs', what: `git ${verb}` };
  if (!(LOCAL_WRITES.has(verb) || (verb === 'bisect' && BISECT_WRITES(rest))) || (verb === 'submodule' && rest.includes('foreach'))) return { kind: 'unknown', what: ['git', verb, ...(verb === 'submodule' ? ['foreach'] : [])].join(' ') };
  return elsewhere ? { kind: 'elsewhere', what: `git ${verb}` } : { kind: 'write', what: `git ${verb}` };
}

/** 脚本里另起 git 的写法：execSync('git …')、spawnSync('git', ['…'])、subprocess.run(['git', '…'])。 */
const SCRIPT_CALL = /\b(?:exec\w*|spawn\w*|system|popen|run|call|check_\w+)\s*\(\s*(?:"(git\s[^"]*)"|'(git\s[^']*)'|`(git\s[^`]*)`|\[?\s*["']git["']\s*,\s*\[?([^\])]*))/gi;

/** 命令里 git 相关、不能当读的地方（按出现的先后，去重）。 */
export function gitFindings(command: string): GitFinding[] {
  const found: GitFinding[] = [];
  const add = (finding: GitFinding | null) => {
    if (finding && !found.some((f) => f.kind === finding.kind && f.what === finding.what)) found.push(finding);
  };
  const piped = /(?<!\|)\|(?!\|)/.test(command);
  const moved = movesRepository(command);
  const calls = programsOf(command).filter((call) => !call.guessed);
  const assigned = new Set([...command.matchAll(/(?:^|[;&|\n({"']|\b(?:do|then|else|export)\s)\s*([A-Za-z_]\w*)=/g)].map((m) => m[1]!));
  for (const call of calls) {
    const variable = variableProgram(call, assigned) ?? hiddenScript(call, piped);
    if (variable) add({ kind: 'variable', what: variable });
    if (call.program === 'git') add(ofGit(call.args, call.env, moved));
    else if (/^git-(?!bash|cmd|gui)[a-z]/.test(call.program)) {
      // 直接调 git-push 这种：没人这样写，改东西的一律问
      const direct = ofGit([call.program.slice(4), ...call.args], call.env, moved);
      add(direct && { kind: 'unknown', what: call.program });
    }
  }
  for (const reading of commandReadings(command)) {
    for (const [, a, b, c, list] of reading.matchAll(SCRIPT_CALL)) {
      add(ofGit((a ?? b ?? c)?.trim().split(/\s+/).slice(1) ?? list!.split(',').map((w) => w.trim().replace(/^["']|["']$/g, '')).filter(Boolean), [], moved));
    }
  }
  // 引号里的不看（脚本里的模板字符串），除非引号一开头就是替换："$(echo git)" push
  const bare = command.replace(/"(?!\$\(|`)(?:[^"\\]|\\.)*"|'[^']*'/g, '_');
  if (SUBSTITUTED_COMMAND.test(bare) || EVALUATES.test(bare)) add({ kind: 'variable', what: '替换出来的命令名' });
  // 引号里的 & $5 是别的程序的文字（awk 'a && $5 …'）；引号里整个是变量的照看（. "$c"）
  const invoked = INVOKES_VARIABLE.exec(command.replace(/"(?!\$)(?:[^"\\]|\\.)*"|'[^']*'/g, '_'));
  if (invoked) add({ kind: 'variable', what: invoked[1] ?? '& (…)' });
  const configured = CONFIG_ENV.exec(command);
  if (configured && !calls.some((call) => harmlessEnv(call.env))) add({ kind: 'config', what: (configured[1] ?? configured[2])! });
  const program = PROGRAM_ENV.exec(command);
  if (program) add({ kind: 'config', what: (program[1] ?? program[2])! });
  const named = setsNamedEnv(command, calls);
  if (named) add({ kind: 'config', what: named });
  return found;
}

/** 要问你的第一处（gitFindings 里除了认得的本地写）；没有时为 null。 */
export const gitAskOf = (command: string): GitFinding | null => gitFindings(command).find((f) => f.kind !== 'write') ?? null;

/** 只读、不写文件、不联网的子命令，选项里也没有会起程序、读写别处的：宿主只是没有逐个认它的选项。 */
const PLAIN_READS = new Set(
  ('status log show diff ls-files ls-tree rev-parse rev-list cat-file blame annotate grep describe shortlog merge-base name-rev for-each-ref show-ref show-branch ' +
    'check-ignore check-attr count-objects diff-tree diff-index diff-files cherry range-diff whatchanged branch tag stash worktree remote reflog notes bisect').split(' '),
);
const REACHES_OUT = ['--output', '--ext-diff', '--textconv', '--contents', '--ignore-revs-file', '--no-index', '--open-files-in-pager', '--exec', '--git-dir', '--work-tree', '--file', '--batch-command', '--stdin'];
/** 这一段是一条只读的 git，可以交代批看一眼（2026-12-31 审查第 22 条）。带配置、带环境变量、改了仓库位置的不算。 */
export function readsWithGit(segment: string): boolean {
  if (/[$`<>*?[\\]/.test(segment)) return false;
  // 同一条命令按几种读法各认一遍，每一种都要是同一条只读的 git
  const calls = programsOf(segment);
  if (calls.length === 0 || gitFindings(segment).length > 0) return false;
  return calls.every(({ program, args, env, guessed }) => {
    if (program !== 'git' || guessed || env.length > 0) return false;
    const verb = args.findIndex((a, i) => !a.startsWith('-') && args[i - 1] !== '-C');
    if (!PLAIN_READS.has(args[verb]?.toLowerCase() ?? '')) return false;
    return args.slice(0, verb).every((a, i) => a === '-C' || a === '--no-pager' || args[i - 1] === '-C') && !args.slice(verb + 1).some((a) => abbreviates(a, ...REACHES_OUT) || /^-[OS]/.test(a));
  });
}

/** 认得出是在改仓库的（认得的本地写、强改或删引用）：当前工作区方式下由宿主拒绝。不认得的不算，走问。 */
export const writesRepository = (command: string): boolean => gitFindings(command).some((f) => f.kind === 'write' || f.kind === 'refs' || f.kind === 'elsewhere');

const ASK_TEXT: Record<Exclude<GitFindingKind, 'write'>, string> = {
  config: '临时改了 git 的设置，这个设置能让 git 去运行别的命令，或者换掉推送的去向',
  variable: '真正要运行的命令写在变量或替换里，看不出是什么',
  hidden: 'git 要做哪一步写在变量或替换里，看不出是什么',
  unknown: 'PalDock 不认得这一步 git 操作，或者它会改仓库的设置、往外发东西',
  elsewhere: '会改仓库，但仓库的位置写在变量里或者在项目外，看不出是不是这个项目',
  refs: '会强行改、改名或删掉分支、标签这类引用，可能丢掉还没合并的提交',
};

/** 问你的审批内容：说清是哪一处、为什么没有自动放行。 */
export function gitAskContent(finding: GitFinding, summary: string, goal: string, who: string, reason?: string | null): Pick<ApprovalContentFields, 'background' | 'change' | 'impact' | 'askWhy'> {
  return {
    background: `为了：${goal}。${reason ? `\n${who}说：${reason}` : ''}`,
    change: `${who}要运行命令：${summary}`,
    impact: `${ASK_TEXT[finding.kind as Exclude<GitFindingKind, 'write'>]}（${finding.what}）。`,
    askWhy: '这类命令一律由你决定：不交协调助手，也不按「本任务内同范围」记住。',
  };
}
