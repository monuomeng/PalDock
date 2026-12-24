import { z } from 'zod';
import type { AgentRole, Executor, SubtaskStatus, TaskStatus } from './states.js';
import type { TaskMemberView } from './members.js';
import { CheckCommand, type RunDetail, type RunResultRecord, type RunReviewRecord, type SubtaskRecord, type TaskActions } from './records.js';

/** 一份计划最多几个节点（02「上限与护栏」：每任务最多 8 个子任务）；domain 校验与 MCP 参数共用。 */
export const MAX_PLAN_NODES = 8;

/** 节点键：小写字母开头，用于依赖引用、worktree 目录和分支名。 */
export const NODE_KEY_PATTERN = /^[a-z][a-z0-9-]{0,23}$/;

/** 协调助手提出的一个计划节点；校验（角色、无环、路径）在 domain 的 validatePlan。 */
export const PlanNodeInput = z
  .object({
    key: z.string().regex(NODE_KEY_PATTERN, '节点键只能用小写字母、数字和连字符，且以字母开头（最多 24 个字符）').describe('节点键，例如 dev、test'),
    role: z.string().min(1).max(32).describe('专业助手角色：developer、tester、docs、researcher（审阅由 PalDock 在交付后自动安排，不能当节点）'),
    title: z.string().trim().min(1).max(80).describe('一句话标题'),
    goal: z.string().trim().min(1).max(4000).describe('这个子任务要做什么、做到什么程度算完成'),
    paths: z.array(z.string().min(1).max(200)).max(20).default([]).describe('相关的文件或目录（项目内相对路径）'),
    dependsOn: z.array(z.string().min(1).max(24)).max(MAX_PLAN_NODES).default([]).describe('依赖的节点键；依赖都完成后才开始'),
    check: CheckCommand.optional().describe('交付后在 worktree 里跑的检查命令（可执行文件 + 参数，不经 shell）；随计划一起由用户确认'),
  })
  .strict();
export type PlanNodeInput = z.output<typeof PlanNodeInput>;

export const PLAN_STATUSES = ['proposed', 'confirmed', 'rejected', 'superseded'] as const;
export const PlanStatus = z.enum(PLAN_STATUSES);
export type PlanStatus = z.infer<typeof PlanStatus>;

export interface PlanRecord {
  id: string;
  taskId: string;
  /** 第几版（任务内从 1 递增）。 */
  revision: number;
  status: PlanStatus;
  proposedByRunId: string | null;
  /** 退回或作废的原因。 */
  decisionNote: string | null;
  /** 乐观锁，确认 / 退回都带它。 */
  version: number;
  createdAt: string;
  decidedAt: string | null;
  /** 计划确认卡片已升级到外部单聊的时间。 */
  escalatedAt: string | null;
  /** 在哪一端确认或退回的；自动确认的为 null（见 autoConfirmAt）。 */
  decidedVia: 'desktop' | 'feishu' | 'telegram' | null;
  /** 简单计划排定的自动确认时间；撤回后清空。确认后仍保留：status 为 confirmed 且 decidedVia 为 null 即「已自动确认」。 */
  autoConfirmAt: string | null;
}

export interface PlanNodeRecord {
  planId: string;
  position: number;
  key: string;
  role: AgentRole | string;
  title: string;
  goal: string;
  paths: string[];
  dependsOn: string[];
  checkCommand: CheckCommand | null;
  /** 确认前可改；null 表示按角色在项目里的执行器。 */
  executor: Executor | null;
}

/** 确认前对计划节点的一处修改。 */
export type PlanNodeEdit =
  | { kind: 'executor'; nodeKey: string; executor: Executor | null }
  | { kind: 'check'; nodeKey: string; check: CheckCommand | null }
  | { kind: 'remove'; nodeKey: string };

/**
 * 项目的自动处理设置（默认全关，只在桌面改）。没有「跳过计划确认」：P3 的每个计划都要用户确认
 * （2026-11-25 用户确定，替代 11-20「简单任务可跳过确认」的说法）。
 */
export interface AutoPolicy {
  /** 这些角色的节点交付在范围内且检查通过后不送审阅，直接合并。 */
  skipReviewRoles: AgentRole[];
  /** 简单计划（新任务、只有 1 个节点、不带检查命令）稍等片刻后自动确认，期间可以撤回（2026-11-26 已定，默认开）。 */
  autoConfirmSimplePlans: boolean;
}

/**
 * 没经过用户的决定：跳过审阅、审阅助手放行 / 退回、任务事件唤醒被跳过、唤醒因请求上限被中断；
 * auto_approve（按远程审批等级自动批准）P3 还没有，先留着。
 */
export const AUTO_DECISION_KINDS = ['skip_review', 'review_passed', 'review_rework', 'wake_dropped', 'wake_aborted', 'auto_approve', 'plan_auto_confirmed', 'plan_auto_withdrawn'] as const;
export const AutoDecisionKind = z.enum(AUTO_DECISION_KINDS);
export type AutoDecisionKind = z.infer<typeof AutoDecisionKind>;

