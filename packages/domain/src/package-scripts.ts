import type { OperationKind } from './approval-policy.js';
import { classifyCommand, type CommandContext } from './command-policy.js';
import { segments } from './delegable-shape.js';
import { gitAskOf, type GitFinding } from './git-command.js';
import { PNPM_RECURSIVE } from './remote-change-tables.js';
import { remoteChangeOf, type RemoteChange } from './remote-change.js';
import { withoutPrefix } from './test-shape.js';

/**
 * 测试和构建入口看脚本实际写了什么（2026-12-31 Willem 定：不能无条件信任命令名称）。只有纯函数：package.json 由调用方读好传进来，
 * 脚本正文只用来判断。正文里 node scripts/x.mjs 那个文件内部做什么看不到（已知限制）。
 */
export interface ScriptCall {
  name: string;
  /** pnpm x、yarn x 这种没写 run 的：package.json 里没有这个名字时跑的是装好的程序，不是脚本。 */
  bare: boolean;
}

const MANAGER = /^(npm|pnpm|yarn)(?:\.cmd)?(?=\s|$)/i;
const NAME = /^[\w@][\w:./-]*$/;
/** 不写 run 也是跑脚本的名字。 */
const LIFECYCLE = new Set(['test', 'start', 'stop', 'restart']);
const NPM_ALIAS: Readonly<Record<string, string>> = { t: 'test', tst: 'test' };
/** pnpm、yarn 自己的子命令：不是脚本。yarn list 例外：新版 yarn 没有它，package.json 里有同名脚本时跑的是脚本。 */
const BUILTIN = new Set(
  'add audit bin cache config create dedupe deploy dlx env exec fetch help import info init install link list ls outdated pack patch prune publish rebuild remove rm root store unlink up update upgrade version versions view why workspace workspaces'.split(' '),
);
const HARMLESS_FLAG = /^(?:-s|--silent|--if-present|--color|--no-color)$/;

/** 一段命令跑的是哪个 package.json 脚本；不是跑脚本返回 null，看得出是但认不全（--prefix、-w、-C、--filter 这类）返回 'unknown'。 */
export function scriptCallOf(segment: string): ScriptCall | 'unknown' | null {
  const text = withoutPrefix(segment.trim());
  const manager = MANAGER.exec(text)?.[1]?.toLowerCase();
  if (!manager) return null;
  const words = text.split(/\s+/).slice(1);
  if (words.length === 1 && /^(?:-v|--version)$/.test(words[0]!)) return null;
  // yarn workspace web test、yarn workspaces run test：换了包
  if (manager === 'yarn' && /^workspaces?$/.test(words[0] ?? '') && words.length > 2) return 'unknown';
  let explicit = false;
  let i = 0;
  for (; i < words.length; i++) {
    const word = words[i]!;
    if (HARMLESS_FLAG.test(word)) continue;
    // 名字前面有不认得的选项：可能换了目录，不知道跑的是哪个包的脚本
    if (word.startsWith('-') || (!explicit && manager === 'pnpm' && PNPM_RECURSIVE.test(word) && i < words.length - 1)) return 'unknown';
    if (!explicit && (word === 'run' || word === 'run-script' || (manager === 'npm' && /^(?:rum|urn)$/.test(word)))) explicit = true;
    else break;
  }
  const word = words[i];
  if (word === undefined) return explicit ? 'unknown' : null;
  const name = (manager === 'npm' && !explicit && NPM_ALIAS[word]) || word;
  if (!explicit && !LIFECYCLE.has(name) && (manager === 'npm' || (BUILTIN.has(name) && !(manager === 'yarn' && name === 'list')))) return null;
  if (!NAME.test(name)) return 'unknown';
  // npm 自己的选项写在名字后面也算数，-- 之后的才传给脚本
  const rest = words.slice(i + 1);
  const end = rest.indexOf('--');
  const own = end < 0 ? rest : rest.slice(0, end);
  if (own.some((w) => (manager === 'npm' ? w.startsWith('-') && !HARMLESS_FLAG.test(w) : /^(?:-C|-r|-w|-F|--(?:dir|cwd|filter|recursive|prefix|workspace\S*)(?:=.*)?)$/.test(w)))) return 'unknown';
  return { name, bare: !explicit && !LIFECYCLE.has(name) };
}

