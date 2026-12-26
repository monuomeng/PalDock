import { z } from 'zod';

/**
 * 能清的旧文件（P6-04，设计 /mnt/project-files/p6/cleanup-design.md）：看了清单、点了才清，没有定时。
 * upgrade_backup：升级前自动备份，最近 5 份以外的；before_rebuild：重建搜索索引前抄的；process_log：结束了的常驻进程和长任务的日志；
 * loose_check：没有记录指着的检查输出；replaced_data：恢复备份时换下来的；unfinished：上次删到一半的。
 */
export const OLD_FILE_KINDS = ['upgrade_backup', 'before_rebuild', 'process_log', 'loose_check', 'unfinished', 'replaced_data'] as const;
export type OldFileKind = (typeof OLD_FILE_KINDS)[number];

/** 要清的一份：清的时候大小和修改时间还和看到的一样才删。 */
export const PickedOldFile = z.object({
  /** 类 + 文件名，不是路径；不在新清单里的不删。 */
  id: z.string().min(1).max(300),
  bytes: z.number().int().nonnegative(),
  changedAt: z.number().nonnegative(),
});
export type PickedOldFile = z.infer<typeof PickedOldFile>;

/** 清单上的一份。 */
export interface OldFile extends PickedOldFile {
  kind: OldFileKind;
  /** 给人看的名字：进程的名字、数据库第几版；没有就是文件名。 */
  label: string;
  /** 什么时候的（ISO）：备份是做的时候，进程日志是进程结束的时候，检查输出是写下的时候。 */
  at: string;
}

/** 看了一遍的结果。links：自己是链接、没有看的文件夹（完整路径）。 */
export interface OldFilesFound {
  files: OldFile[];
  links: string[];
}

/** 没清的一份和原因。changed：和看到的不一样了；gone：已经不在清单里；busy：被占着、没删成。 */
export interface KeptOldFile {
  label: string;
  why: 'changed' | 'gone' | 'busy';
}

export interface OldFilesRemoved {
  removed: number;
  bytes: number;
  kept: KeptOldFile[];
}
