import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';

/** userData 下的 bootstrap.json：数据目录在哪；opened 是这个目录成功打开过，库不见了时据此停下，不新建空的。 */
const Bootstrap = z.object({ dataRoot: z.string().min(1), opened: z.boolean().optional().catch(undefined) });
export type Bootstrap = z.infer<typeof Bootstrap>;

/** 没有、读不出来都算还没选过。 */
export function readBootstrap(path: string): Bootstrap | undefined {
  try {
    return Bootstrap.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return undefined;
  }
}

/** 先写旁边、落了盘再改名：写到一半断电，也不会丢了「数据在哪」。 */
export function writeBootstrap(path: string, value: Bootstrap): void {
  mkdirSync(dirname(path), { recursive: true });
  const file = openSync(`${path}.tmp`, 'w');
  try {
    writeFileSync(file, JSON.stringify(value));
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(`${path}.tmp`, path);
}