/** 没经过用户的一个决定（自动处理记录单的一行）。 */
export interface AutoDecisionRecord {
  id: number;
  workspaceId: string;
  taskId: string;
  planId: string | null;
  subtaskId: string | null;
  kind: AutoDecisionKind;
  reason: string;
  createdAt: string;
}

/** 子任务在 review 内的闸门阶段：审阅中、交给人；null 表示刚交付或不在 review。 */
export const GATE_STAGES = ['review', 'human'] as const;
export const GateStage = z.enum(GATE_STAGES);
export type GateStage = z.infer<typeof GateStage>;

/** 重启恢复的类别。 */
export const RECOVERY_KINDS = ['run', 'queued', 'review', 'merge', 'wake', 'notice', 'schedule', 'stop', 'kickoff'] as const;
export const RecoveryKind = z.enum(RECOVERY_KINDS);
export type RecoveryKind = z.infer<typeof RecoveryKind>;

/** 这次启动恢复的一项（桌面「待我处理」顶部列出）。 */
export interface RecoveryItem {
  kind: RecoveryKind;
  /** 子任务、合并操作、会话等的 ID。 */
  targetId: string;
  outcome: string;
  detail: string | null;
  at: string;
}

export const MERGE_PHASES = ['started', 'candidate', 'done', 'conflict', 'check_failed'] as const;
export const MergePhase = z.enum(MERGE_PHASES);
export type MergePhase = z.infer<typeof MergePhase>;

