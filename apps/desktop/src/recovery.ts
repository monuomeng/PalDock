import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { listBackups, localTime, restoreState, type BackupEntry, type RestoreState, type SwappedRestore } from './backups.js';
import { asideDirName, DB_FILES, PERSONAL_DATA_DIR, USED_DATA_DIRS } from '@paldock/contracts';
import type { RestartDecision } from './restart-policy.js';

/** 为什么停下：服务的几种，加上桌面自己发现数据文件夹不在、换成备份以后没说原因就退了。 */
export type StopReason = Extract<RestartDecision, { action: 'stop' }>['reason'] | 'folder_missing' | 'restored_unopened';
/** 停在哪种情况，和服务写的原因。 */
export interface Stop {
  reason: Exclude<StopReason, 'action_failed'>;
  message?: string | undefined;
}
export type RecoveryAction = 'retry' | 'rebuild_index' | 'open_folder' | 'choose' | 'start_over' | 'quit';

/** 恢复页：占满主窗口，服务没起来也能用，所以内容由主进程给。第一个按钮是推荐的。 */
export interface RecoveryView {
  title: string;
  /** 写在最上面：刚才点的那一步没做成；数据已经换成备份、还没打开过。 */
  notice?: string | undefined;
  lines: string[];
  /** 手工从备份恢复的步骤；恢复不对症时没有。 */
  steps: string[];
  /** 能选来恢复的备份；恢复不对症时没有。 */
  backups: BackupEntry[];
  actions: { id: RecoveryAction; label: string }[];
}

export interface RecoveryContext {
  dataRoot: string;
  /** 服务写的原因。 */
  message?: string | undefined;
  /** 数据目录由环境变量指定（开发、测试）：换不了文件夹。 */
  fixedRoot: boolean;
  notice?: string | undefined;
}

/** 恢复页上他点了一步，正在做；from 是点的时候停在哪。 */
export interface Attempt {
  action: RecoveryAction | 'restore';
  /** 数据好好的、在设置页上点的恢复，没有。 */
  from?: Stop | undefined;
  /** 换过去试的文件夹。 */
  chosen?: string | undefined;
  /** 恢复：这一次换下来的文件夹名里的时间。 */
  stamp?: string | undefined;
}

/**
 * 点了一步以后又停下：页面该显示什么。那一步没做成的回到原来那种情况，写明原因；做完了、再查是另一种情况的，照新的显示。
 * back：换过去的文件夹打不开，用回原来的位置。resume：数据还是原来的、点之前好好的，不进恢复页，说这一句，照常再起服务。
 * data：恢复动没动数据。
 */
export function afterAttempt(now: { reason: StopReason; message?: string | undefined }, tried: Attempt | undefined, data: RestoreState = { halfway: false }): { stop: Stop; notice?: string; back: boolean; resume?: string } {
  const why = (now.message ?? (now.reason === 'action_failed' || now.reason === 'normal_exit' ? '本地服务退出了，没有说原因' : TITLES[now.reason])).replace(/。$/, '');
  if (tried?.chosen && tried.from && now.reason !== 'normal_exit') {
    return { stop: tried.from, notice: `刚选的 ${tried.chosen} 打不开。原因：${why}。没有换过去，用的还是原来的位置。`, back: true };
  }
  if (now.reason === 'action_failed' && tried?.action === 'restore') {
    // 换完以后才退的：不是「没做成」，数据已经是备份那份了
    if (data.swapped && data.swapped.stamp === tried.stamp) return { stop: { reason: 'restored_unopened', message: `${why}。` }, back: false };
    // 服务来得及说的，原因里已经有这句
    const said = data.halfway && !now.message ? `${why}。${HALFWAY}` : `${why}。`;
    if (!tried.from) return { stop: { reason: 'too_many_crashes', message: now.message }, back: false, resume: `没有恢复成。${said}${data.halfway ? '' : '还在用恢复之前的数据。'}` };
    return { stop: tried.from, notice: `刚才那一步没做成：${said}`, back: false };
  }
  if (now.reason === 'action_failed') return { stop: tried?.from ?? { reason: 'too_many_crashes' }, notice: `刚才那一步没做成：${why}。`, back: false };
  // 停在别的原因、文件还没换：比如锁被占着。不说的话，再试以后用着原来的数据，他会以为恢复成了
  if (tried?.action === 'restore' && now.reason !== 'normal_exit' && data.swapped?.stamp !== tried.stamp) {
    const same = data.halfway || now.reason === 'folder_missing' ? '' : '，数据没有改动';
    return { stop: { reason: now.reason, message: now.message }, notice: `刚才选的备份没有恢复${same}。`, back: false };
  }
  return { stop: { reason: now.reason, message: now.message }, back: false };
}

