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

const CONFIG_READ = /^(?:--get(?:-all|-regexp|-urlmatch|-color|-colorbool)?|--list|-l)$/;
const CONFIG_WRITE = /^(?:--add|--unset(?:-all)?|--replace-all|--rename-section|--remove-section|--edit|-e)$/;
const CONFIG_FILE = new Set(['--file', '-f', '--blob', '--type', '--default']);
/** git config 是读：--get、--list、get / list 子命令，或者只写了一个键名。 */
const configReads: ReadCheck = (args) => {
  const names = options(args).map((a) => a.split('=')[0]!);
  if (names.some((n) => CONFIG_WRITE.test(n))) return false;
  if (names.some((n) => CONFIG_READ.test(n))) return true;
  const words = args.filter((a, i) => !a.startsWith('-') && !CONFIG_FILE.has(args[i - 1] ?? ''));
  return words[0] === 'get' || words[0] === 'list' || words.length === 1;
};

/** 带一个 rev、排序方式之类的值的 branch / tag 列表选项。 */
const LIST_VALUE = new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format']);
const LIST_ONLY = /^(?:-l|--list|--contains|--no-contains|--merged|--no-merged|--points-at|--sort|--format|--show-current|-a|-r|--all|--remotes|-n\d*)$/;
/** branch / tag 是列表：没有名字，或者带了只有列表才有的选项。 */
const listsRefs: ReadCheck = (args) => {
  if (options(args).some((a) => LIST_ONLY.test(a.split('=')[0]!))) return true;
  return args.every((a, i) => a.startsWith('-') || LIST_VALUE.has(args[i - 1] ?? ''));
};
const FORCES_REFS = /^(?:-[a-zA-Z]*[fdDmMcC][a-zA-Z]*|--force|--delete|--move|--copy)$/;
/** --sort、--format 后面那个词是它们的值（--sort -committerdate）。 */
const forcesRefs: ReadCheck = (args) => args.some((a, i) => FORCES_REFS.test(a) && !/^--(?:sort|format)$/.test(args[i - 1] ?? ''));

/** 只读的子命令（按参数再看一遍的写成函数）。联网取东西的（fetch、clone）归联网那条规则，这里不重复问。 */
const READS: Record<string, ReadCheck> = {
  ...reads(
    'status log show diff ls-files ls-tree ls-remote rev-parse rev-list cat-file blame annotate grep describe shortlog merge-base name-rev ' +
      'for-each-ref show-ref show-branch check-ignore check-attr check-ref-format check-mailmap count-objects diff-tree diff-index diff-files ' +
      'cherry range-diff whatchanged merge-tree interpret-trailers version help var verify-commit verify-tag fsck fetch clone',
  ),
  // 只把内容写成一个文件或一批对象，不动分支、暂存区和工作树里已有的文件；写到项目外的由碰外面那条规则管
  ...reads('format-patch hash-object'),
  archive: (args) => !options(args).some((a) => a.startsWith('--remote') || a.startsWith('--exec')),
  bundle: sub('create verify list-heads', false),
  config: configReads,
  branch: (args) => listsRefs(args) && !forcesRefs(args),
  tag: (args) => listsRefs(args) && !forcesRefs(args),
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
/** 只读的子命令里能另起程序的参数。 */
const RUNS_PROGRAM = /^(?:--open-files-in-pager|-O|--upload-pack|--exec)/;

/** 认得的本地写：不因为这条规则多问。commit、merge、push 这些在 command-policy 和 git-hunks 里各有各的规则。 */
const LOCAL_WRITES = new Set(
  ('add commit checkout switch restore stash apply am cherry-pick revert rm mv clean tag branch init update-index read-tree worktree ' +
    'pull merge rebase reset push send-pack notes submodule').split(' '),
);
/** 直接改引用的子命令；branch、tag 带强制、删除、改名的也算。 */
const REF_WRITES = new Set(['update-ref', 'symbolic-ref', 'filter-branch']);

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
];
const harmless = (key: string, value: string) => HARMLESS_CONFIG.some(([k, v]) => k.test(key) && v.test(value));

/** 带进配置的环境变量；指向空设备的带不进东西。 */
const CONFIG_ENV = /\bGIT_CONFIG(?:_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS|GLOBAL|SYSTEM))?\b["']?\s*=\s*(?!["']?(?:\/dev\/null|nul)\b)/i;
/** 让 git 另起程序的环境变量：值是空的、cat、true、: 的不算（GIT_PAGER=cat、GIT_EDITOR=true 是常见写法）。 */
const PROGRAM_ENV = /\b(GIT_(?:PAGER|EDITOR|SEQUENCE_EDITOR|EXTERNAL_DIFF|SSH|SSH_COMMAND|ASKPASS|PROXY_COMMAND|EXEC_PATH))\b["']?\s*=\s*(?!(?:"\s*"|'\s*'|["']?(?:cat|true|:)["']?)?(?:[\s;&|]|$))/i;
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
const WHOLLY_EXPANDED = /^\s*(?:\$\{?[\w:@*]+[^\s{}]*\}?|\$\([\s\S]*\)|`[^`]*`|%\w+%)\s*$/;
/** PowerShell 的运算符和 foreach ($x in …)：前面的变量是值，不是命令名。 */
const AFTER_VALUE = /^(?:[-+*/%]?=|\+\+|--|[-+*/%?,]|in|-(?:[ic]?(?:eq|ne|gt|lt|ge|le|like|notlike|match|notmatch|replace|contains|notcontains|split|in|notin)|join|is|isnot|as|and|or|xor|f))$/i;
/** 替换出来的东西当命令运行：$(echo git) push、`echo git` push。if ($(…)) 这类条件不算。 */
const SUBSTITUTED_COMMAND = /(?:^|[;&|\n{]|\b(?:do|then|else)\s|(?<!\b(?:if|elseif|while|until|switch|foreach|for)\s*)\()\s*(?:"?\$\((?!\()|`(?=\S))/i;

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
/** 交给另一个 shell 的脚本整个是变量或替换。 */
function hiddenScript({ program, args }: ProgramCall): string | null {
  const at = SHELLS.has(program) ? args.findIndex((a) => SCRIPT_OPTION.test(a)) + 1 : ['eval', 'iex', 'invoke-expression'].includes(program) ? 0 : -1;
  if (at < 0 || (at === 0 && SHELLS.has(program))) return null;
  const script = args.slice(at).join(' ');
  return WHOLLY_EXPANDED.test(script) || SUBSTITUTED_COMMAND.test(script) ? `${program} ${script}` : null;
}