/** 换了包再跑脚本（或装依赖）的写法。 */
export interface PackageSwitch {
  /** 换去哪：写明的目录、包名，或者说不准是哪几个（所有工作区、带通配的筛选）。 */
  to: { dir: string } | { name: string } | null;
  /** 去掉换包的选项以后的命令：在那个包的目录里直接这样写。 */
  rest: string;
}

/** pnpm、yarn 自己的、值另写一个词的选项。 */
const OWN_VALUES = /^(?:-C|--(?:dir|prefix|cwd)|-F|--filter(?:-prod)?|--reporter|--loglevel|--workspace-concurrency|--resume-from|--test-pattern|--changed-files-ignore-pattern|--store-dir|--registry)$/;

/**
 * pnpm、yarn 后面的词里，从头起只是它自己的选项（连同选项的值）和 run、recursive 的有几个；再往后是子命令、脚本名或程序名，
 * 它后面的选项归那个脚本或程序。最后一个选项缺值时比总数大。
 */
export function ownWords(words: readonly string[]): number {
  let run = false;
  let i = 0;
  for (; i < words.length; i++) {
    const word = words[i]!;
    if (word.startsWith('-')) i += OWN_VALUES.test(word) ? 1 : 0;
    else if (run || !(word === 'run' || word === 'run-script' || PNPM_RECURSIVE.test(word))) return i;
    else run ||= word.startsWith('run');
  }
  return i;
}

const DIR_OPTION: Readonly<Record<string, RegExp>> = { npm: /^(?:--prefix|-C)(?:=(.+))?$/, pnpm: /^(?:-C|--dir|--prefix)(?:=(.+))?$/, yarn: /^--cwd(?:=(.+))?$/ };
const NAME_OPTION: Readonly<Record<string, RegExp>> = { npm: /^(?:-w|--workspace)(?:=(.+))?$/, pnpm: /^(?:-F|--filter)(?:=(.+))?$/ };
const EVERYWHERE = /^(?:--workspaces|-ws|-r|--recursive|-w|--workspace-root|--parallel|--stream)$/;
const WORD = /(?:"[^"]*"|'[^']*'|[^\s"'])+/g;
/** 在哪个目录里跑结果就在哪的子命令。 */
const IN_PACKAGE = new Set('install i ci add ls list'.split(' '));

/**
 * npm --prefix D test、pnpm -C D test、yarn --cwd D test、pnpm --filter 名字 test、yarn workspace 名字 test 这类：换去哪，剩下的命令是什么。
 * 不是换包的、剩下的不是跑脚本（npm --prefix D exec 仍在原来的目录里跑）、选项写了不止一次的返回 null。
 */
