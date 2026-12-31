/**
 * Codex 报的命令是它要起的进程：`/bin/zsh -lc 'cat a | head'`、`"C:\\…\\powershell.exe" -Command 'Get-Content a'`，
 * 参数按 POSIX 规则加引号拼成一行（codex-rs 的 shlex_join，2026-12-31 读的源码）。取出里面真正要运行的那一段和解释它的 shell，
 * 后面的规则和直接写这条命令时一样判。只认外壳加开关加一段脚本，多一个词、不认得的开关、引号没配对都返回 null。
 */
export function unwrapShell(command: string): { command: string; shell: 'posix' | 'powershell' } | null {
  const words = shlexSplit(command);
  if (!words || words.length < 3) return null;
  const program = words[0]!.split(/[\\/]/).pop()!.replace(/\.exe$/i, '').toLowerCase();
  const flags = words.slice(1, -1).map((w) => w.toLowerCase());
  const script = words.at(-1)!;
  if (script.trim() === '') return null;
  if (/^(?:bash|zsh|sh)$/.test(program)) return flags.length === 1 && /^-l?c$/.test(flags[0]!) ? { command: script, shell: 'posix' } : null;
  if (!/^(?:powershell|pwsh)$/.test(program)) return null;
  return /^-(?:command|c)$/.test(flags.at(-1)!) && flags.slice(0, -1).every((f) => /^-(?:nologo|noprofile|noninteractive)$/.test(f)) ? { command: script, shell: 'powershell' } : null;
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
