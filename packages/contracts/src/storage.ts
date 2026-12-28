import type {
  Card,
  ChannelAccountRecord,
  ChannelAccountStatus,
  ChannelActionKind,
  ChannelActionRecord,
  ChannelAddress,
  ChannelProvider,
  ChannelSettingsRecord,
  ConversationRecord,
  InboundRejection,
  PairingRecord,
  ReceiptStorePort,
} from './channels.js';
import type { RunEndCode } from './run-end.js';
import type { DecidedBy } from './states.js';
import type { PersistentEvent, RunNoticeCode } from './events.js';
import type { MainSessionRecord, NoticeKind, NoticeRecord, SummaryRecord, WakeRecord, WakeStatus, WakeTrigger } from './conversations.js';
import type { FocusStorePort } from './focus.js';
import type { RestoreStorePort } from './restore.js';
import type { ExternalClientStorePort } from './external.js';
import type { AutoDecisionRecord, AutoPolicy, PlanNodeEdit, RecoveryItem } from './plans.js';
import type { RoleSessionStorePort } from './role-sessions.js';
import type { ProjectSettingsStorePort } from './project-settings.js';
import type { GrantOp, GrantStorePort } from './grants.js';
import type { AgentRequestStorePort } from './agent-requests.js';
import type { DispatchStorePort } from './dispatches.js';
import type { RequirementStorePort } from './requirements.js';
import type { KickoffStorePort } from './kickoffs.js';
import type { HostedProcessStorePort } from './hosted.js';
import type { SavedOutputStorePort } from './outputs.js';
import type { UserActionStorePort } from './user-actions.js';
import type { TodoStorePort } from './todos.js';
import type { PreferenceStorePort } from './preferences.js';
import type { MemoryStorePort } from './memory.js';
import type { InspectionStorePort } from './inspection.js';
import type { BriefStorePort } from './briefs.js';
import type { RunLaunchStorePort } from './run-launches.js';
import type { MemberStorePort } from './members.js';
import type { MentionStorePort } from './mentions.js';
import type { UsageStorePort } from './usage.js';
import type { QuestionStorePort } from './questions.js';
import type { GitStorePort } from './git-ops.js';
import type { CleanupStorePort } from './worktree-cleanup.js';
import type { GateStage, GraphNode, MergeOpRecord, MergePhase, PlanNodeInput, PlanNodeRecord, PlanPreflightRecord, PlanRecord, PreflightChoice, PreflightIssue, PreflightStatus } from './plans.js';
import type {
  AgentOverrideRecord,
  AgentProfileRecord,
  RunUsageRecord,
  RequirementCheck,
  RunHandoffRecord,
  ApprovalContentFields,
  ApprovalOutcome,
  ApprovalRecord,
  AttentionItem,
  CheckCommand,
  MessageRecord,
  TaskMessage,
  RunDetail,
  RunExitState,
  InterruptedExecutors,
  StoredOldRunLock,
  RunExitTree,
  LeftoverProcess,
  RunRecord,
  RunResultRecord,
  RunReviewRecord,
  SessionRecord,
  SubtaskRecord,
  TaskRecord,
  TaskSummary,
  WorkspaceRecord,
  SubtaskOutcome,
} from './records.js';
import type {
  AgentRole,
  Executor,
  ApprovalChannel,
  ApprovalKind,
  ApprovalStatus,
  AttentionKind,
  MessageRole,
  RemoteApprovalLevel,
  ReviewDecision,
  RiskLevel,
  RunPurpose,
  RunStatus,
  SubtaskStatus,
  TaskStatus,
} from './states.js';

/**
 * 存储适配器契约（02「适配器契约 · Storage」）：应用层只依赖这里的接口，不直接依赖 SQLite。
 * 写方法返回最新记录（RETURNING）与同事务写入的持久事件，调用方负责广播。
 */

export interface Change<T> {
  record: T;
  events: PersistentEvent[];
}

export interface NewTask {
  workspaceId: string;
  title: string;
  goal: string;
  role: string;
  checkCommand: CheckCommand | null;
  checkConfirmed: boolean;
  idempotencyKey: string;
  /** 从外部渠道建任务时的来源会话。 */
  originConversationId?: string | null;
  /** 接着这个已结束的任务做：worktree 从它的分支出发。 */
  continuedFromTaskId?: string | null;
}

export interface CreatedTask {
  task: TaskRecord;
  subtask: SubtaskRecord;
  session: SessionRecord;
}

export interface NewRun {
  subtaskId: string;
  sessionId: string;
  runtime: string;
  model?: string | null;
  /** 续做时沿用的原生会话，以及被续做的那次 Run。 */
  nativeThreadId?: string;
  resumesRunId?: string;
  /** 缺省为 work；审阅 Run 用独立的审阅会话。 */
  purpose?: RunPurpose;
  /** 不经派工的回合挂哪个任务群成员（AU-04：代批席位的回合挂协调助手）；派工的 Run 由派工记录补。 */
  memberId?: string;
}

export interface NewApproval {
  runId: string;
  kind: ApprovalKind;
  riskLevel: RiskLevel;
  summary: string;
  detail: string | null;
  cwd: string | null;
  nativeRequestId: string | null;
  ttlMs: number;
  access?: 'read' | null;
  sensitive?: boolean;
  groupId?: string | null;
  routedTo?: 'coordinator' | null;
  grantOp?: GrantOp | null;
  fingerprint?: string | null;
  purpose?: string | null;
  /** 执行器自述的理由（P4-19）。 */
  reason?: string | null;
  /** 结构化内容（AU-06）：宿主生成的那几段。 */
  content?: Pick<ApprovalContentFields, 'background' | 'change' | 'impact' | 'askWhy'>;
}

/** 提交 SHA 与越界文件只有计划节点才有。 */
export type NewRunResult = Omit<RunResultRecord, 'collectedAt' | 'commitSha' | 'outOfScope' | 'prepareStatus' | 'outsideWrites'> &
  Partial<Pick<RunResultRecord, 'commitSha' | 'outOfScope' | 'prepareStatus' | 'outsideWrites'>>;

export interface InterruptedRun {
  id: string;
  subtaskId: string;
  /** 可按原生会话 ID 尝试续做；为空则只能重新开始或放弃。 */
  nativeThreadId: string | null;
}

