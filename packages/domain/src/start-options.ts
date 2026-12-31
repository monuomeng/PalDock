/** Start-Process 的选项；PowerShell 允许缩写，也有几个别名。前一组带一个值，后一组是开关。换身份的 -Verb、-Credential 另外判。 */
const FILE = ['filepath', 'pspath', 'path'];
const LIST = ['argumentlist', 'args'];
const VALUED = [
  ...FILE,
  ...LIST,
  ...['workingdirectory', 'windowstyle', 'verb', 'credential', 'environment', 'redirectstandarderror', 'rse', 'redirectstandardinput', 'rsi', 'redirectstandardoutput', 'rso'],
  ...['erroraction', 'ea', 'warningaction', 'wa', 'informationaction', 'infa', 'progressaction', 'proga'],
  ...['errorvariable', 'ev', 'warningvariable', 'wv', 'informationvariable', 'iv', 'outvariable', 'ov', 'outbuffer', 'ob', 'pipelinevariable', 'pv'],
];
const SWITCHES = ['wait', 'nonewwindow', 'nnw', 'passthru', 'loaduserprofile', 'lup', 'usenewenvironment', 'verbose', 'vb', 'debug', 'db', 'whatif', 'wi', 'confirm', 'cf'];
const OPTION = /^[-–—―]([A-Za-z][^:]*)(?::(.*))?$/s;
const short = (name: string, full: string) => full.startsWith(name);
const oneOf = (name: string, names: readonly string[]) => names.some((full) => short(name, full));
const bareName = (written: string) => written.replace(/["'`]/g, '').toLowerCase();

/** 去掉引号以后是 -Verb、-Credential（缩写至少两个字母）；带空格的一整个引号词不算。 */
const QUOTED_NAME = /^["'`]*[-–—―]["'`]*(?:v["'`]*e(?:["'`]*r(?:["'`]*b)?)?|c["'`]*r[a-z"'`]*)["'`]*(?::\S*)?$/i;

/**
 * Start-Process 有没有换一个身份去跑：-Verb 不是 open 的（RunAs、RunAsUser、别的动词）、-Credential。
 * 按允许清单认：strict 时有一个选项不在清单里也算。text 是命令名后面的部分。
 */
export function startsAsOther(text: string, strict: boolean): boolean {
  const words = startArguments(text);
  return words.some((raw, i) => {
    // 引号套在换身份的名字上、夹在名字里（"-Verb" x、-"Verb" x）：外面是 bash、cmd 时引号会先被剥掉，照样算
    const word = QUOTED_NAME.test(raw) ? raw.replace(/["'`]/g, '') : raw;
    // 逗号后面的是上一个参数的值
    if (words[i - 1]?.endsWith(',')) return false;
    if (/^@\w/.test(word)) return strict;
    const [, written, inline] = OPTION.exec(word) ?? [];
    if (written === undefined) return false;
    const name = bareName(written);
    if (short(name, 'verb')) return bareName(inline || (words[i + 1] ?? '')) !== 'open';
    if (short(name, 'credential')) return strict || name.length > 1;
    return strict && !oneOf(name, VALUED) && !oneOf(name, SWITCHES);
  });
}

/** 这一条命令的参数，引号原样留着；括号里的整个算一个。到分号、管道、换行或多出来的右括号为止。 */
export function startArguments(text: string): string[] {
  const words: string[] = [];
  let [word, quote, depth] = ['', '', 0];
  for (const ch of `${text.replace(/`\r?\n/g, ' ')};`) {
    if (quote) quote = ch === quote ? '' : quote;
    else if (ch === '"' || ch === "'") quote = ch;
    else if (/[({]/.test(ch)) depth++;
    else if (/[)}]/.test(ch) && --depth < 0) break;
    else if (depth === 0 && /[\s;|&]/.test(ch)) {
      if (word) words.push(word);
      word = '';
      if (!/[ \t]/.test(ch)) return words;
      continue;
    }
    word += ch;
  }
  return word ? [...words, word] : words;
}

/**
 * 要起的那条命令，程序和参数拼起来：Start-Process -FilePath x -ArgumentList "a b"（选项名可以不写）。
 * 选项带不带值看不准的（缩写对得上两种、不认得的），两种都读一遍，所以可能有好几条。
 */
export function startedCommands(words: readonly string[]): string[] {
  const found = new Set<string>();
  const isOption = (word: string | undefined) => word !== undefined && !/\s/.test(word) && OPTION.test(word);
  /** 从 at 起的一个值，用逗号连着的算一个。 */
  const valueAt = (at: number): [string, number] => {
    let end = at + 1;
    while (end < words.length && (words[end - 1]!.endsWith(',') || words[end]!.startsWith(','))) end++;
    return [words.slice(at, end).join(' '), end];
  };
  const read = (at: number, file: string | undefined, list: string | undefined, bare: readonly string[]): void => {
    if (found.size >= 32) return;
    if (at >= words.length) {
      const rest = [...bare];
      const parts = [file ?? rest.shift(), list ?? rest.shift(), ...rest].filter((part) => part !== undefined);
      if (parts.length > 0) found.add(parts.map(plainValue).join(' '));
      return;
    }
    const [value, next] = valueAt(at);
    if (!isOption(words[at])) return read(next, file, list, [...bare, value]);
    const [, written, inline] = OPTION.exec(words[at]!)!;
    const name = bareName(written!);
    const [isFile, isList] = [oneOf(name, FILE), oneOf(name, LIST)];
    const known = oneOf(name, VALUED) || oneOf(name, SWITCHES);
    if (inline) return read(at + 1, isFile ? inline : file, isList ? inline : list, bare);
    if (at + 1 < words.length && (isFile || isList || !isOption(words[at + 1])) && (!known || oneOf(name, VALUED))) {
      const [taken, after] = valueAt(at + 1);
      read(after, isFile ? taken : file, isList ? taken : list, bare);
    }
    if (!known || oneOf(name, SWITCHES)) read(at + 1, file, list, bare);
  };
  read(0, undefined, undefined, []);
  return [...found];
}

/** 去掉引号、数组的括号，逗号换成空格。 */
const plainValue = (value: string): string => value.replace(/^@?\(/, '').replace(/\)$/, '').replace(/`?["']/g, '').replace(/,/g, ' ');
