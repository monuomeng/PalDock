import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AgentRole, errorKindOf, REMOTE_CHANGE_PURPOSE, runtimeErrorKind } from '@paldock/contracts';
import type {
  CheckCommand,
  McpServerSpec,
  Executor,
  WorkspaceAccess,
  ApprovalDecision,
  ApprovalKind,
  ApprovalRecord,
  EphemeralEvent,
  GrantOp,
  NewRunResult,
  PersistentEvent,
  RunRecord,
  RunSnapshotRecord,
  DispatchKind,
  DispatchRecord,
  DispatchOrigin,
  RunStatus,
  ReceiptWaitingFor,
  RuntimeQuestion,
  ToolActivityKind,
  RuntimeAdapter,
  RuntimeApprovalDecision,
  RuntimeApprovalRequest,
  RuntimeWrite,
  RuntimeEvent,
  RuntimeUsage,
  RuntimeRun,
  SteerAck,
  StorePort,
  SubtaskRecord,
  SubtaskStatus,
  TaskGrantScope,
  TaskRecord,
  TurnCheck,
  OldRunLock,
  RunEndCode,
  RunExitTree,
  RuntimeErrorKind,
  LeftoverProcess,
} from '@paldock/contracts';
import {
  REASON,
  ReasonError,
  runtimeLabel,
  checkCapability,
  deriveScope,
  grantEnforcementOf,
  grantOpFor,
  grantContent,
  grantPurpose,
  listOf,
  requestContent,
  gitAskContent,
  gitAskOf,
  remoteChangeContent,
  hasUpload,
  launchTarget,
  routeByGrant,
  scopeBrief,
  scopeFingerprint,
  isAutoApproved, isGitWrite, outOfScope, readonlyDelegateBlock, delegableShape, type ShapeStep, testCommandOf, P1_DEFAULTS,
  commandWords,
  protectedWriteHit,
  readOnlyCheck,
  readOnlyPaths,
  remoteChangeOf,
  REMOTE_CHANGE_TEXT,
  routeRead,
  runMachine,
  subtaskMachine,
  taskKey,
  toLf,
  type OperationKind,
  type ReadRoute,
  type ReceiptActivity,
  type WorkProgress,
} from '@paldock/domain';
import { describe, isInsideReal, relativeReal } from '@paldock/platform';
import { contentDigest } from './attribution.js';
import type { GitOpsService } from './git-ops.js';
import type { OldRuns, StillThere } from './old-runs.js';
import { runCheck } from './check-runner.js';
import {
  addWorktree,
  branchAndHead,
  branchCommit,
  changedFiles,
  commitStaged,
  git,
  gitDirOf,
  headCommit,
  indexTree,
  protectedPathsOf,
  readHeadRef,
  registeredWorktrees,
  snapshotTree,
  treeDiffStat,
  stageAndDiffStat,
  treeChangedFiles,
  workingDiffStat,
  revertedPatchFile,
} from './git.js';
import { accessOf, isSolo, modeOf, runPolicy, worksInProject, type RunPolicy } from './project-policy.js';
import { redact } from './redact.js';

/** 执行器的审批请求里给人看的文字先脱敏（说明、命令原文、细节、执行器自述）。 */
function redactRequest(request: RuntimeApprovalRequest): RuntimeApprovalRequest {
  return {
    ...request,
    summary: redact(request.summary),
    ...(request.command !== undefined ? { command: redact(request.command) } : {}),
    ...(request.detail !== undefined ? { detail: redact(request.detail) } : {}),
    ...(request.reason !== undefined ? { reason: redact(request.reason) } : {}),
  };
}
import { operationOf, riskOf } from './risk.js';
import type { McpGateway } from './mcp-gateway.js';
import { MEMORY_LATE, MEMORY_WAIT_MS, type MemoryService } from './memory-service.js';
import { CORRECTION_PROMPT, continuedPrompt, HOSTED_HINT, roleTurnPrompt, workBrief } from './prompts.js';
import { instructionsFor } from './role-prompts.js';
import { RoleSessionPool, type RoleSessionLease } from './role-sessions.js';
import { nodeOf } from './task-graph-scheduler.js';
import { READONLY_CHANGED, REVIEW_COPY_CHANGED_RESULT, REVIEW_COPY_ESCAPED_RESULT } from './team-timeline.js';
import { coordinatorMember, memberOfDispatch } from './members.js';
import { moveSubtask, settleTask } from './transitions.js';
import { errorText as sharedErrorText, waitAtMost } from './util.js';
import { landingSession } from './landing-session.js';
import { firstSnapshot, realProcessOps, rootStartedAt, verifyAndKill, type ProcessOps } from './exit-check.js';
import { HOST_SOURCE } from './stop-service.js';
import { isSensitiveFor, SENSITIVE_GIT } from './sensitive-path.js';
import { claimMismatch, MISMATCH_SOURCE } from './claim-check.js';
import { isPersonalSpace } from './personal-space.js';
import { evalOn } from './coordinator-eval.js';
import { commandLine } from './hosted-processes.js';
import { copyChanges, copyGitDenied, createReviewCopy, removeReviewCopy, REVIEW_COPY_CHANGED, REVIEW_COPY_EDIT_DENIED, REVIEW_COPY_ESCAPED, REVIEW_COPY_GIT_DENIED, ignoredChanges, outsideChanges, watchOutside, type OutsideBaseline, type ReviewCopy } from './review-copy.js';
import { CLOSING_NOTE, limitHits, nearLimit, limitNote, limitReason, limitState, markLimit, repeatedChange, taskSpend, unclearChangesNote } from './run-limits.js';
import { coordinatorReadOnly } from './coordinator-readonly.js';

/**
 * 只读角色（调研、审阅）的 Claude 命令里，不是宿主判定只读、也不是跑测试的那些怎么处理（Willem 2026-12-04 09:46Z 选定「按授权走」，默认生效，不跟评估开关）：
 * grant = 按项目授权走（命令当改文件算；能代批的交协调助手，否则问你；审阅没有任务授权，一律问你）；ask_user = 一律问你。
 */
const READONLY_ROLE_OTHER_COMMANDS: 'grant' | 'ask_user' = 'grant';

/** 单人模式里这一轮启动的进程随这一轮结束被结束时，宿主在对话里说的一句（AU-14，监督线程选 B）。 */
export const SOLO_LEFTOVER_HINT = '这一轮启动的进程随这一轮结束被结束了；要一直运行，请在项目设置里改用团队模式，由 PalDock 托管';

/**
 * 跑测试的命令（testCommandOf），带 cd 的要 cd 到这一轮自己的工作目录 own 之内（按真实路径，相对路径从 base 算）才算
 * （2026-12-10 第四次探针之后放宽，开关外面的宿主规则：审阅那一轮 `cd 项目目录 && npm run test:report; echo EXIT=$?` 问了你）。
 */
function runsTestsIn(command: string, own: string, base: string): boolean {
  const shape = testCommandOf(command);
  if (!shape) return false;
  if (shape.cd === null) return true;
  // 目录要存在：isInsideReal 对不存在的路径按最近的存在的上级算，目录都不存在时问一下
  const target = resolve(base, shape.cd);
  return !!statSync(target, { throwIfNoEntry: false })?.isDirectory() && isInsideReal(own, target);
}

/**
 * 决定 83 的形状（delegableShape）在自己的目录 own 里成立：从 base 起按顺序走，cd 的目录要真实存在、在 own 之内（之后从它算），
 * 脚本文件、文本工具的文件操作数（决定 84）要真实存在、是文件、真实路径在 own 之内（符号链接指到外面的不算）；有一步不成立返回 false（问你）。
 */
function shapeInOwnDir(steps: ShapeStep[], own: string, base: string): boolean {
  let dir = base;
  const fileInside = (path: string) => {
    const target = resolve(dir, path);
    return !!statSync(target, { throwIfNoEntry: false })?.isFile() && isInsideReal(own, target);
  };
  for (const step of steps) {
    if (step.kind === 'script' && !fileInside(step.path)) return false;
    if (step.kind === 'text' && !step.files.every(fileInside)) return false;
    if (step.kind !== 'cd') continue;
    const target = resolve(dir, step.dir);
    if (!statSync(target, { throwIfNoEntry: false })?.isDirectory() || !isInsideReal(own, target)) return false;
    dir = target;
  }
  return true;
}

/** 只读的请求：只读工具（带读路径），或每一句都只读的命令（AU-16 个人空间用）。 */
function readsOnly(request: RuntimeApprovalRequest): boolean {
  // 读工具的请求：只带要读的路径，没有命令、要改的文件、写入范围（收紧：混着写的不算只读）
  const writesNothing = !request.command && !request.paths?.length && !request.writes?.length && !request.fileSystem?.write.length && !request.fileSystem?.unresolvedWrite.length;
  if (request.readPaths?.length && writesNothing) return true;
  return request.kind === 'command' && readOnlyCheck(request.command ?? '').kind === 'readonly';
}

/**
 * 这一轮结束时还活着的进程里，哪些是执行器启动、将随它被结束的（AU-14）。排除：根进程；MCP 桥和它的子进程；
 * 桥的祖先（就是执行器自己的进程链，例如 cmd → node → codex.exe）；Windows 的控制台宿主 conhost.exe。
 * 只有进程名可看：用户自己配的其他 MCP 服务器也会被算进来（findings 记了）；没有桥时执行器链也分不出来。
 */
export function leftoverOf(members: RunExitTree['members'], root: number, bridges: ReadonlySet<number>): LeftoverProcess[] {
  const parent = new Map(members.map((m) => [m.pid, m.ppid]));
  const chain = (pid: number): number[] => {
    const up: number[] = [];
    for (let cur: number | undefined = pid; cur !== undefined && up.length < 64; cur = parent.get(cur)) up.push(cur);
    return up;
  };
  const executor = new Set([root, ...[...bridges].flatMap((b) => chain(b).slice(1))]);
  return members
    .filter((m) => !executor.has(m.pid) && !/^conhost\.exe$/i.test(m.name) && !chain(m.pid).some((p) => bridges.has(p)))
    .map(({ pid, name, startedAt }) => ({ pid, name, startedAt }));
}

export type Limits = typeof P1_DEFAULTS;

export interface SupervisorDeps {
  store: StorePort;
  /**
   * 各执行器的适配器，按名字（codex、claude）索引。子任务按角色在项目里的执行器选用（项目覆盖优先），
   * 启动前做能力检查；只有一个适配器时（测试、离线模拟）所有角色都用它，不做检查。
   */
  runtimes: Readonly<Record<string, RuntimeAdapter>>;
  /** MCP 桥：每次 Run 签发一次性令牌并把桥作为这次会话的 MCP 服务器注入；缺省时不注入（测试）。 */
  mcp?: { gateway: McpGateway; server(token: string): McpServerSpec };
  /** 角色会话轮换阈值（测试里调小）；缺省按 P3_DEFAULTS。 */
  roleSessionLimits?: { roleSessionMaxTurns: number; roleSessionMaxTokens: number };
  dataRoot: string;
  publish(events: PersistentEvent[]): void;
  publishEphemeral(event: EphemeralEvent): void;
  log(message: string): void;
  limits?: Partial<Limits>;
  /** 提交 / 推送 / 合并卡片（暂存区保护在 Run 结束时提出「保留 / 恢复」卡片）；缺省时只暂停、不出卡片（测试）。 */
  gitOps?: () => GitOpsService | undefined;
  /** 非敏感的项目外只读交给协调助手判断（2026-11-26 已定）；缺省时都交给你。 */
  coordinatorApprovals?: boolean;
  /**
   * 专业助手要问你（AskUserQuestion，2026-11-27 实测）：转到提出这个任务的对话，当作待答问题（不是审批）。
   * 返回 false 表示没有可以问你的对话，执行器按最稳妥的理解继续。缺省时一律答不了。
   */
  askUser?: (input: { runId: string; nativeRequestId: string; text: string }) => boolean;
  /** 列进程、结束单个进程（P4-21 补强，测试替换成构造的进程表）；缺省用 platform 的实现。 */
  processes?: ProcessOps;
  /** 执行器回报插话走到哪一步（AU-09）：交给投递服务记到 mentions 上。 */
  onSteerStatus?: (runId: string, mentionId: string, status: 'read' | 'handled' | 'unknown') => void;
  /**
   * 开工时要带上的话（AU-09 3b：排着的 @ 在这一轮的开头交给它）：Run 建好、起执行器之前问一次，返回的文字接在这一轮的说明后面。
   * 投递服务在这里把那几条记成「发送中」并指向这次 Run。
   */
  startNotes?: (run: RunRecord) => string | undefined;
  /** 项目记忆（P5-12）：成员那一轮的「项目背景」按任务目标查；缺省时背景照旧「无」。 */
  memory?: () => Pick<MemoryService, 'background'> | undefined;
  /** 等项目背景最多等多久（缺省 MEMORY_WAIT_MS；测试里调小）。 */
  memoryWaitMs?: number;
  /** 答复轮正常结束：最后的回复交给投递服务，记进任务群（AU-09 3b）。 */
  onReplyFinished?: (runId: string, finalMessage: string | null) => void;
  /** 这一步的 Run 让出来了（收尾做完、不在跑了）：投递服务把这一步排着的 @ 再走一次。 */
  onRunReleased?: (subtaskId: string) => void;
  /** 任务到了上限停下来（run_limits）：在提出它的对话里说一声做到哪；缺省时不说（测试）。 */
  onLimitReached?: (taskId: string, text: string) => void;
  /** 这一步从头开工的整份提示词（调度器的 promptFor）：打断时还没有原生会话、续不上换了新会话时用；缺省时只有纠偏说明（测试）。 */
  fullPrompt?: (subtask: SubtaskRecord) => string;
  /** 没退干净的执行器锁着的目录和步骤（P6-03）：排队等；叫停后核实不了的也锁上。缺省时没有锁（测试）。 */
  oldRuns?: Pick<OldRuns, 'lockOn' | 'lockOfStep' | 'hold' | 'settle' | 'goOnNote'>;
  /** PalDock 的版本，记在每次 Run 的快照上（P6-14）；缺省时不记（测试）。 */
  appVersion?: string;
}

/** 这一步正在跑的 Run（AU-09 投递时选插话方式）。 */
export interface LiveRunInfo {
  runId: string;
  memberId: string | null;
  runtime: string;
  purpose: RunRecord['purpose'];
  /** 执行器开好了、没在停。 */
  ready: boolean;
}

/** 一次 Run 的提示词与原生会话：续做或退回重做时沿用 thread，重新开始时不带。 */
export interface RunPlan {
  prompt: string;
  /** 角色说明：只在新建原生会话时发（见 RunStartRequest.instructions）。 */
  instructions?: string;
  threadId?: string;
  /** 提示词只写了接着做什么，这一步的目标在 threadId 那个会话里：实际用的不是那个会话时，宿主在前面补上整份节点提示词。 */
  continues?: boolean;
  resumesRunId?: string;
  /**
   * 审阅 Run：在给定的审阅会话里以审阅角色运行，不改子任务状态（子任务停在 review），不收集证据；
   * 结论由审阅助手经 MCP 交，闸门在 Run 结束后处理。
   */
  review?: { sessionId: string; role: AgentRole };
  /**
   * 开工会那一轮（AU-13，和 review 一起给，role 是成员的角色）：宿主按只读起、执行器来的审批一律拒绝、不问你，
   * 不改节点状态、不记派工、不占尝试次数，工作目录是节点已有的工作目录（还没有就用项目目录，不提前建 worktree）。
   */
  kickoff?: true;
  /**
   * 答复轮（AU-09 3b，和 review 一起给，role 是成员的角色）：成员这一步没有在跑、也不会自己开工时，续用它的角色会话起一轮只读的答复。
   * 只读由宿主定（命令按只读角色的规则，改文件一律拒绝），不改节点状态、不记派工、不占尝试次数；工作目录同开工会。
   */
  reply?: true;
  /** 宿主强制只读（「交给助手看看」那一轮，审 2b9b2f7 K6）：不管角色的隔离方式，和选「只读」时一样，也不占项目目录。 */
  readOnly?: true;
  /** 谁派的（P4-19 派工记录）；缺省按场景推断：审阅和计划节点的返工是闸门，计划节点是协调助手，其余是你。 */
  origin?: DispatchOrigin;
  /** 协调助手的进度唤醒（P4-19）：这一轮的回复不写进主对话，要告诉你时它调 notify_user。 */
  quiet?: boolean;
  /** 协调助手 / 代批席位的这一轮为什么被唤醒（触发方式和摘要），记进运行快照（AU-03）。 */
  wake?: string;
  /** 不经派工的回合挂哪个任务群成员（AU-04：代批席位的回合挂那个任务的协调助手）。 */
  memberId?: string;
  /** 这次派工的记录（监管器入队时填）：Run 起来后补上 Run ID。 */
  dispatchId?: string;
}

/** 正在执行的 Run：内存里只放控制所需的东西，事实都在库里。 */
interface LiveRun {
  run: RunRecord;
  subtask: SubtaskRecord;
  /** 启动时读一次；检查命令等在 Run 期间不变。 */
  task: TaskRecord;
  /** 这次 Run 的角色：工作 Run 是子任务的角色，审阅 Run 是审阅助手。 */
  role: string;
  /**
   * work：子任务的工作 Run；review：审阅 Run（子任务停在 review）；conversation：协调助手主会话的 Run
   * （对话任务的子任务一直是草稿，工作目录是项目根目录，不收集证据）。后两种都不改子任务和任务的状态。
   */
  mode: 'work' | 'review' | 'conversation';
  /** 开工会那一轮（mode 是 review，见 RunPlan.kickoff）。 */
  kickoff: boolean;
  /** 答复轮（mode 是 review，见 RunPlan.reply）。 */
  reply: boolean;
  /** 这次 Run 有过流式输出（没有时把最终回复记成一条消息）。 */
  spoke: boolean;
  /** 最近一条宿主事件（AU-15 回执卡片写「最近在：…」用，只在内存里）。 */
  activity?: { atMs: number; kind: ReceiptActivity };
  /** 正在跑的一条命令（执行器报了开始、还没报结束）：开始时间、最近一次有输出的时间（4.7 第 2 条，只在内存里）。 */
  command?: { sinceMs: number; outputMs: number | null } | undefined;
  /** 给模型服务的请求没成、执行器在自己重试（P6-14，只在内存里）；又有回应了就清掉。 */
  retry?: NonNullable<WorkProgress['retry']> | undefined;
  /** 执行器在问你（AskUserQuestion 已转到对话里、还没答）：从什么时候起（4.7 第 2 条）。 */
  askingSinceMs?: number | undefined;
  /** 这一轮用过 PalDock 工具以外的工具（读文件、跑命令、联网……）或请过批：只在内存里，P5 待办「只认你本人」那条判用。 */
  usedOtherTools?: true;
  /** 执行器开了这一轮（离开 starting）的时间：回执的「已用多久」从这里算，不含启动（AU-15）。 */
  runningAtMs?: number;
  worktree: string | undefined;
  handle: RuntimeRun | undefined;
  /** 拿到 handle 之前就要回复的审批（事件可能先于 start() 的返回值送达），拿到后补发。 */
  pendingReplies: [string, RuntimeApprovalDecision, string | undefined][];
  /** approvalId → 执行器请求 ID；回复时原样带回。 */
  approvals: Map<string, string>;
  output: string;
  flushTimer: NodeJS.Timeout | undefined;
  cancelRequested: boolean;
  /** 叫停时记下的结束原因；没给就是叫停。 */
  stopCode?: RunEndCode;
  /** 打断并纠偏（AU-09 第 6 条）：和叫停一样停这一轮、核实退出，但不取消这一步；核实退出后续用原会话开新一轮。 */
  correcting?: true;
  /** 任务到上限停下的（run_limits）：给人看的原因；和叫停一样停这一轮、核实退出，但这一步转阻塞、不取消。 */
  limited?: string;
  /** 到上限时停它出了错：隔一会儿再停一次。 */
  limitStopFailed?: boolean;
  /** 这一轮到现在的用量（执行器边跑边报；结束时报了总数的以那个为准）。 */
  usageSoFar?: RuntimeUsage;
  /** 执行器根进程的创建时间（启动后马上采集，身份 = PID + 创建时间）。 */
  rootIdentity?: Promise<string | null>;
  /** 叫停时、发中断前拍的第一份进程快照（P4-21 补强）。 */
  exitSnapshot?: Promise<RunExitTree>;
  /** 拍那份快照时，开始列进程的时刻（ISO）。 */
  exitSeenAt?: string;
  check: AbortController;
  /** 待审批的写文件请求带的内容（批准后记成写入证据）。 */
  writeRequests: Map<string, RuntimeWrite[]>;
  /** 观察到的、写到工作目录以外的路径（P4-20）：交付里写明「实际写到了哪里」。 */
  outsideWrites?: string[];
  /** 改文件审批要写的路径（AU-06）：执行器报告的写入把这些都写到了，这条审批才记成功。 */
  fileApprovals?: Map<string, { keys: string[]; paths: readonly string[] }>;
  /** 执行器请求 ID → 审批 ID：执行器回报命令 / 工具结果时对回审批（AU-06）。 */
  askedBy?: Map<string, string>;
  /** 这一轮执行器报告写过的路径（改文件审批对结果用，按 pathKey 归一）。 */
  written?: Set<string>;
  /** 计划节点和审阅的 Run 占用的角色会话（P1 / P2 单子任务和协调助手没有）。 */
  lease: RoleSessionLease | undefined;
  /** 项目设置算出的隔离方式和审批严格度（2026-11-26 已定，项目级助手设置）。 */
  policy: RunPolicy;
  /** 这次 Run 在项目目录里干活（同一项目同一时刻只有一个）。 */
  inProject: boolean;
  /** 在项目目录里干活时，开始时的工作区快照（tree）和分支、HEAD；结束快照记下后清掉 startTree 以外的部分。 */
  snapshot: { startTree: string; branch: string | null; head: string; ended: boolean; index: string } | undefined;
  /** 只读角色这一轮开始时工作区的快照（决定 83 的兜底对比，评估开关后面；没有 snapshot 的工作树方式才拍，见 watchReadonly）。 */
  readonlyBaseline?: string | undefined;
  /** 这一轮审阅在一次性副本里（review_copy，评估开关后面）：track 时定；副本建不出来、退回原来的目录时清掉。 */
  inCopy?: boolean;
  /** 建好的审阅副本；结束时比出改动、删掉。 */
  copy?: ReviewCopy | undefined;
  /**
   * 副本外面审阅前的样子（事后发现副本挡不住的写入）；shared：审阅期间有别的写入方在项目目录里干过活，项目目录的变化说不清是谁的。
   * baselines 为 null 是没拍成。
   */
  outside?: { baselines: OutsideBaseline[] | null; shared: boolean; since: string } | undefined;
  /** 审阅副本的改动已经比过（finishSucceeded 只比一次）。 */
  copyChecked?: boolean;
  /** 分支保护：开始时 HEAD 的内容（`ref: refs/heads/x`）、git 目录、停止监视的函数；检测到切换后为真。 */
  guard: { headRef: string; gitDir: string; stop: () => void; tripped: boolean } | undefined;
  /** 审批合并展示：这次 Run 当前这一组的编号和开始时间。 */
  approvalGroup: { id: string; at: number } | undefined;
  /** 这次 Run 的任务授权范围（P4-14 记录、P4-15 按它放行）；对话 Run 和审阅 Run 没有。 */
  grant?: TaskGrantScope;
  /** 进度唤醒的协调回合（P4-19）：输出不写进主对话。 */
  quiet?: boolean;
}

