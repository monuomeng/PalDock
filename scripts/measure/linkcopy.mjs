#!/usr/bin/env node
// 认链接的复制、删除和链接盘点（measure.ps1 用，也是产品里审阅副本复制依赖、删除副本的原型；2026-12-16，开发线程）。
// 链接 = 符号链接；Windows 上 junction 在 Node 里 lstat 也报 isSymbolicLink()，readlink 给的是绝对路径。
//
//   node linkcopy.mjs copy <from> <to> [--exclude 名字,…] [--skip-name 名字,…] [--only 相对路径,…]
//       逐项复制；指到 from 里面的链接改指到 to 里对应的位置，指到外面的保留（相对路径换成绝对路径）。
//       --exclude 只跳过 from 顶层的这些名字；--skip-name 任何一层叫这个名字的都跳过；
//       --only 只复制 from 下这几个相对路径（to 可以已经存在，比如往 worktree 里补 node_modules），链接仍按整个 from → to 改指
//   node linkcopy.mjs nodecp <from> <to>                        fs.cpSync（verbatimSymlinks）整份复制，再把指到 from 里面的链接改指到 to
//   node linkcopy.mjs links <dir> [<forbidden>]                 盘点 dir 下所有链接（不跟进）：总数、绝对路径的、指到 dir 外的、指到 forbidden 里的
//   node linkcopy.mjs remove <dir>                              不跟进地走一遍，先把链接本身逐个删掉，再删其余
//   node linkcopy.mjs rmsync <dir>                              只用 fs.rmSync(recursive)，金丝雀检查用
//   node linkcopy.mjs size <dir>                                普通文件长度之和（不进链接；硬链接按整份算）
//   node linkcopy.mjs nm <root>                                 列出 root 下所有 node_modules 目录（不进 .git 和 node_modules 里面）
// 结果一行 JSON 打到标准输出；出错退出码 1。
import { cpSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const windows = process.platform === 'win32';
const inside = (root, path) => {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};
/** 链接指到哪（绝对路径）。 */
const targetOf = (link) => {
  const raw = readlinkSync(link);
  return { raw, abs: isAbsolute(raw) ? resolve(raw) : resolve(dirname(link), raw) };
};
/** 指向目录的链接（看目标；目标不在了按原来的类型猜：Windows 上 junction 只能指目录）。 */
const pointsToDir = (abs) => {
  try {
    return statSync(abs).isDirectory();
  } catch {
    return windows;
  }
};
function makeLink(target, at, dir) {
  // Windows 上目录用 junction（不要管理员权限），文件用符号链接
  symlinkSync(target, at, windows ? (dir ? 'junction' : 'file') : undefined);
}

/** 不跟进链接地走一遍：每一项交给 visit(path, stat)。 */
function walk(dir, visit, skip = () => false) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = lstatSync(path);
    if (skip(name, path, st)) continue;
    visit(path, st);
    if (st.isDirectory() && !st.isSymbolicLink()) walk(path, visit, skip);
  }
}

/** 一个链接复制到新位置：指到 fromRoot 里面的改指到 toRoot 里对应的位置（原来是相对路径就保留相对路径）。 */
function relinkTarget(link, fromRoot, toRoot, at) {
  const { raw, abs } = targetOf(link);
  // 指到外面的：相对路径换成绝对路径，复制后仍指同一个地方
  if (!inside(fromRoot, abs)) return { target: abs, outside: true, abs };
  const mapped = join(toRoot, relative(fromRoot, abs));
  // junction 只能用绝对路径
  const target = isAbsolute(raw) || windows ? mapped : relative(dirname(at), mapped);
  return { target, outside: false, abs: mapped };
}

function copyTree(from, to, { exclude = [], skipName = [], only = [] } = {}) {
  const fromRoot = resolve(from);
  const toRoot = resolve(to);
  if (inside(fromRoot, toRoot) || inside(toRoot, fromRoot)) throw new Error('来源和目标不能互相包含');
  const stats = { files: 0, dirs: 0, bytes: 0, links: 0, relinked: 0, outsideKept: 0 };
  const copyItem = (s, d) => {
    const st = lstatSync(s);
    if (st.isSymbolicLink()) {
      stats.links++;
      const { target, outside, abs } = relinkTarget(s, fromRoot, toRoot, d);
      stats[outside ? 'outsideKept' : 'relinked']++;
      makeLink(target, d, pointsToDir(outside ? abs : targetOf(s).abs));
    } else if (st.isDirectory()) {
      stats.dirs++;
      mkdirSync(d);
      copyDir(s, d);
    } else {
      stats.files++;
      stats.bytes += st.size;
      copyFileSync(s, d);
    }
  };
  const copyDir = (src, dst) => {
    for (const name of readdirSync(src)) {
      if ((src === fromRoot && exclude.includes(name)) || skipName.includes(name)) continue;
      copyItem(join(src, name), join(dst, name));
    }
  };
  mkdirSync(toRoot, { recursive: true });
  if (only.length === 0) copyDir(fromRoot, toRoot);
  for (const rel of only) {
    const s = resolve(fromRoot, rel);
    if (!inside(fromRoot, s) || s === fromRoot) throw new Error(`--only 只能是 from 下面的相对路径：${rel}`);
    const d = join(toRoot, relative(fromRoot, s));
    mkdirSync(dirname(d), { recursive: true });
    copyItem(s, d);
  }
  return stats;
}

