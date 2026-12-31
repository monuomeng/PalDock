/** 解释器 → 后面跟一段代码的选项；deno 是子命令 eval。只认写在脚本文件前面的。 */
const NODE = /^(?:-[a-z]*[ep]|--eval|--print)$/;
const CODE_OPTION: readonly [RegExp, RegExp][] = [
  [/^(?:node|nodejs|bun|tsx|ts-node)$/, NODE],
  [/^(?:python[\d.]*|py|pypy3?)$/, /^-[A-Za-z]*c$/],
  [/^ruby[\d.]*$/, /^-[a-z]*e$/],
  [/^perl[\d.]*$/, /^-[A-Za-z]*[eE]$/],
  [/^php[\d.]*$/, /^(?:-r|--run)$/],
  [/^deno$/, /^eval$/],
];
const STRING = /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/gs;
/** 两个字符串之间只有逗号、括号和一个键名：是同一次调用的程序和参数（execFileSync('npm', ['publish'])）。 */
const BETWEEN = /^[\s,[\](){}]*(?:\w+\s*[:=]\s*)?[\s,[\](){}]*$/;
/** 直接打印的一段文字（console.log('…')、print("…")）：不会运行。反引号的在 ruby、perl 里会运行，不算。 */
const PRINTED = /(?<![\w$.])(?:console\.(?:log|info|warn|error|debug)|print|puts)\s*\(\s*$/;

/** 能用一段文字当代码跑的解释器（node、python、ruby、perl、php、deno）。 */
export const isInterpreter = (program: string): boolean => CODE_OPTION.some(([name]) => name.test(program));

/** 解释器带着的内联代码（node -e、python -c、ruby -e、perl -e、php -r、deno eval）；没有返回 null。 */
export function inlineCode(program: string, args: readonly string[]): string | null {
  const option = CODE_OPTION.find(([name]) => name.test(program))?.[1];
  if (!option) return null;
  for (const [i, arg] of args.entries()) {
    const [, name = arg, value] = /^(--\w+)=(.*)$/s.exec(arg) ?? [];
    if (option.test(name)) return value ?? args[i + 1] ?? null;
    // 走到脚本文件了：后面的是它自己的参数
    if (!arg.startsWith('-') && !args[i - 1]?.startsWith('-')) return null;
  }
  return null;
}

/** 代码里可能是一条命令的文字：每个字符串常量，和同一次调用里挨着的几个拼起来。变量拼的看不出来（已知限制）。 */
export function commandLiterals(code: string): string[] {
  const out: string[] = [];
  let run: string[] = [];
  let end = 0;
  const flush = () => {
    if (run.length > 1) out.push(run.join(' '));
    run = [];
  };
  for (const m of code.matchAll(STRING)) {
    if (m[3] === undefined && PRINTED.test(code.slice(0, m.index))) continue;
    const text = (m[1] ?? m[2] ?? m[3] ?? '').replace(/\\(["'`\\])/g, '$1');
    if (/\s/.test(text.trim())) out.push(text);
    if (!BETWEEN.test(code.slice(end, m.index))) flush();
    run.push(text);
    end = m.index + m[0].length;
  }
  flush();
  return out;
}