/** 比较路径用的键：按 cwd 解析成绝对路径；Windows 不分大小写。 */
const pathKey = (cwd: string, path: string): string => {
  const full = resolve(cwd, path);
  return process.platform === 'win32' ? full.toLowerCase() : full;
};

/** Run 结束时批准过、但没收到结果的审批写什么。 */
const UNREPORTED: Record<ApprovalKind, string> = {
  command: '执行器没有报告这条命令的退出码',
  file_change: '执行器没有报告写了哪些文件',
  permissions: '权限按请求给了这一轮，执行器没有报告用它做了什么',
  other: '执行器没有报告结果',
};

/** 审批带上的授权信息（P4-15）。 */
interface GrantAsk {
  op: GrantOp;
  /** 同范围指纹；没有的（决定 83 交协调助手判的只读角色命令）只能批这一次，不能记成本任务的例外。 */
  fingerprint: string | null;
  purpose: string;
  /** 没给的按请求类型写（requestContent）。 */
  content?: ReturnType<typeof grantContent>;
  toCoordinator: boolean;
}

/** 决定 83 交协调助手判的只读角色命令：审批第一屏的「为了什么」（转给你时你也看得到）。 */
const READONLY_COMMAND_PURPOSE = (who: string) => `${who}只读，这条命令不在 PalDock 认得的只读命令和测试命令里，交协调助手判断它会不会写文件、联网或碰项目外的路径`;

/** 提醒里最多列几个文件名。 */
const READONLY_CHANGED_SHOWN = 20;

/** 列文件名，最多 READONLY_CHANGED_SHOWN 个。 */
const listed = (files: readonly string[]): string => (files.length > READONLY_CHANGED_SHOWN ? `${files.slice(0, READONLY_CHANGED_SHOWN).join('、')} 等 ${files.length} 个` : files.join('、'));

/** review_copy.changed 的 target：两类分开列文件名。 */
function reviewCopyTarget(changes: { tracked: readonly string[]; added: readonly string[] }): string {
  return [changes.tracked.length > 0 ? `改了或删了已跟踪的文件：${listed(changes.tracked)}` : '', changes.added.length > 0 ? `新建：${listed(changes.added)}` : ''].filter(Boolean).join('；');
}

/** 算产物哈希时最多读这么大（更大的按没有哈希处理，指纹只看路径）。 */
const MAX_HASH_BYTES = 256 * 1024 * 1024;

/** 角色会话池的键和池大小（角色的 maxConcurrency）。 */
interface PoolSlot {
  key: { workspaceId: string; role: string; executor: string };
  max: number;
}

const TERMINAL_EVENTS = new Set<RuntimeEvent['type']>(['completed', 'failed', 'interrupted', 'disconnected']);
/** 退出时结束了执行器以后，最多等它带起来的进程多久。 */
const QUIT_CHECK_MS = 1_000;
const CANCELLED = '用户取消';
/** 打断并纠偏（AU-09 第 6 条）的几句原因。 */
const CORRECTING = '你打断了这一轮，要按你的纠偏接着做';
const CORRECTED = '打断后接着做：续用原会话，按你的纠偏说明';
const correctionUnverified = (note: string | null) => `打断后没能核实上一轮的执行器已经退出${note ? `（${note}）` : ''}，没有开新一轮，免得两轮同时改同一个目录。确认它停了再点恢复或重新开始`;

