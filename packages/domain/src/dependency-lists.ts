import { PNPM_RECURSIVE } from './remote-change-tables.js';

/** 每个包管理器里只列出已装依赖的子命令；要连网的（view、outdated、audit）不在内。 */
const LISTS: Readonly<Record<string, RegExp>> = { npm: /^(?:ls|list|explain)$/, pnpm: /^(?:ls|list|why)$/, yarn: /^(?:list|why)$/ };
const SWITCH = /^(?:-r|--recursive|--json|--prod|--dev|--depth=\d+)$/;
const FILTER = /^(?:-F|--filter)(?:=(.+))?$/;
const WORD = /(?:"[^"]*"|'[^']*'|[^\s"'])+/g;
/** 包名、选包的写法：没有变量、替换、重定向，引号外没有通配，不是绝对路径，也不往上级目录走。 */
const plainName = (word: string): boolean => {
  const text = word.replace(/["']/g, '');
  return !/[$`\\;&|<>~]/.test(word) && !/[*?[\](){}!]/.test(word.replace(/"[^"]*"|'[^']*'/g, '')) && !/^[-/]|^[A-Za-z]:|(?:^|[/{])\.\.(?:[/}]|$)/.test(text);
};

/** 一段命令是不是只列依赖（npm ls、pnpm -r why x、yarn list）：和 git log 一样只是看。带名单以外的选项的不算。 */
export function listsDependencies(segment: string): boolean {
  const words: string[] = segment.trim().match(WORD) ?? [];
  const manager = /^(npm|pnpm|yarn)(?:\.cmd)?$/i.exec(words[0] ?? '')?.[1]?.toLowerCase();
  if (!manager) return false;
  let verb = false;
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    const filter = FILTER.exec(word);
    if (SWITCH.test(word)) continue;
    if (word === '--depth' && /^\d+$/.test(words[i + 1] ?? '')) i++;
    else if (filter) {
      if (!plainName(filter[1] ?? words[++i] ?? '-')) return false;
    } else if (verb) {
      if (!plainName(word)) return false;
    } else if (LISTS[manager]!.test(word)) verb = true;
    else if (manager !== 'pnpm' || !PNPM_RECURSIVE.test(word)) return false;
  }
  return verb;
}
