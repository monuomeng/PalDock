import type { Change } from './storage.js';

/**
 * 默认在当前仓库协作（2026-11-26 已定，0.3.6）：快照、写入记录、提交 / 推送 / 合并卡片。
 */

/** 一次 Run 在项目目录里的前后快照（git tree，临时索引写的）和开始时的分支、HEAD。 */
export interface RunSnapshotRecord {
  runId: string;
  workspaceId: string;
  branch: string | null;
  head: string;
  startTree: string;
  endTree: string | null;
  createdAt: string;
  endedAt: string | null;
}

/**
 * 助手的一次写入（执行器报告的）：patch 为统一补丁；replace 为 {old,new}；content 为写入的全文。
 * beforeHash：整文件写入时，写之前文件内容（LF）的 sha1，文件不存在为 'absent'；重放时据此确认期间没人改过（0.3.7）。
 */
export interface RunWriteRecord {
  id: number;
  runId: string;
  path: string;
  kind: 'patch' | 'replace' | 'content';
  detail: string;
  beforeHash: string | null;
  createdAt: string;
}

/** 带所属任务的快照（提交卡片按任务 / 对话筛选候选改动）。 */
export type TaskSnapshot = RunSnapshotRecord & { taskId: string };

/** index：这一轮里暂存区变了（0.3.7），由你选择保留或恢复。revert：撤回助手的改动（AU-10，只撤有写入证据的块）。 */
export type GitOpKind = 'commit' | 'push' | 'merge' | 'index' | 'revert';
export type GitOpStatus = 'proposed' | 'done' | 'failed' | 'cancelled' | 'stale';

/**
 * 拟提交的一个改动块。evidenced：块里每一行都是范围内助手自己的改动（重放它的写入核对上了），默认勾选；
 * note：给你看的归属说明（为什么勾或不勾）。
 */
export interface CommitHunk {
  id: string;
  path: string;
  /** 统一补丁里这个块的文本（含 @@ 行）。 */
  patch: string;
  evidenced: boolean;
  note: string;
  /** 这个文件里你已经暂存了内容。 */
  stagedByUser: boolean;
  /** 撤回卡片（AU-10）里整个文件的块：created 是助手新建的文件（撤回 = 删除它），deleted 是助手删掉的文件（撤回 = 恢复它）。 */
  change?: 'created' | 'deleted';
  /**
   * 撤回卡片里「这一轮期间变的，来源不确定」那组：每一行都是范围内的 Run 期间变的，但不全和助手的写入记录核对得上
   * （命令写的、你同时改的都在这里）。默认不勾，只能在桌面上勾；外部渠道和用话确认只撤「助手写的」那组。
   */
  uncertain?: boolean;
}

/** 撤回卡片上不撤的部分（AU-10）：staged 已暂存的助手块、unattributed 你改的或归属不明的块（含二进制），committed 已经提交了的文件。 */
export interface RevertKept {
  staged: number;
  committed: number;
  unattributed: number;
  /** 运行前没进 git（未跟踪）、这一轮期间被删掉的文件：从 HEAD 到现在的差异里看不到，恢复不了，只记个数。 */
  untrackedDeleted?: number;
}

/** 提交卡片的范围（0.3.7）：默认这个对话发起的任务；指定任务时只看这个任务；整个项目只在你明确要求时用。 */
export interface CommitScope {
  kind: 'task' | 'session' | 'project';
  label: string;
  taskIds: string[];
}

/** 推送卡片上的一个实际写入地址（remote 的 pushurl，可能有多个）和预览时它上面这个分支的提交（没有这个分支为 null）。 */
export interface PushTarget {
  url: string;
  remoteSha: string | null;
}

