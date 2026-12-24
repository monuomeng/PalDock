import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { backupNameOf, beforeRestoreName, RESTORE_JOURNAL, RESTORE_UNOPENED, UnopenedRestore, type BackupKind, type RestoreLoss } from '@paldock/contracts';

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
  /** 清单里写着是在另一台电脑上做的，那台的名字。 */
  otherComputer?: string;
  /** 上次能正常打开的那份（恢复以后没打开的恢复页上才有）：放第一行，推荐选它。 */
  lastGood?: boolean;
}

export const localTime = (ms: number) => new Date(ms).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

/** backups 里能恢复的几份，新的在前。只看名字、清单和大小，不打开数据库；能不能用由服务恢复之前查。 */
export function listBackups(dataRoot: string, here = hostname()): BackupEntry[] {
  const dir = join(dataRoot, 'backups');
  return entries(dir)
    .flatMap((name) => {
      const known = backupNameOf(name);
      const path = join(dir, name);
      if (!known || (known.kind !== 'upgrade' && !existsSync(join(path, 'paldock.db')))) return [];
      const { database, failedMemory, computer } = manifestOf(path);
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
          ...(computer && computer !== here ? { otherComputer: computer } : {}),
        },
      ];
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** 恢复动没动数据。halfway：换到一半，下次启动会换回来；swapped：已经换成备份了，还没成功打开过。都没有就是没动过。 */
export interface RestoreState {
  halfway: boolean;
  swapped?: SwappedRestore | undefined;
}
export interface SwappedRestore {
  /** 换成的那份是什么时候的（ISO）。 */
  at: string;
  stamp: string;
  /** 他原来的数据（连着恢复几次的，最早换下来的那份）在 backups 里的哪个文件夹；那时候没有数据库的，没有。 */
  kept: string | undefined;
  /** 原来的数据在恢复之前就打不开。 */
  broken: boolean;
}

/** 看服务留在数据目录里的记录：服务被结束了、PalDock 关掉再开，也认得。 */
export function restoreState(dataRoot: string): RestoreState {
  const halfway = existsSync(join(dataRoot, RESTORE_JOURNAL));
  try {
    const { backup, stamp, broken = false, original: kept = beforeRestoreName(stamp) } = UnopenedRestore.parse(JSON.parse(readFileSync(join(dataRoot, RESTORE_UNOPENED), 'utf8')));
    return { halfway, swapped: { at: backupNameOf(backup)!.at, stamp, kept: existsSync(join(dataRoot, 'backups', kept, 'paldock.db')) ? kept : undefined, broken } };
  } catch {
    return { halfway };
  }
}

/** 恢复之前再问一次。按钮 0 是取消，也是默认和 Esc。loss 为空：现在的数据打不开，数不出来。 */
export function restoreDialog(entry: BackupEntry, stamp: string, loss: (RestoreLoss & { brokenLinks?: number }) | undefined): RestoreBox {
  const lost = loss && [loss.messages && `${loss.messages} 条对话`, loss.tasks && `${loss.tasks} 个任务`, loss.todos && `${loss.todos} 条待办`].filter(Boolean).join('、');
  return {
    type: 'warning',
    title: 'PalDock',
    message: `恢复到 ${localTime(Date.parse(entry.at))} 的数据？`,
    detail: [
      loss ? `那之后的内容会从 PalDock 里消失：${lost || '没有新添的对话、任务和待办，改过的会退回去'}。` : '那之后的内容会从 PalDock 里消失。现在的数据打不开，数不出会丢多少。',
      ...(loss?.running ? [`正在跑和排队的 ${loss.running} 个任务会停下。`] : []),
      `那之后${entry.memory ? '忘掉的记忆、' : ''}清除过的个人数据会回来。`,
      keptAsIs(entry, loss !== undefined),
      entry.memory && entry.memoryFailed ? `有 ${entry.memoryFailed} 个项目的记忆当时没备份成，恢复以后是空的。` : '',
      loss?.brokenLinks ? `这份里有 ${loss.brokenLinks} 处记录互相对不上（指着已经没有的记录），照样能恢复，个别地方可能显示不全。` : '',
      entry.otherComputer ? `这份是在另一台电脑（${entry.otherComputer}）上做的${entry.desktopSettings ? '，桌面设置默认不带过来' : ''}。那些项目文件夹要是不在这台电脑上，得重新添加项目；飞书、Telegram 和执行器的账号要在这台电脑上重新登录。` : '',
      '项目仓库和分支不动。没做完的活会停下来等你选，不会自动接着做。',
      `现在的数据不删，放进 backups 里的 ${beforeRestoreName(stamp)}，以后还能恢复回来。`,
    ]
      .filter(Boolean)
      .join('\n'),
    buttons: ['取消', '恢复'],
    defaultId: 0,
    cancelId: 0,
    ...(entry.desktopSettings ? { checkboxLabel: '桌面设置也恢复（开机启动、关窗口后怎么办、桌宠）', checkboxChecked: !entry.otherComputer } : {}),
  };
}

/** 备份里没有的那几样不换；记忆和恢复后的数据库对一遍。readable：现在的库读得出来。 */
function keptAsIs({ artifacts, memory }: BackupEntry, readable: boolean): string {
  const files = artifacts ? '' : memory ? '这份里没有任务的产出，产出保持现在的样子。' : '这份只有数据库，任务的产出保持现在的样子。';
  if (memory) return files;
  // 现在的库打不开，就不知道忘掉的有哪些还没清干净
  const forgotten = readable ? '忘掉的不会回来' : '忘掉了但还没清干净的可能会回来，恢复以后会告诉你';
  return `${files}${artifacts ? '这份里没有项目记忆，' : ''}项目记忆按现在的记忆文件来：那之后记的会补回来，但原来在哪说的不知道了；${forgotten}。`;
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

function manifestOf(path: string): { database: number | null; failedMemory: number; computer?: string } {
  try {
    const { database, failedMemory, computer } = JSON.parse(readFileSync(join(path, 'backup.json'), 'utf8')) as { database?: unknown; failedMemory?: unknown; computer?: unknown };
    return { database: typeof database === 'number' ? database : null, failedMemory: Array.isArray(failedMemory) ? failedMemory.length : 0, ...(typeof computer === 'string' ? { computer: computer.slice(0, 100) } : {}) };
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