/** 一次 git 调用：先看全局参数，再看子命令。 */
function ofGit(args: readonly string[], env: readonly string[]): GitFinding | null {
  let elsewhere = env.some((e) => /^GIT_(?:DIR|WORK_TREE)=.*[$`%]/i.test(e));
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
    else if (/^(?:-C|--git-dir|--work-tree)$/.test(name) && EXPANDS.test(value)) elsewhere = true;
  }
  const verb = args[i]?.toLowerCase();
  if (verb === undefined) return { kind: 'hidden', what: 'git（子命令不在这句里）' };
  if (EXPANDS.test(verb)) return { kind: 'hidden', what: `git ${args[i]}` };
  const rest = args.slice(i + 1);
  if (Object.hasOwn(READS, verb) && READS[verb]!(rest)) {
    const runs = options(rest).find((a) => RUNS_PROGRAM.test(a));
    return runs && verb !== 'diff' && verb !== 'log' ? { kind: 'unknown', what: `git ${verb} ${runs}` } : null;
  }
  if (REF_WRITES.has(verb) || ((verb === 'branch' || verb === 'tag') && forcesRefs(rest))) return { kind: 'refs', what: `git ${verb}` };
  if (!LOCAL_WRITES.has(verb) || (verb === 'submodule' && rest.includes('foreach'))) return { kind: 'unknown', what: ['git', verb, ...(verb === 'submodule' ? ['foreach'] : [])].join(' ') };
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
  const calls = programsOf(command).filter((call) => !call.guessed);
  const assigned = new Set([...command.matchAll(/(?:^|[;&|\n({"']|\b(?:do|then|else|export)\s)\s*([A-Za-z_]\w*)=/g)].map((m) => m[1]!));
  for (const call of calls) {
    const variable = variableProgram(call, assigned) ?? hiddenScript(call);
    if (variable) add({ kind: 'variable', what: variable });
    if (call.program === 'git') add(ofGit(call.args, call.env));
    else if (/^git-(?!bash|cmd|gui)[a-z]/.test(call.program)) {
      // 直接调 git-push 这种：没人这样写，改东西的一律问
      const direct = ofGit([call.program.slice(4), ...call.args], call.env);
      add(direct && { kind: 'unknown', what: call.program });
    }
  }
  for (const reading of commandReadings(command)) {
    for (const [, a, b, c, list] of reading.matchAll(SCRIPT_CALL)) {
      add(ofGit((a ?? b ?? c)?.trim().split(/\s+/).slice(1) ?? list!.split(',').map((w) => w.trim().replace(/^["']|["']$/g, '')).filter(Boolean), []));
    }
  }
  // 引号里的不看（脚本里的模板字符串），除非引号一开头就是替换："$(echo git)" push
  if (SUBSTITUTED_COMMAND.test(command.replace(/"(?!\$\(|`)(?:[^"\\]|\\.)*"|'[^']*'/g, '_'))) add({ kind: 'variable', what: '替换出来的命令名' });
  const configured = CONFIG_ENV.exec(command);
  if (configured && !calls.some((call) => harmlessEnv(call.env))) add({ kind: 'config', what: configured[0].replace(/["'\s=]+$/, '') });
  const program = PROGRAM_ENV.exec(command);
  if (program) add({ kind: 'config', what: program[1]! });
  return found;
}

/** 要问你的第一处（gitFindings 里除了认得的本地写）；没有时为 null。 */
export const gitAskOf = (command: string): GitFinding | null => gitFindings(command).find((f) => f.kind !== 'write') ?? null;

/** 认得出是在改仓库的（认得的本地写、强改或删引用）：当前工作区方式下由宿主拒绝。不认得的不算，走问。 */
export const writesRepository = (command: string): boolean => gitFindings(command).some((f) => f.kind === 'write' || f.kind === 'refs' || f.kind === 'elsewhere');

const ASK_TEXT: Record<Exclude<GitFindingKind, 'write'>, string> = {
  config: '临时改了 git 的设置，这个设置能让 git 去运行别的命令，或者换掉推送的去向',
  variable: '真正要运行的命令写在变量或替换里，看不出是什么',
  hidden: 'git 要做哪一步写在变量或替换里，看不出是什么',
  unknown: 'PalDock 不认得这一步 git 操作，或者它会改仓库的设置、往外发东西',
  elsewhere: '会改仓库，但仓库的位置写在变量里，看不出是哪一个',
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