export interface RecoveryReport {
  interruptedRuns: InterruptedRun[];
  /** 因重启被阻塞的子任务和它之前的状态（排队中或执行中）。 */
  blockedSubtasks: { id: string; from: SubtaskStatus }[];
  reopenedInbox: number;
  unknownOutbox: number;
  events: PersistentEvent[];
}

export interface TaskStorePort {
  ensureWorkspace(name: string, rootPath: string): WorkspaceRecord;
  /** 个人空间（AU-16）：没有就建一个，返回它；每次启动调一次。 */
  ensurePersonalSpace(rootPath: string): WorkspaceRecord;
  getWorkspace(id: string): WorkspaceRecord | undefined;
  listWorkspaces(): WorkspaceRecord[];
  setRemoteApprovalLevel(id: string, expectedVersion: number, level: RemoteApprovalLevel): Change<WorkspaceRecord>;
  /** 准备命令只能在桌面设置；null 为取消。 */
  setPrepareCommand(id: string, expectedVersion: number, command: CheckCommand | null): Change<WorkspaceRecord>;
  setAutoPolicy(id: string, expectedVersion: number, policy: AutoPolicy): Change<WorkspaceRecord>;
  /** 工作区方式（current / worktree）；带版本。 */
  setWorkspaceMode(id: string, expectedVersion: number, mode: 'current' | 'worktree'): Change<WorkspaceRecord>;
  /** 暂停写入（原因）或恢复（null）；不带版本（由分支监视触发）。 */
  setPaused(id: string, reason: string | null): Change<WorkspaceRecord>;
  /** 节点 worktree 已跑过准备命令（之后各次 Run 共用）。 */
  markPrepared(subtaskId: string): void;
  /** 改要求后的复核结论（决定 86，评估开关后；开关关着时不调用）：这一步按哪一版核对过、最近一次的结论。 */
  requirementCheck(subtaskId: string): RequirementCheck;
  setRequirementCheck(subtaskId: string, check: RequirementCheck): void;
  /** 复核走到下一步的事件（决定 86），聚合 ID 是子任务。 */
  requirementReviewed(subtaskId: string, payload: Extract<PersistentEvent, { type: 'requirement.reviewed' }>['payload']): PersistentEvent;
  /** 写下停止意图（P4-21），只写一次：已写过的返回空（不改时刻和来源）。不改版本号。 */
  requestStop(taskId: string, by: string, sessionId?: string | null): PersistentEvent[];
  /** 叫停过、还要收拾的任务（P4-21）：还没结束，或有等核实退出的 Run。恢复时据此不续做、补核实退出。 */
  stopsToSettle(): TaskRecord[];
  createTask(input: NewTask): Change<CreatedTask>;
  findTaskByIdempotencyKey(key: string): TaskRecord | undefined;
  getTask(id: string): TaskRecord | undefined;
  getSubtask(id: string): SubtaskRecord | undefined;
  getSubtaskOfTask(taskId: string): SubtaskRecord | undefined;
  getSessionOfSubtask(subtaskId: string): SessionRecord | undefined;
  listTasks(limit: number): TaskSummary[];
  /** 某个项目最近的任务（不含对话任务）。 */
  listTasksOfWorkspace(workspaceId: string, limit: number): TaskSummary[];
  /** 这个对话（对话任务）提出的任务，新的在前（迁移 048）。 */
  tasksFromConversation(conversationTaskId: string, limit: number): TaskSummary[];
  /** 按最近活动（子任务最后变化）倒序。 */
  recentTasks(limit: number): TaskSummary[];
  /** ID 以 prefix 开头的任务（主键范围查询），最多 limit 个。 */
  findTasksByIdPrefix(prefix: string, limit: number): TaskRecord[];
  setWorktree(subtaskId: string, worktreePath: string, branch: string, baseCommit: string): SubtaskRecord | undefined;
  /** 工作目录被清理、分支也没了时重建：分支从新的起点建，起点跟着改（AU-10 重开）。 */
  setWorktreeBase(subtaskId: string, baseCommit: string): SubtaskRecord | undefined;
  /** 设置 review 内的闸门阶段，带版本（先到者为准），记 gate.decided 事件；只在子任务处于 review 时有效。 */
  setGateStage(subtaskId: string, expectedVersion: number, stage: GateStage, decision: GateDecision): Change<SubtaskRecord>;
  /** 只记闸门结论（通过后直接成功、退回重做时，状态由 transitionSubtask 改）。 */
  gateDecided(subtaskId: string, decision: GateDecision): PersistentEvent;
  /** 新建一个不挂在子任务上的助手会话（审阅助手每轮一个）。 */
  createSession(role: string): SessionRecord;
  /** 记下任务的集成分支（只写一次）。 */
  setIntegration(taskId: string, branch: string, worktree: string, base: string): TaskRecord | undefined;
  /** 节点改从新的基线继续（合入集成分支最新提交后重做），带版本。 */
  rebaseSubtask(subtaskId: string, expectedVersion: number, baseCommit: string): SubtaskRecord;
  transitionTask(id: string, expectedVersion: number, to: TaskStatus, reason?: string): Change<TaskRecord>;
  /** by：谁做的决定（3.8），只在你放弃这一步时带。 */
  transitionSubtask(id: string, expectedVersion: number, to: SubtaskStatus, reason?: string, by?: DecidedBy): Change<SubtaskRecord>;
  /** 改要求时重开做完的节点（AU-10）：只许 succeeded → queued / waiting_dependency，带版本。 */
  reopenSubtask(id: string, expectedVersion: number, to: 'queued' | 'waiting_dependency' | 'review', reason: string): Change<SubtaskRecord>;
  /** 打断并纠偏后回到待做（AU-09 第 6 条）：只许 running → queued，带版本，不计返工。 */
  requeueSubtask(id: string, expectedVersion: number, reason: string): Change<SubtaskRecord>;
  /** 审阅中的计划节点（重启恢复重新发起审阅用）。 */
  /** 计划步骤交付了、还没过闸门（重启恢复重走判定）。 */
  deliveredBeforeGate(): SubtaskRecord[];
  subtasksInReview(): SubtaskRecord[];
  /** 任务的全部子任务（单子任务的任务只有一个），按创建顺序。 */
  listSubtasks(taskId: string): SubtaskRecord[];
}

