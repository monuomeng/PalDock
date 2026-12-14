import { readOnlyCheck } from './task-grant.js';

/**
 * 决定 83 只交认得的形状（监督线程 2026-12-14 审 d530c88：「列出不交的」封不住，边界反过来）。
 * 整条命令按引号外面的 ; && || | 分段，每一段只能是：
 * - cd 一个目录（写法同跑测试的 cd，调用方按真实路径核对目录存在、在自己目录里）；
 * - 只读判断（readOnlyCheck）认为只读的一段，单引号以外不许有 $；
 * - 解释器跑脚本：node / python / python3 / py 加 -e / -p / --eval / --print / -c 和一段带引号的内联脚本（双引号里不许有 $ 和反引号，
 *   反斜杠后面不许跟 " $ ` \），后面不许再有参数（node 会把 -e 后面的 -r、--inspect、--env-file 之类当成自己的选项，监督线程 2026-12-14 实测）；
 *   或一个相对路径的脚本文件（路径里不许有 node_modules 和点开头的段，调用方核对它真实存在、在自己目录里），
 *   外加普通参数（不含 $、引号、通配符，不以 @ 开头：PowerShell 里 @x 是把变量展开成参数）。
 * 段尾可以带 2>&1。至少要有一段是解释器跑脚本。别的程序、变量展开、重定向到文件、后台（单个 &）一律不交。
 * 这是第一层；整条命令另外还要过 readonlyDelegateBlock（第二层），两层都过才交协调助手。
 */
export type ShapeStep = { kind: 'cd'; dir: string } | { kind: 'readonly' } | { kind: 'inline' } | { kind: 'script'; path: string };

const CD = /^cd[ \t]+(?:"(?!~)([^"$`*?[\]%!]*[^"$`*?[\]%!\\])"|'(?!~)([^'$`*?[\]%]*[^'$`*?[\]%\\])'|([\p{L}\p{N}_./:@+-]+))$/u;
const ARGS = String.raw`((?:[ \t]+(?!@)[\w./:=@,+-]+)*)`;
const INLINE = new RegExp(String.raw`^(?:node|python|python3|py)[ \t]+(?:-e|-p|--eval|--print|-c)[ \t]+(?:'[^']*'|"(?:[^"$\x60\\]|\\[^"$\x60\\])*")$`, 'i');
const SCRIPT = new RegExp(String.raw`^(?:node|python|python3|py)[ \t]+((?![-/~])[\w./-]+)${ARGS}$`, 'i');
const TAIL = /[ \t]+2>&1[ \t]*$/;

/** 按引号外面的 ; && || | 分段；单个 &（放到后台，>& 里的不算）或引号没配对返回 null。 */
function segments(command: string): string[] | null {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      current += ch;
      if (quote === '"' && ch === '\\' && i + 1 < command.length) current += command[++i];
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      out.push(current);
      current = '';
      i++;
    } else if (ch === ';' || ch === '|') {
      out.push(current);
      current = '';
    } else if (ch === '&' && command[i - 1] !== '>') return null;
    else current += ch;
  }
  if (quote) return null;
  out.push(current);
  return out.map((s) => s.trim());
}

/** 一段是哪种形状；都不是返回 null。 */
function stepOf(segment: string): ShapeStep | null {
  const text = segment.replace(TAIL, '');
  const cd = CD.exec(text);
  if (cd) {
    const dir = cd[1] ?? cd[2] ?? cd[3]!;
    return dir.startsWith('-') ? null : { kind: 'cd', dir };
  }
  if (INLINE.test(text)) return { kind: 'inline' };
  const script = SCRIPT.exec(text);
  // 脚本路径里有 node_modules 或点开头的段（.bin、.git、.venv）的不认：node node_modules/.bin/tsc 等于跑别的程序
  if (script) return script[1]!.split('/').some((p) => p === 'node_modules' || (p.startsWith('.') && p !== '.')) ? null : { kind: 'script', path: script[1]! };
  if (text.replace(/'[^']*'/g, '').includes('$')) return null;
  return readOnlyCheck(text).kind === 'readonly' ? { kind: 'readonly' } : null;
}

/** 命令的形状（按段的顺序）；不是「只读的段加解释器跑脚本」这种形状返回 null。 */
export function delegableShape(command: string): ShapeStep[] | null {
  const parts = segments(command);
  if (!parts || parts.some((p) => p === '')) return null;
  const steps: ShapeStep[] = [];
  for (const part of parts) {
    const step = stepOf(part);
    if (!step) return null;
    steps.push(step);
  }
  return steps.some((s) => s.kind === 'inline' || s.kind === 'script') ? steps : null;
}
