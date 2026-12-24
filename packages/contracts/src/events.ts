import { z } from 'zod';
import { AutoDecisionKind, PlanStatus, RecoveryKind } from './plans.js';
import { NoticeKind, WakeStatus, WakeTrigger } from './conversations.js';
import { OUTPUT_STATUSES } from './outputs.js';
import { USER_ACTION_STATUSES } from './user-actions.js';
import { TODO_STATUSES } from './todos.js';
import { PREFERENCE_KINDS, PREFERENCE_SCOPES, PREFERENCE_STATUSES } from './preferences.js';
import { MEMORY_STATUSES } from './memory.js';
import { BRIEF_KINDS } from './briefs.js';
import { MENTION_STATUSES } from './mentions.js';
import { MemoryChecked, RestoreSummary } from './restore.js';
import { REQUIREMENT_REVIEW_STEPS } from './records.js';
import { ChannelAccountStatus, ChannelProvider, ChannelState, InboundRejection } from './channels.js';
import {
  ApprovalChannel,
  ApprovalKind,
  CheckStatus,
  ReviewDecision,
  DecidedBy,
  ApprovalStatus,
  MessageRole,
  RiskLevel,
  RunStatus,
  SCHEMA_VERSION,
  SubtaskStatus,
  RemoteApprovalLevel,
  TaskStatus,
  AgentRole,
  Executor,
} from './states.js';

const Id = z.string().min(1);
const Reason = z.string().max(500).optional();

export const RunNoticeCode = z.enum(['unknown_request', 'resume_failed', 'output_truncated', 'git_write_denied', 'branch_changed', 'index_changed', 'grant_reused', 'protected_path_denied', 'leftover_killed', 'usage_two_results', 'feature_not_disabled']);
export type RunNoticeCode = z.infer<typeof RunNoticeCode>;

const transition = <T extends z.ZodType>(status: T) => z.object({ from: status, to: status, reason: Reason });

/**
 * 持久事件的类型与载荷。载荷只放 ID、状态和摘要，不放消息正文或终端输出
 * （正文在 messages 表，按需读取；日志与事件都遵循默认脱敏）。
 */
