#!/usr/bin/env node
// 认链接的复制、删除和链接盘点（measure.ps1 用，也是产品里审阅副本复制依赖、删除副本的原型；2026-12-16，开发线程）。
// 链接 = 符号链接；Windows 上 junction 在 Node 里 lstat 也报 isSymbolicLink()，readlink 给的是绝对路径。
// 「在不在某个目录里面」一律按真实路径比（realpathSync.native：跟随上层链接、8.3 短名、subst 盘）；链接目标不存在时才退回按文字比。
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
//   node linkcopy.mjs probe <dir>                               在 dir 里试建文件符号链接、目录符号链接、junction，记成功或错误码
// 结果一行 JSON 打到标准输出（最后一行）；出错退出码 1。
import { cpSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const windows = process.platform === 'win32';

/** 真实路径；不存在的取最近存在的上级目录的真实路径再接上后面几段。 */
function realOrNearest(path) {
  const text = resolve(path);
  try {
    return realpathSync.native(text);
  } catch {
    const parent = dirname(text);
    return parent === text ? text : join(realOrNearest(parent), basename(text));
  }
}
/** path 在 root 里面时返回相对路径（root 本身是 ''），否则 null。Windows 上不分大小写。 */
function within(root, path) {
  const rel = windows ? relative(root.toLowerCase(), path.toLowerCase()) : relative(root, path);
  if (rel !== '' && (rel.startsWith('..') || isAbsolute(rel))) return null;
  return windows ? relative(root, path) : rel;
}
/** 一个目录的两种写法：给的文字路径和真实路径。 */
const rootOf = (path) => ({ text: resolve(path), real: realOrNearest(path) });
const insideRoot = (root, path) => within(root.real, realOrNearest(path)) !== null || within(root.text, resolve(path)) !== null;

/**
 * 链接指到哪，以及在不在 root 里面（rel 是相对 root 的路径，不在里面为 null）。
 * 目标存在：按真实路径比；目标不在了：链接所在目录换成真实路径再接上链接的文字，或者按原文字，两种写法有一种在里面就算。
 */
function locate(link, root) {
  const raw = readlinkSync(link);
  const text = isAbsolute(raw) ? resolve(raw) : resolve(dirname(link), raw);
  let real = null;
  try {
    real = realpathSync.native(text);
  } catch {
    // 目标不存在
  }
  if (real !== null) return { raw, abs: real, rel: within(root.real, real) };
  const viaReal = isAbsolute(raw) ? text : resolve(realOrNearest(dirname(link)), raw);
  return { raw, abs: viaReal, rel: within(root.real, viaReal) ?? within(root.text, text) };
}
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
function checkApart(from, to) {
  if (insideRoot(from, to.text) || insideRoot(to, from.text)) throw new Error('来源和目标不能互相包含');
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

/** 一个链接复制到 at：指到 from 里面的改指到 to 里对应的位置（原来是相对路径就保留相对路径），指到外面的换成绝对路径。 */
function relinkTarget(link, from, to, at) {
  const { raw, abs, rel } = locate(link, from);
  if (rel === null) return { target: abs, outside: true, abs };
  const mapped = join(to.text, rel);
  // junction 只能用绝对路径
  const target = isAbsolute(raw) || windows ? mapped : relative(dirname(at), mapped) || '.';
  return { target, outside: false, abs: mapped, source: abs };
}

function copyTree(fromPath, toPath, { exclude = [], skipName = [], only = [] } = {}) {
  const from = rootOf(fromPath);
  const to = rootOf(toPath);
  checkApart(from, to);
  const stats = { files: 0, dirs: 0, bytes: 0, links: 0, relinked: 0, outsideKept: 0 };
  const copyItem = (s, d) => {
    const st = lstatSync(s);
    if (st.isSymbolicLink()) {
      stats.links++;
      const { target, outside, abs, source } = relinkTarget(s, from, to, d);
      stats[outside ? 'outsideKept' : 'relinked']++;
      makeLink(target, d, pointsToDir(outside ? abs : source));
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
      if ((src === from.text && exclude.includes(name)) || skipName.includes(name)) continue;
      copyItem(join(src, name), join(dst, name));
    }
  };
  mkdirSync(to.text, { recursive: true });
  if (only.length === 0) copyDir(from.text, to.text);
  for (const relPath of only) {
    const s = resolve(from.text, relPath);
    const rel = within(from.text, s);
    if (!rel) throw new Error(`--only 只能是 from 下面的相对路径：${relPath}`);
    const d = join(to.text, rel);
    mkdirSync(dirname(d), { recursive: true });
    copyItem(s, d);
  }
  return stats;
}

/** fs.cpSync 整份复制（链接原样复制），再把指到来源里面的绝对链接改指到目标里、指到外面的相对链接换成绝对路径。 */
function nodeCp(fromPath, toPath) {
  const from = rootOf(fromPath);
  const to = rootOf(toPath);
  checkApart(from, to);
  cpSync(from.text, to.text, { recursive: true, verbatimSymlinks: true, dereference: false, errorOnExist: true, force: false });
  const stats = { links: 0, relinked: 0, outsideKept: 0 };
  walk(to.text, (path, st) => {
    if (!st.isSymbolicLink()) return;
    stats.links++;
    // 按来源里对应的那个链接判断：verbatimSymlinks 原样复制了 raw，相对路径在新位置可能指到别处
    const { raw, abs, rel } = locate(join(from.text, relative(to.text, path)), from);
    const outside = rel === null;
    stats[outside ? 'outsideKept' : 'relinked']++;
    // 不用动的两种：来源里面的相对链接（复制后自然指到目标里对应的位置）、外面的绝对链接
    if (outside === isAbsolute(raw)) return;
    const target = outside ? abs : join(to.text, rel);
    removeLink(path);
    makeLink(target, path, pointsToDir(outside ? abs : target));
  });
  return stats;
}

function linkReport(dir, forbidden) {
  const root = rootOf(dir);
  const bad = forbidden ? rootOf(forbidden) : null;
  const report = { links: 0, absolute: 0, outside: 0, intoForbidden: 0, sample: null, forbiddenSample: null };
  walk(root.text, (path, st) => {
    if (!st.isSymbolicLink()) return;
    report.links++;
    const { raw, rel } = locate(path, root);
    if (isAbsolute(raw)) report.absolute++;
    if (rel === null) {
      report.outside++;
      report.sample ??= `${path} -> ${raw}`;
    }
    if (bad && locate(path, bad).rel !== null) {
      report.intoForbidden++;
      report.forbiddenSample ??= `${path} -> ${raw}`;
    }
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
  if (!existsSync(root)) return { linksRemoved: 0 };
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
  return { bytes, mb: Math.round((bytes / 1048576) * 10) / 10 };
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

/** 这个用户能建哪几种链接（产品里选复制办法时要知道）：都建在 dir 里，建完删掉。 */
function probeLinks(dir) {
  const root = resolve(dir);
  mkdirSync(root, { recursive: true });
  const file = join(root, 'target.txt');
  const folder = join(root, 'target-dir');
  writeFileSync(file, 'x');
  mkdirSync(folder, { recursive: true });
  const attempt = (name, target, type) => {
    const at = join(root, name);
    try {
      symlinkSync(target, at, type);
      removeLink(at);
      return 'ok';
    } catch (error) {
      return error?.code ?? String(error?.message ?? error);
    }
  };
  const result = {
    platform: process.platform,
    fileSymlink: attempt('link-file', file, 'file'),
    dirSymlink: attempt('link-dir', folder, 'dir'),
    junction: windows ? attempt('link-junction', folder, 'junction') : 'n/a',
  };
  removeTree(root);
  return result;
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
    : command === 'probe' ? probeLinks(a)
    : null;
  if (!result) throw new Error(`不认识的命令：${command}`);
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ error: String(error?.message ?? error), code: error?.code ?? null })}\n`);
  process.exit(1);
}