/** 两段话说的是不是同一件事：去掉空白、标点和 Markdown 记号后，一段包含另一段，或字符二元组重合 80% 以上。 */
export function nearlySame(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/[\s*`#>_~\-—，。、；：？！,.;:?!「」『』（）()【】\[\]"'“”‘’]/g, '');
  const x = norm(a);
  const y = norm(b);
  if (x.length === 0 || y.length === 0) return false;
  if (x.includes(y) || y.includes(x)) return true;
  const grams = (s: string) => new Set(Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2)));
  const [small, large] = x.length <= y.length ? [grams(x), grams(y)] : [grams(y), grams(x)];
  if (small.size === 0) return false;
  let shared = 0;
  for (const g of small) if (large.has(g)) shared++;
  return shared / small.size >= 0.8;
}

/** 专业助手的提问写成一条给你的问题：问题原文、选项（带编号和说明），可以回编号或直接写答复。 */
function askText(who: string, questions: readonly RuntimeQuestion[]): string {
  const blocks = questions.map((q, i) => {
    const head = `${questions.length > 1 ? `${i + 1}）` : ''}${q.header ? `【${q.header}】` : ''}${q.question}${q.multiSelect ? '（可多选）' : ''}`;
    const options = q.options.map((o, n) => `  ${n + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}`);
    return [head, ...options].join('\n');
  });
  return `${who}问你：\n${blocks.join('\n')}\n回复选项编号、选项文字，或直接写你的答复。`;
}
/** 叫停的时候执行器还没起：这一轮按取消收尾。 */
class StoppedBeforeStart extends Error {}

/** 一轮用了多少 token（输入 + 输出 + 缓存读写）。 */
const tokensOf = (u: Partial<Record<'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens', number | null>> | undefined): number => (u?.inputTokens ?? 0) + (u?.outputTokens ?? 0) + (u?.cacheReadTokens ?? 0) + (u?.cacheWriteTokens ?? 0);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const errorText = (error: unknown) => sharedErrorText(error, 500);

/** 这一轮发出去的各段（运行快照用，AU-03）：任务说明、工作方式、交接内容；resumed = 续用原生会话（角色说明不重新下发）。 */
interface SentParts {
  task: string;
  /** 项目背景（项目记忆查出来的那一段）；没有为 undefined。 */
  background: MemoryBackground | undefined;
  brief: string | undefined;
  handoff: string | null;
  resumed: boolean;
  /** 协调助手 / 代批席位这一轮为什么被唤醒（RunPlan.wake）。 */
  wake: string | undefined;
}

type MemoryBackground = NonNullable<Awaited<ReturnType<MemoryService['background']>>>;

/** 快照里的项目背景：项目记忆查出来的原样记下（来源写查询，审计只有编号，V14）；读不到写原因；没有记忆照旧「无」。 */
function backgroundSegment(background: MemoryBackground | undefined): { kind: 'background'; body: string | null; note?: string; source: string } {
  if (background && 'text' in background) return { kind: 'background', body: background.text, source: `项目记忆（查询：${background.query}）` };
  if (background) return { kind: 'background', body: null, note: `无（${background.unavailable}）`, source: '项目记忆' };
  return { kind: 'background', body: null, note: '无', source: '项目规则 / 上次确认单' };
}

/**
 * 快照里「这次为什么被唤醒」只记第一行（触发方式和那件事）：唤醒摘要里可能带卡片原文、整段用户消息，原文在「实际发出的全文」里。
 */
function wakeSegment(wake: string | undefined): { kind: 'wake'; body: string | null; note?: string } {
  if (!wake) return { kind: 'wake', body: null, note: '派工或你直接发起' };
  const [head = '', ...rest] = wake.trim().split('\n');
  return rest.length === 0 ? { kind: 'wake', body: head } : { kind: 'wake', body: head, note: '只记第一行，完整的唤醒内容在「实际发出的全文」里' };
}

/**
 * 执行器监管：启动 Run、把执行器事件写成状态与事件、处理审批与取消、断线后按 turn 核对、
 * Run 结束后收集证据。确定性规则都在这里，模型说「完成」只会让子任务进入待命中（等用户继续或结束）。
 */
export class RunSupervisor {
  /** 按 subtaskId 索引：同一子任务同时最多一次 Run。 */
  private readonly live = new Map<string, LiveRun>();
  private readonly queue: { subtaskId: string; taskId: string; plan: RunPlan }[] = [];
  private readonly limits: Limits;
  /** 交给协调助手判断的审批的时限（停止时清掉）。 */
  private readonly routeTimers = new Set<ReturnType<typeof setTimeout>>();
  private expiryTimer: NodeJS.Timeout | undefined;
  private limitTimer: NodeJS.Timeout | undefined;
  private stopping = false;
  /** 进行中的异步收尾（启动、证据收集、断线核对）；退出时等它们结束，避免在数据库关闭后写入。 */
  private readonly inflight = new Set<Promise<void>>();

  /** 角色会话池（2026-11-26 已定）：计划节点和审阅按（项目，角色，执行器）复用原生会话。 */
  readonly pool: RoleSessionPool;

  constructor(private readonly deps: SupervisorDeps) {
    this.limits = { ...P1_DEFAULTS, ...deps.limits };
    this.pool = new RoleSessionPool({
      store: deps.store,
      log: deps.log,
      archive: (executor, threadId) => this.adapter(executor)?.archiveThread?.(threadId),
      ...(deps.roleSessionLimits ? { limits: deps.roleSessionLimits } : {}),
    });
  }

  start(): void {
    this.pool.start();
    this.expiryTimer = setInterval(() => this.expireApprovals(), this.limits.expiryScanMs);
    this.expiryTimer.unref();
    if (evalOn('run_limits')) (this.limitTimer = setInterval(() => this.checkLimits(), this.limits.limitPollMs)).unref();
  }

  /**
   * 正常退出：结束所有执行器进程树和检查命令；状态由存储层的恢复程序统一置为 interrupted。
   * 返回核实过整棵进程树都退了的 Run；没在里面的，下次启动再核实（P6-03）。
   */
  async stop(): Promise<string[]> {
    this.stopping = true;
    clearInterval(this.expiryTimer);
    clearInterval(this.limitTimer);
    for (const timer of this.routeTimers) clearTimeout(timer);
    this.routeTimers.clear();
    this.queue.length = 0;
    // 已经结束、正在记这一轮留下的进程的：不等了，直接结束它们的进程树（不然进程还占着工作目录）；叫停过的先等第一份快照拍完（限时）
    const leaving = [...this.leaving.values()];
    for (const l of leaving) l.abort();
    await Promise.all(leaving.map((l) => l.end()));
    const exited = await Promise.all(
      [...this.live.values()].map(async (live) => {
        live.guard?.stop();
        this.flushOutput(live);
        live.check.abort();
        return (await this.quitRun(live)) ? [live.run.id] : [];
      }),
    );
    // 等后台步骤做完再让调用方关库；等的时候由事件新起的（例如叫停后的退出核实）也一并等，最多几轮
    for (let round = 0; round < 5 && this.inflight.size > 0; round++) await Promise.allSettled([...this.inflight]);
    this.live.clear();
    return exited.flat();
  }

  /**
   * 退出时结束一个执行器，返回是不是核实了整棵进程树都退了：先拍一份快照，它自己退了还不算，它跑的命令可能留着。
   * 只核实，不补杀；拍不到、到点还没看清的都算没核实。
   */
  private async quitRun(live: LiveRun): Promise<boolean> {
    const { handle } = live;
    if (!handle) return false;
    // 没有独立进程的（只在测试的模拟执行器里）按 dispose 返回算
    if (handle.pid === undefined) return handle.dispose().then(() => true);
    const tree = await (live.exitSnapshot ?? this.snapshot(live));
    await handle.dispose();
    const { exitSnapshotMs: ms, exitPollMs: pollMs } = this.limits;
    const checked = verifyAndKill(this.processes, tree, { deadline: Date.now() + QUIT_CHECK_MS, pollMs, rounds: 0, roundWaitMs: 0 });
    const done = await waitAtMost(checked, ms).catch((error) => this.deps.log(`quit check ${live.run.id} failed: ${errorText(error)}`));
    return !!done && !done.late && done.value.verdict.state === 'exited';
  }

  /**
   * 调用方已把子任务置为 queued；全局或所在任务的并发已满时排队。
   * 同一子任务（也就是同一助手会话）同时只有一次 Run：已在执行或排队的再次入队会被忽略。
   */
  enqueue(subtaskId: string, plan: RunPlan): void {
    const subtask = this.deps.store.tasks.getSubtask(subtaskId);
    if (!subtask) return this.deps.log(`subtask ${subtaskId} 不存在`);
    if (this.stopRequested(subtask.taskId)) return this.refuseStopped(subtaskId);
    // 答复轮给正式的 Run 让路（AU-09 3b）：排着还没起的答复轮换掉（排着的 @ 由正式的 Run 开工时带上），
    // 正在跑的答复轮跑完再起正式的；其余情况同一子任务已在执行或排队的再次入队忽略
    const queued = this.queue.findIndex((q) => q.subtaskId === subtaskId);
    if (queued >= 0 && (plan.reply || !this.queue[queued]!.plan.reply)) return;
    const replaced = queued >= 0 ? this.queue.splice(queued, 1) : [];
    const live = this.live.get(subtaskId);
    if (live && (plan.reply || !live.reply)) return;
    // 到上限的不排进去；你说了接着做的在这里算一份新的，只算一次。排着的轮到时再看一次（launch）
    if (this.overLimit(subtask, plan, plan.origin === 'you')) return void this.queue.push(...replaced);
    // 开工会、答复轮不是派工（派工记录只给干活和审阅）
    const dispatch = plan.kickoff || plan.reply ? undefined : this.recordDispatch(subtask, plan);
    // Run 建出来就挂派工的成员（AU-04）
    const dispatched = dispatch ? { ...plan, dispatchId: dispatch.id, ...(dispatch.memberId ? { memberId: dispatch.memberId } : {}) } : plan;
    if (!live && this.hasRoom(subtask.taskId, subtaskId, dispatched)) this.background(this.launch(subtaskId, dispatched));
    else this.queue.push({ subtaskId, taskId: subtask.taskId, plan: dispatched });
  }

  /** 全局、所在任务的并发，以及（用角色会话的 Run）这个角色的会话池都还有名额。 */
  private hasRoom(taskId: string, subtaskId: string, plan: RunPlan): boolean {
    // 同一子任务同时只有一次 Run（排在答复轮后面的正式 Run 等它跑完）
    if (this.live.size >= this.limits.maxConcurrentRuns || this.live.has(subtaskId)) return false;
    let ofTask = 0;
    for (const live of this.live.values()) if (live.subtask.taskId === taskId) ofTask++;
    if (ofTask >= this.limits.maxRunsPerTask) return false;
    const slot = this.poolSlot(subtaskId, plan);
    if (slot && !this.pool.hasRoom(slot.key, slot.max)) return false;
    // 在项目目录里干活的 Run（当前工作区方式的计划节点与审阅、直接写入者、单人主会话）：同一个项目同一时刻只跑一个，其余排队；
    // 切了分支暂停写入时也不开始
    if (this.lockedFor(subtaskId, plan)) return false;
    const project = this.projectOf(subtaskId, plan);
    if (project) {
      if (this.deps.store.tasks.getWorkspace(project)?.pausedReason) return false;
      for (const live of this.live.values()) if (live.task.workspaceId === project && live.inProject) return false;
    }
    return true;
  }

  /**
   * 被没退干净的执行器挡着（P6-03）：这一步自己上次的还没退，什么都不开；要写的目录被别的步骤的锁着，写的不开。
   * 只读的不看目录：开工会、答复轮、只读的协调助手、「交给助手看看」。
   */
  private lockedFor(subtaskId: string, plan: RunPlan): OldRunLock | undefined {
    const { store, oldRuns } = this.deps;
    const subtask = oldRuns && store.tasks.getSubtask(subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    if (!oldRuns || !subtask || !task) return undefined;
    const own = oldRuns.lockOfStep(subtaskId);
    if (own || plan.kickoff || plan.reply || plan.readOnly) return own;
    const mode = this.modeOf(task, plan);
    const role = plan.review?.role ?? subtask.role;
    if (mode === 'conversation' && this.policyOf(task, subtask, role, mode).isolation === 'readonly') return undefined;
    // 和 ensureWorktree 选的是同一个目录；还没建过工作树的会新建一个，谁也没锁着
    const settings = store.projectSettings.get(task.workspaceId);
    const soloWorktree = task.kind === 'conversation' && settings.mode === 'solo' && settings.soloIsolation === 'worktree';
    const dir = !soloWorktree && this.occupiesProject(task, subtask, role, mode) ? store.tasks.getWorkspace(task.workspaceId)?.rootPath : subtask.worktreePath;
    return dir ? oldRuns.lockOn(dir) : undefined;
  }

  /** 排着等这一把锁解开的：哪个任务、任务或步骤的名字（「待我处理」上列出来）。 */
  waitingFor(lock: OldRunLock): { taskId: string; name: string }[] {
    const { store } = this.deps;
    return this.queue.flatMap(({ subtaskId, plan }) => {
      const by = this.lockedFor(subtaskId, plan);
      // 同一个目录锁了两把的，两把都要解开才轮得到
      if (!by || (by !== lock && !(by.writes && lock.writes && by.dir === lock.dir))) return [];
      const subtask = store.tasks.getSubtask(subtaskId)!;
      const name = subtask.planId ? (nodeOf(store, subtask)?.title ?? subtask.goal.slice(0, 40)) : store.tasks.getTask(subtask.taskId)!.title;
      return [{ taskId: subtask.taskId, name: `「${name}」` }];
    });
  }

  /** 这次 Run 要不要占用项目目录（是的话返回项目 ID）。 */
  private projectOf(subtaskId: string, plan: RunPlan): string | undefined {
    const { store } = this.deps;
    const subtask = store.tasks.getSubtask(subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    // 开工会、答复轮、「交给助手看看」那一轮只读，不占项目目录：不等别的写入，项目暂停写入时也照样开
    if (!subtask || !task || plan.kickoff || plan.reply || plan.readOnly) return undefined;
    // 审阅在副本里不碰项目目录，不占
    if (this.reviewsInCopy(task, subtask, plan)) return undefined;
    return this.occupiesProject(task, subtask, plan.review?.role ?? subtask.role, this.modeOf(task, plan)) ? task.workspaceId : undefined;
  }

  /**
   * 在项目目录里干活：当前工作区方式（或角色设成直接改）下计划节点的工作与审阅、单人模式直接改的主会话、单人模式改完后的审阅。
   * 团队模式的协调助手只读、不占用（不然它要等开发跑完才能回你话）；旧入口的单子任务始终在自己的 worktree 里。
   */
  private occupiesProject(task: TaskRecord, subtask: SubtaskRecord, role: string, mode: LiveRun['mode']): boolean {
    if (task.kind === 'conversation') return mode === 'review' || this.policyOf(task, subtask, role, mode).isolation === 'direct';
    if (!subtask.planId) return false;
    return worksInProject(this.deps.store, task, role) || this.policyOf(task, subtask, role, mode).isolation === 'direct';
  }

  /**
   * 这一轮审阅放进一次性副本吗（review_copy，评估开关后面，监督线程 2026-12-16 定）：只换计划节点的审阅那一轮；
   * 开工会、答复轮、单人模式改完后的审阅、个人空间不换。
   */
  private reviewsInCopy(task: TaskRecord, subtask: SubtaskRecord, plan: { review?: unknown; kickoff?: boolean; reply?: boolean }): boolean {
    return evalOn('review_copy') && !!plan.review && !plan.kickoff && !plan.reply && task.kind !== 'conversation' && !!subtask.planId && !isPersonalSpace(this.deps.store, task.workspaceId);
  }

  /** 计划节点上指定的执行器：干活、开工会、答复轮按它（用的都是干活的那个会话），审阅不按。 */
  private nodeExecutor(subtask: SubtaskRecord, plan: RunPlan): Executor | null | undefined {
    return plan.review && !plan.kickoff && !plan.reply ? null : nodeOf(this.deps.store, subtask)?.executor;
  }

  /**
   * 答复轮能续用的原生会话（AU-09 3b）：这一步最近一次工作 Run 的会话，并且答复轮会用的执行器和它是同一个；
   * 续不上（没有、执行器换了）返回 undefined，答复轮按角色会话池新开，带上之前的交接。
   */
  replyThread(subtaskId: string): string | undefined {
    const { store } = this.deps;
    const subtask = store.tasks.getSubtask(subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    const work = subtask && store.runs.latestRun(subtask.id);
    if (!subtask || !task || !work?.nativeThreadId) return undefined;
    const plan: RunPlan = { prompt: '', review: { sessionId: '', role: subtask.role as AgentRole }, reply: true };
    return this.executorOf(subtask.role, task, 'review', this.nodeExecutor(subtask, plan)).name === work.runtime ? work.nativeThreadId : undefined;
  }

  private modeOf(task: TaskRecord, plan: RunPlan): LiveRun['mode'] {
    return plan.review ? 'review' : task.kind === 'conversation' ? 'conversation' : 'work';
  }

  /**
   * 这次 Run 的隔离与审批（项目设置）。「直接在项目目录里改」只用于计划节点和单人主会话：
   * 旧入口的单子任务（新建任务、/new）始终在自己的 worktree 里，它们的继续 / 结束都靠那个 worktree。
   */
  private policyOf(task: TaskRecord, subtask: SubtaskRecord | null, role: string, mode: LiveRun['mode']): RunPolicy {
    const policy = runPolicy(this.deps.store, task, role, mode);
    const single = mode === 'work' && task.kind !== 'conversation' && !(subtask?.planId ?? null);
    return single && policy.isolation === 'direct' ? { ...policy, isolation: 'worktree' } : policy;
  }

  /**
   * 这次 Run 用不用角色会话：计划节点的工作 Run 和审阅 Run 用；P1 / P2 的单子任务（续做沿用自己的会话）
   * 和协调助手（有自己的主会话）不用。
   */
  private poolSlot(subtaskId: string, plan: RunPlan): PoolSlot | undefined {
    const { store } = this.deps;
    const subtask = store.tasks.getSubtask(subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    // 审阅（含单人模式改完后的审阅）都用审阅助手的角色会话；工作 Run 和答复轮（续用干活的会话）只有计划节点用
    if (!subtask || !task || ((!plan.review || plan.reply) && (task.kind === 'conversation' || !subtask.planId))) return undefined;
    const role = plan.review?.role ?? subtask.role;
    const executor = this.executorOf(role, task, this.modeOf(task, plan), this.nodeExecutor(subtask, plan));
    const parsed = AgentRole.safeParse(role);
    const max = (parsed.success && store.agents.getProfile(parsed.data)?.maxConcurrency) || 1;
    return { key: { workspaceId: task.workspaceId, role, executor: executor.name }, max };
  }

  /**
   * 重启恢复：被中断的工作 Run 按原生会话查实这一轮其实已经完成，补记结果：
   * 子任务回到执行中（阻塞 → 排队 → 执行中），然后照常收集证据、进待验收（闸门接手）。
   */
  adoptCompleted(runId: string, finalMessage: string | null): void {
    const { store } = this.deps;
    const run = store.runs.getRun(runId);
    if (!run || run.status !== 'interrupted' || this.live.has(run.subtaskId)) return;
    const live = store.transaction(() => {
      const queued = moveSubtask(store, run.subtaskId, 'queued');
      const running = moveSubtask(store, run.subtaskId, 'running');
      const taskEvents = settleTask(store, running.record.taskId);
      this.publish([...queued.events, ...running.events, ...taskEvents]);
      const task = store.tasks.getTask(running.record.taskId)!;
      return this.track(run, running.record, task, running.record.role);
    });
    this.background(this.finishSucceeded(live, finalMessage));
  }

  /** 项目恢复写入后，把排着队的再推一次。 */
  kick(): void {
    queueMicrotask(() => this.dequeue());
  }

  /** 子任务有 Run 在执行或排队。 */
  isActive(subtaskId: string): boolean {
    return this.live.has(subtaskId) || this.queue.some((q) => q.subtaskId === subtaskId);
  }

  /** 叫停了、执行器还没退出。 */
  isStopping(subtaskId: string): boolean {
    return this.live.get(subtaskId)?.cancelRequested ?? false;
  }

  /**
   * 子任务现在走到哪一步（AU-15 回执）：排在并发上限后面（queued），执行器在启动（starting），在跑（running，带最近一条宿主事件）；
   * 不在这里为 undefined。
   */
  progress(subtaskId: string): { state: 'queued'; locked: false | 'locked' | 'locked_talk' } | { state: 'starting' } | ({ state: 'running' } & WorkProgress) | undefined {
    const live = this.live.get(subtaskId);
    if (!live) {
      const queued = this.queue.find((q) => q.subtaskId === subtaskId);
      const lock = queued && this.lockedFor(subtaskId, queued.plan);
      return queued && { state: 'queued', locked: lock ? (!lock.writes && lock.state === 'unclear' ? 'locked_talk' : 'locked') : false };
    }
    if (live.runningAtMs === undefined) return { state: 'starting' };
    // 在等审批时最近在做的就是等审批；在等人（批准、回答问题）的写在等什么，不算卡住（4.7 第 2 条）
    const approving = live.run.status === 'waiting_approval';
    const last = approving ? { atMs: live.activity?.atMs ?? live.runningAtMs, kind: 'approval' as const } : (live.activity ?? null);
    const waitingFor = approving ? this.approvalWait(live) : live.askingSinceMs !== undefined ? { kind: 'question' as const, label: null, sinceMs: live.askingSinceMs } : null;
    return { state: 'running', startedMs: live.runningAtMs, last, command: live.command ?? null, retry: live.retry ?? null, waitingFor };
  }

  /** 这次 Run 最早一条还在等的审批：从什么时候等起（只说在等批准，不贴命令原文）。 */
  private approvalWait(live: LiveRun): ReceiptWaitingFor | null {
    const pending = [...live.approvals.keys()].flatMap((id) => this.deps.store.runs.getApproval(id) ?? []).filter((a) => a.status === 'pending');
    const since = pending.reduce((min, a) => Math.min(min, Date.parse(a.requestedAt)), Infinity);
    return Number.isFinite(since) ? { kind: 'approval', label: null, sinceMs: since } : null;
  }

  /** 记一条不经执行器事件的动静（协调助手调用 PalDock 工具，AU-15）。 */
  noteActivity(subtaskId: string, kind: ReceiptActivity): void {
    const live = this.live.get(subtaskId);
    if (live) live.activity = { atMs: Date.now(), kind };
  }

  /** 执行器在自己重试、或又有回应了（P6-14）：只记在内存里，告诉开着的页面重查。 */
  private noteRetry(live: LiveRun, retry: LiveRun['retry']): void {
    live.retry = retry;
    this.deps.publishEphemeral({ type: 'run.retrying', runId: live.run.id, retrying: retry !== undefined });
  }

  /** 命令开始、有输出、结束：记下正在跑的那条命令，回执和成员状态据此说「一条命令已经跑了 N 分钟，没有输出」（4.7 第 2 条）。 */
  private noteTool(live: LiveRun, phase: 'start' | 'output' | 'end', kind: ToolActivityKind): void {
    if (kind !== 'command') return;
    const now = Date.now();
    if (phase === 'start') live.command = { sinceMs: now, outputMs: null };
    else if (phase === 'output' && live.command) live.command.outputMs = now;
    else if (phase === 'end') live.command = undefined;
  }

  /**
   * 这次 Run 到现在只用过 PalDock 工具吗（P5 待办：等你确认的改完成只认你本人直接说的那一轮）。
   * 不在跑、或用过别的工具都返回 false：判不了就当用过。
   */
  onlyPaldockTools(runId: string): boolean {
    const live = [...this.live.values()].find((l) => l.run.id === runId);
    return !!live && !live.usedOtherTools;
  }

  /** 子任务正在跑的那次 Run（排队中的还没有 Run）。 */
  liveRunId(subtaskId: string): string | undefined {
    return this.live.get(subtaskId)?.run.id;
  }

  /** 这一步正在跑的 Run：哪个成员的、哪个执行器、执行器开好了没有（AU-09 投递时选插话方式）。 */
  liveRunOf(subtaskId: string): LiveRunInfo | undefined {
    const live = this.live.get(subtaskId);
    return live && { runId: live.run.id, memberId: live.run.memberId, runtime: live.run.runtime, purpose: live.run.purpose, ready: live.handle !== undefined && !live.cancelRequested };
  }

  /** 这一步排在并发上限后面的那次 Run 是干什么的（AU-09 投递时写「排着」还是「在审阅」）；没排着为 undefined。 */
  queuedPurpose(subtaskId: string): RunRecord['purpose'] | undefined {
    const plan = this.queue.find((q) => q.subtaskId === subtaskId)?.plan;
    return plan && (plan.kickoff ? 'kickoff' : plan.reply ? 'reply' : plan.review ? 'review' : 'work');
  }

  /** 往这一步正在跑的 Run 里插一句（AU-09）；Run 已经不是 runId 了、还没拿到句柄、执行器不支持时什么都不发。 */
  steer(subtaskId: string, runId: string, mentionId: string, text: string): Promise<SteerAck> {
    const live = this.live.get(subtaskId);
    if (live?.run.id !== runId || !live.handle?.steer || live.cancelRequested) return Promise.resolve('not_sent');
    return live.handle.steer(mentionId, text);
  }

  /** 取消正在执行或排队的 Run；不在这里的返回 false，由调用方直接改状态。as 是记下的结束原因。 */
  cancel(subtaskId: string, as: 'stopped' | 'timed_out' | 'limit_reached' = 'stopped'): boolean {
    const queued = this.queue.findIndex((q) => q.subtaskId === subtaskId);
    if (queued >= 0) {
      this.queue.splice(queued, 1);
      return false;
    }
    const live = this.live.get(subtaskId);
    if (!live) return false;
    // 停止优先（P4-12）：先拦住之后到达的审批（onApprovalRequest 直接回 cancel），撤销待批，再中断执行器
    if (!live.cancelRequested) live.stopCode = as;
    live.cancelRequested = true;
    // 叫停时还活着的 Run 记为「等核实退出」（P4-21）：只有核实到进程树退出才算停完，重启后也据此核实
    this.deps.store.runs.markExitPending(live.run.id);
    // 记下叫停的时点（启动中 / 执行中），团队动态据此显示「正在停止」，直到 Run 真正结束
    this.deps.store.audit.append(`run:${live.run.id}`, 'run.stop', live.run.id, live.handle ? 'stop:requested:running' : 'stop:requested:starting');
    this.publish(this.closeApprovals(live, true));
    live.check.abort();
    // 停止意图已经落下（不再派工、不再接审批）：先限时拍进程快照，再发中断（P4-21 补强，Willem 2026-11-30）
    void this.interrupt(live);
    // 看门狗（P4-21）：执行器迟迟不结束这一轮（中断没响应、卡在请求里），到点直接按取消收尾；收尾后照常结束进程树并核实退出。
    // 执行器还没起来（没有 handle）的交给 launch 起来后处理；这一轮已经完成、在收集证据的由 finishSucceeded 收尾
    const watchdog = setTimeout(() => {
      if (this.live.get(live.subtask.id) !== live || !live.handle || runMachine.isTerminal(live.run.status)) return;
      this.deps.log(`run ${live.run.id} 叫停后 ${this.limits.stopWatchdogMs} ms 仍未结束，直接收尾`);
      this.finishCancelled(live);
    }, this.limits.stopWatchdogMs);
    watchdog.unref();
    return true;
  }

  /**
   * 打断并纠偏（AU-09 第 6 条）：停这一轮，和叫停同一套（拦审批、中断、看门狗、核实整棵进程树退出），但这一步不取消。
   * 核实退出后这一步回到待做，续用原会话开新一轮（排着的纠偏那句由投递服务带在开头）；核实不了不开新一轮，这一步转阻塞。
   * 只停干活的那一轮；runId 不是现在在跑的那次、已经在停的、这一轮已经做完在取证的返回 false（按普通的 @ 投，
   * 不然 cancel 会让取证收尾把这一步记成取消）。
   */
  correct(subtaskId: string, runId: string): boolean {
    const live = this.live.get(subtaskId);
    if (live?.run.id !== runId || live.mode !== 'work' || live.cancelRequested || runMachine.isTerminal(live.run.status) || this.stopRequested(live.task.id)) return false;
    live.correcting = true;
    return this.cancel(subtaskId);
  }

  /** 打断的那一轮核实完退出：退出了就回到待做、续用原会话开新一轮；核实不了转阻塞，不开新一轮。叫停了的不管。 */
  private afterCorrection(live: LiveRun): void {
    const { store } = this.deps;
    const run = store.runs.getRun(live.run.id);
    const subtask = store.tasks.getSubtask(live.subtask.id);
    if (!run || subtask?.status !== 'running' || this.stopRequested(subtask.taskId) || this.live.has(subtask.id)) return;
    if (run.exitState !== 'exited') {
      this.publish(store.transaction(() => [...moveSubtask(store, subtask.id, 'blocked', correctionUnverified(run.exitNote)).events, ...settleTask(store, subtask.taskId)]));
      return;
    }
    this.publish(store.transaction(() => [...store.tasks.requeueSubtask(subtask.id, subtask.version, CORRECTED).events, ...settleTask(store, subtask.taskId)]));
    // 没有原生会话（执行器还在启动时就被打断）：新会话不知道这一步要做什么，用整份节点提示词（和重启时没有会话一样），纠偏那句照旧由投递带在开头
    const resume = run.nativeThreadId ? { prompt: CORRECTION_PROMPT, threadId: run.nativeThreadId, continues: true } : { prompt: this.deps.fullPrompt?.(subtask) ?? CORRECTION_PROMPT };
    this.enqueue(subtask.id, { ...resume, resumesRunId: run.id, origin: 'you' });
  }

  /**
   * 派工记录（P4-19）：每次把节点交给助手记一条（谁派、派给哪个角色、做什么），Run 起来后补 Run ID。
   * 团队动态的派工行只从这里来。协调助手自己的对话 Run 和代批席位不算派工。
   */
  private recordDispatch(subtask: SubtaskRecord, plan: RunPlan): DispatchRecord | undefined {
    const { store } = this.deps;
    const task = store.tasks.getTask(subtask.taskId);
    if (!task || task.kind === 'conversation') return undefined;
    const kind: DispatchKind = plan.review ? 'review' : plan.resumesRunId ? 'resume' : subtask.reworkCount > 0 ? 'rework' : 'work';
    const origin: DispatchOrigin = plan.origin ?? (kind === 'review' || (kind === 'rework' && subtask.planId) ? 'gate' : subtask.planId ? 'coordinator' : 'you');
    const role = plan.review?.role ?? subtask.role;
    // 派给哪个成员（AU-04）：按步骤归属；协调助手派的活，协调助手也在群里
    const memberId = memberOfDispatch(store, task.id, subtask, !!plan.review);
    if (origin === 'coordinator') coordinatorMember(store, task.id);
    return store.dispatches.record({ taskId: task.id, subtaskId: subtask.id, kind, origin, role, brief: plan.prompt, memberId });
  }

  /** 叫停过的任务（P4-21）：不再派工、不再放行；协调助手主会话的对话任务不算（单人模式叫停的是那一轮）。 */
  private stopRequested(taskId: string): boolean {
    const task = this.deps.store.tasks.getTask(taskId);
    return !!task?.stopRequestedAt && task.kind !== 'conversation';
  }

  /** 叫停的任务又来派工（调度、退回重做、合并后续、恢复、排队中）：不起执行器，没结束的子任务直接记为取消。 */
  private refuseStopped(subtaskId: string): void {
    const { store } = this.deps;
    const subtask = store.tasks.getSubtask(subtaskId);
    if (!subtask) return;
    this.deps.log(`task ${subtask.taskId} 已叫停，不再派工：${subtaskId}`);
    store.audit.append(`subtask:${subtaskId}`, 'dispatch.refused', subtaskId, 'stop_requested');
    if (subtaskMachine.isTerminal(subtask.status)) return;
    this.publish(store.transaction(() => [...moveSubtask(store, subtaskId, 'cancelled', CANCELLED).events, ...settleTask(store, subtask.taskId, CANCELLED)]));
  }

  /** 正在跑的那几轮到现在的用量。 */
  private liveTokens(): Map<string, number> {
    return new Map([...this.live.values()].map((l) => [l.run.id, tokensOf(l.usageSoFar)]));
  }

  /**
   * 任务到了上限就不再开新的一轮（run_limits）：这一步交回给你。extend：你说了接着做，重新算一份，照开。
   * 对话（协调助手、单人模式）不在这里管：每一轮都是你说了话才有的。答复轮是你 @ 出来的，开工会是一次性的，照开、照样计数。
   */
  private overLimit(subtask: SubtaskRecord, plan: RunPlan, extend = false): boolean {
    const { store } = this.deps;
    const task = store.tasks.getTask(subtask.taskId);
    if (!evalOn('run_limits') || !task || task.kind === 'conversation' || plan.reply || plan.kickoff) return false;
    const { since, stopped } = limitState(store, task.id);
    const hits = stopped ?? limitHits(taskSpend(store, task.id, since, this.liveTokens()), this.limits, true);
    if (hits === null) return false;
    if (extend) {
      markLimit(store, task.id, 'extend');
      return false;
    }
    // 停别的、说一声出了错，这一步照样不开、照样交回
    if (stopped === null) this.attempt(`stop task ${task.id} at limit`, () => this.stopAtLimit(task, hits));
    this.handBack(subtask.id, limitReason(hits));
    return true;
  }

  /** 隔一会儿看一次：快到上限的请正在做的收尾（每份上限说一次），到了的停下。 */
  private checkLimits(): void {
    const { store } = this.deps;
    const running = new Map([...this.live.values()].filter((l) => l.mode !== 'conversation' && !l.reply).map((l) => [l.task.id, l.task]));
    for (const task of running.values()) {
      try {
        const state = limitState(store, task.id);
        if (this.stopRequested(task.id)) continue;
        if (state.stopped !== null) {
          this.stopLimited(task.id, (l) => l.limitStopFailed === true);
          continue;
        }
        const spend = taskSpend(store, task.id, state.since, this.liveTokens());
        const hits = limitHits(spend, this.limits, false);
        if (hits !== null) this.stopAtLimit(task, hits);
        else if (!state.closing && nearLimit(spend, this.limits)) this.askToClose(task.id);
      } catch (error) {
        this.deps.log(`limit check ${task.id} failed: ${errorText(error)}`);
      }
    }
  }

  /** 快到上限：正在干活的插一句收尾；之后开工的在说明里带上（launch）。插不进去的不要紧，到点照样停。 */
  private askToClose(taskId: string): void {
    markLimit(this.deps.store, taskId, 'closing');
    for (const live of this.live.values()) {
      if (live.task.id !== taskId || live.mode !== 'work') continue;
      this.steer(live.subtask.id, live.run.id, randomUUID(), CLOSING_NOTE).catch((error) => this.deps.log(`closing note ${live.run.id} failed: ${errorText(error)}`));
    }
  }

  /**
   * 到上限：先记下（之后不再派工，重启也认），再收回排着的、停正在跑的，在对话里说做到哪。
   * 停一轮和叫停同一套（拦审批、中断、看门狗、核实整棵进程树退出）；已经做完在取证的让它交付，之后的审阅、下游由 overLimit 挡住。
   */
  private stopAtLimit(task: TaskRecord, hits: string): void {
    const { store } = this.deps;
    const note = limitNote(store, task, hits);
    const reason = limitReason(hits);
    markLimit(store, task.id, 'stop', hits);
    this.deps.log(`task ${task.id} 到了上限：${hits}`);
    const waiting = this.queue.filter((q) => q.taskId === task.id && !q.plan.reply && !q.plan.kickoff);
    for (const q of waiting) this.queue.splice(this.queue.indexOf(q), 1);
    this.stopLimited(task.id, (l) => {
      if (l.reply || l.cancelRequested) return false;
      l.limited = reason;
      return true;
    });
    for (const q of waiting) this.attempt(`hand back ${q.subtaskId}`, () => this.handBack(q.subtaskId, reason));
    this.attempt(`limit note ${task.id}`, () => this.deps.onLimitReached?.(task.id, note));
  }

  /** 停这个任务里 which 说的那几轮。一个停出错不耽误别的，隔一会儿看上限时（checkLimits）再停它一次。 */
  private stopLimited(taskId: string, which: (live: LiveRun) => boolean): void {
    for (const live of [...this.live.values()]) {
      if (live.task.id !== taskId || runMachine.isTerminal(live.run.status) || !which(live)) continue;
      live.limitStopFailed = !this.attempt(`stop run ${live.run.id} at limit`, () => this.cancel(live.subtask.id, 'limit_reached'));
    }
  }

  /** 一步出错只记日志，后面的照做；做成了返回 true。 */
  private attempt(what: string, run: () => void): boolean {
    try {
      run();
      return true;
    } catch (error) {
      this.deps.log(`${what} failed: ${errorText(error)}`);
      return false;
    }
  }

  /** 没开成的这一步交回给你：在等审阅的停在验收上，其余转阻塞。 */
  private handBack(subtaskId: string, reason: string): void {
    const { store } = this.deps;
    const subtask = store.tasks.getSubtask(subtaskId);
    if (!subtask || subtaskMachine.isTerminal(subtask.status)) return;
    if (subtask.status === 'review') {
      if (subtask.gateStage !== 'review') return;
      const runId = store.runs.latestRun(subtask.id)?.id ?? subtask.id;
      return this.publish(store.tasks.setGateStage(subtask.id, subtask.version, 'human', { stage: 'review', outcome: 'human', runId, reason: `这次交付还没有审阅，${reason}`, kind: 'stuck' }).events);
    }
    this.publish(store.transaction(() => [...moveSubtask(store, subtask.id, 'blocked', reason).events, ...settleTask(store, subtask.taskId)]));
  }

  /** 专业助手要问你（不是审批，不进审批计数）：问题和选项原文转到原对话；叫停了或没有可以问的对话就交回「问不到」。 */
  private onUserQuestion(live: LiveRun, nativeRequestId: string, questions: readonly RuntimeQuestion[]): void {
    const profile = AgentRole.safeParse(live.role);
    const name = (profile.success && this.deps.store.agents.getProfile(profile.data)?.displayName) || live.role;
    const who = `${name}${live.subtask.planId ? `（节点「${nodeOf(this.deps.store, live.subtask)?.title ?? live.subtask.goal.slice(0, 40)}」）` : ''}`;
    const text = askText(who, questions);
    // 开工会那一轮的问题走 kickoff_questions，由协调助手合起来问你，不单独问
    const asked = !live.kickoff && !live.cancelRequested && !this.stopRequested(live.task.id) && (this.deps.askUser?.({ runId: live.run.id, nativeRequestId, text }) ?? false);
    this.deps.store.audit.append(`run:${live.run.id}`, 'question.ask', questions[0]?.question.slice(0, 200) ?? '', asked ? 'asked' : 'not_asked');
    if (asked) live.askingSinceMs ??= Date.now();
    else live.handle?.answerQuestion?.(nativeRequestId, null);
  }

  /** 交回你的答复（答了执行器的提问）。这次执行已经结束的不再转告。 */
  answerQuestion(runId: string, nativeRequestId: string, answer: string): boolean {
    const live = this.liveRun(runId);
    if (!live?.handle?.answerQuestion) return false;
    // 执行器已经结束（结果还在收尾、内存里还挂着）：交过去也没人取，按没送达处理（2026-12-01 P4-08）
    const stored = this.deps.store.runs.getRun(runId);
    if (!stored || runMachine.isTerminal(stored.status) || runMachine.isTerminal(live.run.status)) return false;
    live.handle.answerQuestion(nativeRequestId, answer);
    live.askingSinceMs = undefined;
    live.activity = { atMs: Date.now(), kind: 'reply' };
    return true;
  }

  /** 用户（或过期）已在库里决定审批，这里转告执行器。 */
  forwardDecision(approval: ApprovalRecord, decision: ApprovalDecision): void {
    const live = this.liveRun(approval.runId);
    const nativeId = live?.approvals.get(approval.id);
    // 已叫停的 Run：晚到的批准不再转告执行器
    if (!live || nativeId === undefined || (live.cancelRequested && decision === 'allow_once')) return;
    this.releaseApproval(live, approval.id);
    this.reply(live, nativeId, decision);
  }

  private reply(live: LiveRun, nativeId: string, decision: RuntimeApprovalDecision, message?: string): void {
    // 批准的写文件请求：内容记成写入证据
    const writes = live.writeRequests.get(nativeId);
    live.writeRequests.delete(nativeId);
    if (writes && decision === 'allow_once') this.recordWrites(live, writes);
    // 没批的命令不会跑：Claude 先报工具调用开始、再来要权限，拒绝后不一定报结束，不能一直算「有命令在跑」（4.7 第 2 条）
    if (decision !== 'allow_once') live.command = undefined;
    if (live.handle) live.handle.respondApproval(nativeId, decision, message);
    else live.pendingReplies.push([nativeId, decision, message]);
  }

  /** 助手的写入证据（路径统一成相对项目目录、`/` 分隔；项目目录外的不记）。 */
  private recordWrites(live: LiveRun, writes: readonly RuntimeWrite[]): void {
    if (!live.worktree) return;
    for (const write of writes) {
      // 两边按真实路径算（macOS 的 /var 与 /private/var、软链的项目）
      const path = relativeReal(live.worktree, write.path);
      if (!path) {
        // 写到了工作目录以外（批准过的文件工具写入、执行器报告的写入）：不算交付的改动，但要在交付里写明实际位置
        live.outsideWrites ??= [];
        if (!live.outsideWrites.includes(write.path)) live.outsideWrites.push(write.path);
        continue;
      }
      // 整文件写入：记下写之前文件的样子，重放时据此确认助手是在它看到的内容上写的（期间有人改过就不算证据）
      const full = join(live.worktree, path);
      const beforeHash = write.kind === 'content' && write.beforeHash === undefined ? (existsSync(full) ? contentDigest(toLf(readFileSync(full, 'utf8'))) : 'absent') : (write.beforeHash ?? null);
      this.deps.store.git.addWrite({ runId: live.run.id, path: path.split(sep).join('/'), kind: write.kind, detail: write.detail, beforeHash });
    }
  }


  private liveRun(runId: string): LiveRun | undefined {
    for (const live of this.live.values()) if (live.run.id === runId) return live;
    return undefined;
  }

  /** 释放本地记录；没有挂起的审批后 Run 回到 running。 */
  private releaseApproval(live: LiveRun, approvalId: string): void {
    live.approvals.delete(approvalId);
    if (live.approvals.size === 0 && live.run.status === 'waiting_approval') this.publish(this.runTo(live, 'running'));
  }

  private background(work: Promise<void>): void {
    this.inflight.add(work);
    void work
      .catch((error) => this.deps.log(`background work failed: ${errorText(error)}`))
      .finally(() => this.inflight.delete(work));
  }

  private publish(events: PersistentEvent[]): void {
    if (events.length > 0) this.deps.publish(events);
  }

  private runTo(live: LiveRun, to: RunStatus, reason?: string, code?: RunEndCode): PersistentEvent[] {
    if (live.run.status === to) return [];
    if (live.run.status === 'starting') live.runningAtMs = Date.now();
    const change = this.deps.store.runs.transitionRun(live.run.id, live.run.version, to, reason, code);
    live.run = change.record;
    return change.events;
  }

  /** 按名字取适配器；记录里的执行器已不在（例如改了配置）时返回 undefined。 */
  adapter(name: string): RuntimeAdapter | undefined {
    const adapters = Object.values(this.deps.runtimes);
    return adapters.length === 1 ? adapters[0] : this.deps.runtimes[name];
  }

  /**
   * 子任务用哪个执行器：角色在项目里的执行器（项目覆盖优先）。只有一个适配器时直接用它。
   * 角色不在设置里（旧数据）时退回开发助手的设置。
   */
  private executorOf(
    roleName: string,
    task: TaskRecord,
    mode: LiveRun['mode'],
    override?: Executor | null,
  ): { name: string; model: string | null; access?: WorkspaceAccess; label: string } {
    const parsed = AgentRole.safeParse(roleName);
    const role = parsed.success ? parsed.data : 'developer';
    // 模型属于执行器（P4-11）：只有实际用的执行器就是角色设置的那个时才带上设置的模型，否则用执行器默认
    const resolved = this.deps.store.agents.resolveAgent(task.workspaceId, role);
    const modelFor = (name: string) => (resolved?.executor === name ? resolved.model : null);
    const adapters = Object.values(this.deps.runtimes);
    if (adapters.length === 1) return { name: adapters[0]!.name, model: modelFor(adapters[0]!.name), label: roleName };
    const profile = this.deps.store.agents.getProfile(role)!;
    // 计划节点上指定的执行器（确认前可改）优先，其次单人模式的执行器、项目覆盖，最后角色默认
    // 只有主会话本身用单人设置；单人模式改完后的审阅（挂在对话任务上）照审阅角色的设置走
    const settings = mode === 'conversation' ? this.deps.store.projectSettings.get(task.workspaceId) : undefined;
    const solo = settings?.mode === 'solo';
    const name = override ?? (solo ? settings!.soloExecutor : null) ?? resolved?.executor ?? profile.executor;
    // 能力检查按这次 Run 实际的隔离方式（只读按只读检查，其余按可写）
    const access = accessOf(this.policyOf(task, null, role, mode).isolation);
    return { name, model: modelFor(name), access, label: solo ? '单人助手' : profile.displayName };
  }

  /** 给这次 Run 签发 MCP 令牌（有效期为角色的单次时长上限再加 10 分钟），返回要注入的服务器。 */
  private mcpServerFor(run: RunRecord, roleName: string): McpServerSpec | undefined {
    const parsed = AgentRole.safeParse(roleName);
    if (!this.deps.mcp || !parsed.success) return undefined;
    const minutes = (this.deps.store.agents.getProfile(parsed.data)?.maxRunMinutes ?? 60) + 10;
    return this.deps.mcp.server(this.deps.mcp.gateway.issue(run.id, parsed.data, minutes * 60_000));
  }

  /** 启动前的能力检查（只在多执行器时做）；不满足时抛出原因，按启动失败处理。 */
  private async readyRuntime(executor: { name: string; access?: WorkspaceAccess; label: string }): Promise<RuntimeAdapter> {
    const runtime = this.adapter(executor.name);
    if (!runtime) throw new ReasonError(REASON.unknownRuntime(executor.name));
    if (!executor.access) return runtime;
    let check = checkCapability(executor.access, executor.name as Executor, await runtime.discover());
    // 检测结果有缓存（AU-01②）：缓存里说不行时先重新检测一次再决定，刚装好、刚登录的不被旧结果挡住
    if (!check.ok && runtime.refresh) {
      runtime.refresh();
      check = checkCapability(executor.access, executor.name as Executor, await runtime.discover());
    }
    if (!check.ok) throw new ReasonError(`${executor.label}不能用 ${runtimeLabel(executor.name)}：${check.problems.join('；')}`);
    return runtime;
  }

  private async launch(subtaskId: string, plan: RunPlan): Promise<void> {
    const { store } = this.deps;
    const queued = store.tasks.getSubtask(subtaskId);
    if (queued && this.stopRequested(queued.taskId)) return this.refuseStopped(subtaskId);
    // 每一次开工都经过这里：排着的时候别的轮可能已经把上限用完了。和下面建 Run 在同一步里，两步同时轮到也不会都开
    if (queued && this.overLimit(queued, plan)) return;
    const sessionId = plan.review?.sessionId ?? store.tasks.getSessionOfSubtask(subtaskId)?.id;
    if (!sessionId) return this.deps.log(`subtask ${subtaskId} 没有会话`);
    let executor!: ReturnType<RunSupervisor['executorOf']>;
    const live = store.transaction(() => {
      // 审阅 Run 和主会话 Run 不改子任务和任务的状态（子任务停在 review / 对话任务的子任务一直是草稿）
      const current = store.tasks.getSubtask(subtaskId)!;
      const detached = plan.review !== undefined || store.tasks.getTask(current.taskId)?.kind === 'conversation';
      const moved = detached ? { record: current, events: [] } : moveSubtask(store, subtaskId, 'running');
      const taskEvents = detached ? [] : settleTask(store, moved.record.taskId);
      const task = store.tasks.getTask(moved.record.taskId)!;
      const role = plan.review?.role ?? moved.record.role;
      executor = this.executorOf(role, task, this.modeOf(task, plan), this.nodeExecutor(moved.record, plan));
      const run = store.runs.createRun({
        subtaskId,
        sessionId,
        runtime: executor.name,
        model: executor.model,
        ...(plan.threadId ? { nativeThreadId: plan.threadId } : {}),
        ...(plan.resumesRunId ? { resumesRunId: plan.resumesRunId } : {}),
        ...(plan.review ? { purpose: plan.kickoff ? ('kickoff' as const) : plan.reply ? ('reply' as const) : ('review' as const) } : {}),
        ...(plan.memberId ? { memberId: plan.memberId } : {}),
      });
      if (plan.dispatchId) store.dispatches.attachRun(plan.dispatchId, run.record.id);
      this.publish([...moved.events, ...taskEvents, ...run.events]);
      const tracked = this.track(run.record, moved.record, task, role);
      if (plan.quiet) tracked.quiet = true;
      if (plan.readOnly) {
        tracked.policy = { ...tracked.policy, isolation: 'readonly' };
        tracked.inProject = false;
      }
      // 计划节点和审阅：占用一个角色会话（优先上次用过的原生会话），Run 沿用它的原生会话
      const slot = this.poolSlot(subtaskId, plan);
      if (slot) {
        tracked.lease = this.pool.acquire(slot.key, plan.threadId);
        tracked.run = store.runs.setRoleSession(tracked.run.id, tracked.lease.session.id, tracked.lease.session.nativeThreadId);
      }
      return tracked;
    });

    // 排着的 @ 在这一轮的开头交给它（AU-09 3b）
    const notes = this.deps.startNotes?.(live.run);
    if (notes) plan = { ...plan, prompt: `${plan.prompt}\n\n${notes}` };
    if (evalOn('run_limits') && live.mode === 'work') {
      const guards = [unclearChangesNote(store, live.subtask), limitState(store, live.task.id).closing ? CLOSING_NOTE : undefined].filter(Boolean);
      if (guards.length > 0) plan = { ...plan, prompt: [plan.prompt, ...guards].join('\n\n') };
    }
    try {
      const runtime = await this.readyRuntime(executor);
      live.worktree = await this.ensureWorktree(live);
      await this.watchReadonly(live);
      // 启动中叫停（P4-12 三个停止时点之一）：执行器还没起就不起了，免得起来再杀
      if (live.cancelRequested) return this.finishCancelled(live);
      // 启动中切了分支：项目已经暂停，执行器不起了
      if (this.branchMoved(live)) return this.finishInterrupted(live, REASON.interrupted, 'branch_changed');
      live.handle = await this.startRuntime(runtime, live, plan);
      if (live.handle.pid) {
        store.runs.setPid(live.run.id, live.handle.pid);
        live.rootIdentity = this.recordRoot(live, live.handle.pid);
      }
    } catch (error) {
      if (this.stopping) return;
      if (error instanceof StoppedBeforeStart) return this.finishCancelled(live);
      const resumed = live.lease ? !!live.lease.session.nativeThreadId : !!plan.threadId;
      // PalDock 自己的检查没过：原样显示；续做时仍标成续做失败（协调助手据此换新会话重试，和以前一样）
      const reason =
        error instanceof ReasonError
          ? resumed
            ? REASON.resumeBlocked(live.run.runtime, error.message)
            : error.message
          : (resumed ? REASON.resumeFailed : REASON.startFailed)(live.run.runtime, errorKindOf(error), errorText(error));
      if (resumed) this.publish([store.runs.addNotice(live.run.id, 'resume_failed', reason)]);
      return this.finishFailed(live, reason, error instanceof ReasonError ? 'not_ready' : `${resumed ? 'resume' : 'start'}_${errorKindOf(error)}`);
    }
    for (const [nativeId, decision, message] of live.pendingReplies.splice(0)) live.handle.respondApproval(nativeId, decision, message);
    if (this.stopping) return live.handle.dispose();
    // 启动期间这次 Run 已经收尾（例如叫停后启动失败之外的收尾路径）：起来的执行器直接结束，不留孤儿进程
    if (this.live.get(live.subtask.id) !== live) return live.handle.dispose();
    if (live.cancelRequested) await this.interrupt(live);
    // 执行器起来的途中切了分支：那时还没有句柄可以中断，现在补上，不能项目暂停了这一轮还在跑
    else if (live.guard?.tripped) this.halt(live);
  }

  /**
   * 启动执行器。用角色会话时：会话已有原生会话就续用（cwd 切到这一轮的 worktree，只发任务包），
   * 新会话首轮带角色说明和前一个会话留下的摘要；续用失败时换下这个会话，开新会话重试一次。
   */
  private async startRuntime(runtime: RuntimeAdapter, live: LiveRun, plan: RunPlan): Promise<RuntimeRun> {
    const { store } = this.deps;
    const mcpServer = this.mcpServerFor(live.run, live.role);
    // 发出去之前存一份运行快照（AU-03）：发了什么就记什么
    const start = async (request: { prompt: string; resumeThreadId?: string; instructions?: string }, parts: SentParts) => {
      await this.recordLaunch(live, runtime, request, parts);
      // 备开工说明的这一会儿里叫停了：执行器还没起，就不起了（和 launch 里建好工作目录后的那次检查是同一条）
      if (live.cancelRequested) throw new StoppedBeforeStart();
      return runtime.start(
        {
          runId: live.run.id,
          cwd: live.worktree!,
          prompt: request.prompt,
          ...(request.resumeThreadId ? { resumeThreadId: request.resumeThreadId } : {}),
          ...(mcpServer ? { mcpServer } : {}),
          ...(live.run.model ? { model: live.run.model } : {}),
          ...(request.instructions ? { instructions: request.instructions } : {}),
          // 审阅在副本里（review_copy）：Codex 用 workspace-write 沙箱、cwd 是副本（副本外的写由沙箱挡住，越过沙箱的照旧来问）
          ...(live.policy.isolation === 'readonly' && !live.inCopy ? { readOnly: true } : {}),
          // 评估开关开着时协调助手那一轮不给 PowerShell：宿主的只读判断只认得 Bash 那种写法（监督线程 2026-12-09 定）；
          // Codex 不起自己的子代理（multi_agent）：子代理不走 PalDock 的派工，审批和沙箱都没验证过（重跑 B 第二段之后定）
          ...(this.coordinatorReadOnlyRound(live) ? { disallowedTools: ['PowerShell'], disabledFeatures: ['multi_agent'] } : {}),
          // 执行器自己结束进程树之前，也要等叫停时的第一份快照拍完（限时，见 checkExit）
          beforeExit: () => Promise.all([this.recordLeftover(live), live.exitSnapshot]).then(() => undefined),
        },
        (event) => this.onEvent(live, event),
      );
    };
    const brief = await this.grantBrief(live);
    const background = await this.memoryBackground(live);
    // 项目背景在任务包前面（成员那一轮；没有记忆时提示词和原来逐字节一样）
    const packetFor = (task: string) => (background && 'text' in background ? `${background.text}\n\n${task}` : task);
    const lease = live.lease;
    if (!lease) {
      const packet = packetFor(plan.prompt);
      return start(
        { prompt: brief ? `${brief}\n\n${packet}` : packet, ...(plan.threadId ? { resumeThreadId: plan.threadId } : {}), ...(plan.instructions ? { instructions: plan.instructions } : {}) },
        { task: plan.prompt, background, brief, handoff: null, resumed: !!plan.threadId, wake: plan.wake },
      );
    }
    const turn = (fresh: boolean): [Parameters<typeof start>[0], SentParts] => {
      const handoff = fresh ? this.pool.inheritedSummary(live.lease!.session) : null;
      const task = this.taskFor(live, plan, fresh ? null : live.lease!.session.nativeThreadId);
      return [
        {
          prompt: roleTurnPrompt({ worktree: live.worktree!, packet: packetFor(task), inheritedSummary: handoff, writeSummary: live.lease!.summaryTurn, ...(brief ? { brief } : {}) }),
          ...(fresh ? { instructions: instructionsFor(store, live.task.workspaceId, live.role) } : { resumeThreadId: live.lease!.session.nativeThreadId! }),
        },
        { task, background, brief, handoff, resumed: !fresh, wake: plan.wake },
      ];
    };
    if (!lease.session.nativeThreadId) return start(...turn(true));
    try {
      return await start(...turn(false));
    } catch (error) {
      // 服务在退出：不是会话续不上，不能换掉这个会话
      if (this.stopping || error instanceof StoppedBeforeStart) throw error;
      // 原生会话续不上（被删、执行器换了）：换下它，开新会话重试一次
      this.deps.log(`role session ${lease.session.id} resume failed, starting a new one: ${errorText(error)}`);
      this.publish([store.runs.addNotice(live.run.id, 'resume_failed', REASON.sessionReset(errorText(error)))]);
      this.pool.abandon(lease);
      const slot = { workspaceId: lease.session.workspaceId, role: lease.session.role, executor: lease.session.executor };
      live.lease = this.pool.createFresh(slot);
      live.run = store.runs.setRoleSession(live.run.id, live.lease.session.id, null);
      return start(...turn(true));
    }
  }

  /**
   * 这一轮发的任务：提示词只写了「接着做」、而实际用的不是写它时的那个会话（续不上换了新会话，或者那个会话被别的步骤占着、
   * 借到了另一个）时，前面补上整份节点提示词，不然助手不知道这一步要做什么。
   */
  private taskFor(live: LiveRun, plan: RunPlan, threadId: string | null): string {
    const full = plan.continues && (!threadId || threadId !== plan.threadId) ? this.deps.fullPrompt?.(live.subtask) : undefined;
    return full ? continuedPrompt(full, plan.prompt) : plan.prompt;
  }

  /**
   * 运行快照（AU-03）：按实际发给执行器的内容分段存。续用原生会话的那一轮角色说明没有重新下发，如实写「沿用」，不当成又发了一遍；
   * 项目背景这轮还没有内容（P5 接记忆后在这里），写「无」。存不下来只记日志，不挡开工。
   */
  private async recordLaunch(live: LiveRun, runtime: RuntimeAdapter, request: { prompt: string; resumeThreadId?: string; instructions?: string }, parts: SentParts): Promise<void> {
    const { store } = this.deps;
    // 在项目目录里干活的 Run 开工快照已经读过分支和 HEAD，不再多起一次 git
    const at = live.snapshot
      ? { branch: live.snapshot.branch, head: live.snapshot.head }
      : live.worktree
        ? await branchAndHead(live.worktree).catch(() => ({ branch: null, head: null }))
        : { branch: null, head: null };
    // 有缓存：中途刚升级过执行器的，几分钟里可能还是上一个版本
    const runtimeVersion = await runtime.discover().then((d) => d.version ?? null, () => null);
    // 读分支期间服务在退出：不写库也不起执行器（外层 catch 见 stopping 直接返回）
    if (this.stopping) throw new Error('服务正在退出');
    try {
      // 续用会话：指向这个会话最近一次真正下发角色说明的那次 Run（之前没记过的写明）
      const origin = !request.instructions && request.resumeThreadId ? store.launches.roleOrigin(request.resumeThreadId) : undefined;
      const role = request.instructions
        ? { body: request.instructions }
        : parts.resumed
          ? { body: null, note: origin ? '沿用会话开始时的角色说明，这一轮没有重新下发' : '沿用会话开始时的角色说明，这一轮没有重新下发；那一次在改版前，当时未记录', ...(origin ? { ref: origin } : {}) }
          : { body: null, note: '这一轮没有单独的角色说明' };
      store.launches.record({
        runId: live.run.id,
        // 角色说明固定在第一段（roleOrigin 按位置取）
        segments: [
          { kind: 'role', ...role },
          wakeSegment(parts.wake),
          backgroundSegment(parts.background),
          { kind: 'task', body: parts.task },
          { kind: 'brief', body: parts.brief ?? null, ...(parts.brief ? {} : { note: '这一轮没有工作方式说明' }) },
          live.grant
            ? { kind: 'grant', body: null, note: '见这次 Run 的授权快照', ref: { runId: live.run.id } }
            : { kind: 'grant', body: null, note: live.mode === 'work' ? '这一轮没有记授权快照' : '这一轮没有授权快照（协调助手、审阅和只读对话不按项目授权派工）' },
          { kind: 'handoff', body: parts.handoff, ...(parts.handoff ? {} : { note: '没有交接内容' }) },
          { kind: 'sent', body: request.prompt },
        ],
        requirementVersion: store.requirements.current(live.task.id, live.subtask.id)?.version ?? null,
        runtime: live.run.runtime,
        modelConfigured: live.run.model,
        cwd: live.worktree ?? null,
        ...at,
        runtimeVersion,
        appVersion: this.deps.appVersion ?? null,
      });
    } catch (error) {
      this.deps.log(`run ${live.run.id} launch snapshot failed: ${errorText(error)}`);
    }
  }

  /** 成员（不是协调助手、不是对话任务）那一轮的项目背景：按任务目标查项目记忆（监督审 V12）。 */
  private async memoryBackground(live: LiveRun): Promise<MemoryBackground | undefined> {
    if (live.role === 'coordinator' || live.mode === 'conversation') return undefined;
    const memory = this.deps.memory?.();
    if (!memory) return undefined;
    try {
      // 最多等 MEMORY_WAIT_MS（R3）：到点不带项目背景先开工，快照里写原因
      const got = await waitAtMost(memory.background(live.task.workspaceId, live.subtask.goal || live.task.goal), this.deps.memoryWaitMs ?? MEMORY_WAIT_MS);
      if (!got.late) return got.value;
      this.deps.log(`run ${live.run.id} memory background late, starting without it`);
      return { unavailable: MEMORY_LATE };
    } catch (error) {
      this.deps.log(`run ${live.run.id} memory background failed: ${errorText(error)}`);
      return undefined;
    }
  }

  /**
   * 任务授权记录（P4-14）：工作 Run 开始时按项目授权、角色和真实的工作区方式算一份范围，存成这次 Run 的快照，
   * 返回发给助手的「工作方式」。协调助手的对话 Run 和审阅 Run 不在这里（审阅的说明在审阅提示词里）。
   */
  private async grantBrief(live: LiveRun): Promise<string | undefined> {
    if (live.mode !== 'work' || !live.worktree) return undefined;
    const { store } = this.deps;
    const workspace = store.tasks.getWorkspace(live.task.workspaceId)!;
    const shared = live.worktree === workspace.rootPath || isInsideReal(live.worktree, workspace.rootPath) && isInsideReal(workspace.rootPath, live.worktree);
    const hasUpstream = (nodeOf(store, live.subtask)?.dependsOn.length ?? 0) > 0;
    const subtask = store.tasks.getSubtask(live.subtask.id) ?? live.subtask;
    const verify = !hasUpstream ? null : shared ? ({ kind: 'uncommitted' } as const) : subtask.baseCommit ? ({ kind: 'commit', sha: subtask.baseCommit } as const) : null;
    const scope = deriveScope(store.grants.project(workspace.id), {
      role: live.role,
      workspaceMode: shared ? 'current' : 'worktree',
      cwd: live.worktree,
      projectRoot: workspace.rootPath,
      verify,
    });
    if (live.policy.isolation === 'readonly') scope.writeDirs = [];
    // 本仓库已登记的工作树可以只读盘点（P4-15）：读范围里带上它们
    const trees = await registeredWorktrees(workspace.rootPath).catch(() => []);
    scope.readDirs = [...new Set([...scope.readDirs, live.worktree, ...trees])];
    live.grant = scope;
    store.grants.recordRun({
      runId: live.run.id,
      subtaskId: live.subtask.id,
      role: live.role,
      executor: live.run.runtime,
      platform: process.platform,
      workspaceMode: scope.workspaceMode,
      scope,
      enforcement: Object.fromEntries(Object.keys(scope.tiers).map((op) => [op, grantEnforcementOf(live.run.runtime, process.platform, op as keyof typeof scope.tiers)])),
    });
    return `${workBrief(scope, scopeBrief(scope), shared ? null : subtask.branch)}\n${HOSTED_HINT}`;
  }

  private track(run: RunRecord, subtask: SubtaskRecord, task: TaskRecord, role: string): LiveRun {
    const live: LiveRun = {
      run,
      subtask,
      task,
      role,
      mode: run.purpose === 'review' || run.purpose === 'kickoff' || run.purpose === 'reply' ? 'review' : task.kind === 'conversation' ? 'conversation' : 'work',
      kickoff: run.purpose === 'kickoff',
      reply: run.purpose === 'reply',
      spoke: false,
      worktree: subtask.worktreePath ?? undefined,
      handle: undefined,
      pendingReplies: [],
      approvals: new Map(),
      output: '',
      flushTimer: undefined,
      cancelRequested: false,
      check: new AbortController(),
      lease: undefined,
      policy: { isolation: 'worktree', approval: 'worktree_auto' },
      inProject: false,
      snapshot: undefined,
      guard: undefined,
      approvalGroup: undefined,
      writeRequests: new Map(),
    };
    // 开工会、答复轮：只读由宿主定（执行器按只读起），不按角色的隔离方式，也不占项目目录
    const side = live.kickoff || live.reply;
    live.policy = side ? { ...this.policyOf(task, subtask, role, live.mode), isolation: 'readonly' } : this.policyOf(task, subtask, role, live.mode);
    live.inCopy = live.mode === 'review' && this.reviewsInCopy(task, subtask, { review: true, kickoff: live.kickoff, reply: live.reply });
    live.inProject = !side && !live.inCopy && this.occupiesProject(task, subtask, role, live.mode);
    // 审阅在副本里跑着时有别的步骤进了项目目录：项目目录的变化分不清是谁的
    if (live.inProject) for (const other of this.live.values()) if (other.outside && other.task.workspaceId === task.workspaceId) other.outside.shared = true;
    this.live.set(subtask.id, live);
    return live;
  }

  /**
   * 写入型子任务的 worktree 只建一次（数据根下，分支名小写），之后各次 Run 共用。
   * 任务编号取 12 位十六进制（48 位）；计划节点再加上节点键，同一任务的各节点互不干扰。
   */
  private async ensureWorktree(live: LiveRun): Promise<string> {
    const workspace = this.deps.store.tasks.getWorkspace(live.task.workspaceId)!;
    // 开工会那一轮、答复轮只读：用节点已有的工作目录；还没有、或者已经被清理掉了就看项目目录，
    // 不提前建也不重建 worktree（有上游的节点要等上游合进来才从集成分支建；清理掉的等改要求后续做时再重建）
    if (live.kickoff || live.reply) return live.subtask.worktreePath && existsSync(live.subtask.worktreePath) ? live.subtask.worktreePath : workspace.rootPath;
    // 个人空间（AU-16）：不是 git 仓库，工作目录就是它的文件夹，不建 worktree、不拍快照
    if (workspace.kind === 'personal') return workspace.rootPath;
    // 审阅在一次性副本里（review_copy）：建不出来时独立 worktree 方式退回下面原来的做法，当前工作区方式不开始
    if (live.inCopy) {
      const copy = await this.openReviewCopy(live, workspace.rootPath, workspace.prepareCommand ?? null);
      if (copy) return copy;
    }
    // 在项目目录里干活（当前工作区方式的计划节点与审阅、直接写入者、单人主会话）：工作目录就是项目根目录，不建 worktree，
    // 也不把它记成 worktree（记成 worktree 会被当成 PalDock 的目录清理）；记下开始前已有的改动，交付时不算进去
    const soloWorktree = live.task.kind === 'conversation' && this.deps.store.projectSettings.get(live.task.workspaceId).soloIsolation === 'worktree';
    if (live.inProject && !soloWorktree) {
      await this.startSnapshot(live, workspace.rootPath);
      return workspace.rootPath;
    }
    // 主会话（和单人模式改完后的审阅）：单人模式独立 worktree 时用那个长期的 worktree，其余在项目根目录里
    if (live.task.kind === 'conversation') {
      const settings = this.deps.store.projectSettings.get(live.task.workspaceId);
      const soloWorktree = settings.mode === 'solo' && settings.soloIsolation === 'worktree';
      if (live.mode === 'review') return soloWorktree && live.subtask.worktreePath ? live.subtask.worktreePath : workspace.rootPath;
      return soloWorktree ? this.soloWorktree(live, workspace.rootPath) : workspace.rootPath;
    }
    if (live.subtask.worktreePath) {
      if (!existsSync(live.subtask.worktreePath)) await this.rebuildWorktree(live, workspace.rootPath);
      return live.subtask.worktreePath;
    }
    const key = taskKey(live.task.id).slice(0, 12);
    // 运行中改计划时被替换的节点会建同名的新子任务：第 2 版起建的子任务带上版本号，不落进旧子任务的 worktree 和分支
    const revision = live.subtask.planId ? (this.deps.store.plans.getPlan(live.subtask.planId)?.revision ?? 1) : 1;
    const node = live.subtask.nodeKey ? `-${live.subtask.nodeKey}${revision > 1 ? `-r${revision}` : ''}` : '';
    const slug = `${key}${node}`;
    const path = join(this.deps.dataRoot, 'worktrees', slug);
    const branch = `${this.limits.branchPrefix}${slug}`;
    const base = await this.worktreeBase(live.task, workspace.rootPath);
    mkdirSync(join(this.deps.dataRoot, 'worktrees'), { recursive: true });
    const start = await addWorktree(workspace.rootPath, path, branch, base);
    const updated = this.deps.store.tasks.setWorktree(live.subtask.id, path, branch, start);
    if (updated) live.subtask = updated;
    return path;
  }

  /**
   * 建审阅副本（review_copy，评估开关后面，设计 review-in-copy-design-2026-12-16.md）：被审的是这一步最近一次工作 Run 的交付——
   * 独立 worktree 方式是它的提交，当前工作区方式是它开工和交付时的两份快照。依赖目录从开发助手的目录（独立 worktree 方式）
   * 或项目目录（当前工作区方式）认链接地复制；一个都没有、项目又设了准备命令时在副本里跑准备命令（失败照样开始审阅，审阅照实写）。
   * 建不出来：记审计 review_copy.failed；当前工作区方式抛出（这一轮不开始：没占项目目录，不能退回在项目目录里审阅），
   * 独立 worktree 方式返回 undefined，退回在开发助手的目录里只读审阅（和开关关着时一样）。
   */
  private async openReviewCopy(live: LiveRun, repo: string, prepare: CheckCommand | null): Promise<string | undefined> {
    const { store } = this.deps;
    const current = modeOf(store, live.task) === 'current';
    const actor = `run:${live.run.id}`;
    try {
      const work = store.runs.latestRun(live.subtask.id);
      if (!work) throw new Error('这一步还没有交付过');
      let source: { commit: string } | { head: string; startTree: string; endTree: string };
      if (current) {
        const end = store.git.snapshot(work.id);
        if (!end?.endTree) throw new Error('找不到这次交付的工作区快照');
        const base = this.firstWorkSnapshot(live.subtask.id) ?? end;
        source = { head: base.head, startTree: base.startTree, endTree: end.endTree };
      } else {
        const commit = store.runs.getResult(work.id)?.commitSha;
        if (!commit) throw new Error('找不到这次交付的提交');
        source = { commit };
      }
      const own = live.subtask.worktreePath && existsSync(live.subtask.worktreePath) ? live.subtask.worktreePath : null;
      const copy = await createReviewCopy({ repo, dataRoot: this.deps.dataRoot, runId: live.run.id, source, depsFrom: current ? repo : own });
      live.copy = copy;
      const deps = copy.deps.stats;
      store.audit.append(actor, 'review_copy.created', copy.path.slice(0, 600), deps ? `deps:${copy.deps.dirs.length}:links:${deps.links}:outside:${deps.outsideKept}` : 'deps:0');
      if (!deps && prepare) {
        const prepared = await this.runLogged(live, prepare, copy.path, `checks/${live.run.id}.prepare.log`);
        store.audit.append(actor, 'review_copy.prepare', commandLine(prepare).slice(0, 600), prepared.status);
      }
      // 先挂上再拍：拍的时候别的步骤开始在项目目录里写，也要记成说不清
      live.outside = { baselines: null, shared: this.projectBusy(live), since: new Date().toISOString() };
      live.outside.baselines = await watchOutside(repo, current ? null : own, join(this.deps.dataRoot, 'tmp')).catch((error) => {
        this.deps.log(`watch outside ${live.run.id} failed: ${errorText(error)}`);
        return null;
      });
      return copy.path;
    } catch (error) {
      store.audit.append(actor, 'review_copy.failed', errorText(error).slice(0, 600), current ? 'not_started' : 'fallback_readonly');
      if (live.copy) await removeReviewCopy(repo, live.copy.path).catch((e) => this.deps.log(`remove review copy ${live.copy!.path} failed: ${errorText(e)}`));
      live.copy = undefined;
      live.outside = undefined;
      if (current) throw new ReasonError(`审阅副本建不出来：${errorText(error)}`);
      live.inCopy = false;
      return undefined;
    }
  }

  /**
   * 这一步第一次工作 Run 的开工快照（当前工作区方式审阅副本的基线）：退回返工后再审时，副本里 git diff 是这一步历次交付的
   * 改动合在一起，不只是最近一次。项目目录是共用的，两轮之间别的步骤在项目目录里的改动也会落在这份差异里（已知限制，设计稿九）。
   */
  private firstWorkSnapshot(subtaskId: string): RunSnapshotRecord | undefined {
    const { store } = this.deps;
    for (const { run } of store.runs.runDetails(subtaskId, { messages: false })) {
      const snap = run.purpose === 'work' ? store.git.snapshot(run.id) : undefined;
      if (snap) return snap;
    }
    return undefined;
  }

  /**
   * 审阅副本里改了什么（审阅那一轮正常结束、闸门判结论之前）：记一条审计 review_copy.changed，两类分开——
   * 已跟踪的文件改了或删了（第一类，result 里 tracked:N）、新建的文件（第二类，added:M）；target 里列文件名。
   * 第一类不为空时闸门不采纳「通过」，交给你（review-gate 按这条审计判）。比不出来（git 出错）记 tracked:unknown，同样交给你。
   */
  private async noteCopyChanges(live: LiveRun): Promise<void> {
    const copy = live.copy;
    if (!copy) return;
    const actor = `run:${live.run.id}`;
    try {
      const changes = await copyChanges(copy, join(this.deps.dataRoot, 'tmp'));
      if (changes.tracked.length === 0 && changes.added.length === 0) return;
      this.deps.store.audit.append(actor, REVIEW_COPY_CHANGED, reviewCopyTarget(changes).slice(0, 600), `${REVIEW_COPY_CHANGED_RESULT}:tracked:${changes.tracked.length}:added:${changes.added.length}`);
    } catch (error) {
      this.deps.store.audit.append(actor, REVIEW_COPY_CHANGED, `比不出改动：${errorText(error)}`.slice(0, 600), `${REVIEW_COPY_CHANGED_RESULT}:tracked:unknown`);
    }
  }

  /** 别的写入方现在占着这个项目目录：在里面干活的 Run、还在跑的长任务、正在执行的 git 卡片。 */
  private projectBusy(live: LiveRun): boolean {
    const { store } = this.deps;
    const { workspaceId } = live.task;
    return (
      [...this.live.values()].some((o) => o !== live && o.inProject && o.task.workspaceId === workspaceId) ||
      store.processes.activeOfWorkspace(workspaceId).some((p) => p.status !== 'asking') ||
      store.git.openOps(workspaceId).some((op) => op.confirmedAt !== null) ||
      // 上次没退干净的、刚叫停还没核实退出的，也可能还在写
      this.deps.oldRuns?.lockOn(store.tasks.getWorkspace(workspaceId)!.rootPath) !== undefined
    );
  }

  /**
   * 审阅前后比副本外面（监督线程 2026-12-24 定）：副本里的脚本拼出绝对路径写到外面，事先拦不住，事后要看得出来。
   * 记一条 review_copy.escaped，result 里 touched 是确实不该变的（自己的目录变了，或没有别的写入方时项目目录变了），闸门据此不采纳通过；
   * unclear 是项目目录变了、但期间有别的写入方，只记数；ignored 是被 git 忽略的文件变了，也只记数。没比成记 touched:unknown，同样不采纳。
   */
  private async noteOutside(live: LiveRun): Promise<void> {
    const watch = live.outside;
    if (!watch) return;
    live.outside = undefined;
    const { store } = this.deps;
    const note = (target: string, result: string) => store.audit.append(`run:${live.run.id}`, REVIEW_COPY_ESCAPED, target.slice(0, 600), `${REVIEW_COPY_ESCAPED_RESULT}:${result}`);
    try {
      if (!watch.baselines) throw new Error('审阅开始时没拍成');
      const touched: string[] = [];
      let unclear: string[] = [];
      const ignored: string[] = [];
      let ignoredSkipped = false;
      for (const before of watch.baselines) {
        const project = before.place === 'project';
        const hidden = await ignoredChanges(before);
        if (hidden) ignored.push(...hidden.map((f) => `${project ? '项目目录' : '这一步的工作目录'} ${f}`));
        else ignoredSkipped = true;
        const files = await outsideChanges(before, project ? store.git.doneOpsSince(live.task.workspaceId, watch.since) : [], join(this.deps.dataRoot, 'tmp'), (opId) => {
          const kept = revertedPatchFile(this.deps.dataRoot, opId);
          return existsSync(kept) ? readFileSync(kept, 'utf8') : null;
        });
        if (project && files.length > 0 && (watch.shared || this.projectBusy(live))) unclear = files;
        else touched.push(...files.map((f) => `${project ? '项目目录' : '这一步的工作目录'} ${f}`));
      }
      if (touched.length > 0) note(listed(touched), `touched:${touched.length}`);
      if (unclear.length > 0) note(listed(unclear), `unclear:${unclear.length}`);
      if (ignored.length > 0) note(listed(ignored), `ignored:${ignored.length}`);
      if (ignoredSkipped) note('被 git 忽略的文件太多，没有比', 'ignored:unknown');
    } catch (error) {
      note(`比不出改动：${errorText(error)}`, 'touched:unknown');
    }
  }

  /**
   * 记下的工作目录被清理了（做完的步骤被改要求重开时常见，AU-10）：在原位置重建。分支还在就检出它，之前的提交都在；
   * 分支也删了就从现在的起点（集成分支，已含这一步合并过的改动）新建，起点跟着改，交付时只算这次的改动。
   */
  private async rebuildWorktree(live: LiveRun, repo: string): Promise<void> {
    const { worktreePath, branch } = live.subtask;
    if (!worktreePath || !branch) return;
    const kept = await branchCommit(repo, branch).then(() => true, () => false);
    const base = await this.worktreeBase(live.task, repo);
    mkdirSync(join(this.deps.dataRoot, 'worktrees'), { recursive: true });
    await addWorktree(repo, worktreePath, branch, base);
    if (kept) return;
    const updated = this.deps.store.tasks.setWorktreeBase(live.subtask.id, base);
    if (updated) live.subtask = updated;
  }

  /**
   * 在项目目录里干活的 Run 开始时给工作区拍快照（2026-11-26 已定）：之后按两次快照的差算这次的改动，不动用户的暂存区。
   * 同时记下分支和 HEAD，供分支保护核对。
   */
  private async startSnapshot(live: LiveRun, repo: string): Promise<void> {
    const { branch, head } = await branchAndHead(repo);
    // 每轮开始前核对：同一任务上一轮在别的分支上，说明你中途切了分支，暂停，不在新分支上接着写
    const previous = this.deps.store.git.lastSnapshotOfTask(live.task.id);
    const resumedAt = this.deps.store.tasks.getWorkspace(live.task.workspaceId)?.resumedAt;
    if (previous && previous.branch !== branch && !(resumedAt && previous.createdAt <= resumedAt)) {
      const reason = REASON.branchChanged(previous.branch, branch);
      this.publish(this.deps.store.tasks.setPaused(live.task.workspaceId, reason).events);
      this.notifyBranch(live, reason, []);
      throw new ReasonError(reason);
    }
    if (!branch) throw new ReasonError(REASON.detachedHead);
    // 暂存区保护（0.3.7）：记下开始时的暂存区；读不出来（比如有未解决的合并冲突）就不开始，不能当成「没变」
    const index = await indexTree(repo, join(this.deps.dataRoot, 'tmp')).catch((error: unknown) => {
      throw new ReasonError(REASON.indexUnreadable(errorText(error)));
    });
    const startTree = await snapshotTree(repo, join(this.deps.dataRoot, 'tmp'));
    live.snapshot = { startTree, branch, head, ended: false, index };
    this.deps.store.git.startSnapshot({ runId: live.run.id, workspaceId: live.task.workspaceId, branch, head, startTree });
    this.watchBranch(live, repo);
  }

  /**
   * 分支保护（运行中）：监视 git 目录里的 HEAD（fs.watch 加每秒一次的轮询兜底，Windows 上 watch 可能漏事件）。
   * 切了分支：暂停这个项目的写入，中止检查命令、中断这一轮并结束执行器的进程树（含正在跑的测试），列出这段时间变动的文件告诉你。
   * 检测到之前已经启动的进程可能已经写了文件，无法撤销，只能报告。
   */
  private watchBranch(live: LiveRun, repo: string): void {
    const gitDir = gitDirOf(repo);
    const headRef = readHeadRef(gitDir);
    const check = () => {
      if (this.stopping || !live.guard || live.guard.tripped) return;
      if (readHeadRef(gitDir) !== live.guard.headRef) this.branchChanged(live, repo);
    };
    let watcher: FSWatcher | undefined;
    try {
      watcher = watch(gitDir, (_event, file) => {
        if (!file || String(file) === 'HEAD') check();
      });
      watcher.on('error', () => {});
    } catch {
      // 监视不了就只靠轮询
    }
    const timer = setInterval(check, this.limits.branchPollMs ?? 1000);
    timer.unref();
    live.guard = { headRef, gitDir, tripped: false, stop: () => (clearInterval(timer), watcher?.close()) };
  }

  /** 核对点（审批放行前、取证时）：分支变了就按切换处理。返回真表示已经变了。 */
  private branchMoved(live: LiveRun): boolean {
    if (!live.guard || !live.worktree) return false;
    if (!live.guard.tripped && readHeadRef(live.guard.gitDir) !== live.guard.headRef) this.branchChanged(live, live.worktree);
    return live.guard.tripped;
  }

  private branchChanged(live: LiveRun, repo: string): void {
    const guard = live.guard!;
    guard.tripped = true;
    const now = readHeadRef(guard.gitDir);
    const name = (ref: string) => ref.replace(/^ref: refs\/heads\//, '') || '（读不到）';
    const reason = REASON.branchChanged(name(guard.headRef), name(now));
    const detectedAt = Date.now();
    this.publish(this.deps.store.tasks.setPaused(live.task.workspaceId, reason).events);
    this.publish([this.deps.store.runs.addNotice(live.run.id, 'branch_changed', reason)]);
    live.check.abort();
    this.halt(live);
    // 这段时间变动的文件（含切换后已经写进去的，无法撤销）
    const start = live.snapshot?.startTree;
    // 记进进行中的收尾：退出时等它做完，免得在数据库关闭后写入
    this.background(
      (async () => {
        const changed = start ? await treeChangedFiles(repo, start, await snapshotTree(repo, join(this.deps.dataRoot, 'tmp'))).catch(() => []) : [];
        if (this.stopping) return;
        this.deps.log(`branch changed for run ${live.run.id} after ${Date.now() - detectedAt}ms; changed files: ${changed.join(', ')}`);
        this.notifyBranch(live, reason, changed);
      })(),
    );
  }

  /** 中断这一轮；中断不一定能让执行器马上停，稍后结束整棵进程树。执行器还没起来时什么都不做，由 launch 补上。 */
  private halt(live: LiveRun): void {
    void live.handle?.cancel().catch(() => {});
    setTimeout(() => void live.handle?.dispose().catch(() => {}), 2000).unref();
  }

  /** 在这个项目的主会话里留一条通知（桌面「待我处理」和对话里都看得到，没人看时按规则发到手机）。 */
  private notifyBranch(live: LiveRun, reason: string, changed: readonly string[]): void {
    // 通知放进项目最近活跃的会话；一个都没有就新建（以前是最早建的那个，默认会话现在可以删）
    const session = landingSession(this.deps.store, live.task.workspaceId, (events) => this.publish(events));
    const files = changed.length > 0 ? `\n这段时间工作区里变动的文件（切换前后都有可能，已经写入的无法撤销）：\n${changed.slice(0, 50).map((f) => `- ${f}`).join('\n')}` : '';
    const body = `${reason}。正在跑的执行已中断（含测试）。请在「项目」页选择「在新分支上继续」或「取消」。${files}`;
    this.publish(this.deps.store.coordinator.addNotice({ sessionId: session.sessionId, runId: live.run.id, kind: 'info', body }).events);
  }

  /** 结束快照（取证时、或 Run 结束时）；返回这段时间改动的文件。 */
  private async endSnapshot(live: LiveRun, repo: string): Promise<string[]> {
    return (await this.endSnapshotDiff(live, repo))?.files ?? [];
  }

  /** 结束快照并给出这一轮的改动：文件和统计都以开工时的快照为基线（不含开工前就有的未提交改动）。没有快照时返回 undefined。 */
  private async endSnapshotDiff(live: LiveRun, repo: string): Promise<{ files: string[]; stat: string } | undefined> {
    if (!live.snapshot || live.snapshot.ended) return undefined;
    live.snapshot.ended = true;
    const endTree = await snapshotTree(repo, join(this.deps.dataRoot, 'tmp'));
    this.deps.store.git.endSnapshot(live.run.id, endTree);
    await this.checkIndex(live, repo);
    const [files, stat] = await Promise.all([treeChangedFiles(repo, live.snapshot.startTree, endTree), treeDiffStat(repo, live.snapshot.startTree, endTree)]);
    this.noteReadonlyChanged(live, files);
    return { files, stat };
  }

  /** 只读角色的这一轮要不要做前后对比（决定 83，评估开关后面）：开工会那一轮什么都不让跑，不算。 */
  private readonlyWatched(live: LiveRun): boolean {
    return evalOn('readonly_judge') && live.policy.isolation === 'readonly' && !live.kickoff && !live.inCopy;
  }

  /**
   * 决定 83 的兜底（评估开关后面）：只读角色这一轮开始时记下工作区。在项目目录里干活的已经有开工快照（结束时 endSnapshotDiff 对比）；
   * 在自己或别人的工作树里（工作树方式的审阅、调研）另拍一份，release 时对比。拍不了（不是 git 仓库之类）就不对比。
   */
  private async watchReadonly(live: LiveRun): Promise<void> {
    if (!this.readonlyWatched(live) || live.snapshot || !live.worktree) return;
    live.readonlyBaseline = await snapshotTree(live.worktree, join(this.deps.dataRoot, 'tmp')).catch(() => undefined);
  }

  /** 工作树方式的那份对比（release 时在后台做）。 */
  private async readonlyDiff(live: LiveRun, worktree: string, baseline: string): Promise<void> {
    const files = await treeChangedFiles(worktree, baseline, await snapshotTree(worktree, join(this.deps.dataRoot, 'tmp')));
    if (!this.stopping) this.noteReadonlyChanged(live, files);
  }

  /**
   * 只读角色这一轮前后工作区有文件变了：记一条审计（团队动态里显示），只提醒、不判失败、不拦任何东西。
   * 同一个工作区里可能有别的步骤同时在跑，变了不一定是它改的，提醒里写明。文件名最多列 READONLY_CHANGED_SHOWN 个。
   */
  private noteReadonlyChanged(live: LiveRun, files: readonly string[]): void {
    if (files.length === 0 || !this.readonlyWatched(live)) return;
    const shown = files.slice(0, READONLY_CHANGED_SHOWN).join('、');
    const target = files.length > READONLY_CHANGED_SHOWN ? `${shown} 等 ${files.length} 个` : shown;
    this.deps.store.audit.append(`run:${live.run.id}`, 'readonly.changed', target.slice(0, 600), `${READONLY_CHANGED}:${files.length}`);
  }

  /**
   * 暂存区保护（0.3.7）：这一轮结束时暂存区和开始时不一样（助手 git add 了、执行器沙箱里绕过了拦截，或你同时暂存了），
   * 暂停这个项目，提出「保留 / 恢复」卡片，默认不自动恢复。读不出暂存区时也暂停并照实说明，不当成「没变」。
   */
  private async checkIndex(live: LiveRun, repo: string): Promise<void> {
    const before = live.snapshot!.index;
    let after: string;
    try {
      after = await indexTree(repo, join(this.deps.dataRoot, 'tmp'));
    } catch (error) {
      const reason = REASON.indexUncheckable(errorText(error));
      this.publish(this.deps.store.tasks.setPaused(live.task.workspaceId, reason).events);
      this.publish([this.deps.store.runs.addNotice(live.run.id, 'index_changed', reason)]);
      return;
    }
    if (after === before) return;
    const paths = (await git(repo, ['-c', 'core.quotepath=false', 'diff-tree', '-r', '--name-only', '-z', before, after])).split('\0').filter((f) => f !== '');
    this.deps.log(`index changed during run ${live.run.id}: ${paths.join(', ')}`);
    const gitOps = this.deps.gitOps?.();
    if (gitOps) gitOps.proposeIndexChange(live.task.workspaceId, live.run.id, before, after, paths);
    else this.publish(this.deps.store.tasks.setPaused(live.task.workspaceId, `${REASON.indexChanged(paths)}，请在「项目」页确认`).events);
    this.publish([this.deps.store.runs.addNotice(live.run.id, 'index_changed', REASON.indexChanged(paths.slice(0, 20)))]);
  }

  /** 宿主自己改了暂存区（提交卡片、恢复卡片）：这个项目里正在跑的 Run 以现在的暂存区为准，免得结束时误报。 */
  async rebaseIndex(workspaceId: string): Promise<void> {
    for (const live of this.live.values()) {
      if (live.task.workspaceId !== workspaceId || !live.snapshot || live.snapshot.ended || !live.worktree) continue;
      live.snapshot.index = await indexTree(live.worktree, join(this.deps.dataRoot, 'tmp')).catch(() => live.snapshot!.index);
    }
  }

  /** 单人模式的独立 worktree：每个项目一个（`paldock/solo-<项目>`），第一次用时从项目 HEAD 建，之后一直用；改动留在那里由你合。 */
  private async soloWorktree(live: LiveRun, repo: string): Promise<string> {
    if (live.subtask.worktreePath) return live.subtask.worktreePath;
    const slug = `solo-${taskKey(live.task.workspaceId).slice(0, 12)}`;
    const path = join(this.deps.dataRoot, 'worktrees', slug);
    mkdirSync(join(this.deps.dataRoot, 'worktrees'), { recursive: true });
    const start = await addWorktree(repo, path, `${this.limits.branchPrefix}${slug}`, 'HEAD');
    const updated = this.deps.store.tasks.setWorktree(live.subtask.id, path, `${this.limits.branchPrefix}${slug}`, start);
    if (updated) live.subtask = updated;
    return path;
  }

  /**
   * 新任务从项目 HEAD 出发；接续的任务从来源任务的分支出发（包含它提交的改动）；
   * 按计划拆分的任务从集成分支当时的最新提交出发（上游合进去的改动下游都看得到）。
   */
  private async worktreeBase(task: TaskRecord, repo: string): Promise<string> {
    const integration = task.integrationBranch;
    if (integration) {
      return branchCommit(repo, integration).catch(() => {
        throw new ReasonError(REASON.taskBranchMissing(integration));
      });
    }
    const source = task.continuedFromTaskId ? this.deps.store.tasks.getSubtaskOfTask(task.continuedFromTaskId) : undefined;
    if (!source?.branch) {
      return headCommit(repo).catch(() => {
        throw new ReasonError(REASON.noCommits);
      });
    }
    const branch = source.branch;
    return branchCommit(repo, branch).catch(() => {
      throw new ReasonError(REASON.continuedBranchMissing(branch));
    });
  }

  private onEvent(live: LiveRun, event: RuntimeEvent): void {
    if (this.stopping) return;
    try {
      this.handle(live, event);
    } catch (error) {
      // 状态写入失败（例如版本冲突）不能让执行器事件循环崩溃；记录后按失败收尾
      this.deps.log(`run ${live.run.id} event ${event.type} failed: ${errorText(error)}`);
      if (TERMINAL_EVENTS.has(event.type) && this.live.get(live.subtask.id) === live) this.finish(live, 'failed', 'blocked', REASON.internalError(errorText(error)), 'internal');
    }
  }

  private handle(live: LiveRun, event: RuntimeEvent): void {
    const { store } = this.deps;
    const kind = activityOf(event, live.activity?.kind);
    if (kind) live.activity = { atMs: Date.now(), kind };
    if (live.retry && modelAnswered(event)) this.noteRetry(live, undefined);
    if ((event.type === 'tool_activity' && event.kind !== 'paldock') || event.type === 'file_written' || event.type === 'approval_request') live.usedOtherTools = true;
    switch (event.type) {
      case 'reasoning':
        return;
      case 'retrying':
        return this.noteRetry(live, { sinceMs: live.retry?.sinceMs ?? Date.now(), nextMs: Date.now() + event.delayMs, kind: event.kind });
      case 'usage':
        live.usageSoFar = event.usage;
        return;
      case 'tool_activity':
        return this.noteTool(live, event.phase, event.kind);
      case 'thread':
        if (store.runs.recordThread(live.run, event.threadId)) live.run = { ...live.run, nativeThreadId: event.threadId };
        else this.deps.log(`run ${live.run.id} 的 thread 与记录不符`);
        if (live.lease) this.pool.recordThread(live.lease, event.threadId);
        return;
      case 'model':
        return store.launches.setModelReported(live.run.id, event.model);
      case 'turn':
        if (store.runs.recordTurn(live.run.id, event.turnId)) live.run = { ...live.run, nativeTurnId: event.turnId };
        // 早到的审批可能已让 Run 进入 waiting_approval，此时不回退
        return this.publish(live.run.status === 'starting' ? this.runTo(live, 'running') : []);
      case 'output_delta':
        live.spoke = true;
        live.output += event.text;
        this.deps.publishEphemeral({ type: 'run.output_delta', runId: live.run.id, text: event.text });
        // 协调助手的对话回复整轮存成一条（2026-11-27 实测：中途停顿超过检查点间隔会被拆成两条消息、两张卡片）；
        // 桌面上的流式显示走临时事件，不受影响。专业助手的长输出照旧按检查点分段存
        if (live.mode !== 'conversation') live.flushTimer ??= setTimeout(() => this.flushOutput(live), this.limits.outputCheckpointMs);
        return;
      case 'approval_request':
        if (event.request.writes?.length) live.writeRequests.set(event.request.nativeRequestId, event.request.writes);
        return this.onApprovalRequest(live, event.request);
      case 'file_written':
        return this.publish(this.deps.store.transaction(() => {
          this.recordWrites(live, event.writes);
          return this.settleWritten(live, event.writes.map((w) => w.path));
        }));
      case 'approval_result':
        return this.publish(this.settleResult(live, event.nativeRequestId, event.ok, event.detail));
      case 'user_question':
        return this.onUserQuestion(live, event.nativeRequestId, event.questions);
      case 'steer_status':
        return this.deps.onSteerStatus?.(live.run.id, event.id, event.status);
      case 'approval_withdrawn':
        return this.onApprovalWithdrawn(live, event.nativeRequestId);
      case 'notice':
        return this.publish([store.runs.addNotice(live.run.id, event.code, event.detail)]);
      case 'completed':
        if (event.usage) store.runs.recordUsage(live.run.id, { ...event.usage, costUsd: event.usage.costUsd ?? null });
        return this.background(this.finishSucceeded(live, event.finalMessage));
      case 'failed':
        if (event.usage) store.runs.recordUsage(live.run.id, { ...event.usage, costUsd: event.usage.costUsd ?? null });
        return this.finishRunFailed(live, event);
      case 'interrupted':
        if (event.usage) store.runs.recordUsage(live.run.id, { ...event.usage, costUsd: event.usage.costUsd ?? null });
        return this.finishInterrupted(live, REASON.interrupted, 'interrupted');
      case 'disconnected':
        return this.background(this.reconcile(live, event.message));
    }
  }

  private onApprovalRequest(live: LiveRun, original: RuntimeApprovalRequest): void {
    // 审批说明、命令原文、执行器自述先脱敏再用（2026-11-30：远端地址里可能带令牌，不进审批卡片和审计）；
    // 脱敏只换掉凭据本身，路径和命令结构不变，不影响下面的分类
    const request = redactRequest(original);
    // 宿主直接放行（2026-11-25 / 11-26 已定：Windows 上可写角色「不隔离」，不逐条审批）：worktree 内的文件改动，
    // 以及 Claude 在 worktree 内跑的普通命令。Codex 的 workspace-write 沙箱本来就不会为这些来要审批，它来审批的命令
    // 都是要越过沙箱的，照旧审批；不认识的执行器同样按越过沙箱对待。规则见 domain 的 classifyCommand / isAutoApproved。
    // 协调助手的对话 Run 不自动放行。每次记一条审计。
    // 项目设置（2026-11-26 已定）：只读时写文件一律拒绝；审批严格度决定哪些由宿主直接放行。直接在项目目录里改时，工作目录就是项目目录。
    // 审批放行前核对分支：变了就不放行
    // 已叫停：不再记审批（停止后新增审批为 0），直接回 cancel
    if (live.cancelRequested || this.stopRequested(live.task.id)) {
      this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), 'deny:cancelled');
      return this.reply(live, request.nativeRequestId, 'cancel');
    }
    // 开工会那一轮只读、只交问题：执行器要的权限一律拒绝，不转给你
    if (live.kickoff) {
      this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), 'deny:kickoff');
      return this.reply(live, request.nativeRequestId, 'deny');
    }
    // 个人空间（AU-16）只读由宿主保证：改文件、不是纯只读的命令、扩展权限一律拒绝，不转给你；读文件照现有规则往下走
    if (isPersonalSpace(this.deps.store, live.task.workspaceId) && !readsOnly(request)) {
      this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), 'deny:personal_readonly');
      return this.reply(live, request.nativeRequestId, 'deny');
    }
    if (this.branchMoved(live)) return this.reply(live, request.nativeRequestId, 'deny');
    if (live.worktree) {
      const operation = operationOf(request, live.worktree);
      const actor = `run:${live.run.id}`;
      // 宿主禁止写路径（P4-17，2026-12-01 Willem 定）：同仓库其他工作树、git 管理目录不许直接写，命中的直接拒绝、不转给你
      const own = live.worktree;
      const same = (a: string, b: string) => isInsideReal(a, b) && isInsideReal(b, a);
      const hit = protectedWriteHit(request, {
        cwd: request.cwd ?? own,
        protectedPaths: protectedPathsOf(own, same),
        isInside: isInsideReal,
        resolve: (base, path) => resolve(base, path),
      });
      if (hit) {
        // 审计里带上原因（含完整的目标路径）：执行器把命令包成 powershell.exe -Command 时摘要被截断，事后要能对上是哪一步
        this.deps.store.audit.append(actor, 'approval.auto', `${request.summary.slice(0, 200)} ⟶ ${hit}`.slice(0, 600), 'deny:protected_path');
        this.publish([this.deps.store.runs.addNotice(live.run.id, 'protected_path_denied', `拒绝了：${hit}。同仓库其他工作树和 git 管理数据只能经你确认后由 PalDock 处理`)]);
        return this.reply(live, request.nativeRequestId, 'deny');
      }
      // 当前工作区方式：提交、推送、合并由你在对话里指挥（卡片确认），助手自己运行改仓库状态的 git 命令一律拒绝
      // 审阅副本和项目共用 .git（review_copy）：两种方式下 git 只放只读的（白名单），别的一律拒绝
      const current = modeOf(this.deps.store, live.task) === 'current';
      const command = request.kind === 'command' ? (request.command ?? '') : null;
      if (command !== null && (current || live.inCopy) && isGitWrite(command)) {
        this.deps.store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), 'deny:git_write');
        this.publish([this.deps.store.runs.addNotice(live.run.id, 'git_write_denied', `拒绝了助手自己运行的 git 命令：${command.slice(0, 200)}`)]);
        return this.reply(live, request.nativeRequestId, 'deny');
      }
      // 副本里只放查看用的 git（白名单）：单用一个结果码，告诉执行器能用哪些（监督复审 dd796b8 B6）
      if (command !== null && live.inCopy && copyGitDenied(command)) {
        this.deps.store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), 'deny:copy_git');
        this.publish([this.deps.store.runs.addNotice(live.run.id, 'git_write_denied', `副本里拒绝了助手运行的 git 命令（只放查看用的）：${command.slice(0, 200)}`)]);
        return this.reply(live, request.nativeRequestId, 'deny', REVIEW_COPY_GIT_DENIED);
      }
      if (live.policy.isolation === 'readonly' && request.kind === 'file_change') {
        this.deps.store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), 'deny:readonly');
        // 审阅在副本里（review_copy）：改文件的工具照旧拒绝，告诉它临时文件用命令建
        return this.reply(live, request.nativeRequestId, 'deny', live.inCopy ? REVIEW_COPY_EDIT_DENIED : undefined);
      }
      if (this.asksRemoteChange(live, request)) return;
      // 读 git 凭据（.git/config、.git-credentials，2026-11-30 Willem 定）：远端地址可能带令牌，一律问你，不当成盘点或项目内命令放行
      if (request.kind === 'command' && SENSITIVE_GIT.test(request.command ?? '')) return this.askApproval(live, request, 'sensitive');
      if (this.asksGit(live, request)) return;
      // 叫醒看长任务结果的那一轮：只读这个子任务长任务的日志文件（在数据目录里，整个数据目录算敏感），只放行这几个文件本身（AU-14）
      if (this.readsOnlyJobLogs(live, request)) {
        this.deps.store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), 'allow:read_job_log');
        return this.reply(live, request.nativeRequestId, 'allow_once');
      }
      // 只读工具要读允许范围之外的路径：按分层处理（2026-11-26 已定），不走下面的通用放行规则
      if (request.readPaths?.length) {
        // 读本仓库已登记的工作树（任务授权的读范围）：和只读盘点一样由宿主放行（P4-18 实测：清理旧工作树前要先看里面的文件）
        const scope = live.grant;
        if (scope && request.readPaths.every((p) => scope.readDirs.some((root) => isInsideReal(root, p))) && !request.readPaths.some((p) => this.sensitive(p))) {
          this.deps.store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), 'allow:grant:inventory_worktrees');
          return this.reply(live, request.nativeRequestId, 'allow_once');
        }
        const route = this.readRoute(live, request.readPaths);
        if (route === 'inside' || route === 'own_output') {
          this.deps.store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), route === 'inside' ? 'allow:read' : 'allow:read_own_output');
          return this.reply(live, request.nativeRequestId, 'allow_once');
        }
        return this.askApproval(live, request, route);
      }
      // 每一句都只读、但有变量展开不出来：判断不了读的是哪里，不当成项目内命令直接放行，按授权交协调助手（2026-11-30 Willem 定）
      const check = request.kind === 'command' ? readOnlyCheck(request.command ?? '').kind : null;
      const uncertain = check === 'uncertain';
      // 答复轮的只读由宿主定（监督线程 11:02Z、11:07Z），不看角色的审批严格度、不走授权、不交协调助手：
      // 只读命令按协调助手那条判断放行（只碰这一轮的工作目录和项目目录里不敏感的路径），跑测试的放行；
      // 别的命令、读别处的、说不准的和其他种类的权限请求一律问你（改文件上面已拒）
      if (live.reply) {
        if (request.kind === 'command' && (this.replyReadsOnly(live, request.command ?? '', request.cwd ?? own) || runsTestsIn(request.command ?? '', own, request.cwd ?? own))) {
          this.deps.store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), 'allow:reply_readonly');
          return this.reply(live, request.nativeRequestId, 'allow_once');
        }
        return this.askApproval(live, request, undefined);
      }
      // 只读角色（调研、审阅）的 Claude 命令：宿主判定只读的、跑测试的才直接放行；别的命令可能写文件，
      // 按改文件走授权（能代批的交协调助手，否则问你；审阅没有任务授权，一律问你）（Willem 2026-12-04 09:46Z 选定）
      // 审阅在副本里（review_copy）的命令不按只读角色算：按可写角色在自己目录里的规则走（命令放行看审批严格度，项目外、装依赖、删除照旧问）
      const readonlyWrites =
        live.policy.isolation === 'readonly' && !live.inCopy && live.run.runtime === 'claude' && request.kind === 'command' && check !== 'readonly' && !runsTestsIn(request.command ?? '', own, request.cwd ?? own);
      const auto =
        !uncertain &&
        !readonlyWrites &&
        live.policy.approval === 'worktree_auto' &&
        isAutoApproved(operation, { commandsAreSandboxEscapes: live.run.runtime !== 'claude' });
      if (auto && !(live.policy.isolation === 'readonly' && operation === 'write_in_worktree')) {
        this.deps.store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), `allow:${operation}`);
        return this.reply(live, request.nativeRequestId, 'allow_once');
      }
      if (readonlyWrites && READONLY_ROLE_OTHER_COMMANDS === 'ask_user') return this.askApproval(live, request, undefined);
      // 决定 83（评估开关后面）：这类命令里宿主排除不了的，交协调助手判；调研（有授权）和审阅（没有授权）一样走这里
      // 决定 84：awk 的 ~ 和 /正则/ 让整条命令按词看像碰项目外（write_outside_worktree），这种也进来，由 readonlyCommandAsk 的第二层去掉认出的字面量再判项目外
      const delegable = operation === 'run_command_in_worktree' || operation === 'write_outside_worktree';
      const delegated = readonlyWrites && delegable && check === 'no' ? this.readonlyCommandAsk(live, request) : null;
      if (delegated) return this.askApproval(live, request, undefined, delegated);
      if (live.grant) return this.routeByGrant(live, request, readonlyWrites && operation === 'run_command_in_worktree' ? 'write_in_worktree' : operation);
    }
    if (this.asksRemoteChange(live, request)) return;
    // 协调助手那一轮不跑测试（评估中，监督线程 2026-12-09）：测试会执行项目代码、可能在项目目录里写文件；
    // 直接拒绝、不出审批卡片，复现写进计划交给成员（提示词里有同一条）。别的非只读命令照旧问你
    if (this.coordinatorRunsTests(live, request)) {
      this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), 'deny:coordinator_test');
      return this.reply(live, request.nativeRequestId, 'deny');
    }
    // 协调助手那一轮自己查项目（评估中，research-task-analysis.md 2.5）：确定只读、只碰项目目录里不敏感的路径，宿主放行并记审计
    if (this.coordinatorReadsProject(live, request)) {
      this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), 'allow:coordinator_readonly');
      return this.reply(live, request.nativeRequestId, 'allow_once');
    }
    this.askApproval(live, request, request.readPaths?.length ? 'user' : undefined);
  }

  /**
   * 决定 85（2026-12-14 Willem 定，出厂规则、不在评估开关后面）：发布、部署、远程登录和执行、远程传文件、云平台命令行、改登录凭据、
   * 带上传或非 GET 的网络请求、改 GitHub / GitLab 上的东西（远程变更，domain 的 remoteChangeOf）一律问你：
   * 不看联网设置、审批人、完全访问和角色，不交协调助手，不按「本任务内同范围」记住。拒绝类的规则（叫停、开工会、个人空间、
   * 禁止写路径、当前方式下的 git 写、只读改文件）在它前面，照旧拒绝。认不出来的写法（npm run deploy、./deploy.sh 之类）照旧走原来的规则。
   */
  private asksRemoteChange(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    const remote = request.kind === 'command' ? remoteChangeOf(request.command ?? '') : null;
    if (!remote) return false;
    this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), `ask:remote_change:${remote.kind}`);
    this.askApproval(live, request, undefined);
    return true;
  }

  /**
   * git 命令认不得、或命令名写在变量里的一律问你（独立审查第 4 条，2026-12-23 监督线程定，评估开关外面）：不认得的子命令、git config 写入、
   * 强改或删引用、带进来的配置不在无害名单里、命令名是变量或替换。和远程变更一样，不看角色和授权，不交协调助手，不按「本任务内同范围」记住。
   */
  private asksGit(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    const git = request.kind === 'command' ? gitAskOf(request.command ?? '') : null;
    if (!git) return false;
    this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), `ask:git:${git.kind}`);
    this.askApproval(live, request, undefined);
    return true;
  }

  /** 答复轮的命令只读、只碰这一轮的工作目录和项目目录里不敏感的路径（别的已登记工作树不算）。 */
  private replyReadsOnly(live: LiveRun, command: string, cwd: string): boolean {
    const root = this.deps.store.tasks.getWorkspace(live.task.workspaceId)?.rootPath;
    const roots = [live.worktree!, ...(root ? [root] : [])];
    return coordinatorReadOnly(command, { cwd, roots, sensitive: (p) => this.sensitive(p) });
  }

  /**
   * self_research 开着、团队模式下协调助手的对话 Run（没有任务授权、不是个人空间）：只读命令可由宿主直接放行，Claude 不给 PowerShell。
   * 单人模式不管（监督线程 2026-12-16 定：单人那个助手本来就该能跑测试，照单人设置走）。
   */
  private coordinatorReadOnlyRound(live: LiveRun): boolean {
    return (
      evalOn('self_research') &&
      live.mode === 'conversation' &&
      !live.grant &&
      !isPersonalSpace(this.deps.store, live.task.workspaceId) &&
      !isSolo(this.deps.store, live.task.workspaceId)
    );
  }

  /**
   * 决定 83（2026-12-14 Willem「协调助手来判吧」，评估开关后面）：只读角色（审阅、调研）的 Claude 要跑的命令不在只读白名单里、也不是跑测试时，
   * 只交认得的形状（第一层 delegableShape：只读的段加 node / python 跑内联脚本或自己目录里的脚本文件，cd 和脚本文件按真实路径核对在自己目录里），
   * 再排除 readonlyDelegateBlock 的那几类（第二层：项目外、删除、联网、装依赖、git、写、系统、间接执行、往外发消息、太长、有换行或看不见的字符）
   * 和碰到敏感路径的，剩下的交协调助手在代批席位里判；协调助手不在、项目设成「我来批」的返回 null（照旧问你）。
   * 审批记成 grantOp run_commands：项目授权里跑命令本来就是 allowed，别的路径从来不会拿它来问，按它认出这一类；
   * 不带指纹，协调助手只能批这一次，不能放行本任务内同范围的。审批内容不是整条命令的（不是 Claude 适配器给的）不交。decideApproval 不用改（交给它的、不敏感、带 grantOp 的才能判）。
   */
  private readonlyCommandAsk(live: LiveRun, request: RuntimeApprovalRequest): GrantAsk | null {
    if (!evalOn('readonly_judge') || !this.coordinatorAvailable(live)) return null;
    // 审批内容就是整条命令（Claude 适配器这样给）才交：协调助手看到的和要执行的是同一段文字，不会只看到截断的摘要
    if (!request.command || request.detail !== request.command) return null;
    if (this.deps.store.grants.project(live.task.workspaceId).approver === 'me') return null;
    // 第一层：只交认得的形状（只读的段加 node / python 跑内联脚本或自己目录里的脚本文件），cd 和脚本文件按真实路径核对在自己目录里
    const steps = delegableShape(request.command);
    if (!steps || !shapeInOwnDir(steps, live.worktree!, request.cwd ?? live.worktree!)) return null;
    // 第二层：整条命令再过 readonlyDelegateBlock 和敏感路径
    const block = readonlyDelegateBlock(request.command, { worktree: live.worktree!, cwd: request.cwd, isInside: isInsideReal }, steps);
    if (block || this.touchesSensitive(live, request)) return null;
    return { op: 'run_commands', fingerprint: null, purpose: READONLY_COMMAND_PURPOSE(this.whoOf(live)), toCoordinator: true };
  }

  /** 协调助手那一轮要跑测试（testCommandOf 认的，带不带 cd、cd 到哪都算；路径写反斜杠的也算）。 */
  private coordinatorRunsTests(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    return request.kind === 'command' && !!request.command && this.coordinatorReadOnlyRound(live) && testCommandOf(request.command.replace(/\\/g, '/')) !== null;
  }

  /** 评估开关开着、协调助手的对话 Run（没有任务授权、不是个人空间）要跑的命令，按 coordinatorReadOnly 判断能不能直接放行。 */
  private coordinatorReadsProject(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    if (request.kind !== 'command' || !request.command || !this.coordinatorReadOnlyRound(live)) return false;
    const root = this.deps.store.tasks.getWorkspace(live.task.workspaceId)?.rootPath;
    return !!root && coordinatorReadOnly(request.command, { cwd: request.cwd ?? root, roots: [root], sensitive: (p) => this.sensitive(p) });
  }

  /**
   * 按任务授权处理（P4-15，2026-11-27 已定）：在范围内、或和本任务里批过的例外同范围 → 宿主直接放行并记审计；
   * 可以代批 → 交协调助手在代批席位里判断（独立协调回合，发起请求的 Run 不能自批）；其余问你，第一屏写清为了什么、和上次有何不同。
   */
  private routeByGrant(live: LiveRun, request: RuntimeApprovalRequest, operation: OperationKind): void {
    const { store } = this.deps;
    const scope = live.grant!;
    let op = grantOpFor(operation, request, { sandboxEscape: live.run.runtime !== 'claude', worktrees: scope.readDirs, isInside: isInsideReal });
    const outsideRead = op === 'read_outside' ? (readOnlyPaths(request.command ?? '') ?? []).filter((p) => !scope.readDirs.some((root) => isInsideReal(root, p))) : [];
    if (outsideRead.some((p) => this.sensitive(p))) op = 'read_sensitive';
    // 盘点也一样：碰到敏感路径（例如别的工作树的 .git/config）只能你批；相对路径、git 的 HEAD:.env、-- .env 也算（2026-12-04）
    if (op === 'inventory_worktrees' && this.touchesSensitive(live, request)) op = 'read_sensitive';
    const command = request.command ?? request.summary;
    const target = op === 'launch_outside_sandbox' ? launchTarget(command) : request.kind === 'file_change' ? (request.paths ?? []).join('\n') : command;
    const upload = request.kind === 'command' && hasUpload(command);
    const fingerprint = scopeFingerprint({ target, artifactSha256: this.artifactHash(request.cwd ?? live.worktree!, target), dirs: scope.writeDirs, network: scope.network, upload });
    const exceptions = store.grants.exceptions(live.task.id).filter((e) => e.op === op);
    const reused = scope.tiers[op] !== 'allowed';
    // 升级前把某个角色设成「每条都审批」的项目，按 2026-11-27 的决定已经升级成「我来批」（项目授权）：可以代批的问你，
    // 范围内的照常由宿主放行，不再逐条问（实测：工作树里的 mkdir -p 也被转成审批）
    const route = routeByGrant(scope, exceptions, op, fingerprint);
    const actor = `run:${live.run.id}`;
    if (route === 'allow') {
      store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), `allow:grant:${op}${reused ? ':exception' : ''}`);
      if (reused) {
        const label = exceptions.find((e) => e.fingerprint === fingerprint)!.label;
        this.publish([store.runs.addNotice(live.run.id, 'grant_reused', `${this.whoOf(live)}申请${label}；产物和范围与上次批准一致，由 PalDock 放行。`)]);
      }
      return this.reply(live, request.nativeRequestId, 'allow_once');
    }
    const ask = { op, tier: scope.tiers[op], role: scope.role, goal: live.task.title, who: this.whoOf(live), target, upload, previous: exceptions };
    this.askApproval(live, request, undefined, { op, fingerprint, purpose: grantPurpose(ask), content: grantContent(ask), toCoordinator: route === 'coordinator' && this.coordinatorAvailable(live) });
  }

  /** 运行目标是一个现有文件时的内容哈希（同一个 EXE 才算同范围）；读不到或太大时为 null。 */
  private artifactHash(cwd: string, target: string): string | null {
    try {
      const path = resolve(cwd, target);
      const stat = statSync(path);
      if (!stat.isFile() || stat.size > MAX_HASH_BYTES) return null;
      return createHash('sha256').update(readFileSync(path)).digest('hex');
    } catch {
      return null;
    }
  }

  /** 团队动态和审批说明里的「谁」：角色的显示名。 */
  private whoOf(live: LiveRun): string {
    const profile = AgentRole.safeParse(live.role);
    return (profile.success && this.deps.store.agents.getProfile(profile.data)?.displayName) || live.role;
  }

  /** 有没有协调助手可以代批：服务开了协调代批、发起请求的不是协调助手自己、项目有主会话。 */
  private coordinatorAvailable(live: LiveRun): boolean {
    const isCoordinator = live.task.kind === 'conversation' || live.subtask.role === 'coordinator';
    return (this.deps.coordinatorApprovals ?? false) && !isCoordinator && this.deps.store.coordinator.mainSessions(live.task.workspaceId).length > 0;
  }

  /**
   * 记一条待审批。同一次 Run 在 approvalGroupMs 之内的审批归为一组（桌面一张卡、外部渠道一条消息），各项仍独立审计、独立过期。
   * 项目外只读：敏感路径高风险、只能你批；交给协调助手的先标上 routed_to，协调助手 coordinatorApprovalMs 内没答复就回到你这里。
   */
  private askApproval(live: LiveRun, request: RuntimeApprovalRequest, read: ReadRoute | undefined, grant?: GrantAsk): void {
    const now = Date.now();
    if (!live.approvalGroup || now - live.approvalGroup.at > this.limits.approvalGroupMs) live.approvalGroup = { id: `grp_${randomUUID()}`, at: now };
    // 远程变更（决定 85）：不管从哪条路走到这里，都只能你批：高风险、不交协调助手、不带授权（不能记成本任务的例外）
    const remote = request.kind === 'command' ? remoteChangeOf(request.command ?? '') : null;
    // git 认不得的也一样（独立审查第 4 条）；读敏感路径的照旧按敏感问
    const git = request.kind === 'command' && !remote && !read ? gitAskOf(request.command ?? '') : null;
    if (remote || git) grant = undefined;
    const riskLevel = remote || git ? 'high' : read ? (read === 'sensitive' ? 'high' : 'medium') : riskOf(request, live.worktree ?? '');
    // 外部渠道据此不露路径：读敏感路径（含按授权判成的），改文件、命令碰到敏感路径的也算；敏感的只能你批，不交协调助手
    const sensitive = read === 'sensitive' || grant?.op === 'read_sensitive' || this.touchesSensitive(live, request);
    const toCoordinator = !remote && !sensitive && (read === 'coordinator' || !!grant?.toCoordinator);
    // 审批内容（AU-06）：按授权问的用授权的说明；其余宿主按请求类型写，背景取任务目标 + 执行器原话
    const content = remote
      ? remoteChangeContent(remote, request.summary, live.task.title, this.whoOf(live), request.reason)
      : git
        ? gitAskContent(git, request.summary, live.task.title, this.whoOf(live), request.reason)
        : (grant?.content ??
          requestContent({
            kind: request.kind,
            summary: request.summary,
            paths: request.readPaths ?? request.paths,
            goal: live.task.title,
            who: this.whoOf(live),
            reason: request.reason,
            read: read === 'sensitive' ? 'sensitive' : read ? 'outside' : undefined,
            risk: riskLevel,
          }));
    // 同一条远程变更之前批准过、做成了或结果不明：先说清楚再让你决定（run_limits）
    const repeated = remote && evalOn('run_limits') ? repeatedChange(this.deps.store, live.task.id, request.summary) : undefined;
    const change = this.deps.store.runs.requestApproval({
      runId: live.run.id,
      kind: request.kind,
      riskLevel,
      summary: request.summary,
      detail: request.reason ? `${request.detail ?? ''}\n理由（执行器自述）：${request.reason}`.trim() : (request.detail ?? null),
      cwd: request.cwd ?? null,
      nativeRequestId: request.nativeRequestId,
      ttlMs: this.limits.approvalTtlMs,
      access: read ? 'read' : null,
      sensitive,
      groupId: live.approvalGroup.id,
      routedTo: toCoordinator ? 'coordinator' : null,
      ...(grant ? { grantOp: grant.op, purpose: grant.purpose, ...(grant.fingerprint ? { fingerprint: grant.fingerprint } : {}) } : {}),
      ...(remote ? { purpose: `${REMOTE_CHANGE_PURPOSE}${REMOTE_CHANGE_TEXT[remote.kind]}（${remote.what}）` } : {}),
      ...(request.reason ? { reason: request.reason } : {}),
      content: repeated ? { ...content, background: [repeated, content.background].filter(Boolean).join('\n') } : content,
    });
    live.approvals.set(change.record.id, request.nativeRequestId);
    (live.askedBy ??= new Map()).set(request.nativeRequestId, change.record.id);
    if (request.kind === 'file_change' && request.paths?.length) {
      const cwd = request.cwd ?? live.worktree ?? '';
      (live.fileApprovals ??= new Map()).set(change.record.id, { keys: request.paths.map((p) => pathKey(cwd, p)), paths: request.paths });
    }
    if (toCoordinator) this.coordinatorDeadline(change.record.id);
    // 审批请求可能先于 turn 事件到达（Run 仍是 starting），先进入 running
    const started = live.run.status === 'starting' ? this.runTo(live, 'running') : [];
    this.publish([...change.events, ...started, ...this.runTo(live, 'waiting_approval')]);
  }

  /**
   * 改文件的路径、权限扩展要的读写范围、命令里提到的词有没有敏感的（AU-06）。
   * 命令按词判（commandWords：带不带斜杠都算，~ 和 $HOME 换成主目录）。
   */
  private touchesSensitive(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    const cwd = request.cwd ?? live.worktree ?? '';
    const paths =
      request.kind === 'command'
        ? commandWords(request.command ?? '', cwd, homedir(), resolve)
        : (request.kind === 'file_change' ? (request.paths ?? []) : [...(request.fileSystem?.read ?? []), ...(request.fileSystem?.write ?? [])]).map((p) => resolve(cwd, p));
    return paths.some((p) => this.sensitive(p));
  }

  /** 这次读的只有本子任务长任务的日志文件（逐个文件比对，同一文件的不同写法都认；目录、别的日志都不算）。 */
  private readsOnlyJobLogs(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    const paths = request.readPaths?.length ? request.readPaths : request.kind === 'command' ? readOnlyPaths(request.command ?? '') : null;
    if (!paths?.length) return false;
    const logs = this.deps.store.processes.ofSubtask(live.subtask.id).flatMap((p) => (p.kind === 'job' && p.logPath ? [p.logPath] : []));
    const cwd = request.cwd ?? live.worktree ?? '';
    return paths.every((p) => logs.some((log) => isInsideReal(log, resolve(cwd, p))));
  }

  /** 敏感路径（家目录下的凭据、PalDock 数据目录等），见 isSensitiveFor。 */
  private sensitive(path: string): boolean {
    return isSensitiveFor(this.deps.dataRoot, path);
  }

  /**
   * 项目外只读的分层：都在项目里、或都是这一轮生成的文件（创建时间不早于 Run 开始）→ 直接放行；
   * 有敏感路径 → 只能你批；发起读取的不是协调助手自己、项目有主会话 → 交协调助手判断；其余你批。路径按真实路径（跟随链接）判断。
   */
  private readRoute(live: LiveRun, paths: readonly string[]): ReadRoute {
    const real = (p: string) => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    };
    const startMs = Date.parse(live.run.startedAt);
    return routeRead({
      paths,
      inside: (p) => isInsideReal(live.worktree!, p),
      sensitive: (p) => this.sensitive(p),
      createdThisRun: (p) => {
        try {
          return statSync(real(p)).birthtimeMs >= startMs;
        } catch {
          return false;
        }
      },
      coordinatorAvailable: this.coordinatorAvailable(live),
    });
  }

  /** 协调助手没在时限内答复：回到你这里（桌面和外部渠道照常提醒）。 */
  private coordinatorDeadline(approvalId: string): void {
    const timer = setTimeout(() => {
      this.routeTimers.delete(timer);
      if (this.stopping) return;
      const change = this.deps.store.runs.routeApproval(approvalId, null, `协调助手 ${Math.round(this.limits.coordinatorApprovalMs / 1000)} 秒内没有答复`);
      if (change) this.publish(change.events);
    }, this.limits.coordinatorApprovalMs);
    timer.unref();
    this.routeTimers.add(timer);
  }

  /** 执行器自己收回了请求：审批置为 cancelled，不再回复执行器。 */
  private onApprovalWithdrawn(live: LiveRun, nativeRequestId: string): void {
    for (const [approvalId, nativeId] of live.approvals) {
      if (nativeId !== nativeRequestId) continue;
      const approval = this.deps.store.runs.getApproval(approvalId);
      if (approval?.status === 'pending') {
        this.publish(this.deps.store.runs.decideApproval(approval.id, approval.version, 'cancelled', 'policy').events);
      }
      return this.releaseApproval(live, approvalId);
    }
  }

  /** 流式输出只走临时事件；到检查点或 Run 结束时合并成一条持久消息。 */
  private flushOutput(live: LiveRun): void {
    clearTimeout(live.flushTimer);
    live.flushTimer = undefined;
    // 进度唤醒（P4-19）：协调助手这一轮的话不进主对话
    if (live.quiet) live.output = '';
    if (live.output === '' || !live.run.sessionId) return;
    // 协调助手这一轮已经用 suggest_decision 问过同一件事：回复几乎是同样的话就不再存一遍（2026-11-27 实测连发两条）
    if (live.mode === 'conversation' && this.deps.store.messages.ofRun(live.run.id).some((m) => nearlySame(m.body, live.output))) {
      live.output = '';
      return;
    }
    // 回复几乎就是这一轮用 notify_user 发的通知（2026-12-02 飞书复测：发了 Q43 又把同样的话说一遍）：不再存一遍
    if (live.mode === 'conversation' && this.repeatsNotice(live.run.sessionId, live.run.id, live.output)) {
      live.output = '';
      return;
    }
    const text = live.output;
    live.output = '';
    this.appendReply(live, live.run.sessionId, text);
  }

  /**
   * 存一段回复。协调助手在任务事件之后说「完成 / 成功」而记录对不上（AU-00）：先存宿主按记录说的一句，
   * 原话标成「与记录不符」存在后面（桌面折叠显示，渠道不转发）。
   */
  private appendReply(live: LiveRun, sessionId: string, text: string): void {
    const { store } = this.deps;
    const conversation = live.mode === 'conversation';
    const host = conversation ? claimMismatch(store, live.run.id, text) : undefined;
    const goOn = conversation ? this.deps.oldRuns?.goOnNote(sessionId) : undefined;
    // 这一轮处理的话都说同一个任务时，回复也记到那个任务上（任务群里看得到回答，AU-02 b 段）
    const taskId = conversation ? store.messages.replyTaskOf(live.run.id) : null;
    if (goOn) this.publish(store.messages.append(sessionId, 'system', goOn, live.run.id, null, HOST_SOURCE, 'paldock', taskId).events);
    if (!host) return this.publish(store.messages.append(sessionId, 'assistant', text, live.run.id, null, null, live.role, taskId).events);
    this.publish([
      ...store.messages.append(sessionId, 'system', host, live.run.id, null, HOST_SOURCE, 'paldock', taskId).events,
      ...store.messages.append(sessionId, 'assistant', text, live.run.id, null, MISMATCH_SOURCE, live.role, taskId).events,
    ]);
  }

  /** 这次 Run 在会话里发过和 text 几乎一样的通知（编号问题或普通通知）。 */
  private repeatsNotice(sessionId: string, runId: string, text: string): boolean {
    const mine = this.deps.store.coordinator.notices(sessionId, 20).filter((n) => n.runId === runId);
    return mine.some((n) => nearlySame(n.body, text));
  }

  /**
   * 取消这次 Run 仍挂起的审批（一条 UPDATE）并让 Run 回到 running；respond 为真时同时回复执行器 cancel。
   * Run 不会在审批挂起时直接进入终态。
   */
  private closeApprovals(live: LiveRun, respond: boolean): PersistentEvent[] {
    if (live.approvals.size === 0 && live.run.status !== 'waiting_approval') return [];
    if (respond) for (const nativeId of live.approvals.values()) this.reply(live, nativeId, 'cancel');
    live.approvals.clear();
    return [...this.deps.store.runs.cancelPendingApprovals(live.run.id).events, ...this.runTo(live, 'running')];
  }

  /**
   * 批准后的实际结果（AU-06：决定和结果分两层）。执行器报告了写入：改文件审批要写的路径都写到了才记成功，写明是哪些。
   * 没有在等的改文件审批时不查库（file_written 很频繁）。
   */
  private settleWritten(live: LiveRun, written: readonly string[]): PersistentEvent[] {
    const asked = live.fileApprovals;
    if (!asked?.size) return [];
    const seen = (live.written ??= new Set());
    for (const p of written) seen.add(pathKey(live.worktree ?? '', p));
    const { runs } = this.deps.store;
    return runs.awaitingOutcome(live.run.id).flatMap((a) => {
      const want = asked.get(a.id);
      if (!want?.keys.every((k) => seen.has(k))) return [];
      asked.delete(a.id);
      return runs.settleApproval(a.id, 'succeeded', `改了 ${listOf(want.paths)}`)?.events ?? [];
    });
  }

  /** 执行器回报了批准过的命令 / 工具的结果（Codex 退出码、Claude is_error）：0 / 没报错记成功，其余记失败并写退出码。 */
  private settleResult(live: LiveRun, nativeRequestId: string, ok: boolean, detail: string): PersistentEvent[] {
    const approvalId = live.askedBy?.get(nativeRequestId);
    if (!approvalId) return [];
    live.askedBy!.delete(nativeRequestId);
    return this.deps.store.runs.settleApproval(approvalId, ok ? 'succeeded' : 'failed', detail)?.events ?? [];
  }

  /** Run 结束时还没结果的，如实记「执行器没有回报」：宿主看不到命令的退出码和输出，不把「已批准」写成「已完成」。 */
  private settleUnreported(live: LiveRun): PersistentEvent[] {
    const { runs } = this.deps.store;
    return runs.awaitingOutcome(live.run.id).flatMap((a) => runs.settleApproval(a.id, 'unreported', UNREPORTED[a.kind])?.events ?? []);
  }

  /** 让出并发名额（Run 与证据收集都结束后调用一次）。 */
  private release(live: LiveRun): void {
    this.deps.mcp?.gateway.revoke(live.run.id);
    // 这次执行问你、还没答的问题一并关掉（答复已经交不回去了）
    this.publish(this.deps.store.coordinator.closeAsksOfRun(live.run.id));
    live.guard?.stop();
    // 打断并纠偏：核实退出出错（抛出）也要收尾，核实不了按没退出转阻塞，不让这一步停在执行中
    if (live.cancelRequested) this.background(this.confirmExit(live));
    // 没取证的 Run（单人主会话、审阅、失败的）也记下结束快照，提交时据此找「这次的改动」
    if (live.snapshot && !live.snapshot.ended && live.worktree) {
      this.background(this.endSnapshot(live, live.worktree).then(() => undefined).catch((error) => this.deps.log(`end snapshot ${live.run.id} failed: ${errorText(error)}`)));
    }
    // 审阅副本：整个删掉（先删链接再删其余）；删不掉的留给下次启动时清
    if (live.copy) {
      const copy = live.copy;
      live.copy = undefined;
      // 没跑成、被叫停的审阅也比一次副本外面（结论不会被采纳，只留记录）
      if (live.outside && !this.stopping) this.background(this.noteOutside(live));
      this.background(removeReviewCopy(copy.repo, copy.path).catch((error) => this.deps.log(`remove review copy ${copy.path} failed: ${errorText(error)}`)));
    }
    if (live.readonlyBaseline && live.worktree) {
      this.background(this.readonlyDiff(live, live.worktree, live.readonlyBaseline).catch((error) => this.deps.log(`readonly diff ${live.run.id} failed: ${errorText(error)}`)));
      live.readonlyBaseline = undefined;
    }
    // 断线、被中断的没报总数：按最后一次边跑边报的记，不然这一轮花的不算进任务的上限
    if (evalOn('run_limits') && live.usageSoFar && !this.deps.store.runs.getUsage(live.run.id)) this.deps.store.runs.recordUsage(live.run.id, { ...live.usageSoFar, costUsd: live.usageSoFar.costUsd ?? null });
    if (live.lease) {
      this.pool.release(live.lease, tokensOf(this.deps.store.runs.getUsage(live.run.id)));
      live.lease = undefined;
    }
    if (this.live.get(live.subtask.id) === live) this.live.delete(live.subtask.id);
    this.deps.onRunReleased?.(live.subtask.id);
    queueMicrotask(() => this.dequeue());
  }

  /** 这一轮已结束、正在记留下的进程的 Run（AU-14）：服务停止时放手并直接结束执行器进程树。 */
  private readonly leaving = new Map<string, { abort: () => void; end: () => Promise<void> }>();

  private get processes(): ProcessOps {
    return this.deps.processes ?? realProcessOps;
  }

  /** 执行器起来后马上记下根进程的创建时间（P4-21 补强：身份 = PID + 创建时间）。 */
  private recordRoot(live: LiveRun, pid: number): Promise<string | null> {
    return rootStartedAt(this.processes, pid)
      .then((startedAt) => {
        if (startedAt) this.deps.store.runs.setRootStartedAt(live.run.id, startedAt);
        return startedAt;
      })
      .catch((error) => (this.deps.log(`root identity ${live.run.id} failed: ${errorText(error)}`), null));
  }

  /**
   * 这一轮正常结束、执行器结束自己的进程树之前（AU-14 第 5 个提交）：记下根进程下还活着、将随之被结束的进程，
   * 排除执行器自己（见 leftoverOf）。有的话记一条运行提示；单人模式另由宿主在对话里说怎么才能一直运行。
   * 限时（同叫停快照），列不出、超时都不记，不挡执行器收尾。
   */
  private async recordLeftover(live: LiveRun): Promise<void> {
    const bridges = new Set(this.deps.mcp?.gateway.takeBridges(live.run.id) ?? []);
    const pid = live.handle?.pid ?? null;
    const handle = live.handle;
    if (pid === null || !handle || this.stopping) return;
    const ms = this.limits.exitSnapshotMs;
    const work = (async () => {
      const startedAt = await (live.rootIdentity ?? Promise.resolve(null));
      return firstSnapshot(this.processes, { pid, startedAt }, ms);
    })();
    let timer: NodeJS.Timeout | undefined;
    // 服务要停时不等列进程：放手让执行器马上结束进程树（stop() 里也直接结束它）
    const cut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
      this.leaving.set(live.run.id, { abort: () => resolve(null), end: () => Promise.resolve(live.exitSnapshot).catch(() => undefined).then(() => handle.dispose()) });
    });
    const tree = await Promise.race([work, cut])
      .catch((error) => (this.deps.log(`leftover ${live.run.id} failed: ${errorText(error)}`), null))
      .finally(() => (clearTimeout(timer), this.leaving.delete(live.run.id)));
    if (!tree || this.stopping) return;
    const left = leftoverOf(tree.members, pid, bridges);
    if (left.length === 0) return;
    const { store } = this.deps;
    store.runs.setLeftover(live.run.id, left);
    this.publish([store.runs.addNotice(live.run.id, 'leftover_killed', `这一轮结束时还在运行、随这一轮一起结束的进程：${describe(left)}`)]);
    const sessionId = live.run.sessionId;
    if (sessionId && live.mode === 'conversation' && store.projectSettings.get(live.task.workspaceId).mode === 'solo') {
      this.publish(store.messages.append(sessionId, 'system', SOLO_LEFTOVER_HINT, live.run.id, null, HOST_SOURCE, 'paldock').events);
    }
  }

  /** 叫停时的第一份进程快照：限时；超时也返回（记「采集不完整」），并存库，重启后据此核实。 */
  private snapshot(live: LiveRun): Promise<RunExitTree> {
    const ms = this.limits.exitSnapshotMs;
    live.exitSeenAt = new Date().toISOString();
    const timedOut: RunExitTree = { members: [], gaps: [{ kind: 'timeout', detail: REASON.snapshotMissing(`叫停时 ${Math.round(ms / 1000)} 秒内没拍到进程快照`) }] };
    const work = (async () => {
      const startedAt = await (live.rootIdentity ?? Promise.resolve(null));
      return firstSnapshot(this.processes, { pid: live.handle?.pid ?? null, startedAt }, ms);
    })().catch((error): RunExitTree => ({ members: [], gaps: [{ kind: 'list_failed', detail: REASON.snapshotMissing(`拍进程快照出错：${errorText(error)}`) }] }));
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([work, new Promise<RunExitTree>((resolve) => (timer = setTimeout(() => resolve(timedOut), ms)))])
      .finally(() => clearTimeout(timer))
      .then((tree) => {
        this.deps.store.runs.setExitTree(live.run.id, tree);
        return tree;
      });
  }

  /** 发中断：先拍第一份快照（限时），再调执行器的 cancel；快照出错或超时也照样中断。 */
  private async interrupt(live: LiveRun): Promise<void> {
    const handle = live.handle;
    if (!handle) return;
    // 执行器没有独立进程（只在测试的模拟执行器里）：没有可拍的快照，当场中断
    if (handle.pid === undefined) return handle.cancel().catch((error) => this.deps.log(`cancel failed: ${errorText(error)}`));
    live.exitSnapshot ??= this.snapshot(live);
    await live.exitSnapshot.catch(() => undefined);
    await handle.cancel().catch((error) => this.deps.log(`cancel failed: ${errorText(error)}`));
  }

  /** 叫停的 Run：核实退出的这段时间它写的目录先锁着，核实不了就接着锁（P6-03）；然后才接着做纠偏的下一轮。 */
  private async confirmExit(live: LiveRun): Promise<void> {
    const { oldRuns } = this.deps;
    // 没起来的、没有独立进程的（只在测试的模拟执行器里）没有要等的
    if (live.handle?.pid !== undefined) oldRuns?.hold(live.run.id);
    let left: StillThere | null = { seenAt: null, members: [], mainExited: false };
    try {
      left = await this.checkExit(live);
    } finally {
      oldRuns?.settle(live.run.id, left);
      if (live.correcting) this.afterCorrection(live);
    }
  }

  /**
   * 叫停的 Run 收尾后核实退出（P4-21，2026-11-30 补强为整棵进程树）：先等执行器主进程退出（dispose），
   * 再从第一份快照里仍能核实身份的存活成员补采后代、在期限内等它们退出，到期还在的按身份逐个从叶子到根补杀。
   * 采集完整且已记录的进程全部退出才记 exited；执行器根本没起来的记 exited。只有 exited 才能对你说「已停止」。
   * 返回还可能在的（都退了为 null）。
   */
  private async checkExit(live: LiveRun): Promise<StillThere | null> {
    const { store } = this.deps;
    const handle = live.handle;
    if (!handle) {
      this.publish(store.runs.setExitState(live.run.id, 'exited', '执行器还没起来就叫停了', 0));
      return null;
    }
    // 先等第一份快照拍完再结束进程树（和 quitRun 一样的顺序）：叫停撤销审批后执行器可能马上自己做完，先结束它快照就找不到根进程了
    // 拍快照出错（存不进库）也照样结束执行器，错误等下面用到快照时再抛
    const shot = handle.pid === undefined ? null : (live.exitSnapshot ?? this.snapshot(live));
    await shot?.catch(() => undefined);
    const deadline = Date.now() + this.limits.exitWaitMs;
    let timer: NodeJS.Timeout | undefined;
    const mainExited = await Promise.race([
      handle.dispose().then(() => true, (error) => (this.deps.log(`dispose ${live.run.id} failed: ${errorText(error)}`), false)),
      new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), this.limits.exitWaitMs))),
    ]).finally(() => clearTimeout(timer));
    // 执行器没有独立进程（只在测试的模拟执行器里）：没有可追踪的进程，按 dispose 是否返回判断
    if (!shot) {
      const reason = mainExited ? undefined : REASON.exitUnconfirmed(live.run.runtime, Math.round(this.limits.exitWaitMs / 1000));
      this.publish(store.runs.setExitState(live.run.id, mainExited ? 'exited' : 'unverified', reason, 0));
      return null;
    }
    const { tree, verdict } = await verifyAndKill(this.processes, await shot, {
      deadline,
      pollMs: this.limits.exitPollMs,
      rounds: this.limits.exitKillRounds,
      roundWaitMs: this.limits.exitKillWaitMs,
    });
    store.runs.setExitTree(live.run.id, tree);
    this.publish(store.runs.setExitState(live.run.id, verdict.state, verdict.note, verdict.tracked));
    return verdict.state === 'exited' ? null : { seenAt: live.exitSeenAt ?? null, members: tree.members, mainExited };
  }

  /** 按入队顺序启动还有名额的；所在任务已满的留在队里，不挡后面其他任务的。 */
  private dequeue(): void {
    // 到上限的任务会把它排着的都收走，所以照一份副本走，还在队里的才看
    for (const next of [...this.queue]) {
      if (this.stopping || this.live.size >= this.limits.maxConcurrentRuns) return;
      if (!this.queue.includes(next) || !this.hasRoom(next.taskId, next.subtaskId, next.plan)) continue;
      this.queue.splice(this.queue.indexOf(next), 1);
      this.background(this.launch(next.subtaskId, next.plan));
    }
  }

  /** Run 结束的公共收尾：合并输出、取消挂起审批，Run、子任务、任务同一事务进入各自的状态。 */
  private finish(live: LiveRun, runStatus: RunStatus, subtaskStatus: SubtaskStatus, reason: string, code: RunEndCode): void {
    // 每次 Run 只收尾一次（启动失败与断线核对可能先后到达）
    if (this.live.get(live.subtask.id) !== live) return;
    const { store } = this.deps;
    this.flushOutput(live);
    // 审阅 Run 失败或被中断时子任务仍停在 review，由闸门交给人，只有取消任务才连带取消子任务；主会话的 Run 从不改子任务。
    // 开工会那一轮超时被停掉不动节点，只有叫停任务才连带取消
    // 答复轮同开工会：被停掉不动节点
    // 打断并纠偏：这一轮记取消，这一步不动（停在执行中），核实退出后再回到待做续做
    const correcting = live.correcting && subtaskStatus === 'cancelled' && !this.stopRequested(live.task.id);
    if (correcting) [reason, code] = [CORRECTING, 'corrected'];
    // 到上限停下的：这一轮记取消，这一步转阻塞等你；审阅那一轮被停的由闸门交给你。叫停了的照叫停算
    const limited = live.limited !== undefined && !this.stopRequested(live.task.id) ? live.limited : undefined;
    if (limited !== undefined) [reason, subtaskStatus] = [limited, 'blocked'];
    const touchSubtask = !correcting && (live.mode === 'work' || (live.mode === 'review' && subtaskStatus === 'cancelled' && ((!live.kickoff && !live.reply) || this.stopRequested(live.task.id))));
    this.publish(
      store.transaction(() => [
        ...this.closeApprovals(live, true),
        ...this.settleUnreported(live),
        ...this.runTo(live, runStatus, reason, code),
        ...(touchSubtask ? [...moveSubtask(store, live.subtask.id, subtaskStatus, reason).events, ...settleTask(store, live.subtask.taskId, reason)] : []),
      ]),
    );
    this.deps.log(`run ${live.run.id} finished: ${runStatus}（${reason}）`);
    this.release(live);
  }

  /** 中断：用户要求的算取消，否则阻塞等用户选择恢复、重新开始或放弃。 */
  private finishInterrupted(live: LiveRun, reason: string, code: RunEndCode): void {
    if (live.cancelRequested) this.finishCancelled(live);
    else if (live.guard?.tripped) this.finish(live, 'interrupted', 'blocked', '分支变了，已暂停', 'branch_changed');
    else this.finish(live, 'interrupted', 'blocked', reason, code);
  }

  private finishCancelled(live: LiveRun): void {
    this.finish(live, 'cancelled', 'cancelled', CANCELLED, live.stopCode ?? 'stopped');
  }

  /** 执行器报的失败。 */
  private finishRunFailed(live: LiveRun, { message, kind = runtimeErrorKind(message) }: { message: string; kind?: RuntimeErrorKind }): void {
    this.finishFailed(live, REASON.runFailed(live.run.runtime, kind, message), `run_${kind}`);
  }

  /** 失败：用户已要求取消的仍记为取消，否则阻塞。 */
  private finishFailed(live: LiveRun, reason: string, code: RunEndCode): void {
    if (live.cancelRequested) this.finishCancelled(live);
    else this.finish(live, 'failed', 'blocked', reason, code);
  }

  /** turn 完成：Run 成功，收集证据后子任务进入待命中（不直接成功）。证据收集期间仍占用名额、仍可取消。 */
  private async finishSucceeded(live: LiveRun, finalMessage: string | null): Promise<void> {
    if (this.live.get(live.subtask.id) !== live || live.run.status === 'succeeded') return;
    // 审阅副本里改了什么要在 Run 记成成功之前记下：闸门在成功事件之后判结论，要看得到这条
    if (live.copy && !live.copyChecked) {
      live.copyChecked = true;
      await this.noteCopyChanges(live);
      await this.noteOutside(live);
      // 比的时候可能已经被别的路径收尾了（叫停、断线核对）
      if (this.live.get(live.subtask.id) !== live || (live.run.status as RunStatus) === 'succeeded') return;
    }
    const { store } = this.deps;
    this.flushOutput(live);
    // 执行器在 turn 事件之前就报了完成（没收到 turn 时 Run 还在 starting）：先补进 running 再成功
    this.publish(
      store.transaction(() => [...this.closeApprovals(live, false), ...this.settleUnreported(live), ...(live.run.status === 'starting' ? this.runTo(live, 'running') : []), ...this.runTo(live, 'succeeded', undefined, 'done')]),
    );
    // 审阅 Run 没有自己的证据：结论已经由审阅助手经 MCP 交了，闸门按 Run 结束的事件处理
    if (live.mode === 'review') {
      // 单人模式改完后的审阅：结论作为一条消息出现在对话里（不卡流程）
      if (live.task.kind === 'conversation' && finalMessage && live.run.sessionId) {
        this.publish(store.messages.append(live.run.sessionId, 'assistant', `审阅助手：${finalMessage}`, live.run.id, null, null, 'reviewer').events);
      }
      // 答复轮：最后的回复交给投递服务记进任务群
      if (live.reply) this.deps.onReplyFinished?.(live.run.id, finalMessage);
      return this.release(live);
    }
    // 主会话：回复就是消息（流式输出已在上面合并；执行器只给了最终回复时补记一条），唤醒循环按 Run 结束的事件收尾
    if (live.mode === 'conversation') {
      if (!live.spoke && !live.quiet && finalMessage && live.run.sessionId && !this.repeatsNotice(live.run.sessionId, live.run.id, finalMessage)) this.appendReply(live, live.run.sessionId, finalMessage);
      return this.release(live);
    }
    // 打断并纠偏时这一轮刚好做完了：不取证、不进待命中，核实退出后照样按纠偏续做（改动都在工作目录里）
    if (live.correcting && !this.stopRequested(live.task.id)) return this.release(live);
    const result = await this.collectEvidence(live, finalMessage).catch((error) => ({
      ...this.resultBase(live, finalMessage, REASON.evidenceFailed(errorText(error))),
      checkStatus: 'error' as const,
    }));
    // 退出时检查命令已被中止（记为 cancelled），仍照常保存证据并进入待命中，不让子任务停在「执行中」
    // 叫停过的任务（停止意图已落库）不论是否在退出，迟到的交付都记为取消，不进入待命中、不推进调度（P4-21）
    // 到上限要停时刚好做完的：交付照收，后面由闸门和 overLimit 处理
    const cancelled = (live.cancelRequested && live.limited === undefined && !this.stopping) || this.stopRequested(live.task.id);
    this.publish(
      store.transaction(() => [
        ...store.runs.saveResult(result).events,
        ...moveSubtask(store, live.subtask.id, cancelled ? 'cancelled' : 'review', cancelled ? CANCELLED : undefined).events,
        ...settleTask(store, live.subtask.taskId, cancelled ? CANCELLED : undefined),
      ]),
    );
    this.release(live);
  }

  private resultBase(live: LiveRun, finalMessage: string | null, diffStat: string | null) {
    const outside = live.outsideWrites?.length ? { outsideWrites: [...live.outsideWrites] } : {};
    return { runId: live.run.id, finalMessage, diffStat, checkExitCode: null, checkDurationMs: null, checkOutputRef: null, ...outside };
  }

  /**
   * 证据：改动统计和检查命令的结果。计划节点还要把改动提交到节点分支（检查与审阅都针对这个 SHA），
   * 并对照交付范围（角色的交付范围 ∪ 节点路径）列出越界的文件；检查命令用节点的（随计划确认）。
   */
  private async collectEvidence(live: LiveRun, finalMessage: string | null): Promise<NewRunResult> {
    const worktree = live.worktree!;
    const baseCommit = live.subtask.baseCommit ?? 'HEAD';
    const node = nodeOf(this.deps.store, live.subtask);
    // 工作目录就是项目根目录（直接在项目目录里改）：那是用户自己的工作区，不暂存、不提交，按内容变化核对这次的改动
    const rootPath = this.deps.store.tasks.getWorkspace(live.task.workspaceId)!.rootPath;
    const inProject = resolve(worktree).toLowerCase() === resolve(rootPath).toLowerCase();
    // diff 基线（P4-16）：共享工作区按开工时的快照算（你开工前的未提交改动不算这一轮的交付）；独立 worktree 按节点的基线提交
    const shared = inProject ? await this.endSnapshotDiff(live, worktree) : undefined;
    const diffStat = inProject ? (shared ? shared.stat : await workingDiffStat(worktree)) : await stageAndDiffStat(worktree, baseCommit);
    const base: Omit<NewRunResult, 'checkStatus'> = this.resultBase(live, finalMessage, diffStat || null);
    let check: { command: TaskRecord['checkCommand']; confirmed: boolean } = { command: live.task.checkCommand, confirmed: live.task.checkConfirmedAt !== null };
    if (inProject) {
      // 取证时核对分支（变了照样记下改动，但项目已暂停）
      this.branchMoved(live);
      base.commitSha = null;
      if (node) {
        const parsed = AgentRole.safeParse(live.subtask.role);
        const roleScope = parsed.success ? (this.deps.store.agents.getProfile(parsed.data)?.deliveryScope ?? []) : [];
        base.outOfScope = outOfScope(shared?.files ?? [], [...roleScope, ...node.paths]);
        check = { command: node.checkCommand, confirmed: true };
      }
    } else if (node) {
      await commitStaged(worktree, `paldock: ${node.title}`);
      const sha = await headCommit(worktree);
      const parsed = AgentRole.safeParse(live.subtask.role);
      const roleScope = parsed.success ? (this.deps.store.agents.getProfile(parsed.data)?.deliveryScope ?? []) : [];
      base.commitSha = sha;
      base.outOfScope = outOfScope(await changedFiles(worktree, baseCommit, sha), [...roleScope, ...node.paths]);
      check = { command: node.checkCommand, confirmed: true };
    }
    const checkCommand = check.command;
    if (!checkCommand) return { ...base, checkStatus: 'not_configured' };
    // 用户在建任务时没有确认的命令不会运行
    if (!check.confirmed) return { ...base, checkStatus: 'not_confirmed' };

    // 计划节点的 worktree 第一次跑检查前先跑项目的准备命令（例如安装依赖），之后各次 Run 共用
    const prepare = node && !live.subtask.preparedAt ? this.deps.store.tasks.getWorkspace(live.task.workspaceId)?.prepareCommand : null;
    if (prepare) {
      const prepared = await this.runLogged(live, prepare, worktree, `checks/${live.run.id}.prepare.log`);
      if (prepared.status !== 'passed') {
        return { ...base, prepareStatus: prepared.status, checkStatus: 'error', checkExitCode: prepared.exitCode, checkDurationMs: prepared.durationMs, checkOutputRef: prepared.ref };
      }
      this.deps.store.tasks.markPrepared(live.subtask.id);
      base.prepareStatus = 'passed';
    }
    const outcome = await this.runLogged(live, checkCommand, worktree, `checks/${live.run.id}.log`);
    return { ...base, checkStatus: outcome.status, checkExitCode: outcome.exitCode, checkDurationMs: outcome.durationMs, checkOutputRef: outcome.ref };
  }

  /** 跑一条命令（检查或准备），脱敏后的输出写到 artifacts/ 下。 */
  private async runLogged(live: LiveRun, command: CheckCommand, cwd: string, ref: string) {
    const outcome = await runCheck(command, { cwd, timeoutMs: this.limits.checkTimeoutMs, maxOutputBytes: this.limits.checkOutputMaxBytes, signal: live.check.signal });
    mkdirSync(join(this.deps.dataRoot, 'artifacts', 'checks'), { recursive: true });
    const note = outcome.truncated ? `\n\n[输出超过 ${this.limits.checkOutputMaxBytes} 字节，已截断]` : '';
    writeFileSync(join(this.deps.dataRoot, 'artifacts', ref), redact(outcome.output) + note, 'utf8');
    if (outcome.truncated) this.publish([this.deps.store.runs.addNotice(live.run.id, 'output_truncated', '命令输出已截断')]);
    return { ...outcome, ref };
  }

  /**
   * 执行器断线：Run 进入「执行状态待确认」，挂起审批取消；然后只按这次 Run 记录的 turn 核对，
   * 有明确终态才更新；多次仍无法确认则转为 interrupted 交给用户，不猜测结果。
   */
  private async reconcile(live: LiveRun, message: string): Promise<void> {
    this.publish(this.deps.store.transaction(() => [...this.closeApprovals(live, false), ...this.runTo(live, 'unconfirmed', message)]));
    const check = await this.pollTurn(live.run);
    if (this.stopping) return;
    switch (check.status) {
      case 'completed':
        return this.finishSucceeded(live, check.finalMessage);
      case 'failed':
        return this.finishRunFailed(live, check);
      case 'interrupted':
        return this.finishInterrupted(live, REASON.interrupted, 'interrupted');
      default:
        return this.finishInterrupted(live, REASON.disconnected(live.run.runtime, !!live.run.nativeTurnId, message), 'disconnected');
    }
  }

  /** 按 thread + turn 核对，in_progress / not_found 时按间隔重试；没有 turn ID 直接视为无法确认。 */
  private async pollTurn(run: RunRecord): Promise<TurnCheck> {
    const { nativeThreadId: threadId, nativeTurnId: turnId } = run;
    let check: TurnCheck = { status: 'not_found' };
    for (let attempt = 0; threadId && turnId && attempt < this.limits.confirmAttempts && !this.stopping; attempt++) {
      if (attempt > 0) await sleep(this.limits.confirmIntervalMs);
      const adapter = this.adapter(run.runtime);
      check = adapter ? await adapter.checkTurn(threadId, turnId).catch((): TurnCheck => ({ status: 'not_found' })) : check;
      if (check.status !== 'in_progress' && check.status !== 'not_found') break;
    }
    return check;
  }

  private expireApprovals(): void {
    for (const approval of this.deps.store.runs.expiredApprovals()) {
      try {
        this.publish(this.deps.store.runs.decideApproval(approval.id, approval.version, 'expired', 'policy').events);
        this.forwardDecision(approval, 'deny');
      } catch (error) {
        this.deps.log(`expire ${approval.id} failed: ${errorText(error)}`);
      }
    }
  }
}

/** 工具调用的类别 → 回执写的「最近在做什么」。 */
const TOOL_ACTIVITY: Record<ToolActivityKind, ReceiptActivity> = { command: 'command', edit: 'file', read: 'read', paldock: 'tool', other: 'other' };

/** 模型服务又有回应了：说话、推理、要用工具、来审批或提问。工具自己的输出和结束不算，那时请求可能还没成。 */
const modelAnswered = (event: RuntimeEvent): boolean =>
  event.type === 'output_delta' || event.type === 'reasoning' || event.type === 'approval_request' || event.type === 'user_question' || (event.type === 'tool_activity' && event.phase === 'start');

/**
 * 执行器事件算不算进展、算哪一类（AU-15；4.7 第 2 条加了推理、工具调用、批准过的操作的结果）。
 * 不算的：会话号、回合号、模型上报、用量、未识别请求、撤回审批。批准过的操作有了结果沿用上一类。
 */
function activityOf(event: RuntimeEvent, previous: ReceiptActivity | undefined): ReceiptActivity | undefined {
  switch (event.type) {
    case 'output_delta':
      return 'reply';
    case 'reasoning':
      return 'reasoning';
    case 'tool_activity':
      return TOOL_ACTIVITY[event.kind];
    case 'file_written':
      return 'file';
    case 'approval_request':
      return event.request.kind === 'command' ? 'command' : event.request.kind === 'file_change' ? 'file' : 'approval';
    case 'approval_result':
      return previous ?? 'command';
    case 'user_question':
      return 'approval';
    default:
      return undefined;
  }
}