export const PersistentEventBody = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('task.created'),
    payload: z.object({ workspaceId: Id, title: z.string().min(1).max(200) }),
  }),
  z.object({ type: z.literal('task.status_changed'), payload: transition(TaskStatus) }),
  /** 叫停（P4-21）：停止意图已写下，之后不再派工、不再续做；聚合 ID 为 taskId。by：desktop / feishu / telegram / coordinator / button 等。 */
  z.object({ type: z.literal('task.stop_requested'), payload: z.object({ by: z.string().min(1).max(100) }) }),
  /** 任务群成员改了显示名（AU-04）；聚合 ID 为 taskId。 */
  z.object({ type: z.literal('task.member_renamed'), payload: z.object({ memberId: Id }) }),
  z.object({
    type: z.literal('subtask.created'),
    payload: z.object({ taskId: Id, role: z.string().min(1) }),
  }),
  z.object({ type: z.literal('subtask.status_changed'), payload: transition(SubtaskStatus).extend({ by: DecidedBy.optional() }) }),
  /** 协调助手提出了一版计划；聚合 ID 为 planId。 */
  z.object({
    type: z.literal('plan.proposed'),
    payload: z.object({ taskId: Id, revision: z.number().int().positive(), nodes: z.number().int().positive() }),
  }),
  /** 确认前改了计划节点；聚合 ID 为 planId。 */
  z.object({ type: z.literal('plan.edited'), payload: z.object({ nodeKey: z.string().min(1), kind: z.enum(['executor', 'check', 'remove']) }) }),
  /** 一个没经过用户的决定（跳过审阅、审阅助手放行……）；聚合 ID 为任务 ID。 */
  z.object({ type: z.literal('auto.decided'), payload: z.object({ decisionId: z.number().int().positive(), kind: AutoDecisionKind }) }),
  /** 项目的自动处理设置变更；聚合 ID 为 workspaceId。 */
  z.object({
    type: z.literal('workspace.auto_policy_changed'),
    payload: z.object({ skipReviewRoles: z.array(AgentRole), autoConfirmSimplePlans: z.boolean().optional() }),
  }),
  /** 提交 / 推送 / 合并卡片提出、结束；聚合 ID 为卡片 ID。 */
  z.object({ type: z.literal('git.proposed'), payload: z.object({ kind: z.enum(['commit', 'push', 'merge', 'index', 'revert']), workspaceId: Id, sessionId: Id.nullable() }) }),
  // 协调助手在对话里问你的问题（0.3.8）
  z.object({ type: z.literal('question.created'), payload: z.object({ sessionId: Id, author: z.enum(['coordinator', 'host']) }) }),
  z.object({ type: z.literal('question.closed'), payload: z.object({ sessionId: Id, status: z.enum(['replaced', 'done', 'void']) }) }),
  /** 免打扰开始、改动或结束（P4-09）；聚合 ID 固定为 focus。 */
  z.object({ type: z.literal('focus.changed'), payload: z.object({ active: z.boolean(), until: z.iso.datetime().nullable() }) }),
  /** 你确认了 Git 卡片、开始执行（AU-06：先显示「你已确认，正在执行」，结果出来再改）。 */
  z.object({ type: z.literal('git.confirmed'), payload: z.object({}) }),
  z.object({ type: z.literal('git.finished'), payload: z.object({ status: z.enum(['done', 'failed', 'cancelled', 'stale']) }) }),
  /** 工作树清理卡片（P4-17）：提出、确认开始执行、执行完；聚合 ID 为清理 ID。 */
  z.object({ type: z.literal('cleanup.changed'), payload: z.object({ workspaceId: Id, sessionId: Id.nullable(), status: z.enum(['proposed', 'running', 'done', 'cancelled']) }) }),
  /** 项目的工作区方式改了，或因为切了分支暂停 / 恢复了写入；聚合 ID 为 workspaceId。 */
  z.object({ type: z.literal('workspace.mode_changed'), payload: z.object({ mode: z.enum(['current', 'worktree']), pausedReason: z.string().nullable() }) }),
  /** 项目级助手设置变了；聚合 ID 为 workspaceId，role 为空表示工作模式那一组。 */
  z.object({ type: z.literal('project.settings_changed'), payload: z.object({ role: z.string().nullable() }) }),
  /** 简单计划排定或撤回了自动确认；聚合 ID 为 planId，at 为 null 表示撤回。 */
  z.object({ type: z.literal('plan.auto_confirm_changed'), payload: z.object({ at: z.iso.datetime().nullable() }) }),
  /** 开工预检有了结果或你做了选择（AU-00）；聚合 ID 为 planId。 */
  z.object({
    type: z.literal('plan.preflight_changed'),
    payload: z.object({ status: z.enum(['pending', 'clear', 'issues', 'skipped']), choice: z.enum(['ignore', 'shared']).nullable() }),
  }),
  /** 开工会（AU-13）开了、成员交了问题、协调助手答了、问你了、开工了或叫停了；聚合 ID 为开工会 ID。 */
  z.object({ type: z.literal('kickoff.changed'), payload: z.object({ taskId: Id, status: z.enum(['asking', 'answering', 'waiting_user', 'started', 'stopped']) }) }),
  /** 托管进程（AU-14）要启动、启动了、核实了、退出或停了；聚合 ID 为进程 ID。 */
  z.object({
    type: z.literal('process.changed'),
    payload: z.object({
      taskId: Id,
      runId: Id,
      kind: z.enum(['service', 'job']),
      status: z.enum(['asking', 'denied', 'starting', 'running', 'exited', 'stopping', 'stopped']),
      outcome: z.enum(['met', 'unmet']).nullable(),
    }),
  }),
  /** 宿主代存的文件（save_output）要你批、存好了、没存成；聚合 ID 为这条记录的 ID。 */
  z.object({ type: z.literal('output.changed'), payload: z.object({ taskId: Id, runId: Id, status: z.enum(OUTPUT_STATUSES) }) }),
  /** 「需要你做」卡片出了、你回了、不做了、作废了（E1）；聚合 ID 为卡片 ID。 */
  z.object({ type: z.literal('user_action.changed'), payload: z.object({ sessionId: Id, taskId: Id, status: z.enum(USER_ACTION_STATUSES) }) }),
  /** 待办新增、改了、删了（P5-01）；聚合 ID 是待办。removed：真删了。 */
  z.object({ type: z.literal('todo.changed'), payload: z.object({ workspaceId: Id, status: z.enum(TODO_STATUSES), removed: z.boolean() }) }),
  /** 一次到点交给了投递（P5-03）；聚合 ID 是待办。 */
  z.object({ type: z.literal('todo.reminded'), payload: z.object({ triggerId: Id, fireAt: z.string() }) }),
  /** 偏好新增、改了、删了（P5-04）；聚合 ID 是偏好。不带正文：fields 只写改了哪几样。removed：真删了。 */
  z.object({
    type: z.literal('preference.changed'),
    payload: z.object({ scope: z.enum(PREFERENCE_SCOPES), kind: z.enum(PREFERENCE_KINDS), status: z.enum(PREFERENCE_STATUSES), fields: z.array(z.string()), removed: z.boolean() }),
  }),
  /** 项目记忆的一条（或一条候选）新增、改了、删了（P5-12）；聚合 ID 是记忆或候选的编号。不带正文。 */
  /** 简报新出、并进了别的时机、压着的放出来了（P5 第四片）；聚合 ID 是简报。不带正文。 */
  z.object({ type: z.literal('brief.changed'), payload: z.object({ kind: z.enum(BRIEF_KINDS), status: z.enum(['held', 'shown']) }) }),
  // 「今天先到这」记下了（P5-10）：个人空间的对话插那张卡，重画
  z.object({ type: z.literal('day_end.saved'), payload: z.object({ replaced: z.boolean() }) }),
  z.object({
    type: z.literal('memory.changed'),
    payload: z.object({ workspaceId: Id, status: z.enum(MEMORY_STATUSES).nullable(), candidate: z.boolean(), removed: z.boolean() }),
  }),
  // 群里 @ 成员的投递走到下一步（AU-09）：聚合 ID 是投递编号
  z.object({ type: z.literal('mention.changed'), payload: z.object({ taskId: Id, status: z.enum(MENTION_STATUSES) }) }),
  // 改要求后已完成步骤的复核走到下一步（决定 86，评估开关后）：聚合 ID 是子任务。step：marked 标了待复核、still_valid 判仍有效、
  // reverify 开始重新核对、over_cap 超出自动复核上限并进卡片、to_user 交给你、reverified 重新核对通过、failed 重新核对没过
  z.object({
    type: z.literal('requirement.reviewed'),
    payload: z.object({
      taskId: Id,
      step: z.enum(REQUIREMENT_REVIEW_STEPS),
      by: z.enum(['host', 'coordinator', 'user']),
      version: z.number().int().positive(),
      reason: Reason,
    }),
  }),
  /** 计划被确认、退回或被新一版取代；聚合 ID 为 planId。 */
  z.object({ type: z.literal('plan.status_changed'), payload: transition(PlanStatus) }),
  z.object({
    type: z.literal('run.created'),
    // 节点自己的尝试从 1 往上数；开工会那一轮（迁移 054）从 -1 往下数，不占节点的尝试次数。没有 0
    payload: z.object({ subtaskId: Id, runtime: z.string().min(1), attempt: z.number().int().refine((n) => n !== 0, '尝试次数不能是 0') }),
  }),
  z.object({ type: z.literal('run.status_changed'), payload: transition(RunStatus) }),
  /** 叫停的 Run 退出核实了（P4-21）：exited 进程树已退出；unverified 等不到、杀不掉或重启后查不实。 */
  /** 上次没有正常退出，核实这次运行的执行器还在不在（P6-03）：还在、说不清就锁着它的目录；released 是解开了。 */
  z.object({ type: z.literal('run.old_checked'), payload: z.object({ state: z.enum(['alive', 'unclear', 'released']), reason: Reason }) }),
  z.object({ type: z.literal('run.exit_checked'), payload: z.object({ state: z.enum(['exited', 'unverified']), reason: Reason }) }),
  z.object({
    type: z.literal('approval.requested'),
    payload: z.object({ runId: Id, kind: ApprovalKind, riskLevel: RiskLevel, expiresAt: z.iso.datetime() }),
  }),
  z.object({
    // 交给协调助手判断 / 回到你这里（to 为 null）
    type: z.literal('approval.routed'),
    payload: z.object({ to: z.literal('coordinator').nullable(), reason: z.string().optional() }),
  }),
  z.object({
    type: z.literal('approval.decided'),
    payload: z.object({ status: ApprovalStatus.exclude(['pending']), via: ApprovalChannel }),
  }),
  /** 批准后收到了实际结果（AU-06）：成功、失败或执行器没有回报。 */
  z.object({ type: z.literal('approval.outcome'), payload: z.object({ outcome: z.enum(['succeeded', 'failed', 'unreported']) }) }),
  z.object({
    type: z.literal('message.created'),
    payload: z.object({ sessionId: Id, runId: Id.nullable(), role: MessageRole, channel: ChannelProvider.nullable().optional(), taskId: Id.optional() }),
  }),
  /** Run 结束后收集到证据；聚合 ID 为 runId。 */
  z.object({ type: z.literal('run.result_collected'), payload: z.object({ checkStatus: CheckStatus }) }),
  /** 用户验收或退回；聚合 ID 为产生证据的那次 runId。 */
  z.object({ type: z.literal('review.decided'), payload: z.object({ decision: ReviewDecision, decidedBy: DecidedBy.optional() }) }),
  /** 计划节点过闸门的结论（检查、审阅、合入集成分支）；聚合 ID 为子任务。outcome：通过、退回重做、交给人。 */
  z.object({
    type: z.literal('gate.decided'),
    payload: z.object({
      stage: z.enum(['check', 'review', 'merge']),
      outcome: z.enum(['passed', 'rework', 'human']),
      runId: Id,
      reason: Reason,
      /** 交给人时：unmet 未达成 / stuck 卡住（AU-00）。 */
      kind: z.enum(['unmet', 'stuck']).optional(),
    }),
  }),
  /** 需要让用户知道、但不改变状态的情况，例如执行器发来未识别的请求、恢复失败。 */
  z.object({
    type: z.literal('run.notice'),
    payload: z.object({ code: RunNoticeCode, detail: z.string().max(500) }),
  }),
  /** 审批已升级到外部单聊；聚合 ID 为 approvalId。 */
  z.object({ type: z.literal('approval.escalated'), payload: z.object({ channels: z.array(ChannelProvider) }) }),
  /** 助手之间的请示（P4-16）；聚合 ID 为请示编号。 */
  z.object({ type: z.literal('agent_request.created'), payload: z.object({ taskId: Id, runId: Id }) }),
  /** 协调助手把请示转给你（P4-19）。 */
  z.object({ type: z.literal('agent_request.escalated'), payload: z.object({ taskId: Id }) }),
  z.object({ type: z.literal('agent_request.closed'), payload: z.object({ status: z.enum(['answered', 'cancelled']) }) }),
  /** 项目设置（远程审批等级）变更；聚合 ID 为 workspaceId。 */
  z.object({ type: z.literal('workspace.settings_changed'), payload: z.object({ remoteApprovalLevel: RemoteApprovalLevel }) }),
  /** 服务启动时恢复了一项 P3 的中间状态（节点的 Run、审阅、合并、唤醒、通知、调度）；聚合 ID 为对象 ID。 */
  z.object({
    type: z.literal('recovery.performed'),
    payload: z.object({ kind: RecoveryKind, outcome: z.string().min(1).max(60), detail: Reason }),
  }),
  /** 数据换成了另一份（从备份恢复），这些没有自动接着做（P6-02）；聚合 ID 固定为 data。 */
  z.object({ type: z.literal('data.restored'), payload: RestoreSummary }),
  /** 恢复以后，一个项目的记忆和记忆文件对完了（P6-02）；聚合 ID 固定为 data。 */
  z.object({ type: z.literal('data.memory_checked'), payload: MemoryChecked }),
  /** 他在那张卡上点了「知道了」；seq 是 data.restored 的事件号，聚合 ID 固定为 data。 */
  z.object({ type: z.literal('data.restore_seen'), payload: z.object({ seq: z.number().int().positive() }) }),
  /** 恢复数据以前发的话又投来、没有照做，或者他处理了一句；waiting 是还有几句等他点，聚合 ID 固定为 data。 */
  z.object({ type: z.literal('data.held_changed'), payload: z.object({ waiting: z.number().int().nonnegative() }) }),
  /** 新建了协调助手主会话；聚合 ID 为会话 ID。 */
  z.object({ type: z.literal('main_session.created'), payload: z.object({ workspaceId: Id }) }),
  /** 会话改名、置顶、归档（会话管理）；聚合 ID 为会话 ID。 */
  z.object({ type: z.literal('main_session.updated'), payload: z.object({ workspaceId: Id, change: z.enum(['title', 'pinned', 'archived']) }) }),
  /** 删掉了会话；聚合 ID 为会话 ID。 */
  z.object({ type: z.literal('main_session.deleted'), payload: z.object({ workspaceId: Id }) }),
  /** 一次唤醒进入新状态；聚合 ID 为会话 ID。 */
  z.object({ type: z.literal('wake.changed'), payload: z.object({ wakeId: z.number().int().positive(), status: WakeStatus, trigger: WakeTrigger }) }),
  /** 协调助手发来通知；聚合 ID 为会话 ID。 */
  z.object({ type: z.literal('notice.created'), payload: z.object({ noticeId: z.number().int().positive(), kind: NoticeKind }) }),
  /** 协调助手的问题收到了答复（交回提问的会话）；聚合 ID 为会话 ID。 */
  z.object({ type: z.literal('notice.answered'), payload: z.object({ noticeId: z.number().int().positive(), channel: ChannelProvider }) }),
  /** 计划确认卡片已升级到外部单聊；聚合 ID 为 planId。 */
  z.object({ type: z.literal('plan.escalated'), payload: z.object({ channels: z.array(ChannelProvider) }) }),
  /** 会话里的通知已在桌面看过；聚合 ID 为会话 ID。 */
  z.object({ type: z.literal('notice.read'), payload: z.object({ count: z.number().int().nonnegative() }) }),
  /** 通知已升级到外部单聊；聚合 ID 为会话 ID。 */
  z.object({ type: z.literal('notice.escalated'), payload: z.object({ noticeId: z.number().int().positive(), channels: z.array(ChannelProvider) }) }),
  /** 协调助手写了新的滚动摘要；聚合 ID 为会话 ID。 */
  z.object({ type: z.literal('summary.written'), payload: z.object({ version: z.number().int().positive() }) }),
  /** 项目的 worktree 准备命令设置或取消；聚合 ID 为 workspaceId。 */
  z.object({ type: z.literal('workspace.prepare_command_changed'), payload: z.object({ configured: z.boolean() }) }),
  /** 专业助手经 MCP 桥提交了交接记录；聚合 ID 为 runId。 */
  z.object({ type: z.literal('run.handoff_submitted'), payload: z.object({ subtaskId: Id }) }),
  /** 角色的默认执行器变更；聚合 ID 为角色名。 */
  z.object({ type: z.literal('agent.profile_changed'), payload: z.object({ executor: Executor, model: z.string().nullable().optional() }) }),
  /** 项目对某个角色的执行器覆盖变更（null 为取消覆盖）；聚合 ID 为 workspaceId。 */
  z.object({ type: z.literal('workspace.agent_override_changed'), payload: z.object({ role: AgentRole, executor: Executor.nullable(), model: z.string().nullable().optional() }) }),
  /** 外部入站被拒绝（审计）；聚合 ID 为会话 ID，会话还没建立时为 `provider:account`。 */
  z.object({
    type: z.literal('channel.inbound_rejected'),
    payload: z.object({ provider: ChannelProvider, reason: InboundRejection }),
  }),
  /** 陌生账号发来消息，生成了配对码；聚合 ID 为渠道账号 ID。 */
  z.object({ type: z.literal('channel.pairing_requested'), payload: z.object({ provider: ChannelProvider }) }),
  /** 渠道账号绑定、拒绝或解绑；聚合 ID 为渠道账号 ID。 */
  z.object({
    type: z.literal('channel.account_changed'),
    payload: z.object({ provider: ChannelProvider, from: ChannelAccountStatus, to: ChannelAccountStatus }),
  }),
  /** 渠道启用、停用或凭据变更；聚合 ID 为 provider。 */
  z.object({ type: z.literal('channel.settings_changed'), payload: z.object({ provider: ChannelProvider, enabled: z.boolean() }) }),
  /** 会话设置（群白名单、默认项目）变更；聚合 ID 为会话 ID。 */
  z.object({
    type: z.literal('channel.conversation_changed'),
    payload: z.object({ groupAllowed: z.boolean(), defaultWorkspaceId: Id.nullable() }),
  }),
]);
export type PersistentEventBody = z.infer<typeof PersistentEventBody>;

