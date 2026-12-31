import { CLEANUP_ACTIONS, type CleanupRecord, type CleanupScan } from './worktree-cleanup.js';
import { z } from 'zod';
import { EphemeralEvent, PersistentEvent } from './events.js';
import {
  ChannelProvider,
  type ChannelAccountRecord,
  type ChannelOverview,
  type ConversationRecord,
  type PairingRecord,
} from './channels.js';
import { CheckCommand, type AgentOverrideRecord, type AgentSettings, type AttentionItem, type ConnectionTest, type MessageRecord, type OldRunView, type RunDetail, type TaskDetail, type TaskSummary, type WorkspaceRecord, type WorkspaceStats } from './records.js';
import type { RolePrompt, UserProfile } from './storage.js';
import type { ConversationDetail, MainSessionRecord, SessionOverview } from './conversations.js';
import type { RunLaunchRecord } from './run-launches.js';
import type { MemberProfile, TaskMemberView } from './members.js';
import type { MentionRecord } from './mentions.js';
import { ASSISTANT_STYLES, PROACTIVITY_LEVELS, type AssistantSettingsRecord, type BriefView } from './briefs.js';
import { UsageDimension, type ReworkReport, type UsageReport } from './usage.js';
import type { FocusView } from './focus.js';
import type { ModelOption } from './runtime.js';
import type { AutoDecisionRecord, RecoveryItem } from './plans.js';
import type { ProjectGrant } from './grants.js';
import { ApprovalStrictness, RoleIsolation, WorkMode, type DiagnosticFacts, type DiskUse, type ProjectAssistantsView, type ProjectSetupView, type ServiceDiagnostics, type SettingsPreview } from './project-settings.js';
import { AgentModel, AgentRole, ApprovalDecision, AttentionKind, Executor, RemoteApprovalLevel, ReviewDecision, SCHEMA_VERSION } from './states.js';
import type { ExternalClientRecord, ExternalClientView } from './external.js';
import type { HostedProcessView } from './hosted.js';
import { TODO_ACTIONS, type PersonalDataExport, type TodoBoard, type TodoOfProject, type TodoOfTask } from './todos.js';
import { PREFERENCE_PAGE_ACTIONS, type PreferencePage } from './preferences.js';
import { PickedOldFile, type OldFilesFound, type OldFilesRemoved } from './old-files.js';
import { MEMORY_KINDS, type MemoryPage } from './memory.js';
import type { HeldMessage, RestoreLoss, RestoreNotice } from './restore.js';
import type { HandOverResult, InspectionSettingsView, ProjectSteward, StewardBoard } from './steward.js';

/** 使用者档案的长度上限（每个新会话都带上）。按 UTF-16 码元算，汉字一个算一个。 */
export const PROFILE_MAX_CHARS = 4000;

/** 设置里「系统提示词」页（AU-20）：三段基础运行约定的原文（项目名和目录用占位），加使用者档案。 */
export interface PromptSettingsView {
  base: { coordinator: string; specialist: string; reviewer: string };
  profile: UserProfile | null;
  /** 档案最多几个字（PROFILE_MAX_CHARS；渲染进程只能从这里拿到）。 */
  profileMax: number;
}

/** 每段最多几个字（AU-21）。 */
export const ROLE_PROMPT_MAX_CHARS = 2000;
const RolePromptDraft = z.object({ duty: z.string().max(ROLE_PROMPT_MAX_CHARS), habits: z.string().max(ROLE_PROMPT_MAX_CHARS), reporting: z.string().max(ROLE_PROMPT_MAX_CHARS) });

/** 项目页「编辑提示词」弹框（AU-21）。base：这个助手的基础运行约定（按这个项目填好）；final：最终发给它的全文。 */
export interface RolePromptView {
  workspaceId: string;
  role: string;
  roleName: string;
  base: string;
  profile: string | null;
  prompt: RolePrompt | null;
  final: string;
}

/**
 * 「现在就让助手换新会话」会换哪些（AU-20）：按项目，开过会话的对话数和专业助手（busy = 正在跑一轮，跑完再换）。
 * sessions：一共几个会话（对话数 + 专业助手数；同一角色多个执行器算一个）。
 */
export interface RefreshPlan {
  projects: { workspaceId: string; name: string; conversations: number; roles: { role: string; name: string; busy: boolean }[] }[];
  sessions: number;
}

/** 单帧上限；超长帧直接断开，防止本机客户端撑爆内存。 */
export const MAX_FRAME_BYTES = 1024 * 1024;

const Id = z.string().min(1).max(200);
/** 免打扰的一个例外：点名项目或任务，或「所有项目」（AU-07，不带 id）。 */
const FocusExceptionInput = z.union([z.object({ kind: z.literal('all') }), z.object({ kind: z.enum(['workspace', 'task']), id: Id })]);
const FocusInputSchema = z.object({
  minutes: z.number().int().min(1).max(24 * 60),
  mode: z.enum(['exceptions', 'silent']),
  exceptions: z.array(FocusExceptionInput).max(10).default([]),
});
const Version = z.number().int().nonnegative();

