import { z } from 'zod';
import type { DispatchKind, DispatchOrigin } from './dispatches.js';
import type { GrantOp } from './grants.js';
import type { RunEndCode } from './run-end.js';
import type { TaskRequirementRecord } from './requirements.js';
import type { KickoffStatus, KickoffView } from './kickoffs.js';
import type { HostedProcessView } from './hosted.js';
import type { TaskMemberView } from './members.js';
import type { MentionRecord } from './mentions.js';
import type { MergeOpRecord, PlanPreflightRecord } from './plans.js';
import type {
  DecidedBy,
  AgentRole,
  ApprovalChannel,
  ApprovalKind,
  ApprovalStatus,
  AttentionKind,
  CheckStatus,
  MessageRole,
  RemoteApprovalLevel,
  ReviewDecision,
  RiskLevel,
  RunPurpose,
  RunStatus,
  SessionKind,
  SubtaskStatus,
  TaskStatus,
  Executor,
  WorkspaceAccess,
} from './states.js';
import type { RuntimeDiscovery } from './runtime.js';
import type { ChannelProvider } from './channels.js';
import type { AutoPolicy, GateStage, PlanDetail, TimelineEntry, TimelineNodeState } from './plans.js';
import type { TaskKind } from './conversations.js';

/**
 * 跨进程传递的记录形状（存储层 RETURNING 的列与这里一一对应，管理窗口直接显示）。
 * 时间统一为 ISO-8601 UTC 文本。
 */

/** 检查命令：结构化的「可执行文件 + 参数数组」，不经 shell 拼接、不按空白拆分。 */
export const CheckCommand = z.object({
  executable: z.string().min(1).max(1000),
  args: z.array(z.string().max(4000)).max(64),
});
export type CheckCommand = z.infer<typeof CheckCommand>;

/** 项目页（AU-19）的数字：任务几个、其中没结束的几个，对话几个（不含归档）。 */
export interface WorkspaceStats {
  workspaceId: string;
  tasks: number;
  active: number;
  conversations: number;
}

export interface WorkspaceRecord {
  id: string;
  name: string;
  rootPath: string;
  remoteApprovalLevel: RemoteApprovalLevel;
  /** worktree 准备命令（例如安装依赖）：新建的 worktree 在跑检查命令前先执行一次；没有设置为 null。 */
  prepareCommand: CheckCommand | null;
  /** 自动处理设置（默认全关）。 */
  autoPolicy: AutoPolicy;
  /** current：所有助手共用项目目录（新项目默认，2026-11-26 已定）；worktree：每个子任务一个独立 worktree。 */
  workspaceMode: 'current' | 'worktree';
  /** 切了分支等原因暂停了写入（为空表示没暂停）。 */
  pausedReason: string | null;
  /** 上次解除暂停（在新分支上继续）的时间。 */
  resumedAt: string | null;
  /** project：代码项目（一个 git 仓库）；personal：个人空间（AU-16，内置、只有一个、不是代码项目，只有协调助手）。 */
  kind: WorkspaceKind;
  version: number;
}

export type WorkspaceKind = 'project' | 'personal';
/** 个人空间的名字（固定，不能改）。 */
export const PERSONAL_SPACE_NAME = '个人空间';

