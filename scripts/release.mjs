#!/usr/bin/env node
/**
 * 出安装包前后各查一遍（P6-09，清单见 docs/ops/release.md）。只读仓库；不打标签、不推送、不上传。
 *   node scripts/release.mjs before <版本号>       打包之前：版本号、变更记录、工作区、Node 大版本、项目记忆运行时
 *   node scripts/release.mjs after <安装包.exe>    打包之后：算 SHA-256、看签没签名、在旁边写 .sha256 和发布说明
 * 有一条没过退出码为 1。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** semver 先后：负数 = a 更早。预发布的比正式的早，数字段按大小、比字母段早，少一段的早。 */
export function compareVersions(a, b) {
  const [x, y] = [a, b].map((v) => VERSION.exec(v) ?? []);
  if (!x.length || !y.length) throw new Error(`版本号不对：${x.length ? b : a}`);
  for (let i = 1; i <= 3; i++) if (x[i] !== y[i]) return Number(x[i]) - Number(y[i]);
  if (!x[4] || !y[4]) return (x[4] ? 0 : 1) - (y[4] ? 0 : 1);
  const [p, q] = [x[4].split('.'), y[4].split('.')];
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    if (p[i] === q[i]) continue;
    if (p[i] === undefined || q[i] === undefined) return p[i] === undefined ? -1 : 1;
    const [m, n] = [p[i], q[i]].map((part) => /^\d+$/.test(part));
    if (m && n) return Number(p[i]) - Number(q[i]);
    return m !== n ? (m ? -1 : 1) : p[i] < q[i] ? -1 : 1;
  }
  return 0;
}

/** 变更记录里这个版本的一节（不带标题）；没有或是空的回 undefined。预发布版用它要发的正式版那一节。 */
export function changesOf(changelog, version) {
  const heading = `## ${version.split('-')[0]}`;
  const lines = changelog.split(/\r?\n/);
  const from = lines.findIndex((line) => line === heading || line.startsWith(`${heading}（`));
  if (from < 0) return undefined;
  const to = lines.findIndex((line, i) => i > from && line.startsWith('## '));
  return lines.slice(from + 1, to < 0 ? undefined : to).join('\n').trim() || undefined;
}

/** 打包之前该是什么样。facts 由 readFacts 看来，返回 [过没过, 说明]。 */
export function checkBefore(version, facts) {
  const newer = facts.tags.map((tag) => tag.replace(/^v/, '')).filter((tag) => VERSION.test(tag) && compareVersions(version, tag) <= 0);
  return [
    [facts.version === version, `apps/desktop/package.json 的版本是 ${facts.version}`],
    [newer.length === 0, newer.length ? `已经有一样或更新的标签：${newer.join('、')}` : `比现有的标签都新（${facts.tags.length} 个）`],
    [facts.changes !== undefined, facts.changes === undefined ? `CHANGELOG.md 里没有 ${version.split('-')[0]} 这一节，或者是空的` : 'CHANGELOG.md 里有这一节'],
    [facts.dirty.length === 0, facts.dirty.length ? `工作区不干净：${facts.dirty.slice(0, 5).join('、')}` : `工作区干净，提交 ${facts.commit}`],
    [facts.node === facts.electronNode, `现在的 Node 大版本是 ${facts.node}，Electron 自带的是 ${facts.electronNode}`],
    [facts.runtime !== false, facts.runtime ? '项目记忆运行时已拼好' : facts.runtime === undefined ? '不是 Windows，项目记忆运行时没查' : '没有 .cache/memory-runtime：先跑 scripts/memory/fetch-runtime.mjs 和 assemble-runtime.mjs'],
  ];
}

/** exe 里有没有数字签名（看文件头里证书表那一项）：只说带没带，不验真假。 */
export function isSigned(exe) {
  const header = exe.readUInt32LE(0x3c);
  if (exe.toString('latin1', 0, 2) !== 'MZ' || exe.toString('latin1', header, header + 4) !== 'PE\0\0') throw new Error('不是 Windows 的安装包');
  const optional = header + 24;
  // 64 位的可选头比 32 位的长 16 字节；证书表是数据目录的第 5 项
  const directories = optional + (exe.readUInt16LE(optional) === 0x20b ? 112 : 96);
  return exe.readUInt32LE(directories + 4 * 8 + 4) > 0;
}