export function packageSwitch(segment: string): PackageSwitch | null {
  const text = segment.trim();
  const prefix = text.slice(0, text.length - withoutPrefix(text).length);
  const words: string[] = withoutPrefix(text).match(WORD) ?? [];
  const manager = MANAGER.exec(words[0] ?? '')?.[1]?.toLowerCase();
  if (!manager) return null;
  const end = words.indexOf('--');
  const found: { dir?: string; name?: string; all?: true }[] = [];
  const rest = [words[0]!];
  let i = 1;
  let named = false;
  if (manager === 'yarn' && words[1] === 'workspace' && words[2]) {
    found.push({ name: words[2] });
    i = 3;
  } else if (manager === 'yarn' && words[1] === 'workspaces') {
    found.push({ all: true });
    i = words[2] === 'foreach' ? 3 : 2;
  }
  for (; i < words.length; i++) {
    const word = words[i]!;
    // pnpm、yarn 写在脚本名后面的选项是传给脚本的
    const own = (end < 0 || i < end) && !(named && manager !== 'npm');
    const dir = own ? DIR_OPTION[manager]!.exec(word) : null;
    const name = own ? NAME_OPTION[manager]?.exec(word) : null;
    if (dir || name) {
      const value = (dir ?? name)![1] ?? words[++i];
      if (!value) return null;
      found.push(dir ? { dir: value } : { name: value });
    } else if (own && (EVERYWHERE.test(word) || (manager === 'pnpm' && !named && PNPM_RECURSIVE.test(word) && i < words.length - 1 && !words.slice(0, i).includes('run')))) found.push({ all: true });
    else {
      rest.push(word);
      named ||= !word.startsWith('-') && !/^run(?:-script)?$/.test(word);
    }
  }
  if (found.length === 0) return null;
  const command = rest.join(' ');
  const call = scriptCallOf(command);
  if (call === 'unknown' || (call === null && !IN_PACKAGE.has(rest[1] ?? ''))) return null;
  const bare = (w: string) => w.replace(/["']/g, '');
  const only = found.length === 1 ? found[0]! : {};
  const to = only.dir !== undefined && /^[\p{L}\p{N}_./\\:@+ -]+$/u.test(bare(only.dir)) ? { dir: bare(only.dir) } : only.name !== undefined && /^(?:@[\w.-]+\/|\.\/)?[\w-][\w./-]*$/.test(bare(only.name)) && !bare(only.name).includes('..') ? { name: bare(only.name) } : null;
  // 目录写得认不出的、换了好几次的：不知道在哪跑
  return to === null && found.some((f) => f.dir !== undefined) ? null : { to, rest: `${prefix}${command}` };
}

/** 最多往里展开几层 npm run。 */
const MAX_NESTING = 3;
/** 会再去跑别的脚本、名字从通配或配置里来的工具：展开不了。 */
const SCRIPT_RUNNERS = /^(?:npm-run-all2?|run-s|run-p|concurrently|turbo|nx|lerna|wireit|rush)(?=\s|$)/i;
const RUNNER_PREFIX = /^(?:(?:npx|pnpx|bunx|yarn|pnpm|npm)(?:\.cmd)?(?:\s+(?:exec|dlx|run|x|-y|--yes|--))*\s+)?/i;

/** 替你去跑别的脚本的工具跑的是哪些：turbo run a b、lerna run a、nx run-many -t a，和只在本包里跑的 npm-run-all、run-s、concurrently。 */
export interface RunnerTasks {
  /** 可能是脚本名的词（只求多不求准，对不上的自然找不到）；带 * 的是通配。 */
  names: string[];
  /** 只跑自己这个包的脚本；否则每个包都跑。 */
  local: boolean;
  /** 整句写在引号里的命令（concurrently "npm run a"）。 */
  commands: string[];
  /** turbo、lerna、nx 点名要跑的每个任务（取自 names 的写法）；看不出是去跑任务的（turbo gen、nx g）是空的。 */
  asked: string[];
}

/** 看名字就知道是跑测试、构建、代码检查的任务。 */
const CHECK_TASK = /^(?:test|build|lint|check|type-?check)(?::|$)/;
/** 带值、值不是任务名的选项（写成两个词的）。--parallel 在 turbo、lerna 里不带值，不在内。 */
const TASK_OPTIONS = /^(?:-F|--(?:filter|scope|ignore|since|concurrency|projects?|exclude|configuration|output-logs|log-order|base|head|cache-dir|runner))$/;

function askedTasks(tool: string, sub: string, words: readonly string[]): string[] {
  const bare = tool === 'turbo' && CHECK_TASK.test(sub);
  if (!/^(?:turbo|lerna|nx)$/.test(tool) || !(bare || /^(?:run|run-many|affected)$/.test(sub))) return [];
  const after = words.slice(words.indexOf(sub) + (bare ? 0 : 1));
  const many = tool === 'nx' && sub !== 'run';
  const out: string[] = [];
  // nx run-many -t a b、--target=a,b：任务写在选项里；别的直接写在后面
  let taking = !many;
  for (let i = 0; i < after.length; i++) {
    const word = after[i]!;
    const target = many ? /^(?:-t|--targets?)(?:=(.*))?$/.exec(word) : null;
    if (target) {
      taking = target[1] === undefined;
      if (target[1]) out.push(...target[1].split(','));
    } else if (word.startsWith('-')) {
      if (TASK_OPTIONS.test(word)) i++;
      if (many) taking = false;
    } else if (taking) out.push(...(many ? word.split(',') : [word]));
  }
  // nx run 项目:任务:配置、turbo run 包#任务
  return out.filter((t) => t !== '').map((t) => (tool === 'nx' && !many ? (t.split(':')[1] ?? t) : (t.split('#')[1] ?? t)));
}

export function runnerTasks(segment: string): RunnerTasks | null {
  const text = withoutPrefix(segment.trim()).replace(RUNNER_PREFIX, '');
  const tool = SCRIPT_RUNNERS.exec(text)?.[0].toLowerCase();
  if (!tool) return null;
  const rest = text.slice(tool.length);
  const words = (rest.split(/\s--(?=\s|$)/)[0]!.match(WORD) ?? []).map((w) => w.replace(/["']/g, ''));
  const sub = words.find((w) => !w.startsWith('-')) ?? '';
  // 名字前后可能连着包名和配置：pa:rel:production、pa#rel、--target=a,b、npm:rel
  const names = words.flatMap((w) => w.replace(/^-[^=]*=?/, '').split(/[\s,]+/)).flatMap((w) => [w, ...w.split('#').slice(1), ...[...w.matchAll(/:/g)].map((m) => w.slice(m.index + 1)), ...(tool === 'nx' ? w.split(':') : [])]);
  return {
    names: [...new Set(names.filter((n) => n !== ''))],
    local: /^(?:npm-run-all2?|run-s|run-p|concurrently|wireit)$/.test(tool),
    commands: tool === 'concurrently' ? [...rest.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]!) : [],
    asked: askedTasks(tool, sub, words),
  };
}

/**
 * npm 在 Windows 上用 cmd、别处用 sh 跑正文，两边读法不一样的都不认：^ 转义、%变量%、$ 变量和替换、反引号、换行、括号，
 * 反斜杠转义的引号，以及单引号里有分隔符的（cmd 不认单引号，'a && del x' 会真的分成两条）。
 */
const AMBIGUOUS = /[\^%$`\r\n(){}]|\\["']|'[^']*[&|<>;][^']*'/;

/** 双引号里的括号两边读法一样（node -e "console.log(1)"），不算说不准；里面拿环境变量的仍然算。 */
const quotedCode = (body: string): string => body.replace(/"[^"\\]*"/g, (q) => (/process\.env|os\.environ/.test(q) ? q : q.replace(/[(){}]/g, '')));

export interface ScriptBody {
  name: string;
  body: string;
}

/**
 * 一个脚本实际会跑的正文：pre、本体、post，里面的 npm run 接着展开。缺名字、有环、超过三层、正文读法说不准的返回 null。
 * pnpm 默认不跑 pre / post，照样算上（只会多看）。
 */
export function scriptBodies(name: string, scripts: Readonly<Record<string, string>>): ScriptBody[] | null {
  const out: ScriptBody[] = [];
  const visit = (script: string, trail: readonly string[]): boolean => {
    if (trail.length > MAX_NESTING || trail.includes(script) || !Object.hasOwn(scripts, script)) return false;
    return [`pre${script}`, script, `post${script}`].every((key) => !Object.hasOwn(scripts, key) || read(key, [...trail, script]));
  };
  const read = (key: string, trail: readonly string[]): boolean => {
    const body = scripts[key];
    if (typeof body !== 'string' || AMBIGUOUS.test(quotedCode(body))) return false;
    const parts = segments(body);
    if (!parts) return false;
    out.push({ name: key, body });
    return parts.every((part) => {
      const text = part.text.replace(/^cross-env(?:\s+\w+=\S*)*\s+/, '').replace(/^npx\s+/, '');
      // 包管理器不在开头（前面有认不得的赋值、包了一层别的程序）、node --run：里面跑的是哪个脚本看不出
      if (SCRIPT_RUNNERS.test(text) || /\s(?:npm|pnpm|yarn)(?:\.cmd)?\s|^node\s.*--run\b/.test(text)) return false;
      const call = scriptCallOf(text);
      if (call === null) return true;
      if (call === 'unknown') return false;
      return (call.bare && !Object.hasOwn(scripts, call.name)) || visit(call.name, trail);
    });
  };
  return visit(name, []) ? out : null;
}

/** 从最该拦的排起；没列的（普通命令）最轻。 */
const SEVERITY: readonly OperationKind[] = [
  'push_remote', 'merge_branch', 'rewrite_git_history', 'write_outside_worktree', 'network_in_worktree', 'install_dependencies', 'delete_in_worktree', 'run_command_in_worktree',
];

export interface ScriptsVerdict {
  remote: RemoteChange | null;
  git: GitFinding | null;
  operation: OperationKind;
  /** 正文里有删目录、删一批东西的，不管在不在项目里（操作类型只报最重的一种，碰到项目外时看不出来）。 */
  deletes?: true;
}

/** 几段正文合起来属于哪一类：远程变更、要问的 git、最重的操作类型。ctx.cwd 是 package.json 所在的目录。 */
export function scriptsVerdict(bodies: readonly ScriptBody[], ctx: CommandContext): ScriptsVerdict {
  const operations = bodies.map(({ body }) => classifyCommand(body, ctx));
  const anywhere = { ...ctx, isInside: () => true };
  const first = <T>(find: (body: string) => T | null): T | null => bodies.reduce<T | null>((found, { body }) => found ?? find(body), null);
  return {
    remote: first(remoteChangeOf),
    git: first(gitAskOf),
    operation: SEVERITY.find((kind) => operations.includes(kind)) ?? 'run_command_in_worktree',
    ...(bodies.some(({ body }) => classifyCommand(body, anywhere) === 'delete_in_worktree') ? { deletes: true } : {}),
  };
}

/** 类型检查、代码检查这类只报告问题的命令；带自动修、写文件参数的不算。 */
const CHECKERS = /^(?:(?:npx|pnpm(?: exec)?|yarn)\s+)?(?:(?:tsc|vue-tsc)(?=\s.*--noEmit\b)|eslint|prettier(?=\s.*--check\b)|biome\s+(?:check|lint)|stylelint|ruff\s+check|mypy|pyright|cargo\s+(?:check|clippy)|go\s+vet)(?=\s|$)/;
const REWRITES = /\s(?:--?(?:fix\S*|write|apply\S*|unsafe\S*|o|output\S*|out\S*|config|c|rulesdir|plugin|resolve-plugins\S*|init|incremental|tsBuildInfoFile|vettool|toolexec|exec)(?=[\s=]|$))/i;

/** 没有替换、通配、重定向，也没写项目外的位置。 */
const plainWords = (text: string): boolean => !/[$`<>(){}*]|\.\.|\s[\/~]|[A-Za-z]:[\\/]/.test(text);

/**
 * 只读的轮次要跑的构建、代码检查（npm run build、npx tsc --noEmit、npx eslint src）：会写产物，宿主不直接放行，但也不用问用户，交代批。
 * 换了包、说不准是哪个包的（pnpm --filter 找不到的名字、pnpm -r test）也一样交代批。把这些段换成 npm test 返回，别的段原样留着，由调用方按组合命令的规则核对；一段这样的都没有返回 null。
 * turbo、lerna、nx 的任务可能只写在它们自己的配置里：名字看不出是测试、构建、检查，hasScript 又说哪个包里都没有这个脚本的，不算。
 */
export function checksAsTests(command: string, hasScript: (name: string) => boolean = () => false): string | null {
  const parts = segments(command);
  if (!parts) return null;
  let found = false;
  const knownTasks = (asked: readonly string[]) => asked.length > 0 && asked.every((t) => CHECK_TASK.test(t) || hasScript(t));
  const out = parts.map(({ text, op }) => {
    const [, head = '', tail = ''] = /^(.*?)((?:\s+2>&1)?)$/.exec(text) ?? [];
    const away = packageSwitch(head);
    if (away && !(away.to && 'dir' in away.to) && scriptCallOf(away.rest) !== null && plainWords(away.rest)) {
      found = true;
      return `${op ? ` ${op} ` : ''}npm test${tail}`;
    }
    const call = scriptCallOf(head);
    const check = plainWords(head) && (knownTasks(runnerTasks(head)?.asked ?? []) || (call !== null && call !== 'unknown') || (CHECKERS.test(head) && !REWRITES.test(head)));
    found ||= check;
    return `${op ? ` ${op} ` : ''}${check ? `npm test${tail}` : text}`;
  });
  return found ? out.join('') : null;
}