/** 命令名 → 参数 schema。新增命令只在这里登记，服务端和客户端共用。 */
export const CommandArgs = {
  'service.status': z.object({}),
  /** 正在干活的助手（退出前问他用）。 */
  'service.working': z.object({}),
  /** 设置首页「高级 → 诊断」（AU-07）：数据目录、日志目录、备份几份。只读。 */
  'service.diagnostics': z.object({}),
  /** 数据目录各项占多少（P6-04）：要一个个文件看过去，点了才算。只读。 */
  'service.diskUse': z.object({}),
  /** 能清的旧文件（P6-04）：只列，不动。 */
  'oldFiles.list': z.object({}),
  /** 清掉挑中的几份：还在清单里、和看到的一样才删。只有桌面能清。 */
  'oldFiles.remove': z.object({ files: z.array(PickedOldFile).min(1).max(2000) }),
  /** 诊断包里要问本地服务的几份（P6-06）。只读，不含任何正文、名字和路径。 */
  'service.diagnosticFacts': z.object({}),
  /** 每个代码项目的授权（设置首页「谁替我批」，AU-07）。只读。 */
  'project.grants': z.object({}),
  /** 这次启动时恢复了哪些 P3 的中间状态。 */
  'recovery.report': z.object({}),
  /** 从备份恢复以后给他看的那张卡（P6-02）；没有、点过「知道了」为 null。 */
  'restore.notice': z.object({}),
  'restore.acknowledge': z.object({ seq: z.number().int().positive() }),
  /** 恢复数据以后停用着的手机账号，这几个「都还是我的，继续用」。 */
  'restore.keepAccounts': z.object({ accountIds: z.array(Id).min(1).max(1000) }),
  /** 上次没退干净的执行器（P6-03）：end 是他点了「结束它们」，clear 是他看过、说没有在跑。 */
  'oldRun.list': z.object({}),
  'oldRun.end': z.object({ runId: Id }),
  'oldRun.clear': z.object({ runId: Id }),
  /** 恢复数据以前发、又投来一次的话（没有照做的）；forward 为 false 是「不用了」。 */
  'restore.held': z.object({}),
  'restore.settleHeld': z.object({ token: z.string().min(1).max(100), forward: z.boolean() }),
  'task.create': z
    .object({
      /** 用户在桌面选的项目目录（git 仓库）；接续任务时不填，项目取自来源任务。 */
      rootPath: z.string().min(1).max(1000).optional(),
      goal: z.string().trim().min(1).max(8000),
      check: CheckCommand.optional(),
      /** 用户已看过完整命令和「以你的账户权限运行」的提示并确认；未确认的命令不会运行。 */
      checkConfirmed: z.boolean().default(false),
      /** 客户端为每次提交生成；重复提交返回同一个任务。 */
      idempotencyKey: z.string().min(8).max(100),
      /** 基于这个已结束的任务继续：同一项目，worktree 从它的分支出发。 */
      continuedFromTaskId: z.string().min(1).max(100).optional(),
    })
    .strict()
    .refine((v) => (v.rootPath === undefined) !== (v.continuedFromTaskId === undefined), {
      message: '新建任务请选择项目目录；接续任务时项目取自来源任务',
    }),
  /** workspaceId：只列这个项目的（任务页按项目筛，AU-19 项目现况点过去）。 */
  'task.list': z.object({ limit: z.number().int().positive().max(500).default(100), workspaceId: Id.optional() }),
  'task.get': z.object({ taskId: Id }),
  'task.cancel': z.object({ taskId: Id }),
  'approval.decide': z.object({ approvalId: Id, expectedVersion: Version, decision: ApprovalDecision, scope: z.enum(['once', 'task']).optional() }),
  /** 存文件审批卡上「看全文」：按审批分段取要写的内容（一段一帧，next 为下一段起点，取完为 null）。 */
  'output.text': z.object({ approvalId: Id, offset: z.number().int().nonnegative() }),
  'review.decide': z
    .object({ subtaskId: Id, expectedVersion: Version, decision: ReviewDecision, note: z.string().trim().max(2000).optional() })
    .refine((v) => v.decision === 'accept' || (v.note?.length ?? 0) > 0, { message: '继续时需要写下一步要做什么' }),
  /** 停下的子任务：继续（续做同一 thread）、重新开始（新 thread）或放弃；review = 审阅没出结论的，用同一次交付再审一次。 */
  'run.recover': z.object({ subtaskId: Id, expectedVersion: Version, action: z.enum(['resume', 'restart', 'abandon', 'review']) }),
  'run.checkOutput': z.object({ runId: Id }),
  /** 任务详情里折起的较早一次执行：点开时取它的全部内容（封顶同 task.get）。 */
  'run.get': z.object({ runId: Id }),
  /** 运行快照（AU-03）：这次 Run 开工时实际下发的内容、模型、目录；改版前的 Run 为 null。 */
  'run.launch': z.object({ runId: Id }),
  'task.members': z.object({ taskId: Id }),
  'task.renameMember': z.object({ memberId: Id, name: z.string().trim().max(40).nullable() }),
  // 任务群输入框（AU-02 b 段）：服务端自己找发起这个任务的对话，界面不传对话
  'task.say': z.object({ taskId: Id, text: z.string().trim().min(1).max(8000), idempotencyKey: z.string().min(8).max(100) }),
  /** 任务群里 @ 一个成员（AU-09）：原话直接交给它；长度和 task.say 同一个上限（8000 字，不超过一帧里一条消息的上限）。 */
  'task.mention': z.object({
    taskId: Id,
    memberId: Id,
    text: z.string().trim().min(1).max(8000),
    quotedMessageId: z.number().int().positive().nullable().optional(),
    idempotencyKey: z.string().min(8).max(100),
    /** 打断并纠偏（AU-09 第 6 条）：停它正在跑的这一轮，核实退出后在原会话续做，这句话就是纠偏说明（必填）。 */
    interrupt: z.boolean().optional(),
  }),
  'task.mentions': z.object({ taskId: Id }),
  /** 送达未知、未送达的「再发一次」（新开一行）、「不发了」。 */
  'mention.resend': z.object({ mentionId: Id, idempotencyKey: z.string().min(8).max(100) }),
  'mention.drop': z.object({ mentionId: Id }),
  /** 你替成员判定（AU-10）：只是问问 / 按改要求处理；已判为改要求的点「只是问问」是更正。 */
  'mention.judge': z.object({ mentionId: Id, judgement: z.enum(['question', 'change']) }),
  /** 托管进程（AU-14）：给 taskId 列这个任务起过的（进程卡），给 workspaceId 列项目里还占着名额的（项目页「常驻进程」）。 */
  'process.list': z.union([z.object({ taskId: Id }), z.object({ workspaceId: Id })]),
  /** 你停一个托管进程（在运行、启动中、没确认停掉的都能停），按进程树核实。 */
  'process.stop': z.object({ processId: Id }),
  /** 成员资料（AU-05）：点成员不带 runId（现在的资料）；点历史发言带那条发言的 runId（那次 Run 的资料）。 */
  'member.profile': z.object({ taskId: Id, memberId: Id, runId: Id.nullish() }),
  /** 用量（AU-11）：[from, to) 内开始的 Run，按 by 拆分；model 给了就只看这个模型（null = 执行器默认且没回报模型的）。 */
  'usage.report': z
    .object({ from: z.iso.datetime(), to: z.iso.datetime(), by: UsageDimension, model: z.string().trim().min(1).max(200).nullable().optional() })
    .refine((v) => Date.parse(v.from) < Date.parse(v.to), { message: '开始时间要早于结束时间' }),
  /** 开工后的来回（AU-13 衡量）：[from, to) 内创建的两个节点以上的计划任务，开过开工会和没开的各一组。 */
  'usage.rework': z
    .object({ from: z.iso.datetime(), to: z.iso.datetime() })
    .refine((v) => Date.parse(v.from) < Date.parse(v.to), { message: '开始时间要早于结束时间' }),
  /** 待办页（P5-01）：个人空间看全部待办，今天那一栏的次序和依据由宿主排。 */
  'todo.board': z.object({}),
  /** 待办页快速输入（零模型）：整句是「提醒我…」「记一下…」或一件事，宿主直接记在个人空间；时间认不准的不记。 */
  'todo.add': z.object({ text: z.string().trim().min(1).max(200, '太长了：一条待办最多 200 字') }),
  /** 待办页上的操作：你本人点的。snooze 带 at（本机时间，要晚于现在），postpone 带 to（日期）。 */
  'todo.act': z
    .object({
      todoId: Id,
      expectedVersion: Version,
      action: z.enum(TODO_ACTIONS),
      at: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/).optional(),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    })
    .refine((v) => (v.action === 'snooze') === (v.at !== undefined) && (v.action === 'postpone') === (v.to !== undefined), { message: '稍后提醒要给时刻，推到哪天要给日期' }),
  /** 任务页反查：这个任务是从哪几条待办交办出来的（只给桌面任务页看，不进提示词、群消息和团队时间线）。 */
  'todo.ofTask': z.object({ taskId: Id }),
  /** 项目页「这个项目的待办」：这个项目没了结的待办（只读）。 */
  'todo.ofProject': z.object({ workspaceId: Id }),
  /** 交办：从一条待办在某个项目里起任务（走建任务的同一个入口），记下关联。 */
  'todo.delegate': z.object({ todoId: Id, expectedVersion: Version, workspaceId: Id, goal: z.string().trim().min(1).max(8000), idempotencyKey: z.string().min(8).max(100) }),
  /** 项目页「记忆」块（P5-12）。 */
  'memory.page': z.object({ workspaceId: Id }),
  /** 项目页上写一条（来源记「你在项目页写的」）。 */
  'memory.add': z.object({ workspaceId: Id, text: z.string().trim().min(1, '还没写').max(300, '一条记忆最多 300 字'), kind: z.enum(MEMORY_KINDS).optional() }),
  /** 改（新的一条顶掉旧的，旧的留作历史）。 */
  'memory.correct': z.object({ workspaceId: Id, id: Id, text: z.string().trim().min(1, '改成什么还没写').max(300, '一条记忆最多 300 字') }),
  /** 忘掉（真删）：当前的、历史版本都行。 */
  'memory.forget': z.object({ workspaceId: Id, ids: z.array(Id).min(1).max(50) }),
  /** 候选：确认（存成正式的）或不要（删）。 */
  'memory.candidate': z.object({ id: Id, action: z.enum(['confirm', 'reject']) }),
  /** 清掉这个项目的记忆：第二步输入项目名，名字对上才清。 */
  'memory.clear': z.object({ workspaceId: Id, confirmName: z.string().min(1).max(200) }),
  /** 记忆进程停了以后「再试一次」。 */
  'memory.retry': z.object({}),
  // ---- 项目管家（P5 第三片）：只接桌面，没有 MCP 工具、没有渠道命令；返回带外部标题的只给界面 ----
  'steward.board': z.object({}),
  /** 项目页「近况」：before 是上一页的 next（「时刻|键」），limit 1 到 50。 */
  'steward.project': z.object({ workspaceId: Id, before: z.string().min(1).max(200).optional(), limit: z.number().int().min(1).max(50).optional() }),
  'steward.setStage': z.object({ workspaceId: Id, stage: z.enum(['iterating', 'pre_release', 'released']) }),
  /** 名字 1 到 120 字、日期 YYYY-MM-DD；两个都空 = 清掉（其余由服务核）。 */
  'steward.setMilestone': z.object({ workspaceId: Id, title: z.string().max(120, '里程碑名字最多 120 字').nullable(), on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable() }),
  'steward.acknowledge': z.object({ hitId: Id }),
  /** 「记成待办」：来源固定记桌面。 */
  'steward.hitToTodo': z.object({ hitId: Id }),
  /** 「交给助手看看」：没给对话就用这个项目第一个主对话。 */
  'steward.handOver': z.object({ hitId: Id, sessionId: Id.optional() }),
  /** 项目页「关注规则」加一条：来源固定记项目页。标签只给 label 那一类，1 到 120 字。 */
  'steward.ruleAdd': z
    .object({ workspaceId: Id, kind: z.enum(['local_check', 'actions', 'new_issue', 'assigned', 'label']), label: z.string().trim().min(1, '标签是空的').max(120, '标签最多 120 字').optional() })
    .refine((v) => (v.kind === 'label') === (v.label !== undefined), { message: '只有「带标签」那一类要写标签' }),
  'steward.rulePause': z.object({ ruleId: Id, paused: z.boolean() }),
  'steward.ruleRemove': z.object({ ruleId: Id }),
  'inspection.view': z.object({ workspaceId: Id }),
  /** 打开巡检；login 是他的 GitHub 用户名（「指派给我」用）。 */
  'inspection.enable': z.object({ workspaceId: Id, login: z.string().trim().max(100).nullable().optional() }),
  'inspection.disable': z.object({ workspaceId: Id }),
  /**
   * 改看什么。token：写进系统凭据库（只进进程内存和凭据库，不进库、日志、返回），null = 删掉令牌改成不带令牌查。
   * 「有命中：建任务」这一版不接，没有这个参数。
   */
  'inspection.configure': z.object({
    workspaceId: Id,
    branches: z.array(z.string().min(1).max(100)).max(3).optional(),
    watch: z
      .object({ issues: z.boolean(), prs: z.boolean(), assigned: z.boolean(), actions: z.boolean(), urgentLabels: z.array(z.string().trim().min(1).max(120)).max(20) })
      .optional(),
    login: z.string().trim().max(100).nullable().optional(),
    token: z.string().trim().min(1).max(500).nullable().optional(),
  }),
  'inspection.checkNow': z.object({ workspaceId: Id }),
  /** 偏好页（P5-04）：filter = all / personal / 项目的工作区编号。 */
  'pref.page': z.object({ filter: z.string().min(1).max(100) }),
  /** 偏好页上你本人点的：暂停、恢复、删、候选确认 / 不要、私事「所有项目也用」。 */
  'pref.act': z.object({ id: Id, expectedVersion: Version, action: z.enum(PREFERENCE_PAGE_ACTIONS) }),
  /** 改字（新的一条顶掉旧的）；通知规则不走这里，走 pref.rule。 */
  'pref.edit': z.object({ id: Id, expectedVersion: Version, text: z.string().trim().min(1, '改成什么还没写').max(300, '一条偏好最多 300 字') }),
  /** 改时段（带 id 和版本：新的一条顶掉那条）或加一条通知时段（不带 id：长期或某个项目）。说法由宿主按字段写。 */
  'pref.rule': z
    .object({
      id: Id.optional(),
      expectedVersion: Version.optional(),
      workspaceId: Id.nullable().optional(),
      from: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, '开始的钟点没填好（写成 09:00 这样）'),
      to: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, '结束的钟点没填好（写成 12:00 这样）'),
      days: z.enum(['every', 'workday']),
      tier: z.enum(['quiet', 'silent']),
    })
    .refine((v) => (v.id === undefined) === (v.expectedVersion === undefined), { message: '改时段要带编号和版本' }),
  /** 个人数据（P5-00，偏好页底部）：导出一份 JSON（桌面外壳另存到你选的位置）；清除要带确认词。 */
  'personal.export': z.object({}),
  'personal.clear': z.object({ confirm: z.literal('清除') }),
  /** 助手设置（P5-09，设置页偏好页上面那两个下拉框和早上时刻、每日上限）：读；改哪项带哪项，风格只收三个枚举值。 */
  'assistant.settings': z.object({}),
  'assistant.saveSettings': z.object({
    style: z.enum(ASSISTANT_STYLES).optional(),
    proactivity: z.enum(PROACTIVITY_LEVELS).optional(),
    morningAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, '早上的时刻写成 08:30 这样').optional(),
    dailyCap: z.number().int().min(1, '每日上限至少 1 条').max(50, '每日上限最多 50 条').nullable().optional(),
  }),
  /** 对话页里插的简报卡片（P5-07 / P5-08）：出在这个对话里的几份，先出的在前。 */
  'briefs.ofSession': z.object({ sessionId: Id }),
  /** 合入集成分支冲突的节点交回开发助手：把集成分支最新提交合进节点 worktree（留冲突标记），回原会话处理。 */
  'merge.redo': z.object({ subtaskId: Id, expectedVersion: Version }),
  /** 要求更正后，已通过的这一步按现在的要求重新核对（决定 86，评估开关后）：先跑检查命令，再由审阅助手重审同一次交付。 */
  'requirement.recheck': z.object({ subtaskId: Id, expectedVersion: Version }),
  /** 项目的协调助手主会话；还没有时建一个默认的。 */
  'chat.sessions': z.object({ workspaceId: Id }),
  /** includeArchived：对话页要列出「已归档」；Ctrl+K、桌宠等不列。 */
  'chat.overview': z.object({ includeArchived: z.boolean().optional() }),
  /** 会话管理（2026-11-30）：改名、置顶、归档、删除。 */
  'chat.rename': z.object({ sessionId: Id, title: z.string().max(200) }),
  'chat.pin': z.object({ sessionId: Id, pinned: z.boolean() }),
  'chat.archive': z.object({ sessionId: Id, archived: z.boolean() }),
  'chat.delete': z.object({ sessionId: Id }),
  /** 免打扰（P4-09）：查看、设置（分钟数、档位、例外的项目或任务）、结束；「我知道了」让一个事项静默。 */
  'focus.get': z.object({}),
  'focus.set': FocusInputSchema,
  'focus.end': z.object({}),
  'delivery.acknowledge': z.object({ matterKey: z.string().min(1).max(200) }),
  'chat.newSession': z.object({ workspaceId: Id, title: z.string().trim().min(1).max(60).optional() }),
  /** 按会话 ID，或按它的对话任务 ID（「待我处理」里的通知条目只带任务 ID）。 */
  'chat.get': z
    .object({ sessionId: Id.optional(), taskId: Id.optional(), limit: z.number().int().positive().max(500).default(100) })
    .refine((v) => (v.sessionId === undefined) !== (v.taskId === undefined), { message: '请给会话 ID 或任务 ID 之一' }),
  /** 你在对话里说的话：存为消息并唤醒协调助手；重复提交（同一幂等键）只算一次。 */
  'chat.send': z.object({ sessionId: Id, text: z.string().trim().min(1).max(8000), idempotencyKey: z.string().min(8).max(100) }),
  /** 明确回复一个待答问题（问题卡片上的「回复这个问题」，2026-12-01 Willem 定）；普通输入走 chat.send，一律交给协调助手。 */
  'chat.reply': z.object({ noticeId: z.number().int().positive(), text: z.string().trim().min(1).max(8000), idempotencyKey: z.string().min(8).max(100) }),
  /** 「需要你做」卡片上的「我发回来了」（declined false）和「不做了」（declined true，text 是原因）（E1）。 */
  'userAction.answer': z.object({ actionId: Id, expectedVersion: Version, text: z.string().trim().min(1).max(8000), declined: z.boolean(), idempotencyKey: z.string().min(8).max(100) }),
  /** 会话里的通知在桌面看过了：不再外发。 */
  'notice.ack': z.object({ sessionId: Id }),
  /** 确认协调助手提出的计划：按节点建子任务并开始派单；带意见时交给协调助手。 */
  'plan.confirm': z.object({ planId: Id, expectedVersion: Version, note: z.string().trim().max(500).optional() }),
  /** 确认前改计划节点：执行器（null 为按角色设置）、检查命令（null 为去掉）或删节点。 */
  'plan.editNode': z.object({
    planId: Id,
    expectedVersion: Version,
    edit: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('executor'), nodeKey: Id, executor: Executor.nullable() }),
      z.object({ kind: z.literal('check'), nodeKey: Id, check: CheckCommand.nullable() }),
      z.object({ kind: z.literal('remove'), nodeKey: Id }),
    ]),
  }),
  /** 自动处理设置：只在桌面有入口。 */
  'workspace.setAutoPolicy': z.object({
    workspaceId: Id,
    expectedVersion: Version,
    policy: z.object({ skipReviewRoles: z.array(AgentRole).max(6), autoConfirmSimplePlans: z.boolean().optional() }).strict(),
  }),
  /** 自动处理记录单，按项目筛选（不填为全部），新的在前。 */
  'auto.list': z.object({ workspaceId: Id.optional(), limit: z.number().int().positive().max(500).default(100) }),
  /** 退回计划，任务留在草稿，协调助手可以再提一版。 */
  'plan.reject': z.object({ planId: Id, expectedVersion: Version, note: z.string().trim().max(500).optional() }),
  /** 撤回简单计划的自动确认：还没确认时计划留在待确认。 */
  'plan.withdrawAuto': z.object({ planId: Id, expectedVersion: Version }),
  /** 开工预检有问题时的选择（AU-00）：重新检查；照常开工、这个任务改用共享当前分支（这两个选完就确认计划）。 */
  'plan.preflight': z.object({ planId: Id, expectedVersion: Version, action: z.enum(['recheck', 'ignore', 'shared']), note: z.string().trim().max(500).optional() }),
  'events.since': z.object({
    afterSeq: z.number().int().nonnegative(),
    limit: z.number().int().positive().max(1000).default(200),
  }),
  'attention.list': z.object({}),
  'attention.markRead': z.object({ itemKind: AttentionKind, itemId: Id }),
  'messages.search': z.object({ query: z.string().min(1).max(200), limit: z.number().int().positive().max(100).default(20) }),
  'maintenance.backup': z.object({}),
  /** 恢复到 since 那一刻的备份会丢掉多少（P6-02）。 */
  'maintenance.lossSince': z.object({ since: z.iso.datetime(), backup: z.string().max(200).optional() }),
  'workspace.list': z.object({}),
  /** 项目页的数字（AU-19）：每个项目几个任务、几个没结束、几个对话。 */
  'workspace.stats': z.object({}),
  /** 设置里「系统提示词」页（AU-20）。 */
  'prompts.get': z.object({}),
  /** 存使用者档案；空白 = 恢复为空。 */
  'profile.set': z.object({ body: z.string().max(PROFILE_MAX_CHARS, `使用者档案最多 ${PROFILE_MAX_CHARS} 字`) }),
  /** 换新会话前列出会换哪些；确认后 sessions.refresh 记下。 */
  'sessions.refreshPlan': z.object({}),
  'sessions.refresh': z.object({}),
  /** 项目页「编辑提示词」（AU-21）：draft 给了就按没保存的三段预览全文。 */
  'rolePrompt.get': z.object({ workspaceId: Id, role: AgentRole, draft: RolePromptDraft.optional() }),
  /** 存三段（版本对不上抛 conflict），再让这个项目的这个助手换新会话。 */
  'rolePrompt.set': RolePromptDraft.extend({ workspaceId: Id, role: AgentRole, expectedVersion: z.number().int().min(0) }),
  /** 登记一个项目（git 仓库根目录），不建任务：对话页要先有项目才能和协调助手说话。 */
  'workspace.add': z.object({ rootPath: z.string().min(1).max(1000) }),
  /** 添加项目前先看一下文件夹（AU-16）：只读，不改任何东西。 */
  'workspace.inspect': z.object({ path: z.string().min(1).max(1000) }),
  /** 按你确认过的初始化（普通文件夹）或做第一次提交（还没提交过的仓库），再登记；state / ignore / secrets / fileCount 是你确认时看到的，现在不一样就不做。 */
  'workspace.initialize': z.object({
    path: z.string().min(1).max(1000),
    state: z.enum(['no_commit', 'folder']),
    ignore: z.array(z.string().max(200)).max(50),
    secrets: z.array(z.string().max(300)).max(500),
    fileCount: z.number().int().nonnegative(),
  }),
  /** 新建空项目：在 parent 下建 name 文件夹，初始化并做第一次提交，再登记。 */
  'workspace.create': z.object({ parent: z.string().min(1).max(1000), name: z.string().min(1).max(80) }),
  /** 工作区方式：当前工作区（大家共用项目目录）/ 独立 worktree；只在桌面有入口。 */
  'workspace.setMode': z.object({ workspaceId: Id, expectedVersion: Version, mode: z.enum(['current', 'worktree']) }),
  /** 切了分支暂停后：在新分支上继续，或取消这个项目里还没结束的计划任务。 */
  'workspace.resume': z.object({ workspaceId: Id, action: z.enum(['continue', 'cancel']) }),
  /** 提交 / 推送 / 合并卡片：确认（提交卡片带勾选的改动块）或取消；只在桌面有入口。 */
  'gitop.decide': z.object({ opId: Id, expectedVersion: Version, decision: z.enum(['confirm', 'cancel']), hunkIds: z.array(z.string().max(50)).max(2000).optional() }),
  /** 对话里问题下面的按钮（0.3.8）：按建议处理、都不要、只处理带目标的这一项（ref）。带版本，先到者为准。 */
  'question.decide': z.object({ questionId: Id, expectedVersion: Version, action: z.enum(['accept', 'reject', 'item']), ref: Id.optional() }),
  /** 工作树清理（P4-17）：只读盘点（项目页）；提出卡片（项目页「清理…」）；确认或取消（只在桌面有入口）；项目最近几次清理。 */
  'cleanup.scan': z.object({ workspaceId: Id }),
  'cleanup.propose': z.object({ workspaceId: Id, sessionId: Id.optional() }),
  'cleanup.decide': z.object({
    cleanupId: Id,
    expectedVersion: Version,
    decision: z.enum(['confirm', 'cancel']),
    actions: z.array(z.object({ path: z.string().min(1).max(1000), action: z.enum(CLEANUP_ACTIONS) })).max(500).optional(),
  }),
  'cleanup.list': z.object({ workspaceId: Id }),
  /** 对外 MCP 接口的客户端令牌（试验）：只在桌面有入口；令牌只在生成时返回一次。 */
  'external.list': z.object({}),
  'external.create': z.object({ name: z.string().trim().min(1).max(100), workspaceIds: z.array(Id).max(100), sessionId: Id.optional() }),
  /** 设置页显示的 Claude Desktop 配置（令牌处留占位）；开发版没有安装位置时为 null。 */
  'external.config': z.object({}),
  'external.revoke': z.object({ id: Id }),
  /** 远程审批等级只能在桌面修改：这条命令只在管理窗口里有入口，外部渠道没有对应命令。 */
  'workspace.setRemoteApprovalLevel': z.object({ workspaceId: Id, expectedVersion: Version, level: RemoteApprovalLevel }),
  /** worktree 准备命令（例如安装依赖），null 为取消；和远程审批等级一样只在桌面有入口。 */
  'workspace.setPrepareCommand': z.object({ workspaceId: Id, expectedVersion: Version, command: CheckCommand.nullable() }),
  'channel.overview': z.object({}),
  'channel.configure': z
    .object({
      provider: ChannelProvider,
      expectedVersion: Version,
      enabled: z.boolean(),
      /** 只支持 http(s) 代理；空串表示不用代理。 */
      proxyUrl: z
        .string()
        .trim()
        .max(500)
        .refine((v) => v === '' || /^https?:\/\/[^\s/]+(:\d+)?\/?$/.test(v), { message: '代理地址格式应为 http://主机:端口' })
        .transform((v) => v || null)
        .default(''),
      /** 飞书 App ID；与 secret 一起填写时更新凭据。 */
      appId: z.string().trim().min(1).max(200).optional(),
      /** 飞书 App Secret 或 Telegram Bot Token；只写不回显。 */
      secret: z.string().trim().min(1).max(500).optional(),
      forgetCredential: z.boolean().default(false),
    })
    .strict()
    .refine((v) => v.provider !== 'feishu' || (v.secret === undefined) === (v.appId === undefined), {
      message: '飞书需要同时填写 App ID 和 App Secret',
    }),
  'channel.pairings': z.object({}),
  'channel.decidePairing': z.object({ code: z.string().regex(/^[A-Z0-9]{8}$/), approve: z.boolean() }),
  'channel.accounts': z.object({}),
  /** 解绑（revoked），或让已解绑的账号可以重新配对（unbound）。 */
  'channel.setAccountStatus': z.object({ accountId: Id, expectedVersion: Version, status: z.enum(['revoked', 'unbound']) }),
  'channel.groups': z.object({}),
  'channel.setGroupAllowed': z.object({ conversationId: Id, expectedVersion: Version, allowed: z.boolean() }),
  /** refresh：「重新检测」，清掉执行器检测的缓存（AU-01②）。 */
  'agent.settings': z.object({ refresh: z.boolean().optional() }),
  /** 设置首页「测试连接」（AU-07）：重新检测一个执行器，只查程序、登录、版本；不发模型请求、不花额度。 */
  'agent.testConnection': z.object({ executor: Executor }),
  'agent.setExecutor': z.object({ role: AgentRole, expectedVersion: Version, executor: Executor, model: AgentModel.nullable().default(null) }),
  /** 执行器里可选的模型（P4-11）：Codex 问 app-server（model/list），Claude 是 CLI 认的别名；都可以手填。 */
  /** refresh：「重新读取」，清掉这个执行器的模型列表缓存（AU-01②）。 */
  'agent.models': z.object({ executor: Executor, refresh: z.boolean().optional() }),
  'agent.overrides': z.object({ workspaceId: Id }),
  /** executor 为 null 时取消该项目对这个角色的覆盖。 */
  'agent.setOverride': z.object({ workspaceId: Id, role: AgentRole, executor: Executor.nullable(), model: AgentModel.nullable().default(null) }),
  /** 项目级助手设置（2026-11-26 已定）：只在桌面有入口。改成「直接在项目目录里改」要带 confirmDirect。 */
  'project.assistants': z.object({ workspaceId: Id }),
  'project.setMode': z.object({
    workspaceId: Id,
    expectedVersion: z.number().int().nonnegative(),
    mode: WorkMode.optional(),
    soloExecutor: Executor.nullable().optional(),
    soloIsolation: RoleIsolation.optional(),
    soloApproval: ApprovalStrictness.optional(),
    soloReview: z.boolean().optional(),
    /** 开工前先开会（AU-13）。 */
    kickoff: z.boolean().optional(),
    confirmDirect: z.boolean().optional(),
  }),
  /** 设置首页的改动即预览（AU-07）：按还没保存的选项说出实际效果；免打扰按现在的。只读。 */
  'settings.preview': z.object({
    workspaceId: Id.optional(),
    access: z.enum(['readonly', 'project', 'full']),
    approver: z.enum(['me', 'coordinator']),
    network: z.enum(['off', 'delegated']),
    remoteApprovalLevel: RemoteApprovalLevel,
    /** 还没保存的免打扰选择：不给 = 按现在的，null = 关掉（正常提醒）。 */
    focus: FocusInputSchema.nullable().optional(),
  }),
  /** 项目授权（P4-14）：只在桌面有入口；改成「完全访问」要带确认。 */
  'project.setGrant': z.object({
    workspaceId: Id,
    expectedVersion: z.number().int().nonnegative(),
    access: z.enum(['readonly', 'project', 'full']).optional(),
    approver: z.enum(['me', 'coordinator']).optional(),
    network: z.enum(['off', 'delegated']).optional(),
    externalMcp: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    confirmFull: z.boolean().optional(),
  }),
  'project.setRole': z.object({
    workspaceId: Id,
    role: AgentRole,
    expectedVersion: z.number().int().nonnegative(),
    enabled: z.boolean().optional(),
    isolation: RoleIsolation.optional(),
    approval: ApprovalStrictness.optional(),
    confirmDirect: z.boolean().optional(),
  }),
} as const;
export type CommandName = keyof typeof CommandArgs;
export const COMMAND_NAMES = Object.keys(CommandArgs) as [CommandName, ...CommandName[]];
export type CommandArgsOf<N extends CommandName> = z.input<(typeof CommandArgs)[N]>;