export interface NewPlan {
  /** 给已有草稿任务提新一版；缺省时在 workspaceId 下新建草稿任务。 */
  taskId?: string;
  workspaceId: string;
  title: string;
  goal: string;
  nodes: PlanNodeInput[];
  proposedByRunId: string;
}

/** 闸门的一个结论（gate.decided 事件的载荷）。 */
export interface GateDecision {
  stage: 'check' | 'review' | 'merge';
  outcome: 'passed' | 'rework' | 'human';
  runId: string;
  reason?: string;
  /** 交给人时是哪种结局（AU-00）：没写的按「卡住」。 */
  kind?: SubtaskOutcome;
}

export interface NewMergeOp {
  taskId: string;
  subtaskId: string;
  sourceSha: string;
  targetOld: string;
}

export interface MergeStorePort {
  start(input: NewMergeOp): MergeOpRecord;
  /** 推进阶段；只能从没结束的阶段（started / candidate）往后走。 */
  advance(id: string, phase: MergePhase, fields?: { candidateSha?: string; conflictFiles?: string[]; detail?: string }): MergeOpRecord;
  latestOf(subtaskId: string): MergeOpRecord | undefined;
  get(id: string): MergeOpRecord | undefined;
  /** 没结束的合并（started / candidate），按开始时间。 */
  open(): MergeOpRecord[];
  /** 集成检查通过（快进之前记）：重启后据此判断候选提交是不是检查过的。 */
  markChecked(id: string): void;
}

export interface NewWake {
  sessionId: string;
  trigger: WakeTrigger;
  dedupeKey: string;
  summary: string;
}

/** 协调助手主会话：会话、唤醒、通知、滚动摘要。 */
export interface CoordinatorStorePort {
  /** 建对话任务、协调助手子任务和主会话，同一事务。 */
  createMainSession(workspaceId: string, title: string): Change<MainSessionRecord>;
  mainSessions(workspaceId: string): MainSessionRecord[];
  /** 任务是哪个对话提出的（迁移 048）；新建任务页直接建的、对话删了的没有。 */
  originSession(taskId: string): MainSessionRecord | undefined;
  getMainSession(sessionId: string): MainSessionRecord | undefined;
  /** 开过原生会话的对话（AU-20 换新会话的范围）：没删、不是代批席位、跑过带原生会话的 Run。 */
  startedChatSessions(): { sessionId: string; workspaceId: string }[];
  /** 记下「下次唤醒开新会话」（迁移 050）。 */
  requestFresh(sessionIds: readonly string[]): void;
  freshRequested(sessionId: string): boolean;
  clearFresh(sessionId: string): void;
  /** 这个会话被删掉了吗（AU-05：Run 所在的对话删了，资料写「随对话删除」）。 */
  sessionDeleted(sessionId: string): boolean;
  /** 项目的代批席位（P4-15）：需要判断的审批在这里开独立的协调回合；没有就建一个。不在 mainSessions 里。 */
  delegateSession(workspaceId: string): Change<MainSessionRecord>;
  /** 改名（会话管理）：source 为 auto 时只在名字还是默认名时改，返回 undefined 表示没改。 */
  renameMainSession(sessionId: string, title: string, source: 'auto' | 'user'): Change<MainSessionRecord> | undefined;
  setSessionPinned(sessionId: string, pinned: boolean): Change<MainSessionRecord>;
  setSessionArchived(sessionId: string, archived: boolean): Change<MainSessionRecord>;
  /** 删掉会话：消息、通知、问题、摘要、唤醒一并删，解除外部聊天的连接；会话行和对话任务留着（任务记录要在）。 */
  deleteMainSession(sessionId: string): Change<{ sessionId: string; workspaceId: string }>;
  /** 同一去重键只记一次；已有时返回 undefined。 */
  addWake(input: NewWake): Change<WakeRecord> | undefined;
  /** 事件游标（迁移 062）：游标之后（往回多看 lookback 条）的事件，按事件号。 */
  eventsAfterWakeCursor(limit: number, lookback?: number): PersistentEvent[];
  /** 推进事件游标（只往前，和这一批生成的唤醒同一事务）。 */
  advanceWakeCursor(seq: number): void;
  /** 记下触发这次唤醒的用户消息（和消息、唤醒同一事务）。 */
  setWakeMessage(wakeId: number, messageId: number): void;
  newerUserMessage(sessionId: string, afterId: number): MessageRecord | undefined;
  /** 下一条待处理唤醒；给了 trigger 时只看这一类。 */
  nextPendingWake(sessionId: string, trigger?: WakeTrigger): WakeRecord | undefined;
  runningWake(sessionId: string): WakeRecord | undefined;
  /** 任务事件唤醒是哪个任务引起的（去重键里记着）；用户消息的唤醒没有。 */
  wakeTask(wakeId: number): string | undefined;
  /** 有待处理唤醒的会话。 */
  sessionsWithPendingWakes(): string[];
  setWake(id: number, status: WakeStatus, fields?: { runId?: string; note?: string; /** 只记进度、等下一轮带上。 */ handling?: 'kept' }): Change<WakeRecord>;
  /** 攒着的这几条已经带给了 intoWake 那一轮（它跑成了）。 */
  tellWakes(ids: readonly number[], intoWake: number): PersistentEvent[];
  /** 还在排的这几句合到 intoWake 那一轮里处理。 */
  joinWakes(ids: readonly number[], intoWake: number): PersistentEvent[];
  /** 合到这一轮里、还没了结的几句，按先后。 */
  joinedInto(wake: Pick<WakeRecord, 'id' | 'sessionId'>): number[];
  /** 那一轮没跑成：合进去的几句照旧排队，各开各的（或重新合）。 */
  releaseJoined(wake: Pick<WakeRecord, 'id' | 'sessionId'>): PersistentEvent[];
  /** 唤醒里的一次工具调用，返回累计次数。 */
  countRequest(wakeId: number): number;
  /** 叫停的任务还没开始的任务事件唤醒标为 dropped（P4-21）。 */
  dropTaskWakes(taskId: string, note: string): PersistentEvent[];
  /** 这次协调助手 Run 处理的任务事件唤醒的去重键（AU-00 核对它的说法用）。 */
  eventWakeKeysOfRun(runId: string): string[];
  /** 一天内跑过的任务事件唤醒（频率限制用）；excludePrefix 开头的（进度唤醒）不算。 */
  eventWakesSince(sessionId: string, sinceIso: string, excludePrefix?: string): { count: number; lastStartedAt: string | null };
  doneWakes(sessionId: string): number;
  listWakes(sessionId: string, limit: number): WakeRecord[];
  /** 攒着等下一轮带上的进度（没开成轮，或那一轮没跑成），按先后。 */
  keptWakes(sessionId: string, limit: number): WakeRecord[];
  getWake(id: number): WakeRecord | undefined;
  /** 按去重键找唤醒（开工会作答那次：重启后看它还在不在跑）。 */
  wakeByKey(dedupeKey: string): WakeRecord | undefined;
  /** 同一会话里编号比这次小、还在待处理的唤醒（回执算排在第几个，AU-15；哪些真的会先跑由用例层按调度规则筛）。 */
  pendingWakesBefore(wake: Pick<WakeRecord, 'id' | 'sessionId'>): Pick<WakeRecord, 'trigger' | 'summary' | 'handling'>[];
  /** 这个会话里所有待处理的唤醒，按编号（排队提示、合并进度唤醒用）。 */
  pendingWakes(sessionId: string): Pick<WakeRecord, 'id' | 'trigger' | 'summary' | 'handling'>[];
  /**
   * 服务重启：正在处理他的一句话，那一轮建出来的任务已经被他叫停了，这句不放回队列（放回去会重新建一遍）。
   * 那一轮还给别的没叫停的任务提过计划的、是协调助手自己停的，照旧放回。返回收掉的唤醒和那些任务；
   * joined 是和它合成一轮的前几句（lean_rounds），一起收掉。
   */
  dropStoppedMessages(): Change<{ wake: WakeRecord; tasks: { id: string; title: string }[]; joined: number }[]>;
  /** 服务重启：正在跑的唤醒放回队列（对应的 Run 已中断），开始时间保留，频率计数照旧；合到里面的几句也各自回到排队。 */
  requeueRunningWakes(note: string): Change<WakeRecord[]>;
  /** 你在这个对话里说的第一句（对话从什么时候、从哪个外部聊天开始，AU-17）。 */
  firstUserMessage(sessionId: string): MessageRecord | undefined;
  recentMessages(sessionId: string, limit: number): MessageRecord[];
  addNotice(input: { sessionId: string; runId: string | null; kind: NoticeKind; body: string; askNativeId?: string | null }): Change<NoticeRecord>;
  /** 这次执行问你、还没答的问题（执行器结束时一并关掉）。 */
  closeAsksOfRun(runId: string): PersistentEvent[];
  /** 收掉会话里协调助手还没等到答复的问题（不含专业助手的提问）；返回收掉的编号。 */
  closeOpenQuestions(sessionId: string): { ids: number[]; events: PersistentEvent[] };
  /** 会话里还没答的执行器提问（桌面上直接回复时据此交回）。 */
  openAsks(sessionId: string): NoticeRecord[];
  /** 会话里还没答的编号问题（协调助手问的、专业助手提问的都算；按编号升序，不受「最近 N 条」限制）。 */
  openQuestions(sessionId: string): NoticeRecord[];
  notices(sessionId: string, limit: number): NoticeRecord[];
  getNotice(id: number): NoticeRecord | undefined;
  ackNotices(sessionId: string): Change<number>;
  /** 把一条消息记为问题的答复；问题已答过时返回 undefined。 */
  answerNotice(id: number, messageId: number, channel: ChannelProvider | null): Change<NoticeRecord> | undefined;
  /** 发到过这个外部会话、还没答的问题。 */
  openQuestionsSentTo(conversationId: string): NoticeRecord[];
  unescalatedNotices(): NoticeRecord[];
  markNoticeEscalated(id: number, channels: ChannelProvider[]): PersistentEvent | undefined;
  writeSummary(input: { sessionId: string; body: string; runId: string | null; wakesDone: number }): Change<SummaryRecord>;
  latestSummary(sessionId: string): SummaryRecord | undefined;
}