export type GitOpRequest =
  | { kind: 'commit'; message: string; branch: string; head: string; scope: CommitScope; hunks: CommitHunk[]; staged: string[] }
  | {
      kind: 'push';
      remote: string;
      /** 实际会写入的全部地址（git remote get-url --push --all）。 */
      targets: PushTarget[];
      branch: string;
      remoteBranch: string;
      /** 预览时的本地提交：确认后推的就是它，不是确认那一刻的分支。 */
      head: string;
      commits: string[];
      totalCommits: number;
    }
  | { kind: 'merge'; source: string; target: string; sourceSha: string; targetSha: string; commits: string[]; totalCommits: number; fastForward: boolean }
  | {
      kind: 'revert';
      /** 提出时的 HEAD：确认时变了就作废。 */
      head: string;
      scope: CommitScope;
      /** 只有第 2 类（每一行都和助手的写入记录核对上）、而且还没暂存的块，默认全勾。基线是工作区相对暂存区。 */
      hunks: CommitHunk[];
      /** 范围内不撤的：已暂存、已提交、不是助手写的或归属不明（第 1、3 类），只记个数。 */
      kept: RevertKept;
    }
  | {
      kind: 'index';
      runId: string;
      /** 这一轮开始前和结束时暂存区的 tree（临时复制索引后 git write-tree）。 */
      before: string;
      after: string;
      /** 暂存状态变了的文件。 */
      paths: string[];
    };

export interface GitOpRecord {
  id: string;
  workspaceId: string;
  sessionId: string | null;
  runId: string | null;
  kind: GitOpKind;
  status: GitOpStatus;
  request: GitOpRequest;
  /** 执行结果或失败原因。 */
  result: string | null;
  version: number;
  createdAt: string;
  decidedAt: string | null;
  /** 你确认、开始执行的时间（AU-06）；status 还是 proposed 而这里有值 = 正在执行，不能再确认第二次。 */
  confirmedAt: string | null;
}

export interface GitStorePort {
  startSnapshot(input: Omit<RunSnapshotRecord, 'endTree' | 'createdAt' | 'endedAt'>): void;
  endSnapshot(runId: string, endTree: string): void;
  snapshot(runId: string): RunSnapshotRecord | undefined;
  /** 项目里最近的快照（按时间，最多 limit 个），带所属任务。 */
  snapshotsOfWorkspace(workspaceId: string, limit: number): TaskSnapshot[];
  /** 项目里快照还没结束、Run 也还没结束的 Run（还不确定退出了的也算；按快照开始的先后），撤回前看有没有谁正在项目目录里写。 */
  writingRunIds(workspaceId: string): string[];
  /** 同一任务里最近一次 Run 的快照（分支保护：每轮开始前核对分支）。 */
  lastSnapshotOfTask(taskId: string): RunSnapshotRecord | undefined;
  addWrite(input: Omit<RunWriteRecord, 'id' | 'createdAt' | 'beforeHash'> & { beforeHash?: string | null }): void;
  writesOfRuns(runIds: readonly string[]): RunWriteRecord[];
  proposeOp(input: { workspaceId: string; sessionId: string | null; runId: string | null; request: GitOpRequest }): Change<GitOpRecord>;
  getOp(id: string): GitOpRecord | undefined;
  /** 你确认了、开始执行（带版本，先到者为准）：记确认时间、版本加一；之后用新版本结束。 */
  confirmOp(id: string, expectedVersion: number): Change<GitOpRecord>;
  /** 确认后还没执行完的卡片（服务在执行中途退出过）。 */
  unfinishedOps(): GitOpRecord[];
  /** 带版本结束一张卡片（先到者为准）。 */
  finishOp(id: string, expectedVersion: number, status: Exclude<GitOpStatus, 'proposed'>, result: string | null): Change<GitOpRecord>;
  opsOfSession(sessionId: string, limit: number): GitOpRecord[];
  openOps(workspaceId: string): GitOpRecord[];
  /** since（含）以后做完的卡片：PalDock 自己在项目目录里动过什么。 */
  doneOpsSince(workspaceId: string, since: string): GitOpRecord[];
}