export interface TaskRecord {
  id: string;
  workspaceId: string;
  title: string;
  goal: string;
  status: TaskStatus;
  checkCommand: CheckCommand | null;
  checkConfirmedAt: string | null;
  /** 从外部渠道建的任务：结果回发到这个会话。 */
  originConversationId: string | null;
  /** 接续自哪个已结束的任务（worktree 从它的分支出发）。 */
  continuedFromTaskId: string | null;
  /** 按计划拆分的任务：集成分支、它的 worktree 和起点（计划确认时从项目 HEAD 建）。 */
  integrationBranch: string | null;
  integrationWorktree: string | null;
  integrationBase: string | null;
  /** conversation：协调助手主会话的载体，任务列表不列。 */
  kind: TaskKind;
  /**
   * 叫停的时刻和来源（P4-21）：写下后不再改。它证明「不能再续做」——不再派工、旧审批不再生效、迟到回报不触发后续、
   * 重启不续做；「已经停完」另看各 Run 的 exitState。
   */
  stopRequestedAt: string | null;
  stopRequestedBy: string | null;
  /** 在哪个对话里叫停的（重启后的说明发回这里）；桌面按钮等没有对话的为 null。 */
  stopSessionId: string | null;
  /** 这个任务自己的工作区方式（AU-00 开工预检里选「改用共享当前分支」时为 current）；null 跟项目设置走。 */
  workspaceMode: 'current' | 'worktree' | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export type SubtaskOutcome = 'unmet' | 'stuck';

export interface SubtaskRecord {
  id: string;
  taskId: string;
  role: string;
  goal: string;
  status: SubtaskStatus;
  /** 阻塞、失败或退回的原因，展示给用户。 */
  statusReason: string | null;
  reworkCount: number;
  worktreePath: string | null;
  branch: string | null;
  baseCommit: string | null;
  /** 由计划节点物化出的子任务所属的计划与节点键；P1 / P2 的单子任务为空。 */
  planId: string | null;
  nodeKey: string | null;
  /** 计划节点在 review 内的闸门阶段（见 GateStage）。 */
  gateStage: GateStage | null;
  /**
   * 交给你的节点是哪种结局（AU-00）：unmet 如实报告没做到；stuck 卡住（检查没过、被拒、冲突、没报结果等）。
   * 你接受后节点成功但仍保留 unmet，界面写「未达成，已由你关闭」；重新做时清空。
   */
  outcome: SubtaskOutcome | null;
  /** 节点 worktree 跑过准备命令的时间。 */
  preparedAt: string | null;
  version: number;
  updatedAt: string;
}

export interface SessionRecord {
  id: string;
  kind: SessionKind;
  subtaskId: string | null;
  role: string;
}

export interface RunRecord {
  id: string;
  subtaskId: string;
  sessionId: string | null;
  attempt: number;
  runtime: string;
  /** 这次 Run 用的模型（P4-11）；null 为执行器默认。 */
  model: string | null;
  /** 原生会话（Codex thread）。同一子任务续做时沿用，重新开始时换新。 */
  nativeThreadId: string | null;
  /** 这次 Run 唯一对应的 turn，写入后不再修改；恢复核对只认它。 */
  nativeTurnId: string | null;
  /** 续做时指向被中断的那次 Run。 */
  resumesRunId: string | null;
  /** 计划节点和审阅的 Run 用的角色会话（P1 / P2 的单子任务和协调助手为空）。 */
  roleSessionId: string | null;
  status: RunStatus;
  failureReason: string | null;
  /** 为什么结束（迁移 073）；还没结束、或者以前没记的为 null。 */
  endCode: RunEndCode | null;
  /** work：助手做子任务；review：审阅助手在独立会话里审这个子任务的交付。 */
  purpose: RunPurpose;
  /** 叫停时还活着的 Run 的退出核实（P4-21）：pending 等核实；exited 确认进程树已退出；unverified 等不到或重启后查不实；没叫停过的为 null。 */
  exitState: RunExitState | null;
  /** 核实不了退出时的原因。 */
  exitNote: string | null;
  /** 执行器根进程的 PID（重启后核实退出用，不据此杀进程）。 */
  pid: number | null;
  /** 执行器根进程的创建时间（P4-21 补强）：和 PID 一起才是进程身份。启动后没记下为 null。 */
  rootStartedAt: string | null;
  /** 核实时追踪到的进程数（「已追踪的 N 个进程均已退出」）；没核实过或旧数据为 null。 */
  exitTracked: number | null;
  /** 这次 Run 是哪个任务群成员（AU-04，来自派工）；协调助手的对话 Run、迁移 039 之前的为 null。 */
  memberId: string | null;
  version: number;
  startedAt: string;
  endedAt: string | null;
}

export type RunExitState = 'pending' | 'exited' | 'unverified';

/**
 * Run 正常结束、宿主结束执行器进程树之前还活着、随之被结束的进程（AU-14 第 5 个提交，runs.leftover）：
 * 执行器根进程的后代，排除 PalDock 自己的 MCP 桥。只有进程名（进程表里没有命令行）。
 */
export interface LeftoverProcess {
  pid: number;
  name: string;
  startedAt: string | null;
}

/**
 * 叫停时追踪到的进程（P4-21 补强）：members 是已记录的进程（PID + 创建时间是身份），gaps 是采集哪里不完整。
 * 两者分开：采集完整、且全部成员已退出，才算「已停止」。
 */
export interface RunExitTree {
  members: { pid: number; ppid: number; name: string; startedAt: string }[];
  gaps: { kind: string; detail: string }[];
}

/**
 * 上次没有正常退出、或者叫停以后核实不了（P6-03），这次运行的执行器或它跑的命令可能还在：不续做；会写东西的，它干活的目录也锁着，别的任务不在里面写。
 * checking 还没核实完；alive 认得出是它的进程还在；unclear 列不出进程，或者有来路不明、可能是它的。都没了就删掉这条。
 */
export type OldRunState = 'checking' | 'alive' | 'unclear';
export interface OldRunLock {
  state: OldRunState;
  dir: string;
  /** 它会不会写东西；只读的只挡它自己那一步（那个对话），不锁目录。 */
  writes: boolean;
  /** 是叫停以后核实不了的；false 为服务没有正常退出。 */
  stopped: boolean;
  /** 从什么时候锁起。 */
  since: string;
  /** 它最晚到什么时候还可能起新的进程；null 为一直到现在（它还在，或者说不准）。 */
  until: string | null;
  /** 都没了以后要不要照旧续做：数据换成另一份以后不自动接着做。 */
  resume: boolean;
  /** 给他看的：alive 时是认得出的，unclear 时是来路不明的。 */
  processes: RunExitTree['members'];
  /** 最近一次认得出是它的，和那时的时刻；接着找它们起的进程用。列不出进程时留着上一次的。 */
  known: (RunExitTree['members'][number] & { seenAt: string })[];
  /** 根进程最晚能确定还活着的时刻：上一个服务最后一次说「还在」。不知道为 null。 */
  rootSeenAt: string | null;
  /** 核实不了的原因（列不出进程）；能列出来的为 null。 */
  why: string | null;
}
/** 库里存着的：writes 为 null 是刚中断、还没看它会不会写，启动时补上。 */
export type StoredOldRunLock = Omit<OldRunLock, 'writes'> & { writes: boolean | null };

/** 中断的那一刻，对这些执行器知道什么；和中断写在同一个事务里（P6-03）。缺省都是不知道。 */
export interface InterruptedExecutors extends Partial<Pick<OldRunLock, 'until' | 'rootSeenAt' | 'resume'>> {
  /** 已经核实整棵进程树都退了的 Run：不用记。漏报的只是下次启动多核实一遍。 */
  exited?: readonly string[];
}

/** 「待我处理」和任务页上的一条：哪一步的执行器还在、锁着哪个目录、谁在等。 */
export interface OldRunView extends Pick<OldRunLock, 'writes' | 'stopped' | 'resume'> {
  runId: string;
  taskId: string;
  /** 任务标题，按计划拆的再加哪一步。 */
  title: string;
  /** 是只读的对话：说不清时，他再发一句就照新的一轮做。 */
  talk: boolean;
  state: OldRunState;
  dir: string;
  since: string;
  processes: { pid: number; name: string; startedAt: string }[];
  why: string | null;
  /** 排着等这个目录的（任务或步骤的名字）。 */
  waiting: string[];
}

/** 远程变更（决定 85）的审批，purpose 以这几个字开头。 */
export const REMOTE_CHANGE_PURPOSE = '远程变更：';

/**
 * 审批决定后的结果（AU-06：决定和结果分两层）：pending 你已允许、等执行；succeeded / failed 收到了结果；
 * unreported 执行器没有回报（宿主看不到命令的结果时如实这样写，不把「已批准」写成「已完成」）。拒绝、过期、取消的没有结果（null）。
 */
export type ApprovalOutcome = 'pending' | 'succeeded' | 'failed' | 'unreported';

/**
 * 审批的结构化内容（AU-06，迁移 040）：背景与目标、改动内容（对象和操作）、影响和预期结果、为什么要你决定、建议。
 * 对象、操作、影响由宿主按操作类型生成；背景和建议在协调助手转给你时由它写；直接问你的背景取任务目标 + 执行器原话，建议不写。
 * 改版前的审批这些都为 null，照旧显示 purpose。
 */
export interface ApprovalContentFields {
  background: string | null;
  change: string | null;
  impact: string | null;
  askWhy: string | null;
  suggestion: string | null;
}

export interface ApprovalRecord extends ApprovalContentFields {
  id: string;
  runId: string;
  kind: ApprovalKind;
  riskLevel: RiskLevel;
  summary: string;
  /** 展示用的命令、改动文件或权限说明；不含凭据。 */
  detail: string | null;
  cwd: string | null;
  status: ApprovalStatus;
  requestedAt: string;
  /** 有效期：提出时按默认时长定；第一次问到你时改成「从展示起算」，但不超过提出后的绝对上限；之后不再变。 */
  expiresAt: string;
  /** 第一次问到你的时间（桌面对话里出现或外部聊天送达）；还没问到为 null。 */
  shownAt?: string | null;
  decidedVia: ApprovalChannel | null;
  /** 已升级到外部单聊的时间。 */
  escalatedAt: string | null;
  /** read：项目外只读（Read / Glob / Grep 之类，不含 shell）。 */
  access: 'read' | null;
  /** 敏感路径（凭据、密钥、.env 之类）：只能由你批（0 / 1）。 */
  sensitive: number;
  /** 同一次 Run 短时间内的审批合并成一组：一张卡、一条通知，各项仍独立审计、独立过期。 */
  groupId: string | null;
  /** coordinator：交给协调助手判断中（它批不了、不确定或超时后回到你这里）。 */
  routedTo: 'coordinator' | null;
  /** 正在（或曾经）在哪个对话问题里问你（0.3.8）。 */
  questionId: string | null;
  /** 按任务授权属于哪类操作（P4-15）；按老规则来的审批为 null。 */
  grantOp: GrantOp | null;
  /** 范围指纹：「本任务内同范围都允许」按它复用。 */
  fingerprint: string | null;
  /** 第一屏的说明：为了完成什么、为什么现在要你决定、和上次有何不同、会造成什么影响。 */
  purpose: string | null;
  /** 协调助手判断时给的一句话依据。 */
  decisionNote: string | null;
  /** 执行器自述为什么要这项权限（P4-19）；执行器没说时为 null。 */
  reason: string | null;
  /** 协调助手拿不准、超时或这一轮没给决定，转给你的原因和时间（P4-19）；没转过为 null。 */
  routeReason: string | null;
  routedAt: string | null;
  decidedAt: string | null;
  outcome: ApprovalOutcome | null;
  /** 实际结果：完成了什么 / 失败原因 / 宿主看到了什么。 */
  outcomeText: string | null;
  outcomeAt: string | null;
  version: number;
}

export interface RunResultRecord {
  runId: string;
  finalMessage: string | null;
  diffStat: string | null;
  checkStatus: CheckStatus;
  checkExitCode: number | null;
  checkDurationMs: number | null;
  /** 数据根 artifacts/ 下的相对路径；输出已脱敏。 */
  checkOutputRef: string | null;
  /** 计划节点：交付提交到节点分支后的 SHA，检查与审阅都针对它。 */
  commitSha: string | null;
  /** 计划节点：越出交付范围的文件（相对 worktree）；null 表示没核对。 */
  outOfScope: string[] | null;
  /** 这次检查前跑了准备命令时的结果；没跑为 null。 */
  prepareStatus: CheckStatus | null;
  /** PalDock 观察到的、写到工作目录以外的路径（文件工具、执行器报告的写入，P4-20）；没观察到为 null。 */
  outsideWrites: string[] | null;
  collectedAt: string;
}

export interface RunReviewRecord {
  id: string;
  runId: string;
  decision: ReviewDecision;
  note: string | null;
  /** 审阅助手给的结论：交结论的审阅 Run；用户自己的决定为 null。 */
  reviewerRunId: string | null;
  commitSha: string | null;
  /** 审阅助手对照你的原话判的「做到了没有」（AU-00）；用户自己的决定和改版前的审阅为 null。 */
  requirementMet: boolean | null;
  /** 谁做的这个决定（3.8）；迁移 060 之前的为 null。 */
  decidedBy: DecidedBy | null;
  decidedAt: string;
}

export interface MessageRecord {
  id: number;
  sessionId: string;
  runId: string | null;
  role: MessageRole;
  body: string;
  /** 从哪个外部渠道来（P3-10）；桌面上写的为 null。 */
  channel: ChannelProvider | null;
  /** 从哪个外部 MCP 客户端来（客户端名称，P4-06）；桌面和飞书 / Telegram 的为 null。 */
  source: string | null;
  /** 谁说的（P4-19）：coordinator / reviewer / paldock 等；你的话为 null。 */
  speaker: string | null;
  /** 说的是哪个任务（AU-02 b 段，迁移 046）：任务群输入框里说的、确定针对某个任务的渠道回复、协调助手对这些话的回复；其余为 null。 */
  taskId: string | null;
  createdAt: string;
}

/** 任务群发言流里的一条你说的话或协调助手的回复。replyElsewhere：你这句话那一轮协调助手的回复没记到这个任务上（那一轮混了别的事），要去对话里看。 */
export interface TaskMessage extends MessageRecord {
  replyElsewhere: boolean;
}

/** 「待我处理」条目；`runId` 是点击后要打开的那次 Run（审批所在或最新一次）。 */
export interface AttentionItem {
  kind: AttentionKind;
  itemId: string;
  taskId: string;
  runId: string | null;
  title: string;
  reason: string | null;
  since: string;
  read: boolean;
  /** 所在项目（AU-18 待我处理的项目目录按它分组）。 */
  workspaceId: string;
  /** 卡住：阻塞的步骤，或交给你决定的步骤（AU-00 的未达成、卡住）。 */
  stuck: boolean;
  /** 这一条落在哪个子任务上（步骤条目、审批、执行状态待确认）；协调助手的通知和计划没有。 */
  subtaskId: string | null;
  /** 这一步是哪个助手、叫什么，交给你的这一步能做的决定（AU-18 稿 v2-a，和任务群「等你决定」卡同一套规则）。 */
  step?: AttentionStep;
  /** 等你确认的计划（AU-18）：第几版、几步、哪个对话里提的（去那里确认）；开工预检查出问题时在卡片上直接选。 */
  plan?: { revision: number; version: number; steps: number; sessionId: string | null; conversation: string | null; preflight: PlanPreflightRecord | null; canShare: boolean };
  /** 审批条目带上审批本身，「待我处理」里直接批准或拒绝（P3 计划节点的审批以前只能在详情里找）。 */
  approval?: ApprovalRecord;
  /** 「需要你做」卡片（E1 3.3.1）出在哪个对话里：点了跳到那张卡片。别的条目没有。 */
  sessionId?: string;
}

/** 待我处理卡片上的一步：标题（计划步骤的标题，单子任务用任务标题）、助手名、子任务、允许的操作、最近一次合并。 */
export interface AttentionStep {
  title: string;
  roleName: string;
  subtask: SubtaskRecord;
  actions: TaskActions;
  merge: MergeOpRecord | null;
}

export interface TaskSummary {
  task: TaskRecord;
  subtaskStatus: SubtaskStatus;
  latestRunStatus: RunStatus | null;
  /** 子任务最后一次变化的时间（开始、待命、继续、结束等）。 */
  lastActivityAt: string;
  /** 「未达成、已由你关闭」的节点数（AU-00）：大于 0 时任务不显示「已完成」。 */
  unmetClosed: number;
  /** 交给你、在等你的节点（AU-00）：未达成的几个、卡住的几个。 */
  waitingUnmet: number;
  waitingStuck: number;
  /** 谁在做（AU-02 任务列表行）：还没结束的步骤里最近动过的那个助手的名字；都结束了为空。 */
  activeAgent: string | null;
  /** 从哪个外部聊天发起的（飞书 / Telegram）；桌面上发起的为空。 */
  originChannel: ChannelProvider | null;
  /** 还开着的开工会（AU-13）在哪一步：成员在问、等协调助手作答、等你答；没有开着的为 null。 */
  kickoff: KickoffStatus | null;
}

export interface RunDetail {
  run: RunRecord;
  result: RunResultRecord | null;
  reviews: RunReviewRecord[];
  approvals: ApprovalRecord[];
  messages: MessageRecord[];
  /** 这次执行绑定在哪份代码上（P4-20）：仓库目录、分支、开工时 HEAD、工作方式；没有授权记录的老 Run 为空。 */
  binding?: RunBinding;
  launch: RunLaunchFacts;
  /** 较早的执行折成一行（任务详情只带最近 20 次的全部内容）：最后说明、审阅、审批、输出为空，点开再按 runId 取（run.get）。 */
  folded?: true;
}

/** 这次执行是怎么开的（P6-14）；没记下的为 null。 */
export interface RunLaunchFacts {
  /** 哪种派工、谁派的；对话里的回合没有派工。 */
  dispatch: { kind: DispatchKind; origin: DispatchOrigin } | null;
  /** 执行器回报的实际模型。 */
  modelReported: string | null;
  runtimeVersion: string | null;
  appVersion: string | null;
}

/** 一次执行实际在哪干活（P4-20）。writeCheck：写到工作目录以外的能不能核实（按执行器能力表）。 */
export interface RunBinding {
  workspaceMode: 'current' | 'worktree';
  cwd: string;
  branch: string | null;
  head: string | null;
  executor: string;
  /** enforced：执行器或 PalDock 事前能挡住或看得到；unverifiable：脚本内部的写入 PalDock 看不到，无法核实。 */
  writeCheck: 'enforced' | 'unverifiable';
}

/** 当前允许的用户操作，由服务端按状态机与续做条件给出，界面只按它显示按钮。 */
export interface TaskActions {
  cancel: boolean;
  review: boolean;
  /** 已结束且分支上有提交，可以基于它新建任务继续。 */
  continueFrom: boolean;
  resume: boolean;
  restart: boolean;
  abandon: boolean;
  /** 审阅那一轮没出结论（额度、报错、退出）：可以用同一次交付再审一次，不重做。没有时不带。 */
  reviewAgain?: true;
}

export interface TaskDetail {
  task: TaskRecord;
  workspace: WorkspaceRecord;
  /** 单子任务的任务（P1 / P2）才有；按计划拆分的任务看 plan。 */
  subtask: SubtaskRecord | null;
  /** 单子任务的各次 Run，按 attempt 升序；任务图的任务为空。 */
  runs: RunDetail[];
  actions: TaskActions;
  /** 最新一版计划及其节点；没有计划的任务为 null。 */
  plan: PlanDetail | null;
  /** 单子任务的团队动态（P4-19）；按计划拆分的任务在 plan.timeline。 */
  timeline?: { entries: TimelineEntry[]; states: TimelineNodeState[] };
  /** 任务群成员和各自现在的状态（AU-04）；和团队动态一起有。 */
  members?: TaskMemberView[];
  /** 验收依据：当前生效的那版要求（v1 是你的原话，AU-00）；还没记下（计划没确认）时为 null。 */
  requirement: TaskRequirementRecord | null;
  /** 上次没退干净的执行器锁着这个任务要用的目录（P6-03）；没有的话不带。 */
  oldRuns?: OldRunView[];
  /** 运行记录的关键节点（AU-02 c 段），从早到晚；对话任务没有。 */
  keyNodes?: KeyNode[];
  /**
   * 任务群发言流里你说的话和协调助手的回复（AU-02 b 段）。sessionId 是输入框交给的对话：fromChat 时是发起这个任务的对话，否则是项目最近用过的对话（一个都没有为 null）；
   * since：从什么时候起开始记（迁移 046），之前建的任务开工后说的话没有记上。origin：验收依据取自的那几句原话（对话删了就没有）。
   * channel：从哪个外部聊天发起的。对话任务没有。
   */
  talk?: {
    messages: TaskMessage[];
    origin: MessageRecord[];
    sessionId: string | null;
    sessionTitle: string | null;
    fromChat: boolean;
    since: string | null;
    channel: ChannelProvider | null;
    /** 群里 @ 成员的投递记录（AU-09），按时间；「再发一次」的和原来那条同一个 messageId。 */
    mentions?: MentionRecord[];
  };
  /** 最近一次开工会（AU-13）：成员、问题和回答；没开过的为 null。只有按计划做的任务有。 */
  kickoff?: KickoffView | null;
  /** 这个任务起过的托管进程（AU-14 进程卡），从早到晚；对话任务没有。 */
  processes?: HostedProcessView[];
}

/**
 * 运行记录里的一个关键节点（AU-02 c 段）：谁、什么事、什么时候。who：成员（memberId）、你（you）或 PalDock（都没有）。
 * kind：requirement 验收依据各版；plan 计划和开工预检；step 一步开始和结束；review 审阅；approval 要批的审批；decision 你对一步的决定；end 任务结束。
 * why：一句原因；tone decide：要你处理或没达成。runId / approvalId：点开时找对应的执行和审批卡。
 */
export interface KeyNode {
  at: string;
  who: { memberId: string | null; name: string; you: boolean };
  kind: 'requirement' | 'plan' | 'step' | 'review' | 'approval' | 'decision' | 'end';
  text: string;
  why: string | null;
  tone: 'decide' | null;
  runId: string | null;
  approvalId: string | null;
  nodeKey: string | null;
}

/** 助手角色的设置（agent_profiles）；执行器可按项目覆盖。 */
export interface AgentProfileRecord {
  role: AgentRole;
  displayName: string;
  description: string;
  promptVersion: number;
  executor: Executor;
  /** 执行器里的模型（P4-11）；null 跟随执行器默认。 */
  model: string | null;
  fallbackExecutor: Executor | null;
  workspaceAccess: WorkspaceAccess;
  /** 交付范围（glob，相对 worktree）；空表示整个 worktree。能否强制见能力检查，否则只由验收闸门核对。 */
  deliveryScope: string[];
  maxRunMinutes: number;
  maxConcurrency: number;
  version: number;
  updatedAt: string;
}

/** 某个项目对某个角色的执行器覆盖。 */
export interface AgentOverrideRecord {
  workspaceId: string;
  role: AgentRole;
  executor: Executor;
  model: string | null;
}

/** 一次 Run 的用量（主会话 + 子代理合计）。 */
export interface RunUsageRecord {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
}

/** 隔离程度，设置页和派单时原样显示：只读、隔离（实测能限定目录）、不隔离、未验证。 */
export type Isolation = 'read_only' | 'isolated' | 'not_isolated' | 'unverified';

/** 角色能不能用某个执行器。ok 为 false 时拒绝启动，problems 说明原因；warnings 只提醒。 */
export interface CapabilityCheck {
  ok: boolean;
  isolation: Isolation;
  problems: string[];
  warnings: string[];
}

/** 设置页「助手」：每个角色的设置与当前执行器的能力检查，以及各执行器的发现结果。 */
export interface AgentSettings {
  agents: { profile: AgentProfileRecord; check: CapabilityCheck }[];
  runtimes: RuntimeDiscovery[];
  /** 这次开着 PalDock 时每个执行器最近一次「测试连接」（按执行器名）；只在内存里，重开就没了。 */
  tests: Record<string, ConnectionTest>;
}

/** 一次「测试连接」（AU-07）：检测结果、测完的时间、用了多久。 */
export interface ConnectionTest {
  discovery: RuntimeDiscovery;
  testedAt: string;
  ms: number;
}

/** 专业助手经 MCP 桥提交的交接记录（每次 Run 一份）。 */
export interface RunHandoffRecord {
  runId: string;
  summary: string;
  notes: string | null;
  /** 助手自报目标达成没有（AU-00 起必填）；改版前的交接为 null。 */
  goalMet: boolean | null;
  submittedAt: string;
}

/**
 * 改要求后已完成步骤的复核（决定 86，评估开关后）：still_valid 协调助手（或你）判旧验收仍有效，reverify 要重新核对，unsure 拿不准、交给你。
 * version 是这一步按要求的哪一版核对过（判仍有效、重新核对通过时写当时的版本）；没核对过为 null。
 */
export const REQUIREMENT_VERDICTS = ['still_valid', 'reverify', 'unsure'] as const;
export type RequirementVerdict = (typeof REQUIREMENT_VERDICTS)[number];
export interface RequirementCheck {
  version: number | null;
  verdict: RequirementVerdict | null;
}
/** 复核走到哪一步（时间线和事件用）。 */
export const REQUIREMENT_REVIEW_STEPS = ['marked', 'still_valid', 'reverify', 'over_cap', 'to_user', 'reverified', 'failed'] as const;
export type RequirementReviewStep = (typeof REQUIREMENT_REVIEW_STEPS)[number];
/** 时间线上的一条复核记录（决定 86）：谁（PalDock、协调助手、你）在哪一版要求下走了哪一步，理由原样。 */
export interface RequirementReviewNote {
  at: string;
  subtaskId: string;
  step: RequirementReviewStep;
  by: 'host' | 'coordinator' | 'user';
  version: number;
  reason: string;
}