export interface AutoDecisionStorePort {
  record(input: Omit<AutoDecisionRecord, 'id' | 'createdAt'>): Change<AutoDecisionRecord>;
  list(workspaceId: string | null, limit: number): AutoDecisionRecord[];
}

export interface PlanStorePort {
  /** 开工预检（AU-00）：结果覆盖写，已做的选择保留；选择只记一次。 */
  preflight(planId: string): PlanPreflightRecord | undefined;
  setPreflight(planId: string, status: PreflightStatus, issues: PreflightIssue[]): Change<PlanPreflightRecord>;
  /** 预检还在查、计划还待确认的（服务重启时重新查）。 */
  pendingPreflights(): PlanRecord[];
  /** 写入新一版计划（同任务里还在等确认的旧版本置为 superseded）。 */
  propose(input: NewPlan): Change<PlanRecord>;
  getPlan(id: string): PlanRecord | undefined;
  latestPlan(taskId: string): PlanRecord | undefined;
  /** 提出以后内容最后一次改过的时刻；没改过为 null。排定、撤回自动确认也会让版本加一，不算改内容。 */
  editedAt(planId: string): string | null;
  nodes(planId: string): PlanNodeRecord[];
  /** 计划里的一个节点（走 UNIQUE (plan_id, node_key)）。 */
  node(planId: string, key: string): PlanNodeRecord | undefined;
  /**
   * 确认，同一事务：计划 confirmed，按节点建子任务与会话和依赖；草稿任务 draft → queued。
   * 运行中确认新一版时：上一版 superseded，没变的节点沿用原子任务，改了的和新增的建新子任务，没了的和被替换的取消。
   * 返回新建的子任务和被取消的子任务（有 Run 在跑的由调用方中断）。带 preflightChoice 时同一事务里记下开工预检的选择。
   */
  confirm(id: string, expectedVersion: number, note?: string | null, via?: 'desktop' | 'feishu' | 'telegram' | null, preflightChoice?: PreflightChoice): Change<{ created: SubtaskRecord[]; cancelled: string[] }>;
  /** 排定或撤回（at 为 null）待确认计划的自动确认；带计划版本。 */
  setAutoConfirm(id: string, expectedVersion: number, at: string | null): Change<PlanRecord>;
  /** 排定了自动确认、还在待确认的计划（重启后重新排定用）。 */
  pendingAutoConfirms(): PlanRecord[];
  /** 这个会话里的协调助手 Run 提出的计划，按提出时间升序，最多 limit 份（取最近的）。 */
  plansOfSession(sessionId: string, limit: number): PlanRecord[];
  /** 确认前改一个节点（调用方先校验）；带计划版本，先到者为准。 */
  editNode(id: string, expectedVersion: number, edit: PlanNodeEdit): Change<PlanRecord>;
  /** 有确认过的计划、还没结束的任务（重启后重新推进用）。 */
  openPlanTasks(): string[];
  /** 任务当前在执行的那一版。 */
  confirmedPlan(taskId: string): PlanRecord | undefined;
  reject(id: string, expectedVersion: number, note: string | null, via?: 'desktop' | 'feishu' | 'telegram'): Change<PlanRecord>;
  /** 调度器读的任务图（按计划节点顺序）。 */
  graph(taskId: string): GraphNode[];
}