const HALFWAY = '文件换到一半，下次启动会先换回原来的。';

type PageReason = Exclude<Stop['reason'], 'normal_exit'>;
const TITLES: Record<PageReason, string> = {
  damaged: '数据库文件坏了',
  index_damaged: '搜索索引坏了',
  damage_suspected: '读数据时出错了',
  data_missing: '数据库不见了',
  folder_missing: '找不到数据文件夹',
  data_root_locked: 'PalDock 好像已经在运行',
  newer_data: '数据被更新的版本用过',
  upgrade_failed: '升级数据没成功',
  too_many_crashes: '本地服务反复退出',
  restore_unreadable: '上次的恢复没有做完',
  restored_unopened: '换成备份以后没能打开',
};

const LABELS: Record<RecoveryAction, string> = {
  retry: '再试一次',
  rebuild_index: '重建搜索索引',
  open_folder: '打开数据文件夹',
  choose: '选择数据文件夹',
  start_over: '在这里从头开始',
  quit: '退出',
};

const ACTIONS: Record<PageReason, RecoveryAction[]> = {
  damaged: ['retry', 'open_folder', 'start_over', 'quit'],
  index_damaged: ['rebuild_index', 'open_folder', 'quit'],
  damage_suspected: ['retry', 'open_folder', 'quit'],
  data_missing: ['retry', 'open_folder', 'choose', 'start_over', 'quit'],
  folder_missing: ['retry', 'choose', 'start_over', 'quit'],
  data_root_locked: ['retry', 'quit'],
  newer_data: ['retry', 'open_folder', 'quit'],
  upgrade_failed: ['retry', 'open_folder', 'quit'],
  too_many_crashes: ['retry', 'open_folder', 'quit'],
  restore_unreadable: ['retry', 'open_folder', 'quit'],
  restored_unopened: ['retry', 'open_folder', 'quit'],
};

/** 停下时恢复页写什么、给哪些按钮；正常退出没有恢复页。 */
export function recoveryView(reason: Stop['reason'], { dataRoot, message, fixedRoot, notice }: RecoveryContext): RecoveryView | undefined {
  if (reason === 'normal_exit') return undefined;
  const restorable = reason === 'damaged' || reason === 'data_missing';
  // 换成备份以后没打开过的，停在哪种情况都写明、都能换回去。被别的进程占着时除外：可能正是它在打开
  const swapped = reason === 'data_root_locked' ? undefined : restoreState(dataRoot).swapped;
  const top = [notice, swapped && swappedText(swapped)].filter(Boolean).join('');
  const backup = restorable ? latestBackup(dataRoot) : undefined;
  const actions = ACTIONS[reason].filter((id) => {
    if (id === 'choose') return !fixedRoot;
    // 盘不在时建不了；上一层在，多半是文件夹被删了或挪走了
    if (id === 'start_over' && reason === 'folder_missing') return !fixedRoot && existsSync(dirname(dataRoot));
    return true;
  });
  const label = (id: RecoveryAction) => (reason === 'damage_suspected' && id === 'retry' ? '从头检查一遍' : LABELS[id]);
  return {
    title: TITLES[reason],
    ...(top ? { notice: top } : {}),
    lines: [...(reason === 'folder_missing' ? [`数据文件夹应该在 ${dataRoot}，现在打不开它。没有新建空的。`] : message ? [message] : []), ...nextLines(reason, backup, restorable && hasOldWal(dataRoot)), '停着的时候，飞书和 Telegram 的消息收不到，也发不出去。'],
    steps: backup ? restoreSteps(dataRoot, backup) : [],
    backups: swapped ? lastGoodFirst(listBackups(dataRoot), swapped) : restorable ? listBackups(dataRoot) : [],
    actions: actions.map((id) => ({ id, label: label(id) })),
  };
}

