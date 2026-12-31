/** Start-Process 认得、又不换身份的选项；PowerShell 允许缩写，也有几个别名。 */
const PLAIN = [
  ...['filepath', 'pspath', 'path', 'argumentlist', 'args', 'workingdirectory', 'windowstyle', 'wait', 'nonewwindow', 'nnw', 'passthru', 'loaduserprofile', 'lup', 'usenewenvironment', 'environment'],
  ...['redirectstandarderror', 'rse', 'redirectstandardinput', 'rsi', 'redirectstandardoutput', 'rso', 'verbose', 'vb', 'debug', 'db', 'whatif', 'wi', 'confirm', 'cf'],
  ...['erroraction', 'ea', 'warningaction', 'wa', 'informationaction', 'infa', 'progressaction', 'proga'],
  ...['errorvariable', 'ev', 'warningvariable', 'wv', 'informationvariable', 'iv', 'outvariable', 'ov', 'outbuffer', 'ob', 'pipelinevariable', 'pv'],
];
const OPTION = /^[-–—―]([A-Za-z][^:]*)(?::(.*))?$/s;
const short = (name: string, full: string) => full.startsWith(name);

/** 去掉引号以后是 -Verb、-Credential（缩写至少两个字母）；带空格的一整个引号词不算。 */
const QUOTED_NAME = /^["'`]*[-–—―]["'`]*(?:v["'`]*e(?:["'`]*r(?:["'`]*b)?)?|c["'`]*r[a-z"'`]*)["'`]*(?::\S*)?$/i;

/**
 * Start-Process 有没有换一个身份去跑：-Verb 不是 open 的（RunAs、RunAsUser、别的动词）、-Credential。
 * 按允许清单认：strict 时有一个选项不在清单里也算。text 是命令名后面的部分。
 */
export function startsAsOther(text: string, strict: boolean): boolean {
  const words = argumentsOf(text);
  return words.some((raw, i) => {
    // 引号套在换身份的名字上、夹在名字里（"-Verb" x、-"Verb" x）：外面是 bash、cmd 时引号会先被剥掉，照样算
    const word = QUOTED_NAME.test(raw) ? raw.replace(/["'`]/g, '') : raw;
    // 逗号后面的是上一个参数的值
    if (words[i - 1]?.endsWith(',')) return false;
    if (/^@\w/.test(word)) return strict;
    const [, written, inline] = OPTION.exec(word) ?? [];
    if (written === undefined) return false;
    const name = written.replace(/["'`]/g, '').toLowerCase();
    if (short(name, 'verb')) return (inline || (words[i + 1] ?? '')).replace(/["'`]/g, '').toLowerCase() !== 'open';
    if (short(name, 'credential')) return strict || name.length > 1;
    return strict && !PLAIN.some((full) => short(name, full));
  });
}

/** 这一条命令的参数，引号原样留着；括号里的整个算一个。到分号、管道、换行或多出来的右括号为止。 */
function argumentsOf(text: string): string[] {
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
