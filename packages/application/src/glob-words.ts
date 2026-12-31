import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** 一条命令里的通配符最多展开成这么多个文件，再多就不由宿主判。 */
const MAX_MATCHES = 200;
const GLOB = /[*?]/;

/**
 * 把命令里引号外面的通配符换成现在真的匹配到的文件，之后每个文件照普通路径判（2026-12-31 基线第 1、7 格 cat packages/report/src/*）。
 * 以点开头的也算进去：bash 不匹配、PowerShell 会匹配，按多的看。没有匹配、太多、匹配到的名字以 - 开头（会变成选项）、
 * 带 ** 或 .. 的返回 null。没有通配符时原样返回。
 */
export function expandGlobs(command: string, cwd: string): string | null {
  if (!GLOB.test(command)) return command;
  let total = 0;
  let failed = false;
  // 引号里的一段原样跳过；引号紧挨着通配符的（"a"*）留在原地，后面的字符检查会拦
  const out = command.replace(/"[^"]*"|'[^']*'|[^\s,;|&'"]+/g, (word) => {
    if (failed || /^['"]/.test(word) || !GLOB.test(word)) return word;
    const found = matches(word, cwd);
    total += found?.length ?? 0;
    if (!found?.length || total > MAX_MATCHES) {
      failed = true;
      return word;
    }
    return found.join(' ');
  });
  return failed ? null : out;
}

function matches(pattern: string, cwd: string): string[] | null {
  if (/\*\*|(?:^|[\\/])\.\.(?:[\\/]|$)|^-/.test(pattern)) return null;
  const parts = pattern.split(/[\\/]/);
  let found = [''];
  for (const [i, part] of parts.entries()) {
    const next: string[] = [];
    for (const base of found) {
      const at = (name: string) => (i === 0 ? name : `${base}/${name}`);
      if (!GLOB.test(part)) {
        if (part === '' || existsSync(resolve(cwd, at(part)))) next.push(at(part));
        continue;
      }
      const shape = new RegExp(`^${part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, process.platform === 'win32' ? 'i' : '');
      let names: string[];
      try {
        names = readdirSync(resolve(cwd, base === '' && i > 0 ? '/' : base || '.'));
      } catch {
        continue;
      }
      next.push(...names.filter((name) => shape.test(name)).map(at));
      if (next.length > MAX_MATCHES) return null;
    }
    found = next;
  }
  return found.some((path) => path.startsWith('-') || /[\s,]/.test(path)) ? null : found;
}
