import { segments } from './delegable-shape.js';

/**
 * echo、printf、printenv 打印环境变量（2026-12-31 审查第 23 条）：名字看着像凭据的要用户批准；只说明这台机器和这次运行的那几个
 * 换成普通的词再判；别的照旧说不准。整个环境一起打出来的（env、printenv 不带名字、脚本里读 process.env）不在这里判：能写的角色本来就能跑代码。
 */
const PRINTS = /^(?:(?:do|then|else)\s+)?(?:echo|printf|Write-Output|Write-Host)(?=\s)/i;
const PRINTENV = /^((?:(?:do|then|else)\s+)?)printenv((?:\s+[A-Za-z_]\w*)+)$/;
/** PowerShell 里单独写一个变量就是打印它。 */
const BARE_ENV = /^\$\{?env:\w+\}?$/i;
/** $NAME、${NAME…}、$env:NAME；${#NAME}（长度）、${NAME:+x}（有没有设）打不出值。 */
const VARIABLE = /\$\{?env:(\w+)\}?|\$([A-Za-z_]\w*)|\$\{!?([A-Za-z_]\w*)(?!:?\+)(?=[^\w])/gi;
const CREDENTIAL = /TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|APIKEY|PRIVATE|COOKIE|CONNECTION_?STRING|(?:^|_)(?:DATABASE_URL|DB_URL|DSN|JWT)(?:_|$)|(?:^|_)(?:KEYS?|AUTH|PWD|PASS)(?:_|$)|(?:^|_)PAT(?:_|$)/i;
const CAMEL_KEY = /[a-z]Key$/;
/** 代理地址按值判：带着用户名口令的（…@主机）算凭据，不带的无害，宿主这边没设的说不准。 */
const PROXY = /^(?:HTTP|HTTPS|ALL)_PROXY$/i;
/** 宿主传给执行器的环境里这个变量的值。 */
export type EnvValue = (name: string) => string | undefined;
const unset: EnvValue = () => undefined;
const HARMLESS = /^(?:HOME|USERPROFILE|PATH|PWD|OLDPWD|USER|USERNAME|LOGNAME|SHELL|LANG|LC_ALL|TERM|TMPDIR|TEMP|TMP|HOSTNAME|COMPUTERNAME|OS|OSTYPE|NODE_ENV|CI|SHLVL)$/i;
/** 接在后面也只是换个样子显示的。 */
const SHOWS = /^(?:tr|head|tail|wc|sort)(?=\s|$)/;

const partsOf = (command: string) => (segments(command) ?? [{ text: command.trim(), piped: false, op: '' as const }]).map((p) => ({ ...p, raw: p.text, text: p.text.replace(PRINTENV, (_, lead: string, names: string) => `${lead}echo ${names.trim().split(/\s+/).map((n) => `$${n}`).join(' ')}`) }));
const namesIn = (text: string) => [...text.replace(/'[^']*'/g, '').matchAll(VARIABLE)].map((m) => m[1] ?? m[2] ?? m[3]!);

/** 会打印出来的、名字像凭据的变量。命令里自己起的（for key in …、token=…）不算，除非它的值又是从这种变量来的；写进文件的不是打印。 */
export function printedCredentials(command: string, valueOf: EnvValue = unset): string[] {
  const secret = (name: string) => (PROXY.test(name) ? !!valueOf(name)?.includes('@') : (CREDENTIAL.test(name) || CAMEL_KEY.test(name)) && !/^(?:PWD|OLDPWD)$/i.test(name));
  const own = new Set([...command.matchAll(/(?<![\w$-])(?:([A-Za-z_]\w*)=|for\s+([A-Za-z_]\w*)\s+in\b|read\s+(?:-\w+\s+)*([A-Za-z_]\w*))/g)].map((m) => m[1] ?? m[2] ?? m[3]!));
  const printed = partsOf(command)
    .filter(({ text }) => (PRINTS.test(text) && !/(?<![\d&=-])1?>>?(?!&)\s*(?!\/dev\/)\S/.test(text.replace(/"[^"]*"|'[^']*'/g, 'x'))) || BARE_ENV.test(text))
    .flatMap(({ text }) => namesIn(text))
    .filter(secret);
  if (printed.length === 0) return [];
  const real = namesIn(command).filter((name) => secret(name) && !own.has(name));
  return [...new Set(printed.some((name) => !own.has(name)) ? printed.filter((name) => !own.has(name)) : real)];
}

/** 打印的只是无害的变量时，把它们换成自己的名字（echo $HOME → echo HOME）；没有可换的原样返回。带重定向、替换、通配符，或交给别的程序的不换。 */
export function withoutHarmlessVars(command: string, valueOf: EnvValue = unset): string {
  const harmless = (name: string) => HARMLESS.test(name) || (PROXY.test(name) && valueOf(name)?.includes('@') === false);
  const parts = partsOf(command);
  let changed = false;
  const out = parts.map(({ raw, text, op }, i) => {
    const plain = (t: string) => t.replace(/\$\{?env:(\w+)\}?|\$\{(\w+)\}|\$([A-Za-z_]\w*)/gi, (all, a?: string, b?: string, c?: string) => (harmless(a ?? b ?? c!) ? (a ?? b ?? c!) : all));
    const next = parts[i + 1];
    if (!PRINTS.test(text) && !BARE_ENV.test(text)) return [op, raw];
    if ((next?.piped && !SHOWS.test(next.text)) || /[<>`*?[~\\]|\$\(/.test(text.replace(/'[^']*'/g, '').replace(/\s2>&1$/, ''))) return [op, raw];
    const now = BARE_ENV.test(text) && plain(text) !== text ? `echo ${plain(text)}` : plain(text);
    // printf 按格式打印文字，和 echo 一样只是输出（-v 是赋值，不算）
    const shown = now !== text ? now.replace(/^printf\s+(?!-)/, 'echo ') : now;
    changed ||= shown !== raw;
    return [op, shown];
  });
  return changed ? out.flat().join(' ').trim() : command;
}