/** fs.cpSync 整份复制（链接原样复制），再把指到来源里面的链接改指到目标里。 */
function nodeCp(from, to) {
  const fromRoot = resolve(from);
  const toRoot = resolve(to);
  if (inside(fromRoot, toRoot) || inside(toRoot, fromRoot)) throw new Error('来源和目标不能互相包含');
  cpSync(fromRoot, toRoot, { recursive: true, verbatimSymlinks: true, dereference: false, errorOnExist: true, force: false });
  const stats = { links: 0, relinked: 0, outsideKept: 0 };
  walk(toRoot, (path, st) => {
    if (!st.isSymbolicLink()) return;
    stats.links++;
    // 按来源里对应的那个链接判断：verbatimSymlinks 原样复制了 raw，相对路径在新位置可能指到别处
    const { raw, abs } = targetOf(join(fromRoot, relative(toRoot, path)));
    const outside = !inside(fromRoot, abs);
    stats[outside ? 'outsideKept' : 'relinked']++;
    // 不用动的两种：来源里面的相对链接（复制后自然指到目标里对应的位置）、外面的绝对链接
    if (outside === isAbsolute(raw)) return;
    const target = outside ? abs : join(toRoot, relative(fromRoot, abs));
    removeLink(path);
    makeLink(target, path, pointsToDir(target));
  });
  return stats;
}

function linkReport(dir, forbidden) {
  const root = resolve(dir);
  const bad = forbidden ? resolve(forbidden) : null;
  const report = { links: 0, absolute: 0, outside: 0, intoForbidden: 0, sample: null };
  walk(root, (path, st) => {
    if (!st.isSymbolicLink()) return;
    report.links++;
    const { raw, abs } = targetOf(path);
    if (isAbsolute(raw)) report.absolute++;
    if (!inside(root, abs)) {
      report.outside++;
      report.sample ??= `${path} -> ${raw}`;
    }
    if (bad && inside(bad, abs)) report.intoForbidden++;
  });
  return report;
}

/** 删一个链接本身，不碰目标（Windows 的目录 junction 要 rmdir）。 */
function removeLink(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!windows) throw error;
    rmdirSync(path);
  }
}

function removeTree(dir) {
  const root = resolve(dir);
  const links = [];
  walk(root, (path, st) => {
    if (st.isSymbolicLink()) links.push(path);
  });
  for (const link of links) removeLink(link);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  return { linksRemoved: links.length };
}

function sizeOf(dir) {
  let bytes = 0;
  walk(resolve(dir), (path, st) => {
    if (st.isFile()) bytes += st.size;
  });
  return { bytes, mb: Math.round(bytes / 1048576 * 10) / 10 };
}

function nodeModulesDirs(root) {
  const found = [];
  walk(
    resolve(root),
    (path, st) => {
      if (st.isDirectory() && !st.isSymbolicLink() && path.endsWith(`${sep}node_modules`)) found.push(path);
    },
    (name, path, st) => name === '.git' || (st.isDirectory() && dirname(path).split(sep).includes('node_modules')),
  );
  return found;
}

const [command, a, b, ...rest] = process.argv.slice(2);
const listOption = (flag) => {
  const i = rest.indexOf(flag);
  return i >= 0 && rest[i + 1] ? rest[i + 1].split(',').filter(Boolean) : [];
};
try {
  const result =
    command === 'copy' ? copyTree(a, b, { exclude: listOption('--exclude'), skipName: listOption('--skip-name'), only: listOption('--only') })
    : command === 'nodecp' ? nodeCp(a, b)
    : command === 'links' ? linkReport(a, b)
    : command === 'remove' ? removeTree(a)
    : command === 'rmsync' ? (rmSync(resolve(a), { recursive: true, force: true }), {})
    : command === 'size' ? sizeOf(a)
    : command === 'nm' ? { dirs: nodeModulesDirs(a) }
    : null;
  if (!result) throw new Error(`不认识的命令：${command}`);
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ error: String(error?.message ?? error) })}\n`);
  process.exit(1);
}
