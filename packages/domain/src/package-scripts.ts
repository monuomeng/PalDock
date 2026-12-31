import type { OperationKind } from './approval-policy.js';
import { classifyCommand, type CommandContext } from './command-policy.js';
import { segments } from './delegable-shape.js';
import { gitAskOf, type GitFinding } from './git-command.js';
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
/** pnpm、yarn 自己的子命令：不是脚本。 */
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
    if (word.startsWith('-')) return 'unknown';
    if (!explicit && (word === 'run' || word === 'run-script')) explicit = true;
    else break;
  }
  const word = words[i];
  if (word === undefined) return explicit ? 'unknown' : null;
  const name = (manager === 'npm' && !explicit && NPM_ALIAS[word]) || word;
  if (!explicit && !LIFECYCLE.has(name) && (manager === 'npm' || BUILTIN.has(name))) return null;
  if (!NAME.test(name)) return 'unknown';
  // npm 自己的选项写在名字后面也算数，-- 之后的才传给脚本
  const rest = words.slice(i + 1);
  const end = rest.indexOf('--');
  const own = end < 0 ? rest : rest.slice(0, end);
  if (own.some((w) => (manager === 'npm' ? w.startsWith('-') && !HARMLESS_FLAG.test(w) : /^(?:-C|-r|-w|-F|--(?:dir|cwd|filter|recursive|prefix|workspace\S*)(?:=.*)?)$/.test(w)))) return 'unknown';
  return { name, bare: !explicit && !LIFECYCLE.has(name) };
}

/** 最多往里展开几层 npm run。 */
const MAX_NESTING = 3;
/** 会再去跑别的脚本、名字从通配或配置里来的工具：展开不了。 */
const SCRIPT_RUNNERS = /^(?:npm-run-all2?|run-s|run-p|concurrently|turbo|nx|lerna|wireit|rush)(?=\s|$)/i;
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
}

/** 几段正文合起来属于哪一类：远程变更、要问的 git、最重的操作类型。ctx.cwd 是 package.json 所在的目录。 */
export function scriptsVerdict(bodies: readonly ScriptBody[], ctx: CommandContext): ScriptsVerdict {
  const operations = bodies.map(({ body }) => classifyCommand(body, ctx));
  const first = <T>(find: (body: string) => T | null): T | null => bodies.reduce<T | null>((found, { body }) => found ?? find(body), null);
  return {
    remote: first(remoteChangeOf),
    git: first(gitAskOf),
    operation: SEVERITY.find((kind) => operations.includes(kind)) ?? 'run_command_in_worktree',
  };
}

/** 类型检查、代码检查这类只报告问题的命令；带自动修、写文件参数的不算。 */
const CHECKERS = /^(?:(?:npx|pnpm(?: exec)?|yarn)\s+)?(?:(?:tsc|vue-tsc)(?=\s.*--noEmit\b)|eslint|prettier(?=\s.*--check\b)|biome\s+(?:check|lint)|stylelint|ruff\s+check|mypy|pyright|cargo\s+(?:check|clippy)|go\s+vet)(?=\s|$)/;
const REWRITES = /\s(?:--?(?:fix\S*|write|apply\S*|unsafe\S*|o|output\S*|out\S*|config|c|rulesdir|plugin|resolve-plugins\S*|init|incremental|tsBuildInfoFile|vettool|toolexec|exec)(?=[\s=]|$))/i;

/**
 * 只读的轮次要跑的构建、代码检查（npm run build、npx tsc --noEmit、npx eslint src）：会写产物，宿主不直接放行，但也不用问用户，交代批。
 * 把这些段换成 npm test 返回，别的段原样留着，由调用方按组合命令的规则核对；一段这样的都没有返回 null。
 */
export function checksAsTests(command: string): string | null {
  const parts = segments(command);
  if (!parts) return null;
  let found = false;
  const out = parts.map(({ text, op }) => {
    const [, head = '', tail = ''] = /^(.*?)((?:\s+2>&1)?)$/.exec(text) ?? [];
    const call = scriptCallOf(head);
    const plain = !/[$`<>(){}*]|\.\.|\s[\/~]|[A-Za-z]:[\\/]/.test(head);
    const check = plain && ((call !== null && call !== 'unknown') || (CHECKERS.test(head) && !REWRITES.test(head)));
    found ||= check;
    return `${op ? ` ${op} ` : ''}${check ? `npm test${tail}` : text}`;
  });
  return found ? out.join('') : null;
}
