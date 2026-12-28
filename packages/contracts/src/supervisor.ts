import { z } from 'zod';
import { EVAL_GROUPS } from './mcp.js';

/** stamp：挪开、抄下来的文件名里的时间，由桌面定，确认框里才写得出准确的名字。 */
export const DataRepair = z.object({
  kind: z.enum(['rebuild_index', 'start_over']),
  stamp: z.string().regex(/^[\dTZ-]{10,40}$/),
  /** 他点的时候页面说的是哪一种。服务再查一次，不是同一种就不动手，换成新情况的页面。 */
  seen: z.enum(['damaged', 'index_damaged', 'data_missing']),
});
export type DataRepair = z.infer<typeof DataRepair>;
/** 从界面恢复（P6-02）：backup 是 backups 里的名字，stamp 是「恢复前」那个文件夹名里的时间。 */
export const DataRestore = z.object({
  backup: z.string().refine((name) => backupNameOf(name) !== undefined, '不是 PalDock 的备份'),
  stamp: z.string().regex(/^[\dTZ-]{10,40}$/),
  /** 他点的时候，现在的数据就打不开（在恢复页上点的）：换下来的那份不能说成能打开的。 */
  broken: z.boolean().optional(),
});
export type DataRestore = z.infer<typeof DataRestore>;
/** 从头开始时，原来的数据库文件（名字不变）移进数据目录里的这个文件夹；移完之前带 .partial。 */
export const asideDirName = (stamp: string) => `paldock-old-${stamp}`;
/** 数据库的三个文件，要一起移：留下的 -wal 会被当成新库的。 */
export const DB_FILES = ['paldock.db', 'paldock.db-wal', 'paldock.db-shm'];
/** 重建搜索索引之前，数据库原样抄进 backups 里的这个文件夹。 */
export const beforeRebuildName = (stamp: string) => `before-rebuild-${stamp}`;

/** RESTORE_UNOPENED 里写的。 */
export const UnopenedRestore = DataRestore.extend({
  /** 这一次恢复的编号：作废过旧的没有，按它记在库里。以前的版本写的没有。 */
  op: z.string().optional(),
  /** 最早换下来的、恢复之前一直在用的那份，在 backups 里的哪个文件夹。连着几次都没打开时不变；broken 说的也是它。 */
  original: z.string().refine((name) => backupNameOf(name)?.kind === 'replaced').optional(),
  /** 换进来的这份和它自己的清单对不上。 */
  altered: z.boolean().optional(),
  /** 换进来的这份里，表和表之间有几处对不上；没有就不写。 */
  brokenLinks: z.number().int().positive().optional(),
});
export type UnopenedRestore = z.infer<typeof UnopenedRestore>;

/** 恢复备份之前，被换下来的那些放进 backups 里的这个文件夹。 */
export const beforeRestoreName = (stamp: string) => `before-restore-${stamp}`;

/** 数据目录里：换到哪一步了，改名之前写，换完改名成下面那个。在就是换到一半，下次启动先换回原来的。 */
export const RESTORE_JOURNAL = 'restore-journal.json';
/** 数据目录里：已经换成备份了，还没成功打开过；打开了就删。桌面靠它知道停下时数据已经不是原来那份，关掉再开也知道。 */
export const RESTORE_UNOPENED = 'restore-unopened.json';

/** manual：手动备份（文件夹）；upgrade：升级前自动备份（只有数据库，一个文件）；replaced：恢复备份时换下来的（文件夹）。 */
export type BackupKind = 'manual' | 'upgrade' | 'replaced';
export interface BackupName {
  kind: BackupKind;
  /** 什么时候的（ISO）。 */
  at: string;
  /** 升级前自动备份的：数据库第几版。 */
  database: number | null;
}

