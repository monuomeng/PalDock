import type { CommandShell } from './filter-patterns.js';
import { programsOf } from './remote-change.js';
import { attachedTexts, doubleSlashTexts, labelsOf, printsOrSearches } from './root-paths.js';

/** 正文是代码的程序：引号里的文字按代码看，不当成又一条命令。 */
const CODE = /^(?:node|deno|bun|tsx|ts-node|python[\d.]*|py|ruby|perl|php|git|jq|yq)$/;
/** 引号里、管道里的文字会被当成命令跑。 */
const RUNS_TEXT = /^(?:(?:ba|z|da|k|fi)?sh|eval|xargs|parallel|cmd|pwsh|powershell)$/;
const HEREDOC = /^<<-?[ \t]*\\?(["']?)([\w.-]+)\1/;
const MAX_DEPTH = 4;
/** 短选项后面直接跟着绝对路径，至少两段；只有一段的（-C/tmp）后面的规则本来就认。 */
const ATTACHED = /^(-[A-Za-z]{1,5})\/+[^/]+\/+[^/]/;

/**
 * 路径开头写了几个斜杠的，换成一个（//etc/hosts、///etc/hosts → /etc/hosts）：在 bash 里是同一个地方，后面的规则只认一个斜杠的写法。
 * 只管 shell 会当成一个词的，引号可加可不加；引号里又是一条命令的（bash -c "cat //etc/hosts"）里面也换。
 * 短选项和绝对路径连着写的（-C/srv/repo）拆成两个词：后面的规则只认分开写的。不拆哪些见 attachedTexts；路径另加引号的（-C"/srv/repo"）后面本来就认。
 * 不动的：词中间的（src//a.ts、http://x）、后面跟着空格的引号文字（"// TODO"）、代码和写进文件的正文，
 * 测试名、提交说明、打印出来的字，和 Git Bash 里写给 Windows 程序的开关（cmd //c、taskkill //F）。
 * keep：照原文写的这个词（去掉引号）要原样留着：项目自己就在网络路径上，或者在 Windows 上是开关（isGitBashSwitch）。
 */
export function singleSlashed(command: string, shell: CommandShell | undefined, keep: (word: string) => boolean = () => false, depth = 0): string {
  if (shell === 'powershell' || !command.includes('/') || depth > MAX_DEPTH) return command;
  const calls = programsOf(command).filter((c) => !c.guessed);
  const feeds = calls.some((c) => RUNS_TEXT.test(c.program));
  /** 每段带空格的参数是写给哪些程序的。 */
  const users = new Map<string, Set<string>>();
  for (const { program, args } of calls) for (const arg of args) if (/\s/.test(arg)) users.set(arg, (users.get(arg) ?? new Set()).add(program));
  const isText = doubleSlashTexts(command);
  const isLabel = labelsOf(calls);
  const isAttachedText = attachedTexts(command, calls);
  /** 整段是一串选项的（LDFLAGS="$LDFLAGS -L/usr/lib -R/usr/lib"）不是命令，里面哪一个都不拆，和先后无关：没有命令分隔符，每个词都以 - 或 $ 开头。 */
  const isOptions = !/[;|&\n`]|\$\(/.test(command) && command.trim().split(/\s+/).every((word) => /^[-$]/.test(word));
  const isCommand = (text: string) => {
    if (!/\s/.test(text) || !text.includes('/') || isLabel(text)) return false;
    const programs = [...(users.get(text) ?? [])];
    return feeds || programs.length === 0 || !programs.every((p) => CODE.test(p) || printsOrSearches(p));
  };

  let out = '';
  /** 还没合上的引号、括号、反引号，记的是合上它的那个字符。 */
  const open: string[] = [];
  /** 还在一个词的开头：前面最多只有引号和反斜杠。 */
  let start = true;
  /** 这个词开头已经去掉了几个斜杠。 */
  let dropped = 0;
  const bodies: { end: string; line: string }[] = [];
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const top = open.at(-1);
    const quoted = top === '"' || top === "'";
    if (start && ch === '/' && /^(?:["']|\\(?=[/"']))*\//.test(command.slice(i + 1))) {
      const word = (quoted ? quotedText(command, i - 1) : null) ?? /^\/[^\s;|&<>()"'`\\]*/.exec(command.slice(i))![0];
      if (quoted && /^\/+(?:\s|$)/.test(command.slice(i))) start = false;
      else if (isText(word) || keep('/'.repeat(dropped) + wordFrom(command, i, quoted ? top : '', open.includes('`')))) start = false;
      else {
        if (command.startsWith('\\/', i + 1)) i++;
        dropped++;
        continue;
      }
    }
    if (!/["'\\]/.test(ch)) dropped = 0;
    if (start && ch === '-' && dropped === 0 && !isOptions && /^-[A-Za-z]{1,5}\\?\//.test(command.slice(i, i + 12))) {
      const word = wordFrom(command, i, quoted ? top : '', open.includes('`'));
      const option = ATTACHED.exec(word)?.[1];
      if (option !== undefined && !(isAttachedText(word) ?? !standsAlone(command, quoted ? i - 1 : i, quoted, word))) {
        out += option + (quoted ? `${top} ${top}` : ' ');
        i += option.length - 1;
        continue;
      }
    }
    if (start && top !== "'" && /^\\\/["'\\]*\//.test(command.slice(i))) continue;
    if (!quoted && ch === '$' && command[i + 1] === "'") {
      // $'…' 里的 \' 不收尾
      const text = /^\$'(?:[^'\\]|\\[\s\S])*'/.exec(command.slice(i))?.[0];
      if (text !== undefined) {
        out += start ? text.replace(/^\$'\/{2,}(?=[^\s'])/, "$$'/") : text;
        i += text.length - 1;
        start = false;
        continue;
      }
    }
    if (ch === '\\' && top !== "'") {
      const next = command[i + 1] ?? '';
      out += ch + next;
      i++;
      start &&= /^["'\\]?$/.test(next);
      continue;
    }
    if (ch === top) {
      open.pop();
      out += ch;
      continue;
    }
    if (ch === '`' && top !== "'") {
      open.push(ch);
      start = true;
    } else if (ch === '$' && command[i + 1] === '(' && top !== "'") {
      open.push(')');
      out += '$(';
      i++;
      start = true;
      continue;
    } else if (quoted) {
      // 整个词加了引号的 "--out=//tmp/x"
      start = ch === '=' && /["'][\w-]+$/.test(out.slice(-80));
    } else if (ch === '"' || ch === "'") {
      const text = quotedText(command, i);
      if (text !== null && isCommand(text)) {
        out += ch + singleSlashed(text, 'posix', keep, depth + 1) + ch;
        i += text.length + 1;
        start = false;
        continue;
      }
      open.push(ch);
    } else if (ch === '#' && start && (i === 0 || /\s/.test(command[i - 1]!))) {
      const end = command.indexOf('\n', i);
      out += command.slice(i, end < 0 ? undefined : end);
      i = (end < 0 ? command.length : end) - 1;
      continue;
    } else if (ch === '<' && command[i - 1] !== '<' && HEREDOC.test(command.slice(i))) {
      const from = command.lastIndexOf('\n', i) + 1;
      const to = command.indexOf('\n', i);
      bodies.push({ end: HEREDOC.exec(command.slice(i))![2]!, line: command.slice(from, to < 0 ? undefined : to) });
      start = true;
    } else if (ch === '\n' && bodies.length > 0) {
      out += ch;
      i++;
      for (const { end, line } of bodies.splice(0)) {
        const rest = command.slice(i);
        const close = new RegExp(String.raw`^[ \t]*${end.replaceAll('.', '\\.')}[ \t]*\r?$`, 'm').exec(rest);
        const body = rest.slice(0, close?.index);
        out += programsOf(line).some((c) => RUNS_TEXT.test(c.program)) ? singleSlashed(body, 'posix', keep, depth + 1) : body;
        i += body.length;
      }
      i--;
      start = true;
      continue;
    } else {
      if (ch === '(') open.push(')');
      // 选项和值连写的（-C//srv/x）也算词的开头
      start = /[\s;|&()<>={,]/.test(ch) || (/[A-Za-z]/.test(ch) && /^\s?-$/.test(out.slice(-2)));
    }
    out += ch;
  }
  // 引号不成对的分不清哪里是词：看着像词开头的都换
  if (!open.some((c) => c === '"' || c === "'")) return out;
  const apart = command.replace(/(?<=^|\s)(-(?![IL]\/)[A-Za-z]{1,5})(?=\/+[^/\s]+\/+[^/\s])/g, '$1 ');
  return apart.replace(/(?<=^|[\s'"`=])\/{2,}(?=[^\s/])/g, (slashes, at: number) => (keep(wordFrom(apart, at, /["']/.exec(apart[at - 1] ?? '')?.[0], apart[at - 1] === '`')) ? slashes : '/'));
}

/**
 * 没认出是哪个程序的参数时（env -C/srv/x、xargs -a/srv/list 剥掉了），看着像不像单独的一个选项：
 * 赋值后面的（X=-R/usr/lib）、引号里带空格的、头文件和库的目录都不像。
 */
const standsAlone = (command: string, at: number, quoted: boolean, word: string): boolean => /^$|[\s;|&(`]/.test(command[at - 1] ?? '') && !/^-[IL]\//.test(word) && !(quoted && /\s/.test(word));

/** 从这里到这个词结束写了什么，去掉引号和转义。quote：这里已经在哪种引号里；ticked：这里在一对反引号里。 */
function wordFrom(command: string, at: number, quote = '', ticked = false): string {
  let word = '';
  for (let i = at; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === quote) quote = '';
    else if (quote === '' && (ch === '"' || ch === "'")) quote = ch;
    else if (quote === '' && (/[\s;|&<>()]/.test(ch) || (ticked && ch === '`'))) break;
    else if (ch === '\\' && (quote === '' || (quote === '"' && /["\\$`]/.test(command[i + 1] ?? '')))) word += command[++i] ?? '';
    else word += ch;
  }
  return word;
}

/** 从这个引号到合上它的那一个之间的原文；没合上返回 null。 */
function quotedText(command: string, at: number): string | null {
  const found = (command[at] === "'" ? /^'([^']*)'/ : /^"((?:[^"\\]|\\[\s\S])*)"/).exec(command.slice(at));
  return found ? found[1]! : null;
}
