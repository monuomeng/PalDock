import { existsSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { cdTarget, lookStepOf, segments } from '@paldock/domain';
import { isInsideReal, realOrNearest } from '@paldock/platform';

/** 路径的第一段是盘符（C:）时要带上斜杠：单写 C: 在 Windows 上指那个盘现在停在的目录，不是盘的根。 */
export const withDriveRoot = (part: string): string => (/^[A-Za-z]:$/.test(part) ? `${part}/` : part);

/** 一条命令里的通配符最多展开成这么多个文件，再多就不由宿主判。 */
const MAX_MATCHES = 200;
const GLOB = /[*?]/;
const QUOTED = /"[^"]*"|'[^']*'/g;
const WORD = /(?:"[^"]*"|'[^']*'|[^\s,;|&'"])+/g;
/** 文件名里只许这些字：别的（# ; & | $ 引号、换行……）放回命令以后会被读成别的结构；开头的 - 会变成选项，~ 会变成主目录。 */
const SAFE_NAME = /^(?![-~])[\p{L}\p{N}_.@%+=:/-]+$/u;

/**
 * 把命令里引号外面的通配符换成现在真的匹配到的文件，之后每个文件照普通路径判（2026-12-31 基线第 1、7 格 cat packages/report/src/*）。
 * 以点开头的：Bash 工具不匹配（dots 为 false），PowerShell 和说不准的算进去。没有匹配、太多、带 ** 或 .. 的返回 null；
 * 匹配到的名字放回命令里以后要还是一个普通的词，有一个不合（SAFE_NAME）就整条返回 null。没有通配符时原样返回。
 * options 为 false 时选项里的通配符（--include=*.js）不展开，由认选项的规则自己判。
 */
