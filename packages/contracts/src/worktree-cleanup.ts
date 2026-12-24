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
  /** 盘点时磁盘上内容的 sha256（删掉的文件为 null）：执行前对比，确认后又改了同一个文件也能看出来。旧记录没有。 */
  digest?: string | null;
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
  /**
   * 要保护的被忽略文件（2026-11-30 Willem 定）：.env、本地配置、密钥、数据库，或无法判断用途的（只有明确可以重建的产物才能删）。
   * 有一个就保留整个工作树。最多列前 20 个（相对路径和原因），总数另给。
   */
  protectedIgnored: { path: string; reason: string }[];
  protectedIgnoredTotal: number;
  /** 目录已经不在了（git 里还登记着）：只需注销这一条登记（git worktree remove）。 */
  missing: boolean;
  /**
   * 盘点时的指纹：HEAD、实际检出的分支、状态（含被忽略的文件）、stash、改动文件和未跟踪文件的内容、暂存区（ls-files -s）、
   * 被忽略文件（展开后）的路径和内容；执行前对不上就跳过这一项。
   */
  fingerprint: string;
  /** 暂存区（git ls-files -s）的 sha256，用来说明「确认后暂存区变了」。旧记录没有。 */
  indexDigest?: string;
  /** 被忽略文件（展开后）的签名，用来说明「确认后被忽略的文件变了」（只说文件名，不显示内容）。旧记录没有。 */
  ignoredDigest?: string;
}

export interface CleanupScan {
  repo: string;
  scannedAt: string;
  items: CleanupItem[];
}

/**
 * 每一项你选的处置：
 * - remove：删工作树（git worktree remove，不加 --force）和分支（git branch -d，不用 -D）；只用于「可直接删」；
 * - remove_keep_branch：只删工作树、留分支；用于「有独有提交」，「可直接删」也可以选；
 * - backup_remove：未提交的文件先复制到 PalDock 数据目录，再删工作树、留分支；用于「含未提交改动」；
 * - keep：保留不动（「最终成果须保留」只能选它）。
 */
export const CLEANUP_ACTIONS = ['remove', 'remove_keep_branch', 'backup_remove', 'keep'] as const;
export type CleanupAction = (typeof CLEANUP_ACTIONS)[number];

/** 一项执行后的结果：done 做完了；kept 按你的选择保留；skipped 没有动（执行前内容变了，或者清理中途退出），原因写在 note；failed 出错。 */
export type CleanupItemState = 'pending' | 'done' | 'kept' | 'skipped' | 'failed';

export interface CleanupResult {
  path: string;
  action: CleanupAction;
  state: CleanupItemState;
  /** 给你看的一句话：做了什么、为什么跳过、备份在哪。 */
  note: string | null;
}

export interface CleanupRecord {
  id: string;
  workspaceId: string;
  sessionId: string | null;
  runId: string | null;
  /** proposed：等你确认；done：执行完；cancelled：你取消了。 */
  status: 'proposed' | 'running' | 'done' | 'cancelled';
  scan: CleanupScan;
  /** 确认后每一项的处置和结果（按盘点顺序）；还没确认时为空。 */
  results: CleanupResult[];
  version: number;
  createdAt: string;
  decidedAt: string | null;
}

/** 各类别允许的处置和默认处置。 */
export const CLEANUP_CHOICES: Record<CleanupCategory, { actions: readonly CleanupAction[]; default: CleanupAction }> = {
  clean: { actions: ['remove', 'remove_keep_branch', 'keep'], default: 'remove' },
  dirty: { actions: ['keep', 'backup_remove'], default: 'keep' },
  commits: { actions: ['keep', 'remove_keep_branch'], default: 'keep' },
  keep: { actions: ['keep'], default: 'keep' },
};

/** 工作树清理的存储（迁移 035）。 */
export interface CleanupStorePort {
  propose(input: { workspaceId: string; sessionId: string | null; runId: string | null; scan: CleanupScan }): import('./storage.js').Change<CleanupRecord>;
  get(id: string): CleanupRecord | undefined;
  /** 确认：proposed → running，记下每一项的处置（先到者为准，带版本）。 */
  start(id: string, expectedVersion: number, results: CleanupResult[]): import('./storage.js').Change<CleanupRecord>;
  /** 执行完写入每一项的结果；cancelled 是你取消了。 */
  finish(id: string, status: 'done' | 'cancelled', results: CleanupResult[]): import('./storage.js').Change<CleanupRecord>;
  /** 确认了、没执行完的（进程中途退出留下的）。 */
  running(): CleanupRecord[];
  ofSession(sessionId: string, limit: number): CleanupRecord[];
  ofWorkspace(workspaceId: string, limit: number): CleanupRecord[];
}