function swappedText({ at, kept, broken }: SwappedRestore): string {
  const before = !kept
    ? '恢复之前这里没有数据库。'
    : broken
      ? `恢复之前的数据在 backups 里的 ${kept}，没有动，不过那时候就打不开；在下面换一份试试。`
      : `上次能正常打开的数据在 backups 里的 ${kept}，没有动；在下面选第一行就能换回去。`;
  return `数据已经换成 ${localTime(Date.parse(at))} 的备份，但没能打开。${before}`;
}

/** 上次能正常打开的那份放第一行，别的照旧。 */
function lastGoodFirst(backups: BackupEntry[], { kept, broken }: SwappedRestore): BackupEntry[] {
  const good = broken ? undefined : backups.find((b) => b.name === kept);
  return good ? [{ ...good, lastGood: true }, ...backups.filter((b) => b !== good)] : backups;
}

/** 有内容的 -wal：上次没正常退出时还没并进主库的改动。 */
const hasOldWal = (dataRoot: string) => !!statSync(join(dataRoot, 'paldock.db-wal'), { throwIfNoEntry: false })?.size;

/** 从别处拿来的备份也一样，所以没找到备份时也写。 */
const MOVE_WAL = '从别处拿备份放回来之前，先把这里的 paldock.db-wal、paldock.db-shm 移走，不要删。';

function nextLines(reason: Stop['reason'], backup: Backup | undefined, oldWal: boolean): string[] {
  const latest = backup ? `最近的备份是 ${backup.at} 的，恢复以后，那之后的内容就没有了。在下面选一份恢复；想自己动手，步骤也在下面。` : '这个文件夹里没有找到备份。';
  switch (reason) {
    case 'damaged':
      return [
        ...(oldWal ? ['旁边还有 paldock.db-wal。如果你刚把一份备份放进来，多半是它和备份对不上，备份本身不一定坏：把 paldock.db-wal 和 paldock.db-shm 移到别处，再点「再试一次」。'] : []),
        latest,
        MOVE_WAL,
      ];
    case 'data_missing':
      return [
        '先找找 paldock.db 是不是被挪走了，或者被同步盘、杀毒软件隔离了。放回原处再点「再试一次」，什么都不会丢。',
        ...(oldWal ? ['旁边还有 paldock.db-wal，里面可能有最后几条内容。放回的是原来那个 paldock.db，就别动它。'] : []),
        latest,
        MOVE_WAL,
      ];
    case 'index_damaged':
      return ['索引可以从消息重新建一份，不丢数据，不用恢复备份。重建之前会先把数据库原样抄一份放进 backups 文件夹，要占和数据库一样大的地方。'];
    case 'damage_suspected':
      return ['点「从头检查一遍」：查出确实坏了会再告诉你怎么办，没查出就能照常用。总是停在同一个地方，再考虑恢复备份。'];
    case 'folder_missing':
      return ['如果它在移动硬盘或别的盘上，接好再点「再试一次」。如果你把它挪到了别处，点「选择数据文件夹」指给 PalDock。'];
    case 'restore_unreadable':
      return ['打开数据文件夹，把 restore-journal.json 移到别处，不要删，再点「再试一次」。恢复之前的数据可能在 backups 里最新的 before-restore 文件夹，那里的东西别动。'];
    case 'data_root_locked':
      return ['任务管理器里确实没有 PalDock 的话，重启电脑再打开。'];
    default:
      return [];
  }
}

interface Backup {
  name: string;
  at: string;
  manual: boolean;
}

/** backups 里最近的一份：手动做的，或升级前自动做的；恢复时换下来的那份多半就是坏的，不推荐。 */
export function latestBackup(dataRoot: string): Backup | undefined {
  const latest = listBackups(dataRoot).find((b) => b.kind !== 'replaced');
  return latest && { name: latest.name, manual: latest.kind === 'manual', at: localTime(Date.parse(latest.at)) };
}

