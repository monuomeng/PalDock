/**
 * powershell -EncodedCommand 的值（UTF-16LE 的 base64）换成写明的 -Command，后面的规则和直接写时一样判。
 * 参数名按 PowerShell 的规矩认缩写（-e、-ec、-enc）；写在 -Command、-File 或脚本文件后面的是那个脚本自己的参数，不算。
 */
const PROGRAM = String.raw`(?<![\w-])(?:powershell|pwsh)(?:\.exe)?["']?`;
/** Start-Process powershell -ArgumentList "-enc …"：参数名和开头的引号隔在中间。 */
const LISTED = String.raw`(?:\s+-a\w*(?=\s))?(?:\s+(?:@?\(\s*)?["'](?=[-/–—]))?`;
const OPTIONS = String.raw`(?:(?:\s+|(?<=["']))[-/–—](?!e(?:c|n\w*)?(?=[\s:"']|$)|c(?:o\w*)?(?=[\s:]|$)|f(?:i\w*)?(?=[\s:]|$))\w+(?:(?::|\s+)(?![-/–—])[\w.]+)?)*`;
const ENCODED = new RegExp(String.raw`(${PROGRAM}${LISTED}${OPTIONS})(?:\s+|(?<=["']))[-/–—]e(?:c|n\w*)?(?:(?=["']?\s*(?:$|[;|&)}]))|(?:\s*:\s*|\s+)(["']?)([^\s;|&<>()"']*)\2)`, 'gi');

export interface PlainEncoded {
  command: string;
  /** 解出来的每一段。 */
  scripts: string[];
  /** 有解不出来的（不是 base64、是变量、放不回这一层引号里）。 */
  unread: boolean;
}

/** Start-Process 的参数用逗号分开写的（'-enc','…'）：接成一串。 */
const STARTED = /(?<![\w-])(?:saps|start|Start-Process)\s[^;|&\n]*(?:powershell|pwsh)[^;|&\n]*/gi;
const joined = (command: string) => command.replace(STARTED, (all) => all.replace(/["']?\s*,\s*["']?/g, ' '));

export function plainEncoded(written: string): PlainEncoded {
  const command = joined(written);
  const scripts: string[] = [];
  let unread = false;
  const plain = command.replace(ENCODED, (all, head: string, _quote: string, value: string | undefined, at: number) => {
    const script = decode(value ?? '');
    const outer = openQuote(command.slice(0, at) + head);
    const quote = script === null ? undefined : ['"', "'"].find((q) => q !== outer && !script.includes(q) && !(outer && script.includes(outer)));
    if (script === null || (!quote && outer)) {
      unread = true;
      return all;
    }
    scripts.push(script);
    return quote ? `${head} -Command ${quote}${script}${quote}` : `& { ${script} }`;
  });
  return { command: scripts.length > 0 ? plain : written, scripts, unread };
}

/** 停在哪种引号里面；不在引号里返回空串。 */
const openQuote = (before: string): string => /^["']/.exec(before.replace(/'[^']*'|"[^"]*"/g, '').replace(/^[^"']*/, ''))?.[0] ?? '';

function decode(value: string): string | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) return null;
  const bytes = atob(value);
  if (bytes.length % 2 !== 0) return null;
  let out = '';
  for (let i = 0; i < bytes.length; i += 2) out += String.fromCharCode(bytes.charCodeAt(i) | (bytes.charCodeAt(i + 1) << 8));
  // 控制字符、落单的代理项：不是正常的文字
  return out.trim() === '' || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd-\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(out) ? null : out;
}
