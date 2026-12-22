// 项目记忆运行时（P5-12）目录的清单和核对：拼目录时写 runtime.json 用，打包后（electron-builder 的 afterPack）照它再核一遍。
// 只读文件，不起进程、不下载。单测在 tests/scripts/memory-runtime.test.ts。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { sha256, treeDigest } from './runtime-plan.mjs';

export const MANIFEST = 'runtime.json';

/** 目录下所有文件：相对路径、字节数、sha256。skip：不算进来的顶层文件名（核对时跳过 runtime.json 自己）。 */
export function walkTree(root, skip = []) {
  const walk = (dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = join(dir, e.name);
      if (e.isDirectory()) return walk(p);
      if (dir === root && skip.includes(e.name)) return [];
      return [{ path: relative(root, p), bytes: statSync(p).size, sha256: sha256(readFileSync(p)) }];
    });
  return walk(root);
}

/** 拼好的目录该写进 runtime.json 的内容：两个版本、两个下载包的 sha256、改过的 ._pth 名、整个目录的指纹。 */
export function runtimeManifest(root, pins, pth) {
  return {
    python: pins.python.version,
    octopMemory: pins.octopMemory.version,
    pythonSha256: pins.python.sha256,
    wheelSha256: pins.octopMemory.sha256,
    pth,
    tree: treeDigest(walkTree(root, [MANIFEST])),
  };
}

/**
 * 一个运行时目录能不能装进安装包：runtime.json 和 pins.json 对得上、几样必需的文件在、垫片和仓库里的是同一份、
 * 整个目录的指纹和 runtime.json 记的一样（多一个、少一个、改一个字节都不行）。返回问题（空 = 没问题）。
 * shim：仓库里 apps/desktop/memory/memshim.py 的内容（拼完以后又改了垫片、没重拼的，在这里拦下）。
 */
export function runtimeProblems(root, pins, shim) {
  if (!existsSync(root)) return [`没有运行时目录 ${root}（先跑 fetch-runtime.mjs 和 assemble-runtime.mjs）`];
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(root, MANIFEST), 'utf8'));
  } catch {
    return [`${MANIFEST} 读不到或不是 JSON`];
  }
  const out = [];
  const want = { python: pins.python.version, octopMemory: pins.octopMemory.version, pythonSha256: pins.python.sha256, wheelSha256: pins.octopMemory.sha256 };
  for (const [key, value] of Object.entries(want)) if (manifest[key] !== value) out.push(`${MANIFEST} 的 ${key} 和 pins.json 不一样`);
  const pth = typeof manifest.pth === 'string' && /^python\d+\._pth$/.test(manifest.pth) ? manifest.pth : null;
  if (!pth) out.push(`${MANIFEST} 的 pth`);
  for (const file of ['python.exe', 'memshim.py', ...(pth ? [pth] : []), join('site-packages', 'octop_memory')]) {
    if (!existsSync(join(root, file))) out.push(`缺 ${file}`);
  }
  if (existsSync(join(root, 'memshim.py')) && !readFileSync(join(root, 'memshim.py')).equals(shim)) out.push('memshim.py 和仓库里的不一样（改了垫片要重拼）');
  const tree = treeDigest(walkTree(root, [MANIFEST]));
  const recorded = manifest.tree ?? {};
  if (tree.files !== recorded.files || tree.bytes !== recorded.bytes || tree.sha256 !== recorded.sha256) {
    out.push(`目录指纹和 ${MANIFEST} 不一样（记的 ${recorded.files} 个文件 ${recorded.bytes} 字节，实际 ${tree.files} 个 ${tree.bytes} 字节）`);
  }
  return out;
}
