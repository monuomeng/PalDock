#!/usr/bin/env node
// M0（P5-11）拼「实际分发包」：每个解释器一份 m0-out/rt-<版本>/ = 解开的 embeddable + wheel 解到 site-packages + 垫片 shim.py。
// 只在校验过的下载（fetch.mjs 不带 --list）之后跑。记体积：解开后字节数、文件数，下载包（压缩）字节数。
//   node scripts/m0/assemble.mjs --out m0-out
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { embedName } from './m0-plan.mjs';

const args = process.argv.slice(2);
const out = args[args.indexOf('--out') + 1] ?? 'm0-out';
const pins = JSON.parse(readFileSync(new URL('./pins.json', import.meta.url), 'utf8'));
const dl = join(out, 'dl');
// Windows 自带的 tar（bsdtar）认 zip；写绝对路径：bash 步骤里 PATH 先找到的多半是 Git 带的 GNU tar，不认 zip
const TAR = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');

function sizeOf(dir) {
  let bytes = 0;
  let files = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      const s = sizeOf(p);
      bytes += s.bytes;
      files += s.files;
    } else (bytes += statSync(p).size), (files += 1);
  }
  return { bytes, files };
}

const result = [];
for (const p of pins.pythons) {
  const rt = join(out, `rt-${p.version}`);
  const site = join(rt, 'site-packages');
  mkdirSync(site, { recursive: true });
  execFileSync(TAR, ['-xf', join(dl, embedName(p.version)), '-C', rt]);
  execFileSync(TAR, ['-xf', join(dl, pins.octopMemory.file), '-C', site]);
  // embeddable 只认 ._pth 里列的路径：加上 site-packages（不开 import site，不读用户目录）
  const pth = readdirSync(rt).find((n) => n.endsWith('._pth'));
  writeFileSync(join(rt, pth), `${readFileSync(join(rt, pth), 'utf8').trimEnd()}\nsite-packages\n`);
  copyFileSync(new URL('./shim.py', import.meta.url), join(rt, 'shim.py'));
  const packed = statSync(join(dl, embedName(p.version))).size + statSync(join(dl, pins.octopMemory.file)).size;
  result.push({ python: p.version, dir: rt, ...sizeOf(rt), downloadBytes: packed, pth });
  console.log(`rt-${p.version}：解开后 ${(result.at(-1).bytes / 1048576).toFixed(1)} MB、${result.at(-1).files} 个文件；下载包合计 ${(packed / 1048576).toFixed(1)} MB`);
}
writeFileSync(join(out, 'assemble.json'), JSON.stringify(result, null, 2));