function restoreSteps(dataRoot: string, backup: Backup): string[] {
  const from = join(dataRoot, 'backups', backup.name);
  return [
    `打开数据文件夹 ${dataRoot}，在里面新建一个文件夹，例如「恢复前」。`,
    `把现在的 paldock.db、paldock.db-wal、paldock.db-shm 剪切进「恢复前」，没有的跳过。${backup.manual ? 'artifacts 和备份里也有的 memory 也一起移。' : ''}`,
    backup.manual ? `打开 ${from}，把里面的 paldock.db、artifacts、memory（有的话）复制回数据文件夹。` : `把 ${from} 复制到数据文件夹，改名为 paldock.db。`,
    '回到这里点「再试一次」。确认没问题以前，不要删「恢复前」。',
    '查出这份备份也是坏的，换更早的一份。',
  ];
}

/** 文件名里的时间，和备份同一个写法。 */
export const repairStamp = (now = new Date()) => now.toISOString().replace(/[:.]/g, '-');

/** 从头开始用的时间：上次移到一半被结束的，接着用那个；已经移过去的又在外面出现（他放了别的库进来），另起一个。 */
export function startOverStamp(dataRoot: string, now = new Date()): string {
  const half = entries(dataRoot).flatMap((name) => /^paldock-old-([\dTZ-]{10,40})\.partial$/.exec(name)?.[1] ?? []);
  return half.find((stamp) => !DB_FILES.some((f) => existsSync(join(dataRoot, f)) && existsSync(join(dataRoot, `${asideDirName(stamp)}.partial`, f)))) ?? repairStamp(now);
}

/** 从头开始之前再问一次：原来的东西去了哪要写清楚。按钮 0 是取消，也是默认和 Esc。 */
export function startOverDialog(dataRoot: string, stamp: string): { type: 'warning'; title: string; message: string; detail: string; buttons: [string, string]; defaultId: 0; cancelId: 0 } {
  const old = existsSync(join(dataRoot, 'paldock.db'));
  const half = existsSync(join(dataRoot, `${asideDirName(stamp)}.partial`));
  return {
    type: 'warning',
    title: 'PalDock',
    message: '新建一份空的数据？',
    detail: [
      `会在 ${dataRoot} 里新建，以前的对话、任务、待办都不会出现。`,
      half
        ? `原来的数据库文件上次只移了一部分，这次接着移，都放在里面的 ${asideDirName(stamp)} 文件夹，不删。`
        : old
          ? `原来的数据库文件不删，移进 ${asideDirName(stamp)} 文件夹，还在数据文件夹里。`
          : '没有找到原来的数据库文件。',
      ...(existsSync(dataRoot) ? ['备份、证据文件、工作目录和项目记忆都留在原处，不动。'] : []),
    ].join('\n'),
    buttons: ['取消', '新建空的数据'],
    defaultId: 0,
    cancelId: 0,
  };
}

/**
 * 第一次选数据文件夹：里面没有数据库，却有和 PalDock 同名的文件夹，先问一句（和服务启动时认「以前用过」的一样）。
 * 不用问时返回 undefined。按钮 0 是换一个，也是默认和 Esc。
 */
export function usedFolderDialog(chosen: string): { type: 'question'; title: string; message: string; detail: string; buttons: [string, string]; defaultId: 0; cancelId: 0 } | undefined {
  if (hasDatabase(chosen)) return undefined;
  const names = [...USED_DATA_DIRS.filter((name) => entries(join(chosen, name)).length > 0), ...(existsSync(join(chosen, PERSONAL_DATA_DIR)) ? [PERSONAL_DATA_DIR] : [])];
  if (!names.length) return undefined;
  return {
    type: 'question',
    title: 'PalDock',
    message: `这个文件夹里已经有 ${names.join('、')}，但没有 PalDock 的数据库。`,
    detail: `PalDock 也要用这几个名字的文件夹，放在一起会混。建议换一个空的文件夹。\n如果这是以前的 PalDock 数据，先把 paldock.db 找回来放进去，再选它。\n选「就用这个」会在 ${chosen} 里新建一份空的数据，原来的文件不删。`,
    buttons: ['换一个文件夹', '就用这个'],
    defaultId: 0,
    cancelId: 0,
  };
}

