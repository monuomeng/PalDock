import type { CheckCommand } from './records.js';
import type { Change } from './storage.js';

/**
 * 托管进程（管理端改版 AU-14）：助手不在自己那一轮里启动要留着的进程（会随那一轮结束被结束），而是调 start_service / start_job，
 * 由宿主（PalDock）经一个小的启动包装启动并持有；输出直接写日志文件，退出码由包装写进 `<日志>.exit`。
 * 进程身份 = 包装进程的 PID + 创建时间（沿用 P4-21）。算不算达成看宿主的核实结果，不看助手自己报的。
 * - service 常驻进程：存活满 10 秒且就绪检查（端口或一条检查命令）通过才算达成；
 * - job 长任务：跑到结束，退出码为 0 且结果检查通过才算完成（第 3 个提交）。
 */
export const HOSTED_KINDS = ['service', 'job'] as const;
export type HostedKind = (typeof HOSTED_KINDS)[number];

/**
 * asking 等审批；denied 被拒、过期或撤销，没启动；starting 已启动、核实中；running 核实过在运行；
 * exited 自己退出了（含启动即退出）；stopping 正在停；stopped 停掉并核实过。
 */
export const HOSTED_STATUSES = ['asking', 'denied', 'starting', 'running', 'exited', 'stopping', 'stopped'] as const;
export type HostedStatus = (typeof HOSTED_STATUSES)[number];
/** 占着名额的（每个项目上限按这几种数）。 */
export const HOSTED_ACTIVE: readonly HostedStatus[] = ['asking', 'starting', 'running', 'stopping'];
/** 还没有结论的：闸门等它们（审批中、启动后还在核实）。 */
export const HOSTED_PENDING: readonly HostedStatus[] = ['asking', 'starting'];

/** 就绪检查：本机端口能连上，或一条检查命令退出码为 0（结构同检查命令）。 */
export type ReadyCheck = { port: number } | { command: CheckCommand };

export interface HostedProcessRecord {
  id: string;
  kind: HostedKind;
  workspaceId: string;
  taskId: string;
  subtaskId: string;
  /** 发起它的那次 Run。 */
  runId: string;
  role: string;
  name: string;
  purpose: string;
  command: CheckCommand;
  cwd: string;
  readyCheck: ReadyCheck | null;
  /** 长任务的结果检查：结果文件或一条检查命令（第 3 个提交）。 */
  resultCheck: { file: string } | { command: CheckCommand } | null;
  /** 长任务最长运行多少分钟。 */
  maxMinutes: number | null;
  /** 「本任务内同范围都允许」按它复用：命令加目录。 */
  fingerprint: string;
  approvalId: string | null;
  /** 同一命令同一目录重复启动时，要替换的那一个。 */
  replaces: string | null;
  status: HostedStatus;
  /** 宿主核实的结论；还没结论为 null。 */
  outcome: 'met' | 'unmet' | null;
  /** 结论的一句话（没达成的原因：退出码、最后几行输出）。 */
  outcomeText: string | null;
  /** 包装进程的身份（PID + 创建时间）。 */
  pid: number | null;
  processStartedAt: string | null;
  /** 真正那条命令的身份：包装脚本起了它之后写进 `<日志>.pid`，宿主核实后记下。 */
  childPid: number | null;
  childStartedAt: string | null;
  /** 包装脚本没了而命令还活着（例如被单独结束）：结束时记不到退出码，结果待核实，长任务不能因此算完成。 */
  wrapperGone: boolean;
  logPath: string | null;
  exitCode: number | null;
  launchedAt: string | null;
  readyAt: string | null;
  endedAt: string | null;
  /** 停止原因：user 你停的、task_cancelled 叫停任务、replaced 被替换、quit 退出 PalDock、timeout 超时；自己退出为 null。 */
  stopReason: string | null;
  /** 自己退出后提醒过（只提醒一次）。 */
  notifiedAt: string | null;
  /** 在启动时列给你看过（「上次退出时停掉了这些」）。 */
  reportedAt: string | null;
  /** 长任务结束后叫醒过发起的成员。 */
  wokeAt: string | null;
  /** 日志到过上限，跟你说过了（只说一次）：常驻进程的从那以后只留最近的，长任务的不截。 */
  logWarnedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** 界面上的一条托管进程（进程卡、项目页「常驻进程」列表）。 */
export interface HostedProcessView extends HostedProcessRecord {
  /** 发起它的任务的标题（任务不在了为 null）。 */
  taskTitle: string | null;
  /** 日志文件现在多大（字节）；没有日志或已清理为 null。 */
  logBytes: number | null;
  /** 日志最后一段（界面只取最近一段）。 */
  recentOutput: string;
}

export interface NewHostedProcess {
  kind: HostedKind;
  workspaceId: string;
  taskId: string;
  subtaskId: string;
  runId: string;
  role: string;
  name: string;
  purpose: string;
  command: CheckCommand;
  cwd: string;
  readyCheck: ReadyCheck | null;
  resultCheck?: HostedProcessRecord['resultCheck'];
  maxMinutes?: number | null;
  fingerprint: string;
  replaces: string | null;
}

/** 状态变化时可以一起写的字段。 */
export type HostedPatch = Partial<
  Pick<
    HostedProcessRecord,
    | 'approvalId'
    | 'outcome'
    | 'outcomeText'
    | 'pid'
    | 'processStartedAt'
    | 'childPid'
    | 'childStartedAt'
    | 'wrapperGone'
    | 'logPath'
    | 'exitCode'
    | 'launchedAt'
    | 'readyAt'
    | 'endedAt'
    | 'stopReason'
    | 'notifiedAt'
    | 'reportedAt'
    | 'wokeAt'
    | 'logWarnedAt'
  >
>;

export interface HostedProcessStorePort {
  create(input: NewHostedProcess): Change<HostedProcessRecord>;
  get(id: string): HostedProcessRecord | undefined;
  /** 带版本改状态；版本不对抛 conflict。 */
  update(id: string, expectedVersion: number, status: HostedStatus, patch?: HostedPatch): Change<HostedProcessRecord>;
  /** 只改字段、不改状态（记提醒时间之类），不发事件。 */
  mark(id: string, patch: HostedPatch): void;
  byApproval(approvalId: string): HostedProcessRecord | undefined;
  ofRun(runId: string): HostedProcessRecord[];
  ofTask(taskId: string): HostedProcessRecord[];
  /** 节点起过的（闸门看这个节点的长任务）。 */
  ofSubtask(subtaskId: string): HostedProcessRecord[];
  /** 节点还在等的长任务（还没叫醒过发起的成员）：节点等它们都有了结论再叫醒一次。 */
  jobsWaiting(subtaskId: string): HostedProcessRecord[];
  /** 项目里占着名额的（asking / starting / running / stopping）。 */
  activeOfWorkspace(workspaceId: string): HostedProcessRecord[];
  /** 全部占着名额的（重启核实、定时查退出）。 */
  active(): HostedProcessRecord[];
  /** 退出 PalDock 时停的、还没在启动时列给你看过的（规则 4）。 */
  quitUnreported(): HostedProcessRecord[];
  /** 每个项目同时最多几个（项目设置，默认 5）。 */
  limitOf(workspaceId: string): number;
}