export interface RunStorePort {
  createRun(input: NewRun): Change<RunRecord>;
  getRun(id: string): RunRecord | undefined;
  /** 最近一次工作 Run（审阅 Run 不算）。 */
  latestRun(subtaskId: string): RunRecord | undefined;
  /** 挂在这个任务群成员名下最近开始的一次 Run（AU-05）；改版前的 Run 没有成员。 */
  latestOfMember(memberId: string): RunRecord | undefined;
  recordThread(run: Pick<RunRecord, 'id' | 'runtime' | 'sessionId'>, threadId: string): RunRecord | undefined;
  /** 这次 Run 用的角色会话和它的原生会话（换了新会话重试时 threadId 为 null，之后由 recordThread 记）。 */
  setRoleSession(runId: string, roleSessionId: string, threadId: string | null): RunRecord;
  recordTurn(runId: string, turnId: string): RunRecord | undefined;
  /** 执行器根进程的 PID（P4-21，重启后核实退出用）。 */
  setPid(runId: string, pid: number): void;
  /** 叫停时还活着的 Run 记为等核实退出（P4-21）。 */
  markExitPending(runId: string): void;
  /** 等核实的 Run 记下核实结果（P4-21），只记一次；不在等核实的返回空。tracked 是追踪到的进程数。 */
  setExitState(runId: string, state: 'exited' | 'unverified', reason?: string, tracked?: number): PersistentEvent[];
  /** 执行器根进程的创建时间（P4-21 补强，启动后马上记）。 */
  setRootStartedAt(runId: string, startedAt: string): void;
  /** 叫停时的进程快照（每次采集后整份覆盖）。 */
  setExitTree(runId: string, tree: RunExitTree): void;
  getExitTree(runId: string): RunExitTree | null;
  /** 上次的执行器还在、锁着目录（P6-03），和叫停时的快照放在同一列；null 是解开。 */
  setOldLock(runId: string, lock: StoredOldRunLock | null, reason?: string): PersistentEvent[];
  /** 还锁着的，启动时读一次。 */
  oldLocks(): { runId: string; lock: StoredOldRunLock }[];
  /** 这一轮结束时随进程树被结束的进程（AU-14，runs.leftover）；没有的不记。 */
  setLeftover(runId: string, processes: LeftoverProcess[]): void;
  getLeftover(runId: string): LeftoverProcess[] | null;
  transitionRun(id: string, expectedVersion: number, to: RunStatus, reason?: string, code?: RunEndCode): Change<RunRecord>;
  requestApproval(input: NewApproval): Change<ApprovalRecord>;
  /** 交给协调助手判断，或回到你这里（to 为 null）；只改还在等待的，已处理的返回 undefined。 */
  routeApproval(id: string, to: 'coordinator' | null, reason?: string): Change<ApprovalRecord> | undefined;
  approvalsOfGroup(groupId: string): ApprovalRecord[];
  pendingApprovalsOfWorkspace(workspaceId: string): ApprovalRecord[];
  getApproval(id: string): ApprovalRecord | undefined;
  cancelPendingApprovals(runId: string): Change<ApprovalRecord[]>;
  expiredApprovals(): ApprovalRecord[];
  decideApproval(id: string, expectedVersion: number, status: Exclude<ApprovalStatus, 'pending'>, via: ApprovalChannel): Change<ApprovalRecord>;
  /** 协调助手判断时给的一句话依据（团队动态里显示「谁批准了、为什么」）。 */
  noteApproval(id: string, note: string): void;
  /** 协调助手转给你时补的背景和建议（AU-06）；只改还在等待的，没给的保留宿主写的。 */
  explainApproval(id: string, fields: { background?: string | undefined; suggestion?: string | undefined }): void;
  /** 记下批准后的实际结果（AU-06）；只改还在等结果（outcome = pending）的，已经有结果的返回 undefined。 */
  settleApproval(id: string, outcome: Exclude<ApprovalOutcome, 'pending'>, text: string): Change<ApprovalRecord> | undefined;
  /** 这个 Run 里批准了、还在等结果的审批。 */
  awaitingOutcome(runId: string): ApprovalRecord[];
  saveResult(result: NewRunResult): Change<RunResultRecord>;
  getResult(runId: string): RunResultRecord | undefined;
  /** 用户的验收或退回；审阅助手的结论带 reviewer（交结论的审阅 Run 与被审的 SHA），每次审阅 Run 只收一份。 */
  /** by：PalDock 按检查结果自动退回时写 host（4.7 第 1 条）。 */
  addReview(runId: string, decision: ReviewDecision, note: string | null, reviewer?: { runId: string; commitSha: string | null; requirementMet: boolean }, by?: 'host'): Change<RunReviewRecord>;
  /** 针对某次工作 Run 的验收与审阅结论，按时间。 */
  reviewsOfRun(runId: string): RunReviewRecord[];
  /** 某次审阅 Run 交的结论。 */
  reviewOf(reviewerRunId: string): RunReviewRecord | undefined;
  /** 子任务被审阅助手退回过几次（自动返工的轮数）。 */
  autoReworkCount(subtaskId: string): number;
  /** 不是你做的退回（审阅助手、PalDock、协调助手），按先后；到上限时列出每一轮。 */
  autoReworks(subtaskId: string): { note: string | null; decidedBy: DecidedBy | null }[];
  /** messages: false 时不读输出正文（列表、计划详情用）。 */
  runDetails(subtaskId: string, options?: { messages?: boolean }): RunDetail[];
  /** 一次 Run 及其证据和输出（任务详情里点开折起的那次）。 */
  runDetail(runId: string): RunDetail | undefined;
  /** 不改变状态、只需让用户知道的情况（未识别的请求、恢复失败、输出截断）。 */
  addNotice(runId: string, code: RunNoticeCode, detail: string): PersistentEvent;
  /** Run 结束时记下用量（只写一次）；执行器不报告时不调用。 */
  recordUsage(runId: string, usage: RunUsageRecord): void;
  getUsage(runId: string): RunUsageRecord | undefined;
  /** 这个原生会话跑了几轮、累计 token（输入 + 输出 + 缓存，和角色会话轮换同一个口径）；没上报用量的轮按 0。 */
  threadUsage(nativeThreadId: string): { turns: number; tokens: number };
  /** 这个任务从 since 起的每一轮（算额度、时间、轮数用）；没上报用量的 tokens 为 0。 */
  spendOfTask(taskId: string, since: string): TaskSpendRows;
  /** 这个任务里批准过的远程变更（决定 85），按先后：续做、再来问时看上一次有没有做成。 */
  remoteChangesOfTask(taskId: string): ApprovalRecord[];
  /** 交接记录每次 Run 只收一份；已有时抛 conflict。 */
  submitHandoff(runId: string, summary: string, notes: string | null, goalMet: boolean | null): Change<RunHandoffRecord>;
  getHandoff(runId: string): RunHandoffRecord | undefined;
}