/** backups 里能恢复的几种名字。做到一半的（.partial）、重建索引前抄的（那份就是坏的）不算。 */
export function backupNameOf(name: string): BackupName | undefined {
  const m = /^(?:(manual|before-restore)-|paldock-v(\d+)-)(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z(\.db)?$/.exec(name);
  if (!m || !!m[1] === !!m[8]) return undefined;
  return { kind: m[1] === 'manual' ? 'manual' : m[1] ? 'replaced' : 'upgrade', at: `${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`, database: m[2] ? Number(m[2]) : null };
}

/** 数据目录里，这几个文件夹有东西就说明用过。logs 不算：桌面在服务启动之前就建它，第一次安装也有。 */
export const USED_DATA_DIRS = ['backups', 'artifacts', 'worktrees', 'memory'];
/** 个人空间的目录：打开库以后服务才建，在就说明打开过，空的也算。 */
export const PERSONAL_DATA_DIR = 'personal';

/**
 * Electron 主进程与本地服务子进程之间的控制消息（经 utilityProcess 的 parentPort 传递）。
 * 令牌只走这条通道，不写盘、不进环境变量或命令行参数。
 */
export const ParentToService = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('init'),
    dataRoot: z.string().min(1),
    ipcPath: z.string().min(1),
    token: z.string().min(32),
    /** 评估中的协调助手改动（research-task-analysis.md 2.5）：只有没打包的开发构建、设了 PALDOCK_COORDINATOR_EVAL=1 时为 true。 */
    coordinatorEval: z.boolean().optional(),
    /** 项目记忆运行时目录（P5-12）：只有 Windows 安装版是 <resources>/memory-runtime；别的情况不给或 null，服务回「用不了」。 */
    memoryRuntimeDir: z.string().min(1).nullable().optional(),
    /** 桌面设置文件在哪（userData）：手动备份时抄一份，服务不读内容。 */
    desktopSettingsPath: z.string().min(1).optional(),
    /** 认库用的编号文件（userData，不在数据目录里）；不给就不认（测试、长跑脚本）。 */
    restoreGuardPath: z.string().min(1).optional(),
    /** 桌面记着这个数据目录成功打开过：库不见了就停下来说，不新建空的。 */
    openedBefore: z.boolean().optional(),
    /** 桌面没见过的一份旧数据，他说「这是旧备份」：按恢复处理，欠着的事不自己跑。处理过一次以后再带也不会重来。 */
    oldCopy: z.boolean().optional(),
    /** 恢复页上他点的那一步：只重建搜索索引，或者在这里从头开始。先照常检查，确实是那种情况才动手。只在他点的那次启动带，自动重启不带。 */
    repair: DataRepair.optional(),
    /** 他选了一份备份要恢复：打开数据库之前先换文件。只在那次启动带，自动重启不带。 */
    restore: DataRestore.optional(),
    /** 恢复页上点了「再试一次」、换了文件夹：里面的库可能是他刚放回来的，不管上次怎么退出的都从头查。只在那次启动带。 */
    check: z.boolean().optional(),
    /** 按组开的评估开关（只认没打包的开发构建里的 PALDOCK_EVAL_GROUPS，逗号分隔）；coordinatorEval 为 true 时全开（不含原型组），再加上这里列的。 */
    evalGroups: z.array(z.enum(EVAL_GROUPS)).optional(),
  }),
  z.object({ type: z.literal('shutdown') }),
  /** 系统在关机、注销（Windows）：只有几秒，马上把库关好退出，不走完整收尾。 */
  z.object({ type: z.literal('session_end') }),
  /** 桌面状态（powerMonitor）：只在变化时发送；审批升级据此判断用户是否在电脑前。 */
  /** busy：前台有全屏程序（只有 Windows 的桌宠全屏观察报；P5 第四片）。 */
  z.object({ type: z.literal('presence'), locked: z.boolean(), idle: z.boolean(), busy: z.boolean().optional() }),
  /** 普通消息真的弹到你眼前了（桌宠气泡或系统通知，没锁屏）：服务这时才算进每日上限（P5 第四片）。 */
  z.object({ type: z.literal('shown'), matterKey: z.string().min(1).max(200) }),
]);
export type ParentToService = z.infer<typeof ParentToService>;

export const ServiceToParent = z.discriminatedUnion('type', [
  /** restoreUndone：上次的恢复没做完，已经换回原来的数据；只带一次，桌面告诉他。 */
  z.object({ type: z.literal('ready'), interruptedRuns: z.number().int().nonnegative(), restoreUndone: z.boolean().optional() }),
  z.object({ type: z.literal('fatal'), reason: z.enum(['locked', 'newer_data', 'upgrade_failed', 'damaged', 'index_damaged', 'damage_suspected', 'data_missing', 'restore_unreadable', 'error']), message: z.string() }),
  /** 正在从头检查数据库（上次没正常退出、或者要升级）：大库要几秒，窗口上写出来，不像卡死。 */
  z.object({ type: z.literal('checking') }),
  /** 在跑的长任务数（AU-14）：变化时发送；主进程据此在退出前问你、长任务运行时不让电脑睡眠。 */
  z.object({ type: z.literal('jobs'), running: z.number().int().nonnegative() }),
]);
export type ServiceToParent = z.infer<typeof ServiceToParent>;

/** 服务退出码：看护程序据此判断是否重启。数据根被锁、库比程序新、升级数据没成功、库坏了、库不见了，重启也没用。 */
export const ServiceExitCode = {
  ok: 0,
  error: 1,
  locked: 75,
  newerData: 76,
  upgradeFailed: 77,
  damaged: 78,
  dataMissing: 79,
  /** 从头查过，只有搜索索引坏了：重建就行，不用恢复备份。 */
  indexDamaged: 80,
  /** 读写时撞上坏的地方，还没从头查过。 */
  damageSuspected: 81,
  /** 上次恢复换到一半，记录又读不懂：什么都没动，等他看。 */
  restoreUnreadable: 82,
} as const;
