import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CodedError } from '@paldock/contracts';
import { isInside } from '@paldock/platform';

/** 检查命令的输出（宿主跑的，存在数据目录 artifacts 下，已脱敏）。路径不在 artifacts 里拒绝；文件被删时返回 null。 */
export function readCheckOutput(dataRoot: string, ref: string): string | null {
  const artifacts = join(dataRoot, 'artifacts');
  const path = resolve(artifacts, ref);
  if (!isInside(artifacts, path)) throw new CodedError('bad_request', '产物路径不合法');
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

/** 输出末尾：最后 lines 行，再按 maxBytes 截（从后往前留），退回说明里用。 */
export function outputTail(text: string, lines = 60, maxBytes = 8 * 1024): string {
  const tail = text.replace(/\s+$/, '').split('\n').slice(-lines).join('\n');
  if (Buffer.byteLength(tail) <= maxBytes) return tail;
  // 超了：留最后 maxBytes 字节，去掉开头被截断的那一行
  const cut = Buffer.from(tail).subarray(-maxBytes).toString('utf8');
  return cut.slice(cut.indexOf('\n') + 1);
}
