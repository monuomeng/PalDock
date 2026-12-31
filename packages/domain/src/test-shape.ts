import { isTestEntry } from './command-policy.js';
import { cdAlwaysRuns, cdTarget, segments } from './delegable-shape.js';
import { listsDependencies } from './dependency-lists.js';
import { searchStepOf } from './search-tools.js';
import { hasConfusableChars } from './shell-words.js';
import { readOnlyCheck } from './task-grant.js';
import { textStepOf } from './text-tools.js';

/**
 * 跑测试的组合命令按段认（2026-12-31 基线第 6、7 格：npm test 2>&1 | tail -50 问了 Willem）。每一段只能是：
 * - cd 一个写明的目录（一定会执行的，见 cdAlwaysRuns；不许进 .git），后面各段从它算；
 * - 跑测试的命令（isTestEntry 的白名单），前面可以有 CI、FORCE_COLOR、NO_COLOR、NODE_ENV 的赋值和 timeout 秒数；
 * - 只读的一段、文本工具认得的写法、在项目里搜索（searchStepOf）；管道右边只许这几种。$ 只认 $?。
 * 段尾可以接 2>&1、空设备。单独的赋值、别的重定向、子 shell、替换、后台、引号外的换行都不认；不认的返回 null，由调用方走代批。
 * 目录、文件操作数、只读段碰到的路径是不是在项目里、敏不敏感，由调用方按真实路径核对。
 */
export type TestStep =
  | { kind: 'cd'; dir: string }
  | { kind: 'test'; text: string }
  | { kind: 'readonly'; text: string }
  | { kind: 'text'; files: string[] }
  /** 在这些位置里找东西、看概况（searchStepOf）；空的是当前目录或管道。 */
  | { kind: 'search'; paths: string[] };

const ENV = String.raw`(?:(?:CI|FORCE_COLOR|NO_COLOR)=(?:0|1|true|false)|NODE_ENV=(?:test|development))`;
const PREFIX = new RegExp(String.raw`^(?:${ENV}[ \t]+)*(?:timeout[ \t]+\d+[sm]?[ \t]+)?`);
const TAIL = /[ \t]+(?:2>&1|(?:[12]?>|<)[ \t]*\/dev\/null|[12]?>[ \t]*\$null)[ \t]*$/i;
const INPUT = /^([^<>]*[^<>\s\d])\s*0?<\s*(?:"([^"$`\\]+)"|'([^']+)'|((?![-~])[\w./@+-]+))$/;
/** 只处理标准输入的查看命令，没有文件操作数。 */
const PLAIN_FILTER = /^(?:cat|wc|head|tail)(?:\s+-\w+(?:\s+\d+)?)*$/;
/** 赋值、循环和分支的关键字、{ } 块：段和段之间会带着状态，不认。 */
const STATEFUL = /^(?:[A-Za-z_]\w*=|\$|(?:for|foreach|while|if|do|done|then|else|fi|export|set)\b|[{}(])/i;

/** (Get-Content package.json | ConvertFrom-Json).scripts：解析出来再取属性，和前面那一串一样只是看。 */
const JSON_PROPERTY = /^\(([^()]*\|\s*ConvertFrom-Json)\)(?:\.[A-Za-z_]\w*)+(?=\s*(?:$|\|(?!\|)))/i;
/** 管道里换个格式显示。 */
const RESHAPES = /^(?:ConvertFrom-Json|ConvertTo-Json(?:\s+-(?:Depth\s+\d+|Compress))*)$/i;

/** 列目录接着读内容（Get-ChildItem … | Get-Content）：读的就是前一段列出来的那些；别的来源（字符串）也会被当成路径，不认。 */
const LISTING = /^(?:Get-ChildItem|gci|dir)(?=\s|$)(?!.*\s-FollowS)/i;
const READS_LISTED = /^(?:Get-Content|gc|cat|type)(?:\s+-(?:Raw|(?:TotalCount|Head|First|Tail|Last)\s+\d+|Encoding\s+\w+))*$/i;

/** 去掉段尾的 2>&1 和空设备重定向。 */
export function withoutTail(text: string): string {
  let out = text;
  while (TAIL.test(out)) out = out.replace(TAIL, '');
  return out;
}

/** 去掉认得的环境变量赋值和 timeout 前缀。 */
export const withoutPrefix = (text: string): string => text.replace(PREFIX, '');

/** 至少有一段在跑测试的组合命令。 */
export function testShape(command: string): TestStep[] | null {
  const steps = lookSteps(command);
  return steps?.some((s) => s.kind === 'test') ? steps : null;
}

/** 同样的形状，不要求跑测试：cd 进项目再看几样东西也算（cd x && git status && cat a）。anywhere：文本工具的文件写成绝对路径的也认，由调用方核对位置。 */
export function lookSteps(command: string, anywhere = false): TestStep[] | null {
  if (hasConfusableChars(command)) return null;
  const parts = segments(command.replace(JSON_PROPERTY, '$1'));
  if (!parts || parts.some((p) => p.text === '')) return null;
  const steps: TestStep[] = [];
  for (const [i, part] of parts.entries()) {
    const text = withoutTail(part.text);
    const listed = part.piped && READS_LISTED.test(text) && LISTING.test(parts[i - 1]!.text);
    const step: TestStep | null = listed ? { kind: 'text', files: [] } : lookStepOf(text, part.piped, anywhere);
    if (!step || (step.kind === 'cd' && !cdAlwaysRuns(parts, i))) return null;
    steps.push(step);
  }
  return steps;
}

export function lookStepOf(text: string, piped: boolean, anywhere = false): TestStep | null {
  const dir = cdTarget(text);
  if (dir !== null) return dir.split(/[\\/]/).some((p) => p.toLowerCase() === '.git') ? null : { kind: 'cd', dir };
  if (!piped && isTestEntry(withoutPrefix(text))) return { kind: 'test', text: withoutPrefix(text) };
  if (!piped && listsDependencies(text)) return { kind: 'text', files: [] };
  const tool = textStepOf(text, piped, anywhere);
  if (tool) return { kind: 'text', files: tool.files };
  const paths = searchStepOf(text);
  if (paths) return { kind: 'search', paths };
  // 从一个文件读进来（cat < a.md、wc -l < a.md）：和点名那个文件一样
  const input = piped ? null : INPUT.exec(text);
  if (input) {
    const inner = lookStepOf(input[1]!, true, anywhere);
    const reads = inner?.kind === 'text' ? inner.files : inner?.kind === 'readonly' && PLAIN_FILTER.test(inner.text) ? [] : null;
    return reads && { kind: 'text', files: [...reads, input[2] ?? input[3] ?? input[4]!] };
  }
  if (STATEFUL.test(text) || /[$<]/.test(text.replace(/'[^']*'/g, '').replace(/\$\?/g, ''))) return null;
  // 接在管道后面、没有参数的 cat 只是把上一段原样输出
  if (piped && (text === 'cat' || RESHAPES.test(text))) return { kind: 'text', files: [] };
  return readOnlyCheck(text).kind === 'readonly' ? { kind: 'readonly', text } : null;
}