/** 写入 events 表后的完整形态：`seq` 全局递增，客户端断线后按序号续拉。 */
export const PersistentEvent = z.intersection(
  z.object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    seq: z.number().int().positive(),
    aggregateId: Id,
    occurredAt: z.iso.datetime(),
  }),
  PersistentEventBody,
);
export type PersistentEvent = z.infer<typeof PersistentEvent>;

/** 临时事件：只在内存中广播，不入库、不重放（流式片段、心跳等）。 */
export const EphemeralEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('run.output_delta'), runId: Id, text: z.string() }),
  z.object({ type: z.literal('run.heartbeat'), runId: Id, at: z.iso.datetime() }),
  /** 执行器给模型服务的请求没成、在自己重试（true，每试一次发一次），或又有回应了（false）：开着的对话页、任务页重查（P6-14）。 */
  z.object({ type: z.literal('run.retrying'), runId: Id, retrying: z.boolean() }),
  /** 主动打断你一次（P4-02）：桌面弹系统通知或桌宠气泡；sessionId 用来点开时回到原对话。 */
  z.object({
    type: z.literal('delivery.interrupt'),
    matterKey: Id,
    title: z.string(),
    body: z.string(),
    why: z.string().nullable(),
    sessionId: Id.nullable(),
    taskId: Id.nullable(),
    /** 锁屏时只显示概要。 */
    sensitive: z.boolean(),
    /**
     * 普通消息（P5 第四片：任务完成、巡检「告诉你」、「刚才你在忙」、简报）：桌面真的弹到眼前（没锁屏、窗口不在前台）时
     * 经控制通道回报一声，服务这时才算进每日上限。
     */
    ordinary: z.boolean().optional(),
  }),
  z.object({ type: z.literal('service.health'), status: z.enum(['ok', 'degraded']) }),
  /** 项目管家（P5 第三片）：这个项目的看板、近况、规则或巡检变了，页面重查。只带项目号，不带外面来的字。 */
  z.object({ type: z.literal('steward.changed'), workspaceId: Id }),
  /** 有持久事件过不了契约、没有广播（服务记了日志）：桌面据此重查当前页，免得停在旧状态。 */
  z.object({ type: z.literal('events.skipped'), count: z.number().int().positive() }),
  z.object({
    type: z.literal('channel.status'),
    provider: ChannelProvider,
    state: ChannelState,
    detail: z.string().nullable(),
    since: z.iso.datetime(),
    recoveredAt: z.iso.datetime().nullable(),
  }),
]);
export type EphemeralEvent = z.infer<typeof EphemeralEvent>;
