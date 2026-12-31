/**
 * 决定 84（Willem 2026-12-14 09:14Z「放宽写法并加一句提示」，评估开关后面）：只读角色核对数字时常用的文本工具，
 * 认得的写法才算 delegableShape 的一段（kind 'text'），认不出的一律不算（照旧问你），宁可少认。
 * 只认 awk、cut、sort、uniq、grep、tr、sed（很小的子集）、jq 这几个名字；选项按白名单，别的选项一律不认。
 * 通用：单引号以外只许普通字符（没有 $、反引号、< > ( ) * ? [ ] { } ~ ! % 反斜杠，没有输入重定向和 <( )）；
 * 双引号里不许 $、反引号、反斜杠；第一个词必须正好是工具名（LC_ALL=C sort 这种环境变量前缀不认）。
 * 文件操作数：不带引号的相对路径，不以 - / ~ 开头，没有冒号（盘符）、没有 .. 段、没有点开头的段（.env、.git）；
 * 调用方按真实路径逐个核对存在、是文件、在自己目录里。没有文件操作数的（读标准输入）必须接在管道后面。
 * 程序正文（awk 程序、sed 脚本、jq 过滤器）另查一遍（见各自的函数）；整条命令照旧还要过 readonlyDelegateBlock。
 */
export interface TextStep {
  tool: TextTool;
  files: string[];
  /** 程序正文、模式、分隔符这类字面量在命令里的原样写法（带引号），第二层查「项目外」时把它们换成空串（见 maskLiterals）。 */
  literals: string[];
}

export type TextTool = 'awk' | 'cut' | 'sort' | 'uniq' | 'grep' | 'tr' | 'sed' | 'jq';
const TOOLS: ReadonlySet<string> = new Set<TextTool>(['awk', 'cut', 'sort', 'uniq', 'grep', 'tr', 'sed', 'jq']);

interface Token {
  /** 去掉引号后的值。 */
  value: string;
  /** 原样写法。 */
  raw: string;
  /** 带了引号（整个或一部分）。 */
  quoted: boolean;
  /** 整个就是一段单引号串。 */
  single: boolean;
}

/** 单引号以外许可的字符。 */
const PLAIN_CHAR = /[\p{L}\p{N}_./:,+=@-]/u;

