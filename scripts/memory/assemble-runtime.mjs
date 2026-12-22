#!/usr/bin/env node
// 项目记忆运行时（P5-12）拼目录：<out>/memory-runtime/ = 解开的嵌入版 Python + wheel 解到 site-packages + 垫片 memshim.py + runtime.json。
// 只在 fetch-runtime.mjs 核对过以后跑（这里再核一次 sha256）。只在 Windows 上跑：用系统自带的 tar.exe 解 zip。
//   node scripts/memory/assemble-runtime.mjs --out .cache/memory-runtime
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { checkFile, pthContent, sha256, treeDigest } from './runtime-plan.mjs';

const args = process.argv.slice(2);
const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : '.cache/memory-runtime';
const pins = JSON.parse(readFileSync(new URL('./pins.json', import.meta.url), 'utf8'));
const dl = join(out, 'dl');
const rt = join(out, 'memory-runtime');
// Windows 自带的 tar（bsdtar）认 zip；写绝对路径：bash 步骤里 PATH 先找到的多半是 Git 带的 GNU tar，不认 zip
const TAR = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');

for (const pin of [pins.python, pins.octopMemory]) {
  if (!checkFile(pin, readFileSync(join(dl, pin.file))).ok) throw new Error(`${pin.file} 和 pins.json 对不上，先跑 fetch-runtime.mjs`);
}
rmSync(rt, { recursive: true, force: true });
mkdirSync(join(rt, 'site-packages'), { recursive: true });
execFileSync(TAR, ['-xf', join(dl, pins.python.file), '-C', rt]);
execFileSync(TAR, ['-xf', join(dl, pins.octopMemory.file), '-C', join(rt, 'site-packages')]);
const pth = readdirSync(rt).find((n) => n.endsWith('._pth'));
if (!pth) throw new Error('嵌入版里没有 ._pth');
writeFileSync(join(rt, pth), pthContent(readFileSync(join(rt, pth), 'utf8'), pth));
copyFileSync(new URL('../../apps/desktop/memory/memshim.py', import.meta.url), join(rt, 'memshim.py'));

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    const bytes = readFileSync(p);
    return [{ path: relative(rt, p), bytes: statSync(p).size, sha256: sha256(bytes) }];
  });
}
const tree = treeDigest(walk(rt));
const manifest = { python: pins.python.version, octopMemory: pins.octopMemory.version, pythonSha256: pins.python.sha256, wheelSha256: pins.octopMemory.sha256, pth, tree };
writeFileSync(join(rt, 'runtime.json'), `${JSON.stringify(manifest, null, 2)}\n`);
const download = pins.python.bytes + pins.octopMemory.bytes;
console.log(`memory-runtime：解开后 ${(tree.bytes / 1048576).toFixed(1)} MB、${tree.files} 个文件（不含 runtime.json）；下载合计 ${(download / 1048576).toFixed(1)} MB；目录指纹 ${tree.sha256}`);
