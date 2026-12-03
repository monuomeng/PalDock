/**
 * 版本号只写在一处：apps/desktop/package.json 的 version（安装包文件名、app.asar 里的版本都取它）。
 * 本地服务的 SERVICE_VERSION（设置页「关于」、诊断、握手里的版本）在构建、类型检查、跑用例前由这里生成，
 * 运行时不去读 package.json（装好以后路径和开发时不同）。生成的文件不进仓库。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(import.meta.url), '../..');
export const VERSION_SOURCE = resolve(root, 'apps/desktop/package.json');
export const VERSION_FILE = resolve(root, 'apps/local-service/src/version.ts');

export function writeVersion() {
  const { version } = JSON.parse(readFileSync(VERSION_SOURCE, 'utf8'));
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`apps/desktop/package.json 的 version 不对：${version}`);
  const text = `// 由 scripts/gen-version.mjs 按 apps/desktop/package.json 生成，不要手改，也不进仓库。\nexport const SERVICE_VERSION = '${version}';\n`;
  // 内容没变不重写：免得 tsc -b 以为改过而重编
  let old = '';
  try {
    old = readFileSync(VERSION_FILE, 'utf8');
  } catch {}
  if (old !== text) writeFileSync(VERSION_FILE, text);
  return version;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) writeVersion();