/** 手动备份的结果：放在哪、里面有什么。 */
export interface BackupResult {
  path: string;
  /** false：全做完了，但文件夹改不成正式名字（多半正被杀毒软件扫着），还带着 .partial。 */
  named: boolean;
  /** 有几个项目的记忆。 */
  memory: number;
  /** 几个项目的记忆没备份成。 */
  memoryFailed: number;
  desktopSettings: boolean;
}

/** 各命令的返回值；服务端处理函数与客户端调用共用，返回 void 的命令结果为 null。 */
export interface CommandResults {
  'service.status': { version: string; /** 数据库迁移到第几版。 */ dbVersion: number; startedAt: string; interruptedRuns: number; runtime: string; dataRoot: string };
  'service.working': string[];
  'service.diagnostics': ServiceDiagnostics;
  'service.diskUse': DiskUse;
  'oldFiles.list': OldFilesFound;
  'oldFiles.remove': OldFilesRemoved;
  'service.diagnosticFacts': DiagnosticFacts;
  'project.grants': ProjectGrant[];
  'recovery.report': RecoveryItem[];
  'restore.notice': RestoreNotice | null;
  'restore.acknowledge': void;
  'restore.keepAccounts': void;
  'oldRun.list': OldRunView[];
  /** 结束以后还在的说明；都没了为 null。 */
  'oldRun.end': { left: string | null };
  'oldRun.clear': void;
  'restore.held': HeldMessage[];
  'restore.settleHeld': void;
  'task.create': TaskDetail;
  'task.list': TaskSummary[];
  'task.get': TaskDetail;
  'task.cancel': void;
  'approval.decide': void;
  'output.text': { text: string; next: number | null; total: number };
  'review.decide': void;
  'run.recover': void;
  'run.checkOutput': string;
  'run.get': RunDetail;
  'run.launch': RunLaunchRecord | null;
  'task.members': TaskMemberView[];
  'task.renameMember': void;
  'task.say': { sessionId: string };
  'task.mention': MentionRecord;
  'task.mentions': MentionRecord[];
  'mention.resend': MentionRecord;
  'mention.drop': MentionRecord;
  'mention.judge': MentionRecord;
  'process.list': HostedProcessView[];
  'process.stop': HostedProcessView;
  'member.profile': MemberProfile;
  'usage.report': UsageReport;
  'usage.rework': ReworkReport;
  'todo.board': TodoBoard;
  'memory.page': MemoryPage;
  'memory.add': { receipt: string };
  'memory.correct': { receipt: string };
  'memory.forget': { receipt: string };
  'memory.candidate': { receipt: string };
  'memory.clear': { receipt: string };
  'memory.retry': { receipt: string };
  'steward.board': StewardBoard;
  'steward.project': ProjectSteward | null;
  'steward.setStage': { ok: boolean; text: string };
  'steward.setMilestone': { ok: boolean; text: string };
  'steward.acknowledge': { ok: boolean; text: string };
  'steward.hitToTodo': { ok: boolean; text: string };
  'steward.handOver': HandOverResult;
  'steward.ruleAdd': { ok: boolean; text: string };
  'steward.rulePause': { ok: boolean; text: string };
  'steward.ruleRemove': { ok: boolean; text: string };
  'inspection.view': InspectionSettingsView;
  'inspection.enable': { ok: boolean; text: string };
  'inspection.disable': { ok: boolean; text: string };
  'inspection.configure': { ok: boolean; text: string };
  'inspection.checkNow': { text: string };
  'pref.page': PreferencePage;
  'pref.act': { receipt: string };
  'pref.edit': { receipt: string };
  'pref.rule': { receipt: string };
  'personal.export': PersonalDataExport;
  'personal.clear': { receipt: string };
  'assistant.settings': AssistantSettingsRecord;
  'assistant.saveSettings': AssistantSettingsRecord;
  'briefs.ofSession': BriefView[];
  'todo.add': { added: boolean; receipt: string };
  'todo.act': { receipt: string };
  'todo.delegate': { receipt: string; taskId: string };
  'todo.ofTask': TodoOfTask[];
  'todo.ofProject': TodoOfProject;
  'merge.redo': void;
  'requirement.recheck': void;
  'chat.sessions': MainSessionRecord[];
  'chat.overview': SessionOverview[];
  'chat.rename': MainSessionRecord;
  'chat.pin': MainSessionRecord;
  'chat.archive': MainSessionRecord;
  'chat.delete': { nextSessionId: string | null };
  'focus.get': FocusView;
  'focus.set': FocusView;
  'focus.end': FocusView;
  'delivery.acknowledge': void;
  'chat.newSession': MainSessionRecord;
  'chat.get': ConversationDetail;
  'chat.send': void;
  'userAction.answer': void;
  'chat.reply': { status: 'delivered'; noticeId: number } | { status: 'undelivered' | 'closed'; noticeId: number; text: string };
  'notice.ack': void;
  'plan.confirm': void;
  'plan.editNode': void;
  'workspace.setAutoPolicy': void;
  'auto.list': AutoDecisionRecord[];
  'plan.reject': void;
  'plan.withdrawAuto': void;
  'plan.preflight': void;
  'events.since': PersistentEvent[];
  'attention.list': AttentionItem[];
  'attention.markRead': void;
  'messages.search': MessageRecord[];
  'maintenance.backup': BackupResult;
  'maintenance.lossSince': RestoreLoss & { brokenLinks: number };
  'workspace.list': WorkspaceRecord[];
  'workspace.stats': WorkspaceStats[];
  'prompts.get': PromptSettingsView;
  'profile.set': PromptSettingsView;
  'sessions.refreshPlan': RefreshPlan;
  'sessions.refresh': RefreshPlan;
  'rolePrompt.get': RolePromptView;
  'rolePrompt.set': RolePromptView;
  'workspace.add': WorkspaceRecord;
  'workspace.inspect': ProjectSetupView;
  'workspace.initialize': WorkspaceRecord;
  'workspace.create': WorkspaceRecord;
  'workspace.setMode': void;
  'workspace.resume': void;
  'gitop.decide': void;
  'question.decide': void;
  'cleanup.scan': CleanupScan;
  'cleanup.propose': CleanupRecord;
  'cleanup.decide': CleanupRecord;
  'cleanup.list': CleanupRecord[];
  'external.list': ExternalClientView[];
  'external.create': { client: ExternalClientRecord; token: string; config: string | null };
  'external.config': string | null;
  'external.revoke': void;
  'workspace.setRemoteApprovalLevel': void;
  'workspace.setPrepareCommand': void;
  'channel.overview': ChannelOverview[];
  'channel.configure': ChannelOverview[];
  'channel.pairings': PairingRecord[];
  'channel.decidePairing': void;
  'channel.accounts': ChannelAccountRecord[];
  'channel.setAccountStatus': void;
  'channel.groups': ConversationRecord[];
  'channel.setGroupAllowed': void;
  'agent.settings': AgentSettings;
  'agent.testConnection': ConnectionTest;
  'agent.setExecutor': void;
  'agent.models': ModelOption[];
  'agent.overrides': AgentOverrideRecord[];
  'agent.setOverride': void;
  'project.assistants': ProjectAssistantsView;
  'project.setMode': void;
  'project.setRole': void;
  'project.setGrant': void;
  'settings.preview': SettingsPreview;
}
export type CommandResultOf<N extends CommandName> = CommandResults[N];

