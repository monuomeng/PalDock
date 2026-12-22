// electron-builder 的 afterPack（P5-12）：Windows 包里的 resources/memory-runtime 照 runtime.json 和 pins.json 再核一遍，
// 对不上（没拼、拼的是旧垫片、拷的时候多了少了文件）整个打包失败。macOS 包不带运行时，不核。
// 核对的规矩在 scripts/memory/runtime-tree.mjs（有单测）；这里只接线。
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const repo = join(__dirname, '..', '..', '..');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;
  const { runtimeProblems } = await import(pathToFileURL(join(repo, 'scripts', 'memory', 'runtime-tree.mjs')).href);
  const pins = JSON.parse(readFileSync(join(repo, 'scripts', 'memory', 'pins.json'), 'utf8'));
  const shim = readFileSync(join(repo, 'apps', 'desktop', 'memory', 'memshim.py'));
  const dir = join(context.appOutDir, 'resources', 'memory-runtime');
  const problems = runtimeProblems(dir, pins, shim);
  if (problems.length) throw new Error(`安装包里的项目记忆运行时不对：${problems.join('；')}`);
  console.log(`  • 项目记忆运行时核对通过：${dir}`);
};