export interface TaskSpendRows {
  runs: { id: string; startedAt: string; endedAt: string | null; endCode: RunEndCode | null; tokens: number }[];
  /** 等审批的时段（还在等的 to 为 null）。 */
  waits: { runId: string; from: string; to: string | null }[];
}

/** 审计日志：只追加，不写他说的原话（记消息编号）。actor 是调用者（例如 run:<id>），result 是 ok 或拒绝原因。 */
export interface AuditPort {
  append(actor: string, action: string, target: string | null, result: string): void;
  /** 以前的审计里引用着他说的话，抹掉（清除个人数据时）；删对话时存储那边自己抹。 */
  forgetQuotes(): void;
  /** 某个执行者（`run:<id>`）的某类记录，按时间顺序（团队动态用）。 */
  ofActor(actor: string, action: string, limit?: number): AuditEntry[];
  /** 某个执行者对某个对象的几类记录，从 since 起，新的在前（项目管家近况用）。 */
  ofTarget(actor: string, actions: readonly string[], target: string, since: string, limit?: number): (AuditEntry & { id: number; action: string })[];
}

export interface AuditEntry {
  at: string;
  target: string | null;
  result: string;
}

/** 助手角色设置与按项目的执行器覆盖。 */
export interface AgentStorePort {
  listProfiles(): AgentProfileRecord[];
  getProfile(role: AgentRole): AgentProfileRecord | undefined;
  /** 改执行器时模型一起改（模型属于执行器）；model 为 null 跟随执行器默认。 */
  setExecutor(role: AgentRole, expectedVersion: number, executor: Executor, model?: string | null): Change<AgentProfileRecord>;
  listOverrides(workspaceId: string): AgentOverrideRecord[];
  /** executor 为 null 时取消覆盖。 */
  setOverride(workspaceId: string, role: AgentRole, executor: Executor | null, model?: string | null): Change<AgentOverrideRecord | null>;
  /** 角色在某个项目里实际用的执行器：项目覆盖优先，否则角色默认。 */
  resolveExecutor(workspaceId: string, role: AgentRole): Executor | undefined;
  /** 角色在项目里实际用的执行器和模型（项目覆盖整组优先）。 */
  resolveAgent(workspaceId: string, role: AgentRole): { executor: Executor; model: string | null } | undefined;
}

export interface NewChannelAction {
  conversationId: string;
  kind: ChannelActionKind;
  targetId: string;
  /** 目标（审批、子任务）在下发卡片时的版本；点击时按它做先到者为准。 */
  targetVersion?: number | null;
  payload?: string | null;
  ttlMs: number;
}

/** 待升级的审批及其所在项目的远程审批等级、任务标题。 */
export interface EscalationCandidate {
  approval: ApprovalRecord;
  remoteApprovalLevel: RemoteApprovalLevel;
  workspaceName: string;
  taskId: string;
  taskTitle: string;
}

