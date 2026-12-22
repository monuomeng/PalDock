// 项目记忆运行时（P5-12）脚本共用的纯函数：不下载、不起进程，单测直接测（tests/scripts/memory-runtime.test.ts）。
import { createHash } from 'node:crypto';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const SHA = /^[0-9a-f]{64}$/;
const HOSTS = { python: 'https://www.python.org/ftp/python/', octopMemory: 'https://files.pythonhosted.org/packages/' };

/** pins.json 齐不齐、对不对：版本写到补丁号，文件名和地址对得上版本，大小和 sha256 都写死。返回问题（空 = 没问题）。 */
export function pinProblems(pins) {
  const out = [];
  for (const key of ['python', 'octopMemory']) {
    const p = pins?.[key];
    if (!p) {
      out.push(`缺 ${key}`);
      continue;
    }
    if (!/^\d+\.\d+\.\d+$/.test(p.version ?? '')) out.push(`${key} 的版本`);
    if (!SHA.test(p.sha256 ?? '')) out.push(`${key} 的 sha256`);
    if (!Number.isInteger(p.bytes) || p.bytes <= 0) out.push(`${key} 的大小`);
    if (!(p.url ?? '').startsWith(HOSTS[key]) || !(p.url ?? '').endsWith(`/${p.file}`)) out.push(`${key} 的地址`);
    if (!(p.file ?? '').includes(p.version ?? '\0')) out.push(`${key} 的文件名和版本对不上`);
  }
  if (pins?.python && pins.python.file !== `python-${pins.python.version}-embed-amd64.zip`) out.push('python 不是 Windows 64 位的嵌入版');
  return out;
}

/** 一个下载到的文件和钉子比：大小、sha256 都对上才算。 */
export function checkFile(pin, bytes) {
  const hash = sha256(bytes);
  return { file: pin.file, bytes: bytes.length, sha256: hash, ok: bytes.length === pin.bytes && hash === pin.sha256 };
}

/**
 * 嵌入版的 ._pth（如 python315._pth）改成固定的三行：标准库的 zip、运行时目录本身、site-packages。
 * 不开 import site，不读用户目录。原文件里必须有那个 zip，没有说明拿到的不是预期的嵌入版。
 */
export function pthContent(original, pthName) {
  const zip = pthName.replace(/\._pth$/, '.zip');
  if (!original.split(/\r?\n/).some((l) => l.trim() === zip)) throw new Error(`${pthName} 里没有 ${zip}，不是预期的嵌入版`);
  return `${zip}\r\n.\r\nsite-packages\r\n`;
}

/** 整个运行时目录的指纹：按相对路径排序，每个文件的「路径 sha256」一行，再整体 sha256。files：[{ path, sha256, bytes }]。 */
export function treeDigest(files) {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    files: sorted.length,
    bytes: sorted.reduce((n, f) => n + f.bytes, 0),
    sha256: sha256(Buffer.from(sorted.map((f) => `${f.path.replace(/\\/g, '/')} ${f.sha256}\n`).join(''), 'utf8')),
  };
}
