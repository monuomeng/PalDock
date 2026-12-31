/** 顶替命令里算出来的那几个字；编号对应它可能的值。 */
const MARK = /zz(\d+)computed/g;
const NAME = String.raw`[A-Za-z_]\w*`;
const WORD = /^[\w@][\w:./@-]*$/;

/**
 * 命令里算出来的字（$X、$(…)、`…`、%X%、xargs 的 {}）换成占位的词，好认出脚本名写在哪；expand 把占位换回可能的值：
 * 同一条命令里写明了的（X=test、for s in a b）就是那几个，看不出的是 *。没有算出来的字返回 null。
 */
export function dynamicNames(command: string): { command: string; expand: (word: string) => string[] } | null {
  const values: string[][] = [];
  const known = literalValues(command);
  const mark = (options: string[] = ['*']) => `zz${values.push(options) - 1}computed`;
  const plain = command
    // xargs npm run：脚本名接在最后
    .replace(/\b(?:xargs|parallel)\b[^;|&\n]*?\b(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run|run-script)(?=\s*(?:$|[;|&\n"')]))/g, (all) => `${all} ${mark()}`)
    .replace(/\$\((?:[^()]|\([^()]*\))*\)|`[^`\n]*`|%\w+%|(?<=\s|["'])\{\}(?=$|[\s"'])/g, () => mark())
    .replace(new RegExp(String.raw`\$\{(${NAME})\}|\$(${NAME})|\$\{[^}]*\}|\$[\d_@*]`, 'g'), (_all, braced?: string, bare?: string) => mark(known.get(braced ?? bare ?? '')));
  if (values.length === 0) return null;
  const expand = (word: string): string[] => {
    const parts = word.split(MARK);
    return parts.reduce<string[]>((heads, part, i) => (i % 2 ? heads.flatMap((head) => values[Number(part)]!.map((v) => head + v)) : heads.map((head) => head + part)), ['']);
  };
  return { command: plain, expand };
}

/** 变量 → 同一条命令里写明的值；有一处不是写死的就不算知道。 */
function literalValues(command: string): Map<string, string[]> {
  const found = new Map<string, string[] | null>();
  const add = (name: string, words: string[]) => {
    const clean = words.map((w) => w.replace(/^(["'])(.*)\1$/, '$2'));
    const before = found.get(name);
    found.set(name, before === null || clean.length === 0 || clean.some((w) => !WORD.test(w)) ? null : [...(before ?? []), ...clean]);
  };
  for (const m of command.matchAll(new RegExp(String.raw`(?<![\w$-])\$?(${NAME})\s?=\s?("[^"]*"|'[^']*'|[^\s;&|)]*)`, 'g'))) add(m[1]!, [m[2]!]);
  for (const m of command.matchAll(new RegExp(String.raw`\bfor\s+(${NAME})\s+in\s+([^;\n]*)`, 'g'))) add(m[1]!, m[2]!.trim().split(/\s+/));
  for (const m of command.matchAll(new RegExp(String.raw`\bforeach\s*\(\s*\$(${NAME})\s+in\s+([^)]*)\)`, 'gi'))) add(m[1]!, m[2]!.trim().split(/\s*,\s*/));
  // read x、for x; do 这类也会改它的值
  for (const m of command.matchAll(new RegExp(String.raw`\b(?:read|mapfile|readarray|getopts|printf\s+-v)\s+([^;|&\n]*)`, 'g'))) for (const w of m[1]!.split(/\s+/)) found.set(w, null);
  return new Map([...found].filter((e): e is [string, string[]] => e[1] !== null));
}

export const isComputed = (text: string): boolean => /zz\d+computed/.test(text);