/** 桌面主进程转给渲染进程的命令结果（跨 contextBridge 的异常会丢掉错误码，所以用结果对象）。 */
export type RendererResult<T = unknown> = { ok: true; value: T } | { ok: false; code: ErrorCode; message: string };

export const ClientFrame = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('hello'),
    schemaVersion: z.literal(SCHEMA_VERSION),
    token: z.string().min(32),
    client: z.string().min(1).max(64),
    /** 断线重连时带上最后收到的持久事件序号，服务端先补发其后的事件再回 welcome。首次连接不带。 */
    afterSeq: z.number().int().nonnegative().optional(),
  }),
  z.object({ kind: z.literal('command'), id: Id, name: z.enum(COMMAND_NAMES), args: z.unknown() }),
  /** MCP 桥的握手：只带这次 Run 的一次性令牌，连接之后只能列出、调用这个角色的工具，收不到事件。 */
  // pid：MCP 桥自己的进程号（AU-14）：Run 结束时记还活着的进程，排除 PalDock 自己的桥；旧桥不带
  z.object({ kind: z.literal('mcp_hello'), schemaVersion: z.literal(SCHEMA_VERSION), token: z.string().min(32).max(200), pid: z.number().int().positive().optional() }),
  z.object({ kind: z.literal('mcp_list'), id: Id }),
  z.object({ kind: z.literal('mcp_call'), id: Id, tool: z.string().min(1).max(64), args: z.unknown() }),
]);
export type ClientFrame = z.infer<typeof ClientFrame>;