export interface ChannelStorePort {
  upsertAccount(address: ChannelAddress, externalId: string, displayName: string): ChannelAccountRecord;
  getAccount(id: string): ChannelAccountRecord | undefined;
  listAccounts(): ChannelAccountRecord[];
  setAccountStatus(id: string, expectedVersion: number, to: ChannelAccountStatus): Change<ChannelAccountRecord>;
  upsertConversation(address: ChannelAddress, ownerAccountId: string | null, title: string): ConversationRecord;
  getConversation(id: string): ConversationRecord | undefined;
  listGroups(): ConversationRecord[];
  activeDirectConversations(): ConversationRecord[];
  setConversation(id: string, expectedVersion: number, settings: { groupAllowed: boolean; defaultWorkspaceId: string | null }): Change<ConversationRecord>;
  setCurrentTask(conversationId: string, taskId: string | null): void;
  conversationsFocusedOn(taskId: string): ConversationRecord[];
  /** 外部会话对应的主会话（只写一次）。 */
  setMainSession(conversationId: string, sessionId: string): ConversationRecord | undefined;
  /** /switch（P4-07）：改成另一个主会话，默认项目跟着改。那个会话已连着别的外部会话时返回 undefined。 */
  switchMainSession(conversationId: string, sessionId: string, workspaceId: string): ConversationRecord | undefined;
  /** 主会话对应的外部会话（协调助手的回复要发回去）。 */
  conversationOfMainSession(sessionId: string): ConversationRecord | undefined;
  /** 本会话里平台消息 ID 对应的已发卡片主题（引用回复用）。 */
  subjectOfMessage(conversationId: string, messageRef: string): string | undefined;
  /** 待升级的计划确认卡片及其项目的远程审批等级。 */
  planEscalationCandidates(): { plan: PlanRecord; remoteApprovalLevel: RemoteApprovalLevel; workspaceName: string; taskTitle: string }[];
  markPlanEscalated(planId: string, channels: ChannelProvider[]): PersistentEvent | undefined;
  /** 任务结束时清掉所有以它为当前任务的会话。 */
  clearCurrentTask(taskId: string): void;
  openPairing(
    account: ChannelAccountRecord,
    conversationId: string,
    ttlMs: number,
    maxPending: number,
  ): { code: string; events: PersistentEvent[] } | undefined;
  listPairings(): PairingRecord[];
  decidePairing(code: string, approve: boolean): Change<{ account: ChannelAccountRecord; conversationId: string }>;
  createAction(input: NewChannelAction): ChannelActionRecord;
  useAction(token: string, conversationId: string): ChannelActionRecord | undefined;
  /** 这个会话里的按钮，用过的、作废的也给（只拿来说清楚为什么点了没用）。 */
  action(token: string, conversationId: string): ChannelActionRecord | undefined;
  voidActions(targetId: string): number;
  /** 目标以 prefix 开头、还能点的按钮，先建的在前。 */
  pendingActions(prefix: string): (ChannelActionRecord & { createdAt: string })[];
  listSettings(): ChannelSettingsRecord[];
  updateSettings(provider: ChannelProvider, expectedVersion: number, enabled: boolean, proxyUrl: string | null): Change<ChannelSettingsRecord>;
  getCursor(provider: ChannelProvider, account: string): string | undefined;
  setCursor(provider: ChannelProvider, account: string, cursor: string): void;
  escalationCandidates(): EscalationCandidate[];
  approvalContext(approvalId: string): EscalationCandidate | undefined;
  markEscalated(approvalId: string, channels: ChannelProvider[]): PersistentEvent | undefined;
  audit(aggregateId: string, provider: ChannelProvider, reason: InboundRejection): PersistentEvent;
}

/** 待投递的出站卡片。 */
export interface OutboxItem {
  id: number;
  provider: ChannelProvider;
  conversationId: string;
  subject: string | null;
  card: Card;
  attempts: number;
  /** 放进来的时刻。 */
  createdAt: string;
}

/** 结果不明的一条：平台可能收到了，回应没回来。 */
export type UnsureItem = Pick<OutboxItem, 'id' | 'provider' | 'subject' | 'card' | 'createdAt'>;

export interface OutboxPort {
  /** subject 非空时：同一会话里该主题已有卡片就更新它，否则发新卡片。 */
  enqueue(provider: ChannelProvider, conversationId: string, card: Card, subject?: string | null): number;
  /** 最早到期的一条。maxDelayMs：最长的重试间隔，缺省一天（到期时刻更远的是时钟往回调过，算到期）；paused 里的渠道先不发。 */
  claimDue(maxDelayMs?: number, paused?: readonly ChannelProvider[]): OutboxItem | undefined;
  /** 渠道好了：等着重试的都算到期，按原来的次序发。返回有几条。 */
  resume(provider: ChannelProvider): number;
  /** 放进来超过 keepMs 还没发出去的一律失败，返回这几条。 */
  expire(keepMs: number): OutboxItem[];
  /** 主题以 prefix 开头、还排着的有哪些（按先后，不重复）。 */
  waiting(prefix: string): string[];
  /** 把这个主题确定没发出去的撤回来；正在发、发到了、结果不明的不动，返回 undefined。 */
  takeBack(subject: string): OutboxItem | undefined;
  /**
   * 清除个人数据时（P6-07）：主题以这些前缀开头、还排着的不发了；所有有了结果的卡片抹掉正文，行和状态留着
   * （不确定到没到的留标题）。返回抹了几张。
   */
  forget(prefixes: readonly string[]): number;
  /**
   * 结果不明、也没有别的迹象说明到了的（先来的在前）：withinMs 之内的，只看最近几千条。回执那种一直在更新的状态卡片不算；
   * 同一个主题在同一个聊天里已经有发到的卡片、又发过新的，不算。
   */
  unsure(withinMs: number): UnsureItem[];
  messageRef(conversationId: string, subject: string): string | undefined;
  /** 这个会话里该主题的卡片已发出或在待发队列里。 */
  hasSubject(conversationId: string, subject: string): boolean;
  markSent(item: OutboxItem, messageRef: string): void;
  /** counted：算不算试过一次（没连上平台的不算）。 */
  markRetry(id: number, delayMs: number, error: string, counted: boolean): void;
  markFinal(id: number, status: 'unknown' | 'failed', error: string): void;
  /** 渠道停用：待发送的一律失败，不在重新启用时补发。 */
  failPending(provider: ChannelProvider, error: string): number;
  /** 这个会话里该主题最近一张卡片的投递状态（没有时 undefined）。 */
  subjectStatus(conversationId: string, subject: string): 'pending' | 'sending' | 'sent' | 'failed' | 'unknown' | undefined;
  /**
   * 这个会话里该主题只留最后一行：较早的已发出的、被同主题新卡片取代的删掉（AU-15 回执收起时用）。
   * 平台拒绝、结果不明、还在发的留着。返回删了几行。
   */
  pruneSubject(conversationId: string, subject: string): number;
}

export interface InboxPort {
  accept(queue: string, eventId: string, conversationKey: string, payload: string): boolean;
  claim(leaseMs: number): { queue: string; eventId: string; conversationKey: string; payload: string; attempts: number } | undefined;
  finish(queue: string, eventId: string, outcome: 'done' | 'rejected'): boolean;
  /** 过一会儿再处理：占着位子，同一会话后面的都等它。 */
  defer(queue: string, eventId: string, delayMs: number): void;
  /** 这个会话里还没处理完的有几条。 */
  openCount(conversationKey: string): number;
  /** 这个会话里收了还没处理的，按次序；except 是现在到的和手上正在处理的。 */
  waiting(conversationKey: string, except: readonly string[]): { queue: string; eventId: string; payload: string }[];
  /** 还没处理完（没被作废）。 */
  isOpen(queue: string, eventId: string): boolean;
}

