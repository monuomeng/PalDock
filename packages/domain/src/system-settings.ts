import { programsOf, type ProgramCall } from './remote-change.js';
import { wrappedScripts } from './user-only.js';

/**
 * 会留下来的系统改动（2027-01-01 起只由用户批）：定时和计划任务、服务和开机自启、注册表和系统偏好、账号和系统的环境变量、
 * PowerShell 执行策略、钥匙圈、包管理器的账号配置。查看的、启动停止的、只在这一次运行里起作用的不算。
 * 只看程序位置上的名字。
 */
export const SETTINGS_NOTE = '会改这台电脑或你这个账号的设置（计划任务、服务、开机启动、环境变量这类），不在项目里。';

/** 子命令和选项不分大小写。 */
const set = (words: string) => new Set(words.split(' '));
type Changes = (args: readonly string[]) => boolean;

/** 子命令：第一个不是选项的词。前面有选项的，那个词也可能是选项的值，再往后看一个。 */
const verbs = (args: readonly string[]): string[][] => {
  const words = args.filter((a) => !a.startsWith('-')).map((a) => a.toLowerCase());
  return args[0]?.startsWith('-') ? [words, words.slice(1)] : [words];
};
const verb = (changing: ReadonlySet<string>): Changes => (args) => verbs(args).some(([first]) => first !== undefined && changing.has(first));
const option = (pattern: RegExp): Changes => (args) => args.some((a) => pattern.test(a));

/** npm、pnpm 的 config set，写进项目自己的 .npmrc 的不算。 */
const packageConfig: Changes = (args) =>
  verbs(args).some(([first = '', second = '']) => first === 'set' || (/^(?:config|c)$/.test(first) && /^(?:set|delete|rm|edit)$/.test(second))) &&
  !/(?:^| )(?:--location|-L)[ =]project(?: |$)/.test(args.join(' '));

const PROGRAMS: Record<string, Changes> = {
  crontab: (args) => !args.includes('-l') || args.some((a) => /^-[er]$/.test(a)),
  at: (args) => !args.some((a) => /^-[lcV]$/.test(a)),
  batch: () => true,
  schtasks: option(/^(?:\/{1,2}|-)(?:create|change|delete)$/i),
  sc: (args) => verb(set('create config delete failure'))(args[0]?.startsWith('\\\\') ? args.slice(1) : args),
  systemctl: verb(set('enable disable reenable mask unmask edit link set-default')),
  loginctl: verb(set('enable-linger disable-linger')),
  launchctl: verb(set('load unload bootstrap bootout enable disable submit remove')),
  reg: verb(set('add delete import copy restore load unload')),
  defaults: verb(set('write delete delete-all import rename')),
  setx: () => true,
  gpg: option(/^--(?:import|delete-(?:secret-)?keys?|delete-secret-and-public-keys?)$/),
  npm: packageConfig,
  pnpm: packageConfig,
};
PROGRAMS.gpg2 = PROGRAMS.gpg!;

const CMDLETS: Record<string, Changes> = {
  ...Object.fromEntries(['register-scheduledtask', 'unregister-scheduledtask', 'set-scheduledtask', 'enable-scheduledtask', 'disable-scheduledtask', 'new-service', 'set-service', 'remove-service'].map((name) => [name, () => true])),
  'set-executionpolicy': (args) => !args.some((a) => /^(?:-\w+:)?process$/i.test(a)),
};

/** 项目里自己的脚本（./batch、tools/at.cmd）和系统工具重名的不算。 */
const ownScript = (word: string): boolean => /[\\/]/.test(word) && !/^(?:[\\/$%]|[A-Za-z]:)/.test(word);
/** 只是看用法。 */
const asksHelp = (args: readonly string[]): boolean => /^\/{1,2}\?$/.test(args.at(-1) ?? '') || (args.length === 1 && args[0] === '--help');

const changes = ({ program, word, args, guessed }: ProgramCall): boolean =>
  !guessed && !asksHelp(args) && ((CMDLETS[program] ?? (ownScript(word) ? undefined : PROGRAMS[program]))?.(args) ?? false);

/** 喂给别的程序的正文（cat > notes.md <<'EOF'、@'…'@）只是文字；喂给 shell 的、里面有替换会先跑的留着。 */
const SHELL_HEAD = /(?<![\w.-])(?:(?:ba|z|da|k)?sh|powershell|pwsh|cmd|iex|Invoke-Expression)(?:\.exe)?(?![\w.-])/i;
const HEREDOC = /^([^\n]*(?<!<)<<(?!<)-?[ \t]*(\\|["']?)([\w.-]+)\2?[^\n]*)\n([\s\S]*?)(?=\n[ \t]*\3[ \t]*\r?(?:\n|$))/gm;
const withoutBodies = (command: string): string =>
  command
    .replace(HEREDOC, (whole, head: string, quote: string, _word, body: string) => (SHELL_HEAD.test(head) || (!quote && /\$\(|`/.test(body)) ? whole : head))
    .replace(/@(['"])[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*\1@/g, (whole) => (SHELL_HEAD.test(command) || whole.includes('$(') ? whole : "''"));

/** [Environment]::SetEnvironmentVariable(名字, 值, 范围)：没有范围、范围是 Process 的只在这个进程里。 */
function setsVariable(command: string): boolean {
  const masked = command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (q) => (q.startsWith('"') && q.includes('$(') ? q : q[0] + '_'.repeat(q.length - 2) + q[0]));
  return [...masked.matchAll(/::\s*SetEnvironmentVariable\s*\(/gi)].some((m) => {
    const from = m.index + m[0].length;
    const commas: number[] = [];
    let depth = 0;
    let end = from;
    for (; end < masked.length && depth >= 0; end++) {
      const ch = masked[end];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (ch === ',' && depth === 0) commas.push(end);
    }
    return commas.length >= 2 && !/^[\s\\"']*(?:\[[\w.]+\]::)?Process[\s\\"')]*$/i.test(command.slice(commas[1]! + 1, end));
  });
}

/** 命令会改这台电脑或这个账号的设置。外壳里带着的脚本也看。 */
export function changesSettings(command: string, depth = 0): boolean {
  const text = withoutBodies(command);
  return setsVariable(text) || programsOf(text).some(changes) || (depth < 2 && wrappedScripts(text).some(({ script }) => changesSettings(script, depth + 1)));
}

const install: Changes = verb(set('install'));
const toolInstall: Changes = (args) => verbs(args).some((words) => words[0] === 'tool' && words[1] === 'install');
const INSTALLERS: Record<string, Changes> = {
  ...Object.fromEntries(['pipx', 'brew', 'scoop', 'apt', 'apt-get', 'dnf', 'yum', 'gem'].map((name) => [name, install])),
  yarn: (args) => verbs(args).some((words) => words[0] === 'global' && words[1] === 'add'),
  uv: toolInstall,
  pacman: option(/^(?:-[SU](?![a-z]*[silgpc])[a-z]*|--sync|--upgrade)$/),
  code: option(/^--install-extension(?:=|$)/),
};

/** 装到项目外的全局软件（npm install -g、winget 这些由 classifyCommand 的 INSTALL 认）。 */
export const installsGlobally = (command: string): boolean =>
  programsOf(withoutBodies(command)).some(({ program, word, args, guessed }) => !guessed && !ownScript(word) && !!INSTALLERS[program]?.(args));