/** MCP 桥暴露给执行器的一个工具（MCP tools/list 的条目）。 */
export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const ErrorCode = z.enum([
  'unauthorized',
  'bad_request',
  'not_found',
  'conflict',
  'invalid_transition',
  'internal',
  /** 桌面端：本地服务未连接。 */
  'unavailable',
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ResultFrame = z.discriminatedUnion('ok', [
  z.object({ kind: z.literal('result'), id: Id, ok: z.literal(true), value: z.unknown() }),
  z.object({
    kind: z.literal('result'),
    id: Id,
    ok: z.literal(false),
    error: z.object({ code: ErrorCode, message: z.string() }),
  }),
]);
export type ResultFrame = z.infer<typeof ResultFrame>;

export const ServerFrame = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('welcome'),
    schemaVersion: z.literal(SCHEMA_VERSION),
    serviceVersion: z.string(),
    /** 当前最大持久事件序号。首次连接（未带 afterSeq）不补发历史，客户端从这里开始续拉。 */
    headSeq: z.number().int().nonnegative(),
  }),
  ResultFrame,
  z.object({ kind: z.literal('event'), event: PersistentEvent }),
  z.object({ kind: z.literal('ephemeral'), event: EphemeralEvent }),
]);
export type ServerFrame = z.infer<typeof ServerFrame>;