/** 使用者档案（AU-20）：用户自己写的，拼在每个助手说明的末尾；全局一份。 */
export interface UserProfile {
  body: string;
  updatedAt: string;
}

export interface UserProfileStorePort {
  /** 没有档案时 null。 */
  get(): UserProfile | null;
  /** 存空白 = 恢复为空（删掉），返回 null。 */
  set(body: string): UserProfile | null;
}

/** 按项目、按助手的提示词（AU-21）：用户写的三段，拼在基础运行约定和使用者档案后面；三段都空 = 和没有时逐字相同。 */
export interface RolePromptParts {
  duty: string;
  habits: string;
  reporting: string;
}

export interface RolePrompt extends RolePromptParts {
  workspaceId: string;
  role: string;
  /** 每存一次加 1。 */
  version: number;
  updatedAt: string;
}

export interface RolePromptInput extends RolePromptParts {
  workspaceId: string;
  role: string;
  /** 看到的版本；还没有这一行时 0。对不上抛 conflict。 */
  expectedVersion: number;
}

export interface RolePromptStorePort {
  get(workspaceId: string, role: string): RolePrompt | null;
  set(input: RolePromptInput): RolePrompt;
}

export interface AttentionOptions {
  judging?: boolean;
}

export interface StorePort {
  tasks: TaskStorePort;
  runs: RunStorePort;
  agents: AgentStorePort;
  plans: PlanStorePort;
  merges: MergeStorePort;
  coordinator: CoordinatorStorePort;
  autoDecisions: AutoDecisionStorePort;
  audit: AuditPort;
  messages: {
    /** sentAt：他是什么时候说的（从手机来、过后才收到的话）；没给就是现在。 */
    append(sessionId: string, role: MessageRole, body: string, runId?: string | null, channel?: ChannelProvider | null, source?: string | null, speaker?: string | null, taskId?: string | null, sentAt?: string | null): Change<MessageRecord>;
    get(id: number): MessageRecord | undefined;
    /** 某次 Run 写下的消息（按顺序）。 */
    ofRun(runId: string): MessageRecord[];
    /** 记到这个任务上的话（AU-02 b 段，按顺序）。 */
    ofTask(taskId: string): TaskMessage[];
    /** 协调助手这一轮的回复该记到哪个任务上；不该记时为 null。 */
    replyTaskOf(runId: string): string | null;
    /** 这个对话里记了哪些任务的任务群发言。 */
    tasksOfSession(sessionId: string): string[];
    /** 从什么时候起开始把话记到任务上（迁移 046 的时间）。 */
    taskTrackingSince(): string | null;
    /** FTS5（trigram）检索，短查询退回 LIKE。 */
    search(query: string, limit: number): MessageRecord[];
  };
  attention: {
    /** judging：算上等你判定的 @（AU-10，评估开关开着时由调用方传 true）。 */
    list(options?: AttentionOptions): AttentionItem[];
    /** 在等你的对话（会话 id）：有没答的提问，或它提出的任务有待批审批、卡住、等你决定、执行状态待确认、等确认的计划。 */
    waitingSessions(options?: AttentionOptions): string[];
    markRead(kind: AttentionKind, itemId: string): void;
  };
  channels: ChannelStorePort;
  outbox: OutboxPort;
  inbox: InboxPort;
  roleSessions: RoleSessionStorePort;
  projectSettings: ProjectSettingsStorePort;
  grants: GrantStorePort;
  git: GitStorePort;
  /** 工作树清理（P4-17）。 */
  cleanups: CleanupStorePort;
  questions: QuestionStorePort;
  focus: FocusStorePort;
  externalClients: ExternalClientStorePort;
  agentRequests: AgentRequestStorePort;
  dispatches: DispatchStorePort;
  /** 任务要求的各个版本（AU-00 起）。 */
  requirements: RequirementStorePort;
  kickoffs: KickoffStorePort;
  /** 托管进程（AU-14）。 */
  processes: HostedProcessStorePort;
  /** 宿主代存的文件（save_output）。 */
  outputs: SavedOutputStorePort;
  /** 「需要你做」卡片（E1）。 */
  userActions: UserActionStorePort;
  /** 个人待办和提醒（P5 第一片）。 */
  todos: TodoStorePort;
  /** 个人偏好（P5 第二片）。 */
  preferences: PreferenceStorePort;
  /** 项目记忆在 PalDock 这边的来源、队列、墓碑、候选（P5-12）。 */
  memory: MemoryStorePort;
  inspection: InspectionStorePort;
  /** 简报、离开记录、免打扰开始时的快照、助手设置（P5 第四片）。 */
  briefs: BriefStorePort;
  /** 运行快照（AU-03）。 */
  launches: RunLaunchStorePort;
  /** 任务群成员（AU-04）。 */
  members: MemberStorePort;
  /** 群里 @ 成员的投递记录（AU-09）。 */
  mentions: MentionStorePort;
  usage: UsageStorePort;
  /** 外部渠道的回执卡片（AU-15）。 */
  receipts: ReceiptStorePort;
  /** 从备份恢复（P6-02）：作废排着的队列、记下恢复过。 */
  restores: RestoreStorePort;
  /** 使用者档案（AU-20）。 */
  userProfile: UserProfileStorePort;
  /** 按项目、按助手的提示词（AU-21）。 */
  rolePrompts: RolePromptStorePort;
  /** 多个写入合成一个事务（内层用 SAVEPOINT）。 */
  transaction<T>(fn: () => T): T;
  /** executors：对被打断的执行器知道什么。起过执行器、没核实退了的，和中断一起记成「还没核实」（oldLocks）。 */
  interruptActiveWork(reason: string, code?: RunEndCode, executors?: InterruptedExecutors): RecoveryReport;
  /** 记一条重启恢复事件。 */
  recordRecovery(item: Omit<RecoveryItem, 'at'>): PersistentEvent;
}