export function releaseNotes({ version, commit, name, bytes, sha256, signed, changes }) {
  const unsigned = `**未签名。** 这一版没有代码签名证书，Windows 第一次运行时会提示「Windows 已保护你的电脑」。先核对下面的 SHA-256，对得上再点「更多信息」里的「仍要运行」。`;
  return `# PalDock ${version}\n\n${signed ? '安装包带数字签名。' : unsigned}\n\n| 文件 | 字节数 | SHA-256 |\n|---|---|---|\n| ${name} | ${bytes} | \`${sha256}\` |\n\n核对：在 PowerShell 里运行 \`Get-FileHash -Algorithm SHA256 .\\${name}\`。\n\n源码提交：${commit}\n\n## 变更\n\n${changes}\n`;
}

const root = resolve(fileURLToPath(import.meta.url), '../..');
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const lines = (text) => text.split('\n').filter(Boolean);
const versionNow = () => JSON.parse(readFileSync(join(root, 'apps/desktop/package.json'), 'utf8')).version;
const changelog = () => (existsSync(join(root, 'CHANGELOG.md')) ? readFileSync(join(root, 'CHANGELOG.md'), 'utf8') : '');

function readFacts(version) {
  const electron = join(root, 'apps/desktop/node_modules/electron/cli.js');
  const { ELECTRON_OVERRIDE_DIST_PATH: _, ...env } = process.env;
  return {
    version: versionNow(),
    tags: lines(git('tag')),
    changes: changesOf(changelog(), version),
    dirty: lines(git('status', '--porcelain')),
    commit: git('rev-parse', '--short=12', 'HEAD'),
    node: process.versions.node.split('.')[0],
    electronNode: execFileSync(process.execPath, [electron, '-p', 'process.versions.node'], { encoding: 'utf8', env: { ...env, ELECTRON_RUN_AS_NODE: '1' } }).trim().split('.')[0],
    runtime: process.platform === 'win32' ? existsSync(join(root, '.cache/memory-runtime/memory-runtime/runtime.json')) : undefined,
  };
}

function before(version) {
  if (!VERSION.test(version ?? '')) throw new Error('用法：node scripts/release.mjs before <版本号>');
  const checks = checkBefore(version, readFacts(version));
  for (const [ok, text] of checks) console.log(`${ok ? '过  ' : '没过'}  ${text}`);
  return checks.every(([ok]) => ok);
}

function after(path) {
  if (!path || !existsSync(path)) throw new Error('用法：node scripts/release.mjs after <安装包.exe>');
  const version = versionNow();
  const name = basename(path);
  if (name !== `PalDock-Setup-${version}.exe`) throw new Error(`安装包的名字和现在的版本 ${version} 对不上：${name}`);
  const changes = changesOf(changelog(), version);
  if (!changes) throw new Error(`CHANGELOG.md 里没有 ${version} 这一节`);
  const exe = readFileSync(path);
  const sha256 = createHash('sha256').update(exe).digest('hex');
  const signed = isSigned(exe);
  const notes = join(dirname(resolve(path)), `release-notes-${version}.md`);
  writeFileSync(`${path}.sha256`, `${sha256}  ${name}\n`);
  writeFileSync(notes, releaseNotes({ version, commit: git('rev-parse', 'HEAD'), name, bytes: exe.length, sha256, signed, changes }));
  console.log(`${name}\n字节数：${exe.length}\nSHA-256：${sha256}\n签名：${signed ? '有' : '未签名'}\n写好了：${path}.sha256\n写好了：${notes}`);
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [step, value] = process.argv.slice(2);
  try {
    const run = { before, after }[step];
    if (!run) throw new Error('用法：node scripts/release.mjs before <版本号> | after <安装包.exe>');
    process.exitCode = run(value) ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
