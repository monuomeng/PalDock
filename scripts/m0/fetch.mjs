#!/usr/bin/env node
// M0（P5-11）下载：只在 GitHub 的 Windows 机器上跑（workflow m0-memory.yml），不进产品，不花模型额度。
//   node scripts/m0/fetch.mjs --list --out m0-out   只列不跑：列出 python.org 各条线有 Windows embeddable 的最新补丁版本，
//                                                   下载 wheel、pins 里的解释器和每条线最新的解释器包，只打印文件名、大小、sha256，不解包、不执行
//   node scripts/m0/fetch.mjs --out m0-out          校验：pins.json 里两个解释器和 wheel 都写死了才下，sha256 对不上就失败
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { embedName, embedUrl, pinsProblems, sha256, versionsOf } from './m0-plan.mjs';

const args = process.argv.slice(2);
const list = args.includes('--list');
const out = args[args.indexOf('--out') + 1] ?? 'm0-out';
const pins = JSON.parse(readFileSync(new URL('./pins.json', import.meta.url), 'utf8'));
const dl = join(out, 'dl');
mkdirSync(dl, { recursive: true });

async function get(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function download(url, file, expect) {
  const bytes = await get(url);
  const hash = sha256(bytes);
  writeFileSync(join(dl, file), bytes);
  const row = { file, bytes: bytes.length, sha256: hash, pinned: expect ?? null, matches: expect ? hash === expect : null };
  console.log(`${file}  ${bytes.length} 字节  sha256 ${hash}${expect ? (row.matches ? '  和 pins.json 一致' : '  和 pins.json 不一致') : '  （没写死，只打印）'}`);
  return row;
}

/** 每条线有 embeddable 的最新补丁版本（目录页列出的版本从新到旧逐个 HEAD，第一个有 zip 的）。 */
async function newestWithEmbed(index, line) {
  for (const version of versionsOf(index, line)) {
    const res = await fetch(embedUrl(version), { method: 'HEAD' });
    if (res.ok) return version;
  }
  return null;
}

if (list) {
  const index = (await get('https://www.python.org/ftp/python/')).toString('utf8');
  const lines = [];
  for (const line of pins.lines) lines.push({ line, newestEmbed: await newestWithEmbed(index, line) });
  for (const l of lines) console.log(`Python ${l.line}：有 Windows embeddable 的最新版本 ${l.newestEmbed ?? '没有'}`);
  const newest = [...lines].reverse().find((l) => l.newestEmbed)?.newestEmbed ?? null;
  const files = [await download(pins.octopMemory.url, pins.octopMemory.file, pins.octopMemory.sha256)];
  // 每条线最新的都下一份、打印哈希（换线时不用再列一次）；已经写死的照 pins 核对
  const pinned = new Map(pins.pythons.map((p) => [p.version, p.sha256]));
  for (const version of [...new Set([...pins.pythons.map((p) => p.version), ...lines.map((l) => l.newestEmbed)].filter(Boolean))]) files.push(await download(embedUrl(version), embedName(version), pinned.get(version) ?? null));
  writeFileSync(join(out, 'list.json'), JSON.stringify({ lines, newest, files }, null, 2));
  process.exit(files.some((f) => f.matches === false) ? 1 : 0);
}

const missing = pinsProblems(pins);
if (missing.length) {
  console.log(`pins.json 还没写死：${missing.join('、')}。先跑 --list，对过 python.org 的发布页再写。`);
  process.exit(2);
}
const rows = [await download(pins.octopMemory.url, pins.octopMemory.file, pins.octopMemory.sha256)];
for (const p of pins.pythons) rows.push(await download(embedUrl(p.version), embedName(p.version), p.sha256));
writeFileSync(join(out, 'fetch.json'), JSON.stringify(rows, null, 2));
process.exit(rows.every((r) => r.matches) ? 0 : 1);
