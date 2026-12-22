#!/usr/bin/env node
// 项目记忆运行时（P5-12）取两个文件：嵌入版 Python 和 octop-memory 的 wheel，大小和 sha256 都和 pins.json 对上才算。
//   node scripts/memory/fetch-runtime.mjs --out .cache/memory-runtime          下载到 <out>/dl，逐个核对
//   node scripts/memory/fetch-runtime.mjs --from <目录> --out .cache/memory-runtime   不下载：从别处（比如 runner 的工件）拷来的两个文件只核对
// 对不上就退出码 1，不往下走。
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkFile, pinProblems } from './runtime-plan.mjs';

const args = process.argv.slice(2);
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const out = arg('--out') ?? '.cache/memory-runtime';
const from = arg('--from');
const pins = JSON.parse(readFileSync(new URL('./pins.json', import.meta.url), 'utf8'));
const problems = pinProblems(pins);
if (problems.length) {
  console.log(`pins.json 不对：${problems.join('、')}`);
  process.exit(2);
}
const dl = join(out, 'dl');
mkdirSync(dl, { recursive: true });

async function bytesOf(pin) {
  if (from) {
    const src = join(from, pin.file);
    if (!existsSync(src)) throw new Error(`${src} 不存在`);
    copyFileSync(src, join(dl, pin.file));
    return readFileSync(join(dl, pin.file));
  }
  const res = await fetch(pin.url);
  if (!res.ok) throw new Error(`${pin.url} → HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  writeFileSync(join(dl, pin.file), bytes);
  return bytes;
}

const rows = [];
for (const pin of [pins.python, pins.octopMemory]) {
  const row = checkFile(pin, await bytesOf(pin));
  rows.push(row);
  console.log(`${row.file}  ${row.bytes} 字节  sha256 ${row.sha256}  ${row.ok ? '和 pins.json 一致' : `和 pins.json 不一致（应为 ${pin.bytes} 字节、${pin.sha256}）`}`);
}
writeFileSync(join(out, 'fetch.json'), JSON.stringify(rows, null, 2));
process.exit(rows.every((r) => r.ok) ? 0 : 1);
