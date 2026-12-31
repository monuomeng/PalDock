import { HIDDEN_CHARS } from './command-policy.js';
import { segments, shapeStepOf, type ShapeStep } from './delegable-shape.js';
import { scriptCallOf } from './package-scripts.js';
import { hasConfusableChars } from './shell-words.js';
import { lookStepOf, withoutPrefix, withoutTail } from './test-shape.js';

/** 不改变「跑的是什么」的 node 选项。 */
const NODE_PLAIN = /^node[ \t]+(?:(?:--input-type=(?:module|commonjs)|--no-warnings)[ \t]+)+/;

/**
 * 只读的轮次里宿主认不全的命令，换成能逐段核对的样子再决定交不交代批（2026-12-31 Willem：写法复杂不是转给用户的理由；
 * 同日基线第 3、5 格的等价写法）。比 delegableShape 多认：
 * - 段首的 timeout、CI= 这类前缀，段尾的空设备重定向，node 的 --input-type；
 * - ( … ) 子 shell，只许整段括起来；
 * - 夹在中间的跑测试、npm run、搜索、echo "$?"。
 * steps 由调用方按真实路径核对；text 是给第二层（readonlyDelegateBlock）查的：已经认清的测试和搜索换成 ls，别的原文照查。
 * 席位看到的始终是原文。有一段不认得就返回 null。
 */
export function delegableForm(command: string): { steps: ShapeStep[]; text: string } | null {
  // 引号里的换行、Tab 是多行内联脚本的正常写法；别的看不见的、容易看错的字符一律不认
  if (hasConfusableChars(command) || HIDDEN_CHARS.test(command.replace(/\r?\n|\t/g, ' '))) return null;
  const parts = segments(command);
  if (!parts) return null;
  const steps: ShapeStep[] = [];
  let text = '';
  let depth = 0;
  for (const part of parts) {
    let one = part.text;
    if (one.startsWith('(')) {
      if (part.piped || depth > 0) return null;
      steps.push({ kind: 'open' });
      depth++;
      one = one.slice(1).trim();
    }
    const plain = withoutTail(one);
    const closes = depth > 0 && plain.endsWith(')') && !/[()]/.test(plain.slice(0, -1).replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, ''));
    one = withoutPrefix(withoutTail(closes ? plain.slice(0, -1).trim() : plain)).replace(NODE_PLAIN, 'node ');
    const shape = shapeStepOf(one, part.piped);
    const look = shape ? null : lookStepOf(one, part.piped);
    if (shape) steps.push(shape);
    else if (look?.kind === 'test') steps.push({ kind: 'test' });
    else if (look?.kind === 'search') steps.push(look);
    else if (look?.kind === 'readonly') steps.push(look);
    // 接在管道后面的 cat；npm run x（正文由调用方另看，参数照原文过第二层）
    else if (look?.kind === 'text' && look.files.length === 0) steps.push({ kind: 'search', paths: [] });
    else if (!part.piped && typeof scriptCallOf(one) === 'object' && scriptCallOf(one)) steps.push({ kind: 'test' });
    else return null;
    const shown = look ? (look.kind === 'readonly' ? one.replace(/\$\?/g, '0') : 'ls') : one;
    text += `${part.op ? ` ${part.op} ` : ''}${shown}`;
    if (closes) {
      steps.push({ kind: 'close' });
      depth--;
    }
  }
  return depth === 0 ? { steps, text } : null;
}