/** 按空白分词；有不许可的字符、双引号里有 $ ` \、引号没配对返回 null。 */
function tokenize(segment: string): Token[] | null {
  const tokens: Token[] = [];
  let current: Token | null = null;
  const take = () => (current ??= { value: '', raw: '', quoted: false, single: true });
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (ch === ' ' || ch === '\t') {
      if (current) tokens.push(current);
      current = null;
      continue;
    }
    const token = take();
    if (ch === "'" || ch === '"') {
      const end = segment.indexOf(ch, i + 1);
      if (end < 0) return null;
      const inner = segment.slice(i + 1, end);
      if (ch === '"' && /[$`\\]/.test(inner)) return null;
      token.single &&= ch === "'" && token.raw === '' && (end + 1 >= segment.length || segment[end + 1] === ' ' || segment[end + 1] === '\t');
      token.value += inner;
      token.raw += segment.slice(i, end + 1);
      token.quoted = true;
      i = end;
      continue;
    }
    if (!PLAIN_CHAR.test(ch)) return null;
    token.single = false;
    token.value += ch;
    token.raw += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

/**
 * 文件操作数：不带引号的相对路径，没有 .. 和点开头的段；不以 @ 开头（PowerShell 里是展开变量，和脚本参数的规则一致），
 * 不以 / 结尾（按真实路径核对时结尾的斜杠会被吃掉，data/orders.csv/ 看起来就成了一个文件）。
 */
function fileOperand(token: Token): string | null {
  if (token.quoted || !/^(?![-/~@])[\p{L}\p{N}_./+,@-]+(?<!\/)$/u.test(token.value)) return null;
  return token.value.split('/').some((p) => p === '..' || (p.startsWith('.') && p !== '.')) ? null : token.value;
}

/** 普通词或单引号串（模式、tr 的字符集这类）。 */
const literal = (token: Token | undefined) => !!token && (token.single || (!token.quoted && !token.value.startsWith('-')));

/**
 * 程序正文、模式（没有 -e 时的那一个）、jq 过滤器这几个位置：只认单引号串（grep 的模式也可以是普通词），而且去掉引号后不能以 - 开头。
 * 真实工具把 '-f'、'-o/tmp/x'、'--file=…' 这种当成选项（读别的文件当程序、往任意路径写），这里要是当成正文就漏了（监督线程 2026-12-14 审 482af2c）。
 * 明确跟在选项后面的值（-F '-'、-e '-x'、--arg a '-x'、-d '-'）不在这几个位置，照旧可以；tr 的字符集不开文件，也照旧可以。
 */
const body = (token: Token | undefined, plain = false): boolean => !!token && (token.single || (plain && literal(token))) && !token.value.startsWith('-');

/** 选项的值：-x值 连写、或下一个词。返回值和用掉了几个词；没有值返回 null。 */
function optionValue(tokens: Token[], i: number, flag: string): { value: Token; used: number } | null {
  const token = tokens[i]!;
  if (token.value.length > flag.length) {
    const rest = token.raw.startsWith(flag) ? token.raw.slice(flag.length) : null;
    if (rest === null) return null;
    return { value: { ...token, value: token.value.slice(flag.length), raw: rest }, used: 1 };
  }
  const next = tokens[i + 1];
  return next ? { value: next, used: 2 } : null;
}

interface Parsed {
  files: string[];
  literals: string[];
}

/** 收尾：剩下的都要是文件操作数。 */
function filesFrom(tokens: Token[], from: number, parsed: Parsed): Parsed | null {
  for (const token of tokens.slice(from)) {
    const file = fileOperand(token);
    if (!file) return null;
    parsed.files.push(file);
  }
  return parsed;
}

const raw = (token: Token) => (token.quoted ? [token.raw] : []);

/**
 * awk 程序正文里不许出现的（决定 84 第二层）：system、getline、ENVIRON、PROCINFO、SYMTAB、FUNCTAB、ARGV、ARGC、@（@load、@include、间接调用）、
 * 单个 |（|| 可以）、/inet/、/dev/；第一个 print 或 printf 之后出现的任何 >（不去剥字符串和正则再判，/"/ 这类写法能骗过剥引号）。
 */
export function awkProgramBlocked(program: string): boolean {
  if (/\b(?:system|getline|ENVIRON|PROCINFO|SYMTAB|FUNCTAB|ARGV|ARGC)\b|@|\/inet\/|\/dev\//.test(program)) return true;
  if (/(?<!\|)\|(?!\|)/.test(program)) return true;
  const print = program.search(/\bprintf?\b/);
  return print >= 0 && program.slice(print).includes('>');
}

/** sed 脚本只认分号分开的「地址 + p / d / = / q」和严格形式的 s 命令（标志只许 g I i p 和数字）；w e r R W 和 s///w、s///e 因此都不认。 */
const SED_ADDR = String.raw`(?:\d+|\$|\/(?:[^\/\\\n]|\\.)*\/)`;
const SED_RANGE = `(?:${SED_ADDR}(?:,${SED_ADDR})?)?`;
const SED_SIMPLE = new RegExp(String.raw`^${SED_RANGE}[ \t]*[pd=q]$`);
const SED_SUBST = new RegExp(String.raw`^${SED_RANGE}[ \t]*s([^\w\s\\;])((?:(?!\1)[^\\\n]|\\.)*)\1((?:(?!\1)[^\\\n]|\\.)*)\1[gIip0-9]*$`);
export function sedScriptAllowed(script: string): boolean {
  const commands = script.split(';').map((c) => c.trim());
  return commands.length > 0 && commands.every((c) => c !== '' && (SED_SIMPLE.test(c) || SED_SUBST.test(c)));
}

/** jq 过滤器里不许出现的：读环境变量、加载模块（含查模块信息和搜索路径）、读文件名和源码位置、按拼出来的路径取值。 */
export function jqFilterBlocked(filter: string): boolean {
  return /\benv\b|\$ENV\b|\binclude\b|\bimport\b|\bmodulemeta\b|\bget_search_list\b|\binput_filename\b|\$__loc__|\bgetpath\b/.test(filter);
}

function parseAwk(tokens: Token[]): Parsed | null {
  const parsed: Parsed = { files: [], literals: [] };
  let i = 1;
  for (; i < tokens.length && !tokens[i]!.single && tokens[i]!.value.startsWith('-'); ) {
    const flag = tokens[i]!.value.slice(0, 2);
    const option = flag === '-F' || flag === '-v' ? optionValue(tokens, i, flag) : null;
    if (!option) return null;
    if (flag === '-v' && (option.value.quoted || !/^[A-Za-z_]\w*=[\p{L}\p{N}_./:,+@-]*$/u.test(option.value.value))) return null;
    parsed.literals.push(...raw(option.value));
    i += option.used;
  }
  const program = tokens[i];
  if (!program || !body(program) || awkProgramBlocked(program.value)) return null;
  parsed.literals.push(program.raw);
  return filesFrom(tokens, i + 1, parsed);
}

function parseCut(tokens: Token[]): Parsed | null {
  const parsed: Parsed = { files: [], literals: [] };
  let i = 1;
  for (; i < tokens.length && !tokens[i]!.quoted && tokens[i]!.value.startsWith('-'); ) {
    const token = tokens[i]!;
    if (token.value === '-s' || token.value === '--complement') {
      i++;
      continue;
    }
    const flag = token.value.slice(0, 2);
    const option = ['-d', '-f', '-c', '-b'].includes(flag) ? optionValue(tokens, i, flag) : null;
    if (!option) return null;
    if (flag !== '-d' && !/^[\d,-]+$/.test(option.value.value)) return null;
    if (flag === '-d' && Array.from(option.value.value).length !== 1) return null;
    parsed.literals.push(...raw(option.value));
    i += option.used;
  }
  return filesFrom(tokens, i, parsed);
}

function parseSort(tokens: Token[]): Parsed | null {
  const parsed: Parsed = { files: [], literals: [] };
  let i = 1;
  for (; i < tokens.length && !tokens[i]!.quoted && tokens[i]!.value.startsWith('-'); ) {
    const token = tokens[i]!;
    if (/^-[nrufbghVsM]+$/.test(token.value)) {
      i++;
      continue;
    }
    const flag = token.value.slice(0, 2);
    const option = flag === '-k' || flag === '-t' ? optionValue(tokens, i, flag) : null;
    if (!option) return null;
    if (flag === '-k' && (option.value.quoted || !/^[\d.,a-zA-Z]+$/.test(option.value.value))) return null;
    if (flag === '-t' && Array.from(option.value.value).length !== 1) return null;
    parsed.literals.push(...raw(option.value));
    i += option.used;
  }
  return filesFrom(tokens, i, parsed);
}

function parseUniq(tokens: Token[]): Parsed | null {
  const parsed: Parsed = { files: [], literals: [] };
  let i = 1;
  for (; i < tokens.length && !tokens[i]!.quoted && tokens[i]!.value.startsWith('-'); ) {
    const token = tokens[i]!;
    if (/^-[cdui]+$/.test(token.value)) {
      i++;
      continue;
    }
    const flag = token.value.slice(0, 2);
    const option = ['-f', '-s', '-w'].includes(flag) ? optionValue(tokens, i, flag) : null;
    if (!option || option.value.quoted || !/^\d+$/.test(option.value.value)) return null;
    i += option.used;
  }
  // 第二个操作数是输出文件
  return tokens.length - i > 1 ? null : filesFrom(tokens, i, parsed);
}

function parseGrep(tokens: Token[]): Parsed | null {
  const parsed: Parsed = { files: [], literals: [] };
  let pattern = false;
  let i = 1;
  for (; i < tokens.length && !tokens[i]!.quoted && tokens[i]!.value.startsWith('-'); ) {
    const token = tokens[i]!;
    if (/^-[cinvwxohHlLqsEF]+$/.test(token.value)) {
      i++;
      continue;
    }
    const flag = token.value.slice(0, 2);
    const option = ['-m', '-A', '-B', '-C', '-e'].includes(flag) ? optionValue(tokens, i, flag) : null;
    if (!option) return null;
    if (flag === '-e') {
      if (!literal(option.value)) return null;
      pattern = true;
      parsed.literals.push(...raw(option.value));
    } else if (option.value.quoted || !/^\d+$/.test(option.value.value)) return null;
    i += option.used;
  }
  if (!pattern) {
    if (!body(tokens[i], true)) return null;
    parsed.literals.push(...raw(tokens[i]!));
    i++;
  }
  return filesFrom(tokens, i, parsed);
}

function parseTr(tokens: Token[]): Parsed | null {
  let i = 1;
  while (i < tokens.length && !tokens[i]!.quoted && /^-[dsc]+$/.test(tokens[i]!.value)) i++;
  const sets = tokens.slice(i);
  if (sets.length < 1 || sets.length > 2 || !sets.every(literal)) return null;
  return { files: [], literals: sets.flatMap(raw) };
}

const LINES = /^\d+(?:,\d+)?p$/;
function parseSed(tokens: Token[]): Parsed | null {
  let i = 1;
  while (i < tokens.length && !tokens[i]!.quoted && /^-[nEr]+$/.test(tokens[i]!.value)) i++;
  const script = tokens[i];
  // 打印第几行到第几行（sed -n 1,20p）：不加引号、加双引号都一样
  if (!script || !(LINES.test(script.value) || (body(script) && sedScriptAllowed(script.value)))) return null;
  return filesFrom(tokens, i + 1, { files: [], literals: [script.raw] });
}

function parseJq(tokens: Token[]): Parsed | null {
  const parsed: Parsed = { files: [], literals: [] };
  let i = 1;
  for (; i < tokens.length && !tokens[i]!.quoted && tokens[i]!.value.startsWith('-'); ) {
    const token = tokens[i]!;
    if (/^-[rcseSjan]+$/.test(token.value)) {
      i++;
      continue;
    }
    const [name, value] = [tokens[i + 1], tokens[i + 2]];
    if (token.value !== '--arg' || !name || name.quoted || !/^[A-Za-z_]\w*$/.test(name.value) || !value || !literal(value)) return null;
    parsed.literals.push(...raw(value));
    i += 3;
  }
  const filter = tokens[i];
  if (!filter || !(body(filter) || (!filter.quoted && filter.value === '.')) || jqFilterBlocked(filter.value)) return null;
  parsed.literals.push(...raw(filter));
  return filesFrom(tokens, i + 1, parsed);
}

const PARSERS: Record<TextTool, (tokens: Token[]) => Parsed | null> = { awk: parseAwk, cut: parseCut, sort: parseSort, uniq: parseUniq, grep: parseGrep, tr: parseTr, sed: parseSed, jq: parseJq };

/** 写明的绝对路径，没有 .. 和点开头的段。 */
const OUTSIDE_FILE = /^(?:[A-Za-z]:)?(?:\/(?!\.)[\p{L}\p{N}_.+,@-]+)+$/u;
/**
 * 一段是不是认得的文本工具写法；piped：这一段接在管道后面（没有文件操作数时读的是上一段的输出）。
 * anywhere：文件写成绝对路径的也认（在不在项目里由调用方核对），缺省不认。
 */
export function textStepOf(segment: string, piped: boolean, anywhere = false): TextStep | null {
  const outside: string[] = [];
  const tokens = tokenize(segment)?.map((t) => (anywhere && !t.quoted && OUTSIDE_FILE.test(t.value) ? { ...t, value: `outside-${outside.push(t.value) - 1}` } : t));
  if (outside.length > 0 && /(?<!\S)outside-\d+(?!\S)/.test(segment)) return null;
  const name = tokens?.[0];
  if (!tokens || !name || name.quoted || !TOOLS.has(name.value)) return null;
  const tool = name.value as TextTool;
  const parsed = PARSERS[tool](tokens);
  if (!parsed || (parsed.files.length === 0 && !piped)) return null;
  return { tool, ...parsed, files: parsed.files.map((f) => outside[Number(/^outside-(\d+)$/.exec(f)?.[1])] ?? f) };
}

/** 段的第一个词是不是这几个文本工具之一（认不出的写法不再退回去按只读命令认）。 */
export const isTextTool = (segment: string): boolean => TOOLS.has(segment.trim().split(/[ \t]/)[0] ?? '');

/** 把认出的字面量（awk 程序、sed 脚本、模式、分隔符）按出现的先后换成空串，给第二层查「项目外」用。 */
export function maskLiterals(command: string, literals: readonly string[]): string {
  let out = '';
  let from = 0;
  for (const text of literals) {
    const at = command.indexOf(text, from);
    if (at < 0) continue;
    out += `${command.slice(from, at)}''`;
    from = at + text.length;
  }
  return out + command.slice(from);
}
