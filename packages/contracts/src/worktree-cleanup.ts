/**
 * 工作树清理（P4-17，2026-11-30 Willem 批准，计划 docs/phases/p4-desktop-pet/p4-17-cleanup-plan.md）。
 * 只读盘点本仓库登记过的工作树，分四类；每一项写明依据。清理由宿主执行，不新建工作树。
 */

/** clean：可直接删；dirty：含未提交改动；commits：有独有提交；keep：最终成果须保留。 */
export type CleanupCategory = 'clean' | 'dirty' | 'commits' | 'keep';

/** 未提交的源码文件（只看已跟踪的改动和未跟踪文件，被忽略的不算）；unique 表示同一路径、同一内容在别处都找不到。 */
export interface CleanupFile {
  path: string;
  /** 'modified'：已跟踪文件有改动；'untracked'：没跟踪的新文件；'deleted'：已跟踪文件被删。 */
  state: 'modified' | 'untracked' | 'deleted';
  size: number | null;
  unique: boolean;
  /** 在哪里找到了一样的内容（unique 为假时），例如「main 分支」「工作树 old-dirty」。 */
  foundIn: string | null;
}

export interface CleanupItem {
  /** 工作树目录（git worktree list 里的路径）。 */
  path: string;
  /** 检出的分支（不含 refs/heads/）；分离 HEAD 时为 null。 */
  branch: string | null;
  head: string | null;
  category: CleanupCategory;
  /** 判定依据，一条一句，给你看。 */
  reasons: string[];
  files: CleanupFile[];
  /** 分支上别处到达不了的提交数。 */
  uniqueCommits: number;
  /** 这个分支的 stash 条数。 */
  stashes: number;
  /** 工作树里有被忽略的文件（例如 node_modules）：删工作树时一并删掉，不算改动。 */
  ignoredOnly: boolean;
  /** 目录已经不在了（git 里还登记着）：只需 prune。 */
  missing: boolean;
  /** 盘点时的指纹：HEAD、状态（含被忽略的文件）、stash；执行前对不上就跳过这一项。 */
  fingerprint: string;
}

export interface CleanupScan {
  repo: string;
  scannedAt: string;
  items: CleanupItem[];
}
