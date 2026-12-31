/**
 * 外壳在哪才认（2026-12-31 审查第 25 条）：光名字；或者只有管理员能改、或者用户自己装软件的这几个系统目录里的绝对路径。
 * 相对路径、项目目录和临时目录里的、清单外的都可能是谁放的一个同名文件，不拆，按原文判。Windows 只认 C 盘上的默认位置。
 */
const POSIX_SHELL = /^(?:\/bin\/|\/usr\/bin\/|\/usr\/local\/bin\/|\/opt\/homebrew\/bin\/|\/run\/current-system\/sw\/bin\/)?(?:bash|zsh|sh)$|^(?:bash|zsh|sh)\.exe$/;
/** Git for Windows 自带的。 */
const GIT_BASH = /^C:[\\/]Program Files[\\/]Git[\\/](?:usr[\\/])?bin[\\/](?:bash|sh)\.exe$/i;
const POWERSHELL = new RegExp(
  '^(?:(?:powershell|pwsh)(?:\\.exe)?|(?:/usr/bin|/usr/local/bin|/opt/homebrew/bin)/pwsh|' +
    'C:[\\\\/]Windows[\\\\/](?:System32|SysWOW64)[\\\\/]WindowsPowerShell[\\\\/]v1\\.0[\\\\/]powershell\\.exe|' +
    'C:[\\\\/]Program Files[\\\\/](?:PowerShell[\\\\/]\\d+(?:-preview)?|WindowsApps[\\\\/]Microsoft\\.PowerShell_[\\w.]+__8wekyb3d8bbwe)[\\\\/]pwsh\\.exe)$',
  'i',
);

/** 光名字的 PowerShell，或者系统目录里的那几个；别处同名的文件不算。 */
export const isSystemPowerShell = (program: string): boolean => POWERSHELL.test(program);

/**
 * Codex 报的命令是它要起的进程：`/bin/zsh -lc 'cat a | head'`、`"C:\\…\\powershell.exe" -Command 'Get-Content a'`，
 * 参数按 POSIX 规则加引号拼成一行（codex-rs 的 shlex_join，2026-12-31 读的源码）。取出里面真正要运行的那一段和解释它的 shell，
 * 后面的规则和直接写这条命令时一样判。只认外壳加开关加一段脚本，多一个词、不认得的开关、引号没配对都返回 null。
 */
export function unwrapShell(command: string): { command: string; shell: 'posix' | 'powershell' } | null {
  const words = shlexSplit(command);
  if (!words || words.length < 3) return null;
  const program = words[0]!;
  const flags = words.slice(1, -1);
  const script = words.at(-1)!;
  if (script.trim() === '') return null;
  // bash 的开关分大小写：-C 是「不许覆盖」，后面那个词是要跑的脚本文件；PowerShell 的不分
  if (POSIX_SHELL.test(program) || GIT_BASH.test(program)) return flags.length === 1 && /^-l?c$/.test(flags[0]!) ? { command: script, shell: 'posix' } : null;
  if (!isSystemPowerShell(program)) return null;
  return /^-(?:command|c)$/i.test(flags.at(-1)!) && flags.slice(0, -1).every((f) => /^-(?:nologo|noprofile|noninteractive)$/i.test(f)) ? { command: script, shell: 'powershell' } : null;
}

/** 按 POSIX 规则切词：单引号里原样，双引号里反斜杠只转义 $ ` " \\ 和换行，引号外转义后一个字；引号没配对、引号外有 shell 的特殊字符返回 null。 */
function shlexSplit(text: string): string[] | null {
  const words: string[] = [];
  let word: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
      continue;
    }
    word ??= '';
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return null;
      word += text.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      for (i++; text[i] !== '"'; i++) {
        if (i >= text.length) return null;
        if (text[i] === '\\' && /[$`"\\\n]/.test(text[i + 1] ?? '')) i++;
        else if (/[$`]/.test(text[i]!)) return null;
        word += text[i];
      }
    } else if (c === '\\') {
      if (i + 1 >= text.length) return null;
      word += text[++i];
    } else if (/[;&|<>()$`#]/.test(c)) return null;
    else word += c;
  }
  if (word !== null) words.push(word);
  return words;
}