function entries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** 里面的数据库最后是什么时候改的。 */
const lastChange = (dataRoot: string) => localTime(Math.max(...['paldock.db', 'paldock.db-wal'].map((name) => statSync(join(dataRoot, name), { throwIfNoEntry: false })?.mtimeMs ?? 0)));

/** 换过去之前先给他看一眼是不是这个。按钮 0 是取消，也是默认和 Esc。 */
export function chooseDialog(chosen: string): { type: 'question'; title: string; message: string; detail: string; buttons: [string, string]; defaultId: 0; cancelId: 0 } {
  return {
    type: 'question',
    title: 'PalDock',
    message: '用这个文件夹里的数据？',
    detail: `${chosen}\n里面的数据库最后修改是 ${lastChange(chosen)}。\n会先从头检查一遍，打得开才换过去。`,
    buttons: ['取消', '用这个文件夹'],
    defaultId: 0,
    cancelId: 0,
  };
}

/**
 * 里面有数据、这个位置又没打开过（换电脑、重装系统、挪了文件夹、从别处拷来的）：问一句是一直在用的那份，还是旧备份（P6-02；换电脑的数据保护是 2026-12-24 Willem 定要保留的，问法和三个按钮是我们设计的）。
 * 旧备份按恢复处理：欠着的事不自己跑。按钮 0 是不用它，也是默认和 Esc。
 */
export function unseenDataDialog(chosen: string, cancel: string): { type: 'question'; title: string; message: string; detail: string; buttons: [string, string, string]; defaultId: 0; cancelId: 0 } {
  return {
    type: 'question',
    title: 'PalDock',
    message: '这个文件夹里已经有 PalDock 的数据，这里还没有打开过它。是搬过来接着用，还是一份旧备份？',
    detail: [
      `${chosen}\n里面的数据库最后修改是 ${lastChange(chosen)}。`,
      '「搬过来接着用」：一直在用的就是这份，换了电脑、重装了系统或者挪了位置。错过的提醒会补上，没做完的任务会接着做。从别的电脑搬来的，那台上别再开着用，不然两边会各做各的。',
      '「这是旧备份」：内容都在，但没做完的任务、没发出去的消息、过了点的提醒都不会自己动，打开后给你一张清单，由你决定。',
      '拿不准就选「这是旧备份」。',
    ].join('\n\n'),
    buttons: [cancel, '搬过来接着用', '这是旧备份'],
    defaultId: 0,
    cancelId: 0,
  };
}

/** 第一次选数据文件夹时选中了一份备份：该怎么把它用起来。 */
export const BACKUP_PICKED =
  '这是一份备份，不能直接当数据文件夹用，不然以后会写进备份里。请另选一个空文件夹，打开以后把这份备份放进它里面的 backups 文件夹（名字别改），再到「设置 → 高级 → 从备份恢复」里选它。';

/** 里面有数据库，不是空的。 */
export const hasDatabase = (dataRoot: string): boolean => !!statSync(join(dataRoot, 'paldock.db'), { throwIfNoEntry: false })?.size;

/** 选中的是一份备份，不是数据文件夹。 */
export const isBackupFolder = (chosen: string): boolean => basename(dirname(chosen)) === 'backups' || existsSync(join(chosen, 'backup.json'));

/** 「选择数据文件夹」只收真的数据文件夹；返回不能用的原因。 */
export function rejectExistingRoot(chosen: string): string | undefined {
  if (isBackupFolder(chosen)) {
    return '这是一份备份，不能直接当数据文件夹用，不然以后会写进备份里。请选原来的数据文件夹。';
  }
  if (!hasDatabase(chosen)) return '这个文件夹里没有 PalDock 的数据库（paldock.db）。请选原来的数据文件夹。';
  return undefined;
}
