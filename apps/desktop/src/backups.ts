import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { backupNameOf, beforeRestoreName, type BackupKind, type RestoreLoss } from '@paldock/contracts';

/** 一份能选来恢复的备份（设置页和恢复页上的列表，P6-02）。和渲染进程 api.ts 的同名类型同形。 */
export interface BackupEntry {
  name: string;
  kind: BackupKind;
  /** 什么时候的（ISO）。 */
  at: string;
  /** 数据库第几版；旧的手动备份没有写，恢复时再看。 */
  database: number | null;
  bytes: number;
  artifacts: boolean;
  /** 几个项目的记忆。 */
  memory: number;
  /** 当时没备份成的记忆：恢复以后这几个项目的记忆是空的。 */
  memoryFailed: number;
  desktopSettings: boolean;
}

export const localTime = (ms: number) => new Date(ms).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

/** backups 里能恢复的几份，新的在前。只看名字、清单和大小，不打开数据库；能不能用由服务恢复之前查。 */
export function listBackups(dataRoot: string): BackupEntry[] {
  const dir = join(dataRoot, 'backups');
  return entries(dir)
    .flatMap((name) => {
      const known = backupNameOf(name);
      const path = join(dir, name);
      if (!known || (known.kind !== 'upgrade' && !existsSync(join(path, 'paldock.db')))) return [];
      const { database, failedMemory } = manifestOf(path);
      return [
        {
          name,
          kind: known.kind,
          at: known.at,
          database: known.database ?? database,
          bytes: sizeOf(path),
          artifacts: existsSync(join(path, 'artifacts')),
          memory: entries(join(path, 'memory')).filter((f) => /^proj-.+\.db$/.test(f)).length,
          memoryFailed: failedMemory,
          desktopSettings: existsSync(join(path, 'desktop-settings.json')),
        },
      ];
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** 恢复之前再问一次。按钮 0 是取消，也是默认和 Esc。loss 为空：现在的数据打不开，数不出来。 */
export function restoreDialog(entry: BackupEntry, stamp: string, loss: RestoreLoss | undefined): RestoreBox {
  const lost = loss && [loss.messages && `${loss.messages} 条对话`, loss.tasks && `${loss.tasks} 个任务`, loss.todos && `${loss.todos} 条待办`].filter(Boolean).join('、');
  return {
    type: 'warning',
    title: 'PalDock',
    message: `恢复到 ${localTime(Date.parse(entry.at))} 的数据？`,
    detail: [
      loss ? `那之后的内容会从 PalDock 里消失：${lost || '没有新添的对话、任务和待办，改过的会退回去'}。` : '那之后的内容会从 PalDock 里消失。现在的数据打不开，数不出会丢多少。',
      ...(loss?.running ? [`正在跑和排队的 ${loss.running} 个任务会停下。`] : []),
      '那之后忘掉的记忆、清除过的个人数据会回来。',
      entry.artifacts || entry.memory ? '' : '这份只有数据库，任务的产出和项目记忆保持现在的样子。',
      entry.memoryFailed ? `有 ${entry.memoryFailed} 个项目的记忆当时没备份成，恢复以后是空的。` : '',
      '项目仓库和分支不动。没做完的活会停下来等你选，不会自动接着做。',
      `现在的数据不删，放进 backups 里的 ${beforeRestoreName(stamp)}，以后还能恢复回来。`,
    ]
      .filter(Boolean)
      .join('\n'),
    buttons: ['取消', '恢复'],
    defaultId: 0,
    cancelId: 0,
    ...(entry.desktopSettings ? { checkboxLabel: '桌面设置也恢复（开机启动、关窗口后怎么办、桌宠）', checkboxChecked: true } : {}),
  };
}
export interface RestoreBox {
  type: 'warning';
  title: string;
  message: string;
  detail: string;
  buttons: [string, string];
  defaultId: 0;
  cancelId: 0;
  checkboxLabel?: string;
  checkboxChecked?: boolean;
}

function manifestOf(path: string): { database: number | null; failedMemory: number } {
  try {
    const { database, failedMemory } = JSON.parse(readFileSync(join(path, 'backup.json'), 'utf8')) as { database?: unknown; failedMemory?: unknown };
    return { database: typeof database === 'number' ? database : null, failedMemory: Array.isArray(failedMemory) ? failedMemory.length : 0 };
  } catch {
    return { database: null, failedMemory: 0 };
  }
}

/** 不跟着链接走。 */
function sizeOf(path: string): number {
  const stat = lstatSync(path);
  return stat.isDirectory() ? readdirSync(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0) : stat.size;
}

function entries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
