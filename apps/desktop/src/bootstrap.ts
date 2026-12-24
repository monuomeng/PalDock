import { readFileSync } from 'node:fs';
import { dataRootKey, writeDurable } from '@paldock/platform';
import { z } from 'zod';

/**
 * userData 下的 bootstrap.json：数据目录在哪；opened 是这个目录成功打开过，库不见了时据此停下，不新建空的；
 * oldCopy 是选它时他说「这是旧备份」，打开过以后就不留了。 */
const Bootstrap = z.object({ dataRoot: z.string().min(1), opened: z.boolean().optional().catch(undefined), oldCopy: z.boolean().optional().catch(undefined) });
export type Bootstrap = z.infer<typeof Bootstrap>;

/** 没有、读不出来都算还没选过。 */
export function readBootstrap(path: string): Bootstrap | undefined {
  try {
    return Bootstrap.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return undefined;
  }
}

/** 写到一半断电，也不会丢了「数据在哪」。 */
export const writeBootstrap = (path: string, value: Bootstrap): void => writeDurable(path, JSON.stringify(value));

/** 在这里打开过这个目录没有：看服务记的编号文件（restore-guard.json）里有没有这个目录。读不懂的算打开过，服务自己会按换过处理。 */
export function openedHere(guardFile: string, dataRoot: string): boolean {
  try {
    return dataRootKey(dataRoot) in (JSON.parse(readFileSync(guardFile, 'utf8')) as object);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}
