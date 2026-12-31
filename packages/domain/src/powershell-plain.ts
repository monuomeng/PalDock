/**
 * PowerShell 里同一件事的几种写法换成一种，后面按路径、按选项的规则都看这一份（2026-12-31）。只在确知由 PowerShell 解释时用；
 * 给人和席位看的、真正执行的仍是原文。
 */
export interface PowershellPlace {
  /** 运行目录所在的盘（C）；不在 Windows 上为空。 */
  drive?: string | undefined;
  /** 把分隔符 \\ 换成 /：宿主不在 Windows 上时，\\ 不会被当成分隔符。 */
  slashes: boolean;
}

const TOKEN = /'[^']*'|"(?:[^"`]|`[\s\S])*"|[^\s;|&<>(),='"]+/g;
/** 看着像路径的词；正则（'\\d+'）、\\\\主机、网址不算。 */
const PATH = /^(?:[\w.~$@{}:*-]+[\\/]+)+[\w.~$@{}:*? -]*$/;

/** sls 在 PowerShell 里是 Select-String 的别名，排在同名的程序前面。 */
const withoutAlias = (command: string): string => command.replace(/'[^']*'|"(?:[^"`]|`[\s\S])*"|(?<=(?:^|[;|&({\n])\s*)sls(?=\s)/gi, (all) => (/^sls$/i.test(all) ? 'Select-String' : all));

export function plainPowershell(command: string, place: PowershellPlace): string {
  return withDrives(withSpacedValues(withoutAlias(withoutEscapes(command))), place.drive).replace(TOKEN, (word) => {
    const text = word.replace(/^["']|["']$/g, '');
    const path = PATH.test(text) && !/:[\\/]{2}/.test(text);
    const one = path ? word.replace(/(?<=[^\\/"'])[\\/]{2,}/g, (m) => m[0]!) : word;
    return place.slashes && (path || /^\\[A-Za-z][\w.-]+/.test(word)) ? one.replace(/\\/g, '/') : one;
  });
}

/** 反引号后面是普通的字：去掉它意思不变（.en`v 就是 .env）。双引号里 `n、`t 这些是控制字符，不动；后面是引号、分隔符、$ 的不动，照旧算说不准。 */
const withoutEscapes = (command: string): string =>
  command.replace(/'[^']*'|"(?:[^"`]|`[\s\S])*"|`([\w.\\/:~*?-])/g, (all, plain?: string) => (plain !== undefined ? plain : all.startsWith('"') ? all.replace(/`([\s\S])/g, (m, c: string) => (/[1-9c-dg-mo-qsw-zA-Z_.\\/:~*?-]/.test(c) ? c : m)) : all));

/** -Path:值 和 -Path 值 是一回事；开关写成 -Recurse:$true 的只留开关，:$false 的等于没写。 */
const withSpacedValues = (command: string): string =>
  command.replace(/'[^']*'|"(?:[^"`]|`[\s\S])*"|(?<=^|[\s(])(-[A-Za-z]\w*):(?!:)(\$(?:true|false)(?!\w))?/gi, (all, name?: string, flag?: string) => (name === undefined ? all : flag === undefined ? `${name} ` : /true/i.test(flag) ? name : ''));

/**
 * 盘符后面没有斜杠的（C:a.md、D:）按那个盘的当前目录算：和运行目录同一个盘的就是相对路径，别的盘按盘根。
 * 引号里的像文件名（带扩展名或分隔符）才算；单独一句 D: 是换到那个盘。
 */
const withDrives = (command: string, drive: string | undefined): string =>
  command.replace(/(^|[;|&({\n]\s*)([A-Za-z]):(?=\s*(?:$|[;|&)}\n]))/g, '$1cd $2:\\').replace(TOKEN, (word) => {
    const m = /^(["']?)([A-Za-z]):(?![\\/:])([\w.~*-][^"']*)?\1$/.exec(word);
    if (!m || (m[1] && !/[\\/]|\.\w+$/.test(m[3] ?? ''))) return word;
    return `${m[1]}${drive?.toLowerCase() === m[2]!.toLowerCase() ? m[3] || '.' : `${m[2]}:\\${m[3] ?? ''}`}${m[1]}`;
  });