export function expandGlobs(command: string, cwd: string, { dots = true, options = true } = {}): string | null {
  if (!GLOB.test(command)) return command;
  let total = 0;
  let failed = false;
  const out = command.replace(WORD, (word) => {
    if (failed || !GLOB.test(word.replace(QUOTED, '')) || (!options && word.startsWith('-'))) return word;
    // 引号和通配符在同一个词里（"a"*、sub/'li'n*）：不拼，整条不认
    if (/['"]/.test(word)) {
      failed = true;
      return word;
    }
    const found = matches(word, cwd)?.filter((path) => dots || !hidden(word, path));
    total += found?.length ?? 0;
    if (!found?.length || total > MAX_MATCHES || !found.every((path) => SAFE_NAME.test(path))) {
      failed = true;
      return word;
    }
    return found.join(' ');
  });
  return failed ? null : out;
}

/** 匹配到的这条路径里有点开头的一段，而写法里那一段不是点开头的。 */
const hidden = (pattern: string, path: string): boolean => {
  const parts = pattern.split(/[\\/]/);
  return path.split('/').some((part, i) => part.startsWith('.') && GLOB.test(parts[i] ?? '') && !parts[i]!.startsWith('.'));
};

/**
 * 查看类命令里，带着通配符认不出的那几段（grep -n x src/*.ts、sed -n 1,5p a/*、find * -name x）换成匹配到的文件再认，跟着写明的 cd 走；
 * 本来就认得的段不动。展开不了的返回 null。
 */
export function expandLooks(command: string, dir: string, dots = true): string | null {
  if (!GLOB.test(command)) return null;
  let at = dir;
  const out: string[] = [];
  for (const { text, piped, op } of segments(command) ?? []) {
    const to = cdTarget(text);
    if (to !== null) at = resolve(at, to);
    const known = to !== null || !GLOB.test(text.replace(QUOTED, '')) || lookStepOf(text, piped);
    const now = known ? text : expandGlobs(text, at, { dots, options: false });
    if (now === null) return null;
    out.push(op, now);
  }
  return out.length > 0 ? out.join(' ').trim() : null;
}

/** 命令里的通配符在 dir 里会不会匹配到东西；命令里还换目录的、说不准的都算会。 */
export function globsHit(command: string, dir: string): boolean {
  if (!GLOB.test(command)) return false;
  if (/(?<![\w-])(?:cd|chdir|pushd|popd|sl|Set-Location)(?![\w-])/i.test(command)) return true;
  const words = (command.match(WORD) ?? []).filter((w) => GLOB.test(w.replace(QUOTED, '')));
  return words.some((w) => /['"]/.test(w) || matches(w, dir)?.length !== 0);
}

/** 列目录时跟着链接走进去的写法（ls 和 GNU 的 dir 的 -L、-H、--dereference，Get-ChildItem -FollowSymlink）：列出来的可能是项目外的。 */
const FOLLOWS = /^(?:Get-ChildItem|gci|dir|ls)\s(?:.*\s)?-FollowS\w*(?=\s|$)/i;
const LS_FOLLOWS = /^(?:ls|dir)\s(?:.*\s)?(?:-(?!LiteralPath\b|Hidden\b)[A-Za-z0-9]*[LH][A-Za-z0-9]*|--de[\w-]*)(?=\s|$)/;
export const followsLinks = (command: string): boolean =>
  (segments(command) ?? [{ text: command }]).map(({ text }) => text.replace(/["'\\]/g, '')).some((text) => LS_FOLLOWS.test(text) || FOLLOWS.test(text));

/**
 * 命令里有没有写着在 own 里、其实是链接（或经过链接目录）指到 roots（这个项目自己的几个目录）外面的路径；通配符按现在匹配到的看，方括号、花括号按 * 算。
 * 匹配到 - 开头的文件名也算：Shell 展开以后会变成选项（rg --pre=x.sh、find -delete）。
 * 每段开头要运行的程序不算（.venv/bin/python 指到系统的解释器，和直接写解释器的路径一样，运行什么由别的规则判）。
 * 从 dir 起跟着写明的 cd 走。命令文本里看不出这些，按词看项目外的规则也认不出。
 */
export const strayOperand = (command: string, dir: string, own: string, roots: readonly string[] = [own]): boolean => strayTargets(command, dir, own, roots, 1).length > 0;

/** 同上，列出是哪几个、真实位置在哪（real 为空的是会变成选项的文件名）；最多 max 个。 */
export function strayTargets(command: string, dir: string, own: string, roots: readonly string[] = [own], max = 5): { written: string; real?: string }[] {
  let at = dir;
  const found: { written: string; real?: string }[] = [];
  for (const { text } of segments(command) ?? [{ text: command }]) {
    if (found.length >= max) break;
    const leaves = (path: string) => {
      const full = resolve(at, path);
      return !/^\.\.(?:[\\/]|$)|^[A-Za-z]:/.test(relative(own, full)) && existsSync(full) && !roots.some((root) => isInsideReal(root, full));
    };
    const words = (text.match(/(?:"[^"]*"|'[^']*'|[^\s<>()"'])+/g) ?? []).filter((w, i) => w.length < 1000 && !(i === 0 && text.startsWith(w) && !/[=*?[{]/.test(w)));
    const real = (path: string) => ({ written: path, real: realOrNearest(resolve(at, path)) });
    const out = words.flatMap((w) => [w, ...(w.includes('=') ? [w.slice(w.indexOf('=') + 1)] : [])]).flatMap((w) => {
      // 只有引号外面的才是通配符；同一个词里引号中的那几个字按任意一个字算
      const bare = /[*?[{]/.test(w.replace(QUOTED, ''));
      const plain = (text: string) => text.replace(/["']/g, '');
      if (!bare) return leaves(plain(w)) ? [real(plain(w))] : [];
      const pattern = plain(w.replace(QUOTED, (q) => q.replace(/[*?[\]{}]/g, '?')).replace(/\[[^\]]*\]|\{[^}]*\}|\*\*/g, '*'));
      return (matches(pattern, at, 5000) ?? []).flatMap((name) => (name.startsWith('-') ? [{ written: name }] : leaves(name) ? [real(name)] : []));
    });
    found.push(...out);
    const to = cdTarget(text);
    if (to !== null) at = resolve(at, to);
  }
  return found.slice(0, max);
}

function matches(pattern: string, cwd: string, max = MAX_MATCHES): string[] | null {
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
      const shape = new RegExp(`^${part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, process.platform === 'win32' ? 'is' : 's');
      let names: string[];
      try {
        names = readdirSync(resolve(cwd, base === '' && i > 0 ? '/' : withDriveRoot(base) || '.'));
      } catch {
        continue;
      }
      next.push(...names.filter((name) => shape.test(name)).map(at));
      if (next.length > max) return null;
    }
    found = next;
  }
  return found;
}
