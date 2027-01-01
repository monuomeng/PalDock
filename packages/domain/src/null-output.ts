import type { CommandShell } from './filter-patterns.js';
import { programsOf } from './remote-change.js';

/** 输出写到哪里的选项。连写的短选项，前面只认不带值的字母（-sSo、-fsSLo、-qO）；分大小写。 */
const OUTPUT: Record<string, { short: RegExp; long: string }> = {
  curl: { short: /^-([#01236aBfgGiIjJkLMNpqRsSvVZ]*)o(.*)$/s, long: '--output' },
  wget: { short: /^-([bcdFhHkKLmNpqrSvVx]*)O(.*)$/s, long: '--output-document' },
};
const NULL = '/dev/null';

/**
 * curl、wget 把下载的内容丢到空设备（curl -s -o /dev/null -w "%{http_code}" 网址）：没有写项目外的文件，去掉这一对再判，和不写这个选项一样。
 * 只认这两个程序、输出选项、值恰好是 /dev/null 的；分开写、连着写、--output= 都算。别的程序、别的位置上的 /dev/null 不动。
 * PowerShell 里 /dev/null 不是空设备，不动。
 */
export function withoutNullOutput(command: string, shell: CommandShell | undefined): string {
  if (shell === 'powershell' || !command.includes(NULL)) return command;
  const calls = programsOf(command).filter((c) => !c.guessed && c.program in OUTPUT);
  if (calls.length === 0) return command;
  const cuts: { from: number; to: number; rest: string }[] = [];
  for (const found of command.matchAll(/(?<![\w.$-])(curl|wget)(?:\.exe)?(?=\s)/g)) {
    const program = found[1]!;
    // 当参数写的 curl（curl … curl、echo curl、rm curl）不算，它后面的选项归前面那个程序；同一段也就不会切两次
    if (found.index < (cuts.at(-1)?.to ?? 0) || !programsOf(before(command, found.index) + program).some((c) => !c.guessed && c.program === program && c.args.length === 0)) continue;
    const { short, long } = OUTPUT[program]!;
    const words = wordsFrom(command, found.index + found[0].length);
    // 原文里的这几个词要对得上真正运行的那条命令的参数，光是提到 curl 的不算
    const runs = (upTo: number) => calls.some((c) => c.program === program && words.slice(0, upTo + 1).every((w, i) => w.text === c.args[i]));
    for (let i = 0; i < words.length; i++) {
      const { text, from, to } = words[i]!;
      const [, flags = '', value = ''] = short.exec(text) ?? [];
      const rest = flags && `-${flags}`;
      if ((value === NULL || text === `${long}=${NULL}`) && runs(i)) cuts.push({ from, to, rest });
      else if (((value === '' && short.test(text)) || text === long) && words[i + 1]?.text === NULL && runs(i + 1)) cuts.push({ from, to: words[++i]!.to, rest });
    }
  }
  return cuts.reduceRight((text, { from, to, rest }) => text.slice(0, from) + rest + text.slice(to), command);
}

/** 这条命令写在这个位置前面的部分：从分隔符、或者还没合上的引号和括号算起。 */
function before(command: string, at: number): string {
  /** 还没合上的引号、括号、反引号：合上它的那个字符，和里面这条命令从哪里开始。最外面一层没有要合的。 */
  const open = [{ close: '', from: 0 }];
  for (let i = 0; i < at; i++) {
    const ch = command[i]!;
    const top = open.at(-1)!;
    const quoted = /["']/.test(top.close);
    if (ch === '\\' && top.close !== "'") i++;
    else if (ch === top.close) open.pop();
    else if (!quoted && /["']/.test(ch)) open.push({ close: ch, from: i + 1 });
    else if (ch === '`' && top.close !== "'") open.push({ close: ch, from: i + 1 });
    else if (ch === '(' && (!quoted || (command[i - 1] === '$' && top.close === '"'))) open.push({ close: ')', from: i + 1 });
    else if (/[;|\n()`]/.test(ch) || (ch === '&' && !/[<>]/.test(command[i - 1] ?? '') && command[i + 1] !== '>')) top.from = i + 1;
  }
  return command.slice(open.at(-1)!.from, at);
}

/** 从这里往后、到这条命令结束的每个词：去掉引号以后的样子，和它在原文里的位置。 */
function wordsFrom(command: string, at: number): { text: string; from: number; to: number }[] {
  const words: { text: string; from: number; to: number }[] = [];
  const word = /(?:\s(?<!\n)|\\\r?\n)*((?:[^\s;|&<>()"'`\\]|\\[^\r\n]|"(?:[^"\\]|\\[\s\S])*"|'[^']*')+)/y;
  word.lastIndex = at;
  for (let found = word.exec(command); found; found = word.exec(command)) {
    const raw = found[1]!;
    const text = raw.replace(/"((?:[^"\\]|\\[\s\S])*)"|'([^']*)'|\\([\s\S])/g, (_, double?: string, single?: string, escaped?: string) => double?.replace(/\\([$`"\\])/g, '$1') ?? single ?? escaped ?? '');
    words.push({ text, from: word.lastIndex - raw.length, to: word.lastIndex });
  }
  return words;
}
