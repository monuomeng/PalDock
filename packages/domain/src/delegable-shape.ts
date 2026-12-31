import { readOnlyCheck } from './task-grant.js';
import { isTextTool, maskLiterals, textStepOf, type TextStep } from './text-tools.js';

/**
 * 决定 83 只交认得的形状（监督线程 2026-12-14 审 d530c88：「列出不交的」封不住，边界反过来）。
 * 整条命令按引号外面的 ; && || | 分段，每一段只能是：
 * - cd 一个目录（写法同跑测试的 cd，调用方按真实路径核对目录存在、在自己目录里）；
 * - 只读判断（readOnlyCheck）认为只读的一段，单引号以外不许有 $；
 * - 解释器跑脚本：node / python / python3 / py 加 -e / -p / --eval / --print / -c 和一段带引号的内联脚本（双引号里不许有 $ 和反引号，
 *   反斜杠后面不许跟 " $ ` \），后面不许再有参数（node 会把 -e 后面的 -r、--inspect、--env-file 之类当成自己的选项，监督线程 2026-12-14 实测）；
 *   或一个相对路径的脚本文件（路径里不许有 node_modules 和点开头的段，调用方核对它真实存在、在自己目录里），
 *   外加普通参数（不含 $、引号、通配符，不以 @ 开头：PowerShell 里 @x 是把变量展开成参数）。
 * - 文本工具（决定 84，见 text-tools.ts）：awk、cut、sort、uniq、grep、tr、sed 子集、jq 认得的写法；文件操作数调用方逐个核对；
 *   这几个名字认不出的写法不再退回去按只读命令认。
 * 换行（LF、CRLF）只许在内联脚本和 awk、sed、jq 的单引号程序里面；引号外的换行等于另起一条命令，不交。
 * 段尾可以带 2>&1。至少要有一段是解释器跑脚本或文本工具。别的程序、变量展开、输入输出重定向、后台（单个 &）一律不交。
 * 这是第一层；整条命令另外还要过 readonlyDelegateBlock（第二层），两层都过才交协调助手。
 */
export type ShapeStep =
  | { kind: 'cd'; dir: string }
  | { kind: 'readonly'; text: string }
  | { kind: 'inline' }
  | { kind: 'script'; path: string }
  | ({ kind: 'text' } & TextStep)
  /** 下面几种只有 delegableForm 给：跑测试、在这些位置里搜索、括号（子 shell，里面的 cd 出来就不算）。 */
  | { kind: 'test' }
  | { kind: 'search'; paths: string[] }
  | { kind: 'open' }
  | { kind: 'close' };

const CD = /^cd[ \t]+(?:"(?!~)([^"$`*?[\]%!]*[^"$`*?[\]%!\\])"|'(?!~)([^'$`*?[\]%]*[^'$`*?[\]%\\])'|([\p{L}\p{N}_./:@+-]+))$/u;
const ARGS = String.raw`((?:[ \t]+(?!@)[\w./:=@,+-]+)*)`;
const INLINE = new RegExp(String.raw`^(?:node|python|python3|py)[ \t]+(?:-e|-p|--eval|--print|-c)[ \t]+(?:'[^']*'|"(?:[^"$\x60\\]|\\[^"$\x60\\])*")$`, 'i');
const SCRIPT = new RegExp(String.raw`^(?:node|python|python3|py)[ \t]+((?![-/~])[\w./-]+)${ARGS}$`, 'i');
const TAIL = /[ \t]+2>&1[ \t]*$/;

/** 按引号外面的 ; && || | 分段（piped：这一段接在单个 | 后面）；单个 &（放到后台，>& 里的不算）、引号外的换行或引号没配对返回 null。 */
export interface Segment {
  text: string;
  piped: boolean;
  /** 和前一段之间的分隔符；第一段是空串。 */
  op: '' | ';' | '|' | '&&' | '||';
}
export function segments(command: string): Segment[] | null {
  const out: Segment[] = [];
  let current = '';
  let op: Segment['op'] = '';
  const cut = (next: Segment['op']) => {
    out.push({ text: current.trim(), piped: op === '|', op });
    current = '';
    op = next;
  };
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
    // 引号外面转义了分隔符、引号或换行：bash（\）、cmd（^）读到的不是分隔符，分出来的段就不对。
    // 转义的空格不算：git diff HEAD^ HEAD、dir src\ 很常见，也不产生或藏住分隔符
    if ((ch === '\\' || ch === '^') && /[;&|<>()"'\r\n]/.test(command[i + 1] ?? '')) return null;
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      cut(two);
      i++;
    } else if (ch === ';' || ch === '|') cut(ch);
    else if (ch === '&' && command[i - 1] !== '>') return null;
    else if (ch === '\n' || ch === '\r') return null; // 引号外的换行就是另一条命令（监督线程 2026-12-14）
    else current += ch;
  }
  if (quote) return null;
  cut('');
  return out;
}

