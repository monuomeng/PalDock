import type { Change } from './storage.js';

/**
 * 项目授权与任务授权记录（P4-14，2026-11-27 Willem 定）。规则（纯函数）在 domain 的 task-grant.ts。
 */
/** 助手可以在哪里工作。 */
export type GrantAccess = 'readonly' | 'project' | 'full';
/** 需要批准时谁来决定。 */
export type GrantApprover = 'me' | 'coordinator';
/** 联网：off 一律问你；delegated 安装依赖之类可以由协调助手按任务代批。 */
export type GrantNetwork = 'off' | 'delegated';

export interface ProjectGrant {
  workspaceId: string;
  access: GrantAccess;
  approver: GrantApprover;
  network: GrantNetwork;
  /** 按项目启用的外部 MCP 服务器名（默认空，2026-11-27 已定）。 */
  externalMcp: string[];
  /** 还没保存过为 0。 */
  version: number;
}

/**
 * 授权里说的操作。和 OperationKind 的区别：这里是「你同意的工作范围」的粒度，加了读兄弟工作树、项目外读、首次在沙箱外运行程序。
 */
export type GrantOp =
  | 'read'
  | 'write'
  | 'run_commands'
  | 'inventory_worktrees'
  | 'install_dependencies'
  | 'network'
  | 'delete_in_project'
  | 'read_outside'
  | 'read_sensitive'
  | 'launch_outside_sandbox'
  | 'write_outside'
  | 'push'
  | 'merge'
  | 'rewrite_history'
  | 'send_external'
  /** AU-14：由 PalDock 启动并持有、任务结束后还留着的进程（常驻进程或长任务）。 */
  | 'start_process';

/** 一项操作在授权里归谁：直接做 / 协调助手可以代批 / 问你。 */
export type GrantTier = 'allowed' | 'delegable' | 'ask_user';

/**
 * 限制落在哪一层（P4-13 能力表）：sandbox 执行器沙箱事前挡；host_pre 宿主事前审批（能拿到请求）；
 * host_text 宿主按命令文本事前拦，脚本内部做的挡不住；host_post 只能事后核对；none 挡不住也查不到；unverified 还没实测。
 */
export type Enforcement = 'sandbox' | 'host_pre' | 'host_text' | 'host_post' | 'none' | 'unverified';

/** 你批准过的一项例外（「本任务内允许同范围复测」）：范围指纹一致才复用。 */
export interface GrantException {
  op: GrantOp;
  /** 范围指纹：运行目标、产物哈希、目录、网络、有无上传，见 scopeFingerprint。 */
  fingerprint: string;
  /** 给人看的一句话，例如「在不可见桌面验收 snake.exe」。 */
  label: string;
  decidedBy: 'you' | 'coordinator';
  at: string;
}

/** 库里的一条例外，带撤销时间（没撤销为 null）。 */
export interface GrantExceptionRecord extends GrantException {
  revokedAt: string | null;
}

export interface TaskGrantScope {
  role: string;
  workspaceMode: 'current' | 'worktree';
  /** 这一轮的工作目录。 */
  cwd: string;
  /** 要验证的对象：共享工作区里是开发助手留下的未提交改动；独立 worktree 里是某个提交。 */
  verify: { kind: 'uncommitted' } | { kind: 'commit'; sha: string } | null;
  readDirs: string[];
  writeDirs: string[];
  tiers: Record<GrantOp, GrantTier>;
  network: GrantNetwork;
  artifacts: { path: string; sha256: string | null }[];
}


/** 一类操作实际怎么走（allow 助手直接做 / coordinator 协调助手判断 / user 问你）和原因；设置预览和成员资料共用。 */
export interface GrantRuleView {
  op: GrantOp;
  route: 'allow' | 'coordinator' | 'user';
  reason: string;
}

/** 一次 Run 的任务授权记录快照。 */
export interface RunGrantRecord {
  runId: string;
  subtaskId: string;
  role: string;
  executor: string;
  platform: string;
  workspaceMode: 'current' | 'worktree';
  scope: TaskGrantScope;
  /** 每项操作在这个执行器、这个平台上能在哪一层挡住（P4-13 能力表）。 */
  enforcement: Partial<Record<GrantOp, Enforcement>>;
  createdAt: string;
}

export type ProjectGrantPatch = Partial<Pick<ProjectGrant, 'access' | 'approver' | 'network' | 'externalMcp'>>;

export interface GrantStorePort {
  /** 项目授权；没有行的项目按新项目默认（version 0）。 */
  project(workspaceId: string): ProjectGrant;
  setProject(workspaceId: string, expectedVersion: number, patch: ProjectGrantPatch): Change<ProjectGrant>;
  recordRun(record: Omit<RunGrantRecord, 'createdAt'>): RunGrantRecord;
  ofRun(runId: string): RunGrantRecord | undefined;
  /** 任务里还有效的例外。 */
  exceptions(taskId: string): GrantException[];
  /** 这个任务批过的全部例外，含已撤销的（任务结束、项目授权改了会撤销）；成员资料看某次 Run 当时生效的用（AU-05）。 */
  exceptionHistory(taskId: string): GrantExceptionRecord[];
  addException(taskId: string, exception: Omit<GrantException, 'at'> & { approvalId?: string | null }): GrantException;
  /** 任务结束、取消或范围变化：例外一并失效。返回失效的条数。 */
  revokeExceptions(taskId: string): number;
  /** 启动时补一遍：已结束的任务还留着的例外（上次在结束和撤销之间退出）一并失效。 */
  revokeEnded(): number;
}