/** 把一个节点合进任务集成分支的一次操作（先写后做，重启时据此恢复）。 */
export interface MergeOpRecord {
  id: string;
  taskId: string;
  subtaskId: string;
  sourceSha: string;
  targetOld: string;
  candidateSha: string | null;
  phase: MergePhase;
  conflictFiles: string[] | null;
  detail: string | null;
  /** 集成检查通过的时间（没跑过或没通过为空）。 */
  checkedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 节点最近一次交付的闸门情况：检查（SHA、检查结果、越界文件）和各轮审阅结论。 */
export interface NodeGateView {
  result: RunResultRecord | null;
  reviews: RunReviewRecord[];
}

/** 一步现在算哪种（AR-5「状态分清六种」）：在做、等你、等外部服务、没有进展、结果待核实、已停。 */
export const STEP_STANDINGS = ['working', 'waiting_you', 'waiting_outside', 'no_progress', 'unverified', 'stopped'] as const;
export type StepStanding = (typeof STEP_STANDINGS)[number];

/** 任务详情里的一个计划节点：确认后带上物化出的子任务和它当前允许的操作。 */
export interface PlanNodeView {
  node: PlanNodeRecord;
  subtask: SubtaskRecord | null;
  actions: TaskActions | null;
  gate: NodeGateView | null;
  /** 最近一次合并进集成分支的操作；冲突时桌面据此给出「交回重做」和「重试合并」。 */
  merge: MergeOpRecord | null;
  /** 这个节点实际会用的执行器（节点上指定的，否则按角色设置）。 */
  executor: string;
  /** 这个节点会用的模型：null 是执行器的默认模型（节点指定了别的执行器时也是）；旧版本没有。 */
  model?: string | null;
  /** 负责这一步的助手在界面上的名字（agent_profiles.display_name），不显示角色代号。 */
  roleName: string;
  /** 这个执行器在这台电脑上挡不住或只能按命令文本拦的限制（P4-14：派单前告诉你）。 */
  gaps?: string[];
  /** 这个节点的各次 Run（工作与审阅），按 attempt 升序；不含输出正文。 */
  runs: RunDetail[];
  /** 叫停了、执行器还没退出（P4-12）：界面显示「正在停止」。 */
  stopping?: boolean;
  /** 这一步在等你做事（E1 needsUser）：卡片标题和它所在的对话，界面写「等你」并能点到卡片。 */
  asking?: { actionId: string; title: string; sessionId: string };
  /** 这一步在等你判定群里某条 @ 是问问还是改要求（AU-10，评估开关开着时才有）：界面写「等你」和这句原因。 */
  judging?: { mentionId: string; text: string };
  /**
   * 要求更正后的复核（决定 86，评估开关开着时才有）：marked 是「要求已变化，待复核」，否则是判过仍有效；
   * text 写在步骤下面；canRecheck 时显示「重新核对」（你点的不受自动上限，判过仍有效的也能推翻）。
   */
  /** 这一步现在算哪种（run_limits，评估开关后面才有）；还没轮到、已经通过的没有。 */
  standing?: { kind: StepStanding; text: string };
  requirementReview?: { marked: boolean; text: string; canRecheck: boolean };
}

/**
 * 团队动态的一条（P4-16）：都来自真实的派单、申请、批准、交付和审阅记录，不额外调用模型。
 * ref 是请求编号（审批编号或 Run 编号），对话里找你决定时按它定位到这一条。
 */
export interface TimelineEntry {
  at: string;
  /**
   * ask / reply：助手之间的请示和回复（原话，ref 是请示编号）。route：协调助手把审批转给你（拿不准、超时）。
   * gate：节点通过验收（全部闸门过了）。dispatch 来自派工记录（P4-19），ref 是派工编号。
   */
  kind: 'dispatch' | 'request' | 'decision' | 'route' | 'auto' | 'delivery' | 'review' | 'gate' | 'stop' | 'ask' | 'reply';
  from: string;
  to: string | null;
  text: string;
  ref: string | null;
  /** 这条记录落在哪次 Run（派单是第一次 Run）：界面据此跳到那次执行的记录、审批或交付。 */
  runId: string | null;
  /** 节点键：同一个节点的记录可以一起看。 */
  nodeKey: string;
  /** 说话的和对象是哪个任务群成员（AU-04）；你、PalDock 不是成员，没有。 */
  fromMember?: string;
  toMember?: string;
}

/** 每个节点现在的情况：谁负责、在等谁、下一步是什么。 */
export interface TimelineNodeState {
  nodeKey: string;
  owner: string;
  waitingOn: string | null;
  next: string;
  /**
   * 等你决定的审批送到没有（P4-16）：not_delivered 还没问到你（协调助手在写问题、或在发往外部）；waiting_you 已经在对话里问你；
   * failed 发往外部失败（桌面对话和任务详情里仍能批）。
   */
  delivery?: 'not_delivered' | 'waiting_you' | 'failed';
}

/** 开工预检（AU-00）：独立工作目录里拿不到的路径。untracked 没提交；ignored 被忽略（能重建的不算）；uncommitted 有没提交的改动。 */
export type PreflightProblem = 'untracked' | 'ignored' | 'uncommitted';

export interface PreflightIssue {
  /** 相对项目根目录、/ 分隔。 */
  path: string;
  problem: PreflightProblem;
}

/** pending 正在查；clear 没问题；issues 有问题（等你选）；skipped 不用查（都在项目目录里干活）。 */
export type PreflightStatus = 'pending' | 'clear' | 'issues' | 'skipped';

/** 你的选择：ignore 不需要这些文件、照常开工；shared 这个任务改用共享当前分支。重新检查和放弃不记在这里。 */
export type PreflightChoice = 'ignore' | 'shared';

export interface PlanPreflightRecord {
  planId: string;
  status: PreflightStatus;
  issues: PreflightIssue[];
  choice: PreflightChoice | null;
  /** 在哪一端选的：desktop / feishu / telegram。 */
  chosenVia: string | null;
  checkedAt: string;
}

/** 确认计划时会加上的一个助手（AU-22）。removedByYou：你撤掉过它，这份计划不自动确认。 */
export interface RoleAddition {
  role: string;
  name: string;
  removedByYou: boolean;
}

export interface PlanDetail {
  plan: PlanRecord;
  nodes: PlanNodeView[];
  /** 开工预检（AU-00）；还没查过的旧计划为 null。 */
  preflight: PlanPreflightRecord | null;
  /** 预检有问题时能不能选「这个任务改用共享当前分支」：节点还没开工、项目用独立工作目录。 */
  canShare: boolean;
  /** 这个任务改用了共享当前分支，而项目默认是独立工作目录。 */
  sharedOverride: boolean;
  /** 团队动态（P4-16）：确认后的计划才有，按时间顺序。 */
  timeline?: { entries: TimelineEntry[]; states: TimelineNodeState[] };
  /** 任务群成员和各自现在的状态（AU-04）；和团队动态一起有。 */
  members?: TaskMemberView[];
  /** 确认这份计划时会加上的助手（AU-22，这个项目还没启用的）；只在等确认时有。 */
  adds: RoleAddition[];
  /** 等确认的计划里没有一个节点会改文件（只读调研）：卡片上提示可以改成让协调助手直接查。 */
  readOnlyPlan: boolean;
  /** 「交给助手看看」那一轮提的（看了外面来的资料以后）：只能在卡片上点确认，回话确认不算（审 2b9b2f7 K5）。 */
  fromHandOver?: true;
  /** edit：计划还在等确认时可以改执行器、检查命令或删节点。 */
  actions: { confirm: boolean; reject: boolean; edit: boolean };
  /** 当前在执行的那一版（这一版是运行中提出的新一版时才和 plan 不同）。 */
  confirmedRevision: number | null;
  /** 任务的真实状态：计划确认后一直是「已确认」，取消、完成、失败要看任务本身（2026-11-30 对话页右栏误显示）。 */
  taskStatus: TaskStatus;
  /** 折起的一版（对话页里同一任务被新一版取代的、或一帧放不下的较早的）：nodes 为空，steps 是这一版几步；整版在任务群里看。 */
  folded?: { steps: number };
}

/** 调度器读的任务图：子任务及其依赖（子任务 ID）。 */
export interface GraphNode {
  id: string;
  title: string;
  status: SubtaskStatus;
  statusReason: string | null;
  version: number;
  dependsOn: string[];
}