/** 换目录的命令，认不认得出去了哪里另说。 */
export const CD_WORD = /^(?:cd|chdir|pushd|popd|sl|(?:Set|Push|Pop)-Location)(?![\w-])/i;

/** cd 一个写明的目录（和跑测试的 cd 同样的写法）；不是这种写法、cd - 返回 null。 */
export function cdTarget(text: string): string | null {
  const cd = CD.exec(text);
  const dir = cd && (cd[1] ?? cd[2] ?? cd[3]!);
  return dir && !dir.startsWith('-') ? dir : null;
}

/**
 * 按段跟着 cd 走时，后面的段跑到时目录是不是一定变了：不在管道里，前面是开头或 ;，或者前面用 && 连着的也全是 cd，
 * 或者前后都是 &&（前面失败，后面的也不会跑）。npm test && cd x; cat y 这种，前面失败时 cd 不会跑，后面在哪个目录说不准。
 */
export const cdAlwaysRuns = (parts: readonly Segment[], at: number): boolean => {
  if (parts[at + 1]?.op === '|') return false;
  const op = parts[at]!.op;
  if (op === '' || op === ';') return true;
  if (op === '&&' && parts.slice(at + 1).every((p) => p.op === '&&' || p.op === '|')) return true;
  return op === '&&' && cdTarget(parts[at - 1]!.text) !== null && cdAlwaysRuns(parts, at - 1);
};

/** 一段是哪种形状；都不是返回 null。 */
export function shapeStepOf(segment: string, piped: boolean): ShapeStep | null {
  const step = shapeOf(segment.replace(TAIL, ''), piped);
  if (!step || !/[\r\n]/.test(segment)) return step;
  // 换行只许在内联脚本、awk / sed / jq 的单引号程序里面（探针 5 的多行 node -e，监督线程 2026-12-14）；别的段带换行不认
  if (step.kind === 'inline') return step;
  const program = step.kind === 'text' && (step.tool === 'awk' || step.tool === 'sed' || step.tool === 'jq');
  return program && !/[\r\n]/.test(maskLiterals(segment, step.literals)) ? step : null;
}

function shapeOf(text: string, piped: boolean): ShapeStep | null {
  if (CD.test(text)) {
    const dir = cdTarget(text);
    return dir === null ? null : { kind: 'cd', dir };
  }
  if (INLINE.test(text)) return { kind: 'inline' };
  const script = SCRIPT.exec(text);
  // 脚本路径里有 node_modules 或点开头的段（.bin、.git、.venv）的不认：node node_modules/.bin/tsc 等于跑别的程序
  if (script) return script[1]!.split('/').some((p) => p === 'node_modules' || (p.startsWith('.') && p !== '.')) ? null : { kind: 'script', path: script[1]! };
  if (isTextTool(text)) {
    const step = textStepOf(text, piped);
    return step && { kind: 'text', ...step };
  }
  // 单引号以外的 $（变量）和 <（输入重定向、<( )）都不认（决定 84 起只读的段也一样）
  if (/[$<]/.test(text.replace(/'[^']*'/g, ''))) return null;
  return readOnlyCheck(text).kind === 'readonly' ? { kind: 'readonly', text } : null;
}

/** 命令的形状（按段的顺序）；不是「只读的段加解释器跑脚本或文本工具」这种形状返回 null。 */
export function delegableShape(command: string): ShapeStep[] | null {
  const parts = segments(command);
  if (!parts || parts.some((p) => p.text === '')) return null;
  const steps: ShapeStep[] = [];
  for (const part of parts) {
    const step = shapeStepOf(part.text, part.piped);
    if (!step) return null;
    steps.push(step);
  }
  return steps.some((s) => s.kind === 'inline' || s.kind === 'script' || s.kind === 'text') ? steps : null;
}
