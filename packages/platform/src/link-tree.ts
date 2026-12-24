import { copyFile, lstat, mkdir, readdir, readlink, realpath, rm, rmdir, stat, symlink, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isInside, realOrNearest } from './paths.js';

/**
 * 认链接的目录复制和删除（审阅副本用，第二段原型，2026-12-16 监督线程定；原型脚本 scripts/measure/linkcopy.mjs 在 measure/copy-cost 分支）。
 * 链接 = 符号链接；Windows 上 junction 在 Node 里 lstat 也报 isSymbolicLink()，readlink 给的是绝对路径。
 * 「在不在来源里面」按真实路径比（跟随上层链接、8.3 短名、subst 盘）；链接目标不存在时才退回按文字比。
 * 复制：指到来源里面的链接改指到副本里对应的位置，指到外面的保留（相对写法换成绝对路径，仍指同一个地方）并计数。
 * 删除：不跟进地走一遍，先删链接本身，再删其余；从不对含链接的目录直接递归删除。
 */

const windows = process.platform === 'win32';

export interface LinkCopyStats {
  files: number;
  bytes: number;
  links: number;
  /** 指到来源里面、已改指到副本里的。 */
  relinked: number;
  /** 指到来源外面、原样保留的（副本里经它写的东西会写到外面去）。 */
  outsideKept: number;
}

/** path 在 root 里面时返回相对路径（root 本身是 ''），否则 null。 */
function within(root: string, path: string): string | null {
  return isInside(root, path) ? relative(root, path) : null;
}

/** 一个链接指到哪（真实路径；不存在时是文字路径），以及相对来源的路径（不在来源里为 null）。 */
async function locate(link: string, root: { text: string; real: string }): Promise<{ raw: string; abs: string; rel: string | null }> {
  const raw = await readlink(link);
  const text = isAbsolute(raw) ? resolve(raw) : resolve(dirname(link), raw);
  const real = await realpath(text).catch(() => null);
  if (real !== null) return { raw, abs: real, rel: within(root.real, real) };
  // 目标不在了：链接所在目录换成真实路径再接上链接的文字，或者按原文字，两种写法有一种在里面就算
  const viaReal = isAbsolute(raw) ? text : resolve(realOrNearest(dirname(link)), raw);
  return { raw, abs: viaReal, rel: within(root.real, viaReal) ?? within(root.text, text) };
}

const isDirectory = (path: string) => stat(path).then((s) => s.isDirectory(), () => windows);

/** Windows 上目录用 junction（不要管理员权限，只能写绝对路径），文件用符号链接。 */
async function makeLink(target: string, at: string, directory: boolean): Promise<void> {
  await symlink(target, at, windows ? (directory ? 'junction' : 'file') : undefined);
}

/**
 * 把 from 下的这些相对路径（例如各层 node_modules）认链接地复制到 to 里同样的位置；链接按整个 from → to 改指。
 * from 和 to 不能互相包含。to 里对应位置的上级目录不存在就建。
 */
export async function copyWithLinks(from: string, to: string, paths: readonly string[]): Promise<LinkCopyStats> {
  const source = { text: resolve(from), real: realOrNearest(from) };
  const target = resolve(to);
  if (isInside(source.real, realOrNearest(target)) || isInside(realOrNearest(target), source.real)) throw new Error('来源和副本不能互相包含');
  const stats: LinkCopyStats = { files: 0, bytes: 0, links: 0, relinked: 0, outsideKept: 0 };
  const copyItem = async (s: string, d: string): Promise<void> => {
    const st = await lstat(s);
    if (st.isSymbolicLink()) {
      stats.links++;
      const { raw, abs, rel } = await locate(s, source);
      if (rel === null) {
        stats.outsideKept++;
        return makeLink(abs, d, await isDirectory(abs));
      }
      stats.relinked++;
      const mapped = join(target, rel);
      return makeLink(isAbsolute(raw) || windows ? mapped : relative(dirname(d), mapped) || '.', d, await isDirectory(abs));
    }
    if (st.isDirectory()) {
      await mkdir(d);
      for (const name of await readdir(s)) await copyItem(join(s, name), join(d, name));
      return;
    }
    stats.files++;
    stats.bytes += st.size;
    await copyFile(s, d);
  };
  for (const path of paths) {
    const rel = within(source.text, resolve(source.text, path));
    if (!rel) throw new Error(`只能复制来源下面的相对路径：${path}`);
    await mkdir(dirname(join(target, rel)), { recursive: true });
    await copyItem(join(source.text, rel), join(target, rel));
  }
  return stats;
}

/** root 下所有 node_modules 目录（相对路径）：不进 .git、不进 node_modules 里面、不跟进链接。 */
export async function nodeModulesDirs(root: string): Promise<string[]> {
  const base = resolve(root);
  const found: string[] = [];
  const visit = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === '.git') continue;
      const path = join(dir, entry.name);
      if (entry.name === 'node_modules') found.push(relative(base, path));
      else await visit(path);
    }
  };
  await visit(base);
  return found.sort();
}

/** root 下这些相对路径（文件或目录）里的每个文件：相对路径（`/` 分隔）→ 大小和修改时间。链接不跟进、不算；超过 max 个返回 null。 */
export async function filesOnDisk(root: string, paths: readonly string[], max: number): Promise<Map<string, string> | null> {
  const out = new Map<string, string>();
  const visit = async (path: string): Promise<boolean> => {
    const at = join(root, path);
    const st = await lstat(at).catch(() => null);
    if (!st || st.isSymbolicLink()) return true;
    if (!st.isDirectory()) return out.set(path, `${st.size}:${st.mtimeMs}`).size <= max;
    for (const name of await readdir(at).catch(() => [])) if (!(await visit(`${path}/${name}`))) return false;
    return true;
  };
  for (const path of paths) if (!(await visit(path.replace(/\/$/, '')))) return null;
  return out;
}

/** 不跟进地列出 dir 下所有链接。 */
async function linksUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) out.push(path);
    else if (entry.isDirectory()) out.push(...(await linksUnder(path)));
  }
  return out;
}

/** 删一个链接本身，不碰目标（Windows 的目录 junction 要 rmdir）。 */
async function removeLink(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!windows) throw error;
    await rmdir(path);
  }
}

/**
 * 认链接地删掉整个目录：先删链接本身，再删其余。目录不存在时什么都不做。返回删掉的链接数。
 * 给的路径本身是链接时只删这个链接、不碰目标；是文件时删这个文件（监督复审 a5ce68c 第 3 条）。
 */
export async function removeWithLinks(dir: string): Promise<number> {
  const root = resolve(dir);
  const stat = await lstat(root).catch(() => null);
  if (!stat) return 0;
  if (stat.isSymbolicLink()) {
    await removeLink(root);
    return 1;
  }
  if (!stat.isDirectory()) {
    await rm(root, { force: true, maxRetries: 10, retryDelay: 200 });
    return 0;
  }
  const links = await linksUnder(root);
  for (const link of links) await removeLink(link);
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  return links.length;
}

/** 测试和诊断用：dir 下有没有链接指到 forbidden 里面（按真实路径比）。 */
export async function linksInto(dir: string, forbidden: string): Promise<string[]> {
  const bad = { text: resolve(forbidden), real: realOrNearest(forbidden) };
  const hits: string[] = [];
  for (const link of await linksUnder(resolve(dir))) if ((await locate(link, bad)).rel !== null) hits.push(link);
  return hits;
}
