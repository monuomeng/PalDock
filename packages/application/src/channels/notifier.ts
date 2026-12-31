import { OPEN_TODO_STATUSES } from '@paldock/contracts';
import { actionSubject, planSubject, questionSubject, remindSubject } from '../answer-order.js';
import { executorOfRole } from '../agent-service.js';
import type {
  Card,
  ChannelActionKind,
  PlanPreflightRecord,
  PlanRecord,
  ChannelProvider,
  ConversationRecord,
  EscalationCandidate,
  PersistentEvent,
  RunResultRecord,
  StorePort,
  SubtaskRecord,
  SubtaskStatus,
  TaskRecord,
} from '@paldock/contracts';
import { addsText, runtimeLabel, canApproveRemotely, canConfirmPlanRemotely, COMMAND_CLIPPED_TEXT, commandClippedForRemote, preflightLines, shouldEscalateApproval, subtaskMachine, type DesktopPresence, type P2Limits } from '@paldock/domain';
import { approvalCard, approvalDecidedCard, approvalGroupCard, approvalGroupDecidedCard, coordinatorReplyCard, hostReplyCard, noticeCard, planCard, planDecidedCard, planPreflightCard, HANDOVER_PLAN_NOTE, SHARED_OVERRIDE, taskProgressCard, type PlanCardNode } from './cards.js';
import { P1_DEFAULTS } from '@paldock/domain';
import type { ApprovalConversation } from '../approval-conversation.js';
import { questionCard, questionClosedCard, userActionCard, userActionClosedCard } from './cards.js';
import { HOST_SOURCE } from '../stop-service.js';
import { beforeRestore } from '../restore-cutoff.js';
import { MISMATCH_SOURCE } from '../claim-check.js';
import { PREFLIGHT_CHOICES } from '../plan-service.js';
import { canShareTask, sharedOverride } from '../project-policy.js';
import { QUESTION_REPLY_TTL_MS } from './cards.js';
import { rolesToAdd } from '../role-roster.js';
import { staleUserActions } from '../user-actions.js';
import { decisionChoices, decisionHead, decisionOf, REVIEW_AGAIN_NOTE, reviewedAgain, type NodeDecision } from '../node-decisions.js';
import { nodeTitle } from '../task-graph-scheduler.js';
import { decisionCard, decisionClosedCard } from './cards.js';
import { roleName } from '../task-service.js';

type PlanCandidate = ReturnType<StorePort['channels']['planEscalationCandidates']>[number];
/** 一份计划卡片里每个会话都一样的部分（每个会话只另取自己的一次性按钮）。 */
type PlanCardBase = { c: PlanCandidate; nodes: PlanCardNode[]; remote: boolean; preflight: PlanPreflightRecord | undefined; share: boolean; shared: boolean; adds: string | null; handOver: boolean };

/** 「30 秒后」：自动确认还要多久（按秒取整，最少 1 秒）。 */
const autoConfirmClock = (at: string, nowMs: number) => `${Math.max(1, Math.round((Date.parse(at) - nowMs) / 1000))} 秒后`;

export interface NotifierDeps {
  store: StorePort;
  publish(events: PersistentEvent[]): void;
  /** 写 outbox 并唤醒投递。 */
  send(conversation: ConversationRecord, card: Card, subject?: string): void;
  presence(): DesktopPresence;
  /** 已连接（适配器在运行）的渠道；停用或出错的渠道不作为升级目标。 */
  attached(provider: ChannelProvider): boolean;
  now: () => Date;
  limits: P2Limits;
  /** 同一次 Run 多久之内的审批合并成一条消息（缺省 P1_DEFAULTS.approvalGroupMs）。 */
  approvalGroupMs?: number;
  /** 协调助手在对话里问你的问题（0.3.8）：外部会话里的按钮按远程审批等级。 */
  approvals?: () => ApprovalConversation | undefined;
  /**
   * 免打扰在生效（P4-09）：要你决定的事留在会话，不升级到单聊。按事项所在的项目问（P5-04 K3：项目的通知时段只管那个项目）；
   * null 问的是管所有项目的（手动的、长期的规则）。
   */
  quiet?: (workspaceId: string | null) => boolean;
}

/** 这件事所在的项目此刻在免打扰里（不升级到单聊）。 */
type QuietAt = (workspaceId: string | null | undefined) => boolean;

/** 从外部建的任务在这些节点通知来源会话。 */
const NOTIFY_STATUSES = new Set<SubtaskStatus>(['running', 'review', 'blocked', 'failed', 'succeeded', 'cancelled']);

/** 升级审批卡片的主题：同一审批在同一会话里只有一张卡片，处理后更新它。 */
const approvalSubject = (approvalId: string) => `approval:${approvalId}`;
/** 合并成一组的审批：一条消息，处理完后更新它。 */
const groupSubject = (groupId: string) => `approval-group:${groupId}`;
/** 交给你决定的一步：按交给你的那次交付记（退回重做后又交给你是新的一张）。 */
const decisionSubject = (subtaskId: string, runId: string) => `decide:${subtaskId}@${runId}`;

/** 同一件事可能已经到过一张卡片：先说明白，免得他当成两件。 */
const secondCard = (card: Card, again: boolean): Card => (again ? { ...card, lines: ['上一张可能没送到，这是同一件事。', ...card.lines] } : card);

/** 主题拆成种类和后面的编号。 */
const split = (subject: string): [kind: string, id: string] => {
  const at = subject.indexOf(':');
  return [subject.slice(0, at), subject.slice(at + 1)];
};

/**
 * 业务事件 → 外部渠道：
 * - 任务的关键节点发回来源会话和把它设为当前任务的单聊（其余桌面建的任务不往外推，普通通知桌面优先）；
 * - 审批先在桌面，满足升级条件（3 分钟无人处理、锁屏、空闲）时发到所有已绑定的单聊；
 * - 审批在任何一端处理后，作废外部卡片上的按钮并更新卡片。
 */
export class ChannelNotifier {
  constructor(private readonly deps: NotifierDeps) {}

  private get limits(): P2Limits {
    return this.deps.limits;
  }

  private get channels() {
    return this.deps.store.channels;
  }

  onEvents(events: PersistentEvent[]): void {
    for (const event of events) {
      if (event.type === 'subtask.status_changed') this.onSubtask(event.aggregateId, event.payload.from, event.payload.to);
      // 批准后收到结果（AU-06 两层）也更新那张卡片：「已批准，等待执行」→ 成功 / 失败 / 执行器没有回报
      else if (event.type === 'approval.decided') this.onApprovalDecided(event.aggregateId);
      else if (event.type === 'approval.outcome') this.onApprovalDecided(event.aggregateId, true);
      else if (event.type === 'message.created' && (event.payload.role === 'assistant' || event.payload.role === 'system')) this.onAssistantMessage(event.payload.sessionId, Number(event.aggregateId));
      else if (event.type === 'plan.status_changed') this.onPlanDecided(event.aggregateId);
      else if (event.type === 'plan.edited' || (event.type === 'plan.preflight_changed' && event.payload.status !== 'pending')) this.onPlanChanged(event.aggregateId);
      // 不再自动开始了：卡片回到等你确认的样子（随改计划一起取消的，上面已经换过）
      else if (event.type === 'plan.auto_confirm_changed' && event.payload.at === null && !events.some((e) => e.type === 'plan.edited' && e.aggregateId === event.aggregateId)) this.onPlanChanged(event.aggregateId);
      else if (event.type === 'question.created') this.onQuestionCreated(event.aggregateId);
      else if (event.type === 'question.closed') this.onQuestionClosed(event.aggregateId);
      else if (event.type === 'notice.created') this.onNoticeCreated(Number(event.payload.noticeId));
      else if (event.type === 'user_action.changed') this.onUserAction(event.aggregateId);
      else if (event.type === 'gate.decided' && event.payload.outcome === 'human') this.onDecision(event.aggregateId);
      else if (event.type === 'gate.decided' && event.payload.reason === REVIEW_AGAIN_NOTE) this.onReviewAgain(event.aggregateId);
      // 计划提出后马上看一次（连着外部聊天的会话不等扫描）；放到这次调用之后，等自动确认的时间也定下来
      else if (event.type === 'plan.proposed') queueMicrotask(() => this.escalate());
    }
  }

  private onSubtask(subtaskId: string, from: SubtaskStatus, to: SubtaskStatus): void {
    // 离开待命后，卡片上的「结束任务」按钮作废；交给你决定的那张卡片写上结果
    if (from === 'review') {
      this.channels.voidActions(subtaskId);
      this.decisionClosed(subtaskId, to);
    }
    if (!NOTIFY_STATUSES.has(to)) return;
    const { tasks, runs } = this.deps.store;
    const subtask = tasks.getSubtask(subtaskId);
    const task = subtask && tasks.getTask(subtask.taskId);
    const subscribers = task ? this.subscribers(task) : [];
    // 任务结束（不管在哪一端结束）后不再是任何单聊的当前任务：下一句话是新任务；想接着做要 /continue 选它
    if (task && subtaskMachine.isTerminal(to)) this.channels.clearCurrentTask(task.id);
    if (!subtask || !task || subscribers.length === 0) return;
    // 证据只有待命中卡片要用
    const latest = to === 'review' ? runs.latestRun(subtask.id) : undefined;
    const result = latest && runs.getResult(latest.id);
    for (const conversation of subscribers) this.notifyProgress(conversation, task, subtask, to, result);
  }

  /** 来源会话，加上把它设为当前任务的单聊（桌面建的任务在手机上继续后也能收到进度）。 */
  private subscribers(task: TaskRecord): ConversationRecord[] {
    const origin = task.originConversationId ? this.channels.getConversation(task.originConversationId) : undefined;
    const focused = this.channels.conversationsFocusedOn(task.id).filter((c) => c.id !== origin?.id);
    return [...(origin ? [origin] : []), ...focused].filter((c) => this.reachable(c));
  }

  private notifyProgress(conversation: ConversationRecord, task: TaskRecord, subtask: SubtaskRecord, to: SubtaskStatus, result: RunResultRecord | undefined): void {
    // 继续、结束按钮只发到单聊；群里只通知。「继续」以任务为目标，点了不会作废同一张卡片上的「结束任务」
    const review =
      to === 'review' && conversation.kind === 'dm'
        ? {
            end: this.action(conversation, 'accept_review', subtask.id, subtask.version, this.limits.reviewActionTtlMs),
            next: this.action(conversation, 'continue_task', task.id, null, this.limits.reviewActionTtlMs),
          }
        : undefined;
    this.deps.send(conversation, taskProgressCard(task, to, subtask.statusReason, result, review, conversation.kind === 'dm'));
  }

  /** 会话仍然可以收通知：单聊的账号没被解绑，群仍在白名单里。 */
  private reachable(conversation: ConversationRecord): boolean {
    if (conversation.kind === 'group') return conversation.groupAllowed;
    return conversation.ownerAccountId !== null && this.channels.getAccount(conversation.ownerAccountId)?.status === 'active';
  }

  /** 升级目标：已绑定账号的单聊里，渠道正在运行的那些。 */
  escalationTargets(): ConversationRecord[] {
    return this.channels.activeDirectConversations().filter((c) => this.deps.attached(c.provider));
  }

  private action(
    conversation: ConversationRecord,
    kind: 'accept_review' | 'continue_task' | 'approve' | 'deny' | 'question_accept' | 'question_reject' | 'question_item',
    targetId: string,
    version: number | null,
    ttlMs: number,
  ) {
    return this.channels.createAction({ conversationId: conversation.id, kind, targetId, targetVersion: version, ttlMs }).token;
  }

  /** 外部会话对应的主会话里，协调助手的回复发回那个会话（外部发起的任务做完后的汇总也走这里）。 */
  private onAssistantMessage(sessionId: string, messageId: number): void {
    // 问题那条消息由问题卡片发（带按钮），不再另发一条一样的
    if (this.deps.store.questions.byMessage(messageId)) return;
    const conversation = this.channels.conversationOfMainSession(sessionId);
    const message = conversation && this.deps.store.messages.get(messageId);
    if (!conversation || !message || !this.reachable(conversation)) return;
    // 宿主的消息只转发写给你的那些（停止任务的说明等，source 为 paldock）；协调助手和记录不符的原话不转发（宿主那句已经发了）
    if ((message.role === 'system' && message.source !== HOST_SOURCE) || message.source === MISMATCH_SOURCE) return;
    // 成员在任务群里的答复（AU-09 3b）这一批不往外部渠道推（监督线程 10:27Z 第 3 条）
    if (message.speaker?.startsWith('member:')) return;
    // 「Qn 测试助手请示…」这类问题消息：问题卡片已经发过去了（onNoticeCreated），不再发一条一样的
    const asked = message.role === 'system' ? /^Q(\d+) /.exec(message.body) : null;
    if (asked && this.deps.store.coordinator.getNotice(Number(asked[1]))?.sessionId === sessionId) return;
    // 宿主自己发的（停止回执等）署名 PalDock，和桌面一致（2026-11-27 实测：飞书上写成了「协调助手」）
    this.deps.send(conversation, message.role === 'system' ? hostReplyCard(message.body) : coordinatorReplyCard(message.body));
  }

  /**
   * 连着飞书 / Telegram 的会话（2026-12-02 第 2 组实测）：协调助手的通知和问题像它的回复一样当场转过去，
   * 不看桌面有没有人、看没看过——你在那个聊天里说话，进展就该回到那里。问题卡片带「回复这个问题」。
   */
  private onNoticeCreated(noticeId: number): void {
    const { store } = this.deps;
    const notice = store.coordinator.getNotice(noticeId);
    const conversation = notice && this.channels.conversationOfMainSession(notice.sessionId);
    if (!notice || !conversation || !this.reachable(conversation) || !this.deps.attached(conversation.provider)) return;
    store.transaction(() => {
      const event = store.coordinator.markNoticeEscalated(notice.id, [conversation.provider]);
      const reply =
        notice.kind === 'question'
          ? this.channels.createAction({ conversationId: conversation.id, kind: 'reply_question', targetId: `notice:${notice.id}@${conversation.id}`, ttlMs: QUESTION_REPLY_TTL_MS }).token
          : undefined;
      this.deps.send(conversation, noticeCard(notice, reply), `notice:${notice.id}`);
      if (event) this.deps.publish([event]);
    });
  }

  /** 提出这个计划的主会话连着的外部聊天（可以发的）；桌面会话没连时 undefined。 */
  private linkedConversation(plan: { proposedByRunId: string | null }): ConversationRecord | undefined {
    const run = plan.proposedByRunId ? this.deps.store.runs.getRun(plan.proposedByRunId) : undefined;
    return run?.sessionId ? this.linkedOf(run.sessionId) : undefined;
  }

  /** 这个主会话连着的外部聊天（可以发的）；桌面会话没连时 undefined。 */
  private linkedOf(sessionId: string): ConversationRecord | undefined {
    const conversation = this.channels.conversationOfMainSession(sessionId);
    return conversation && this.reachable(conversation) && this.deps.attached(conversation.provider) ? conversation : undefined;
  }

  /** 计划在任何一端确认或退回后：作废卡片上的按钮，更新收到过卡片的会话。 */
  private onPlanDecided(planId: string): void {
    this.channels.voidActions(planId);
    const plan = this.deps.store.plans.getPlan(planId);
    if (!plan?.escalatedAt || plan.status === 'proposed') return;
    const task = this.deps.store.tasks.getTask(plan.taskId);
    const subject = planSubject(planId);
    for (const conversation of this.channels.activeDirectConversations()) {
      if (this.deps.store.outbox.hasSubject(conversation.id, subject)) this.deps.send(conversation, planDecidedCard(task?.title ?? '', plan.status, plan.decidedVia), subject);
    }
  }

  /** 计划确认卡片：和审批同一套升级规则；L0 不发，L1 遇到带检查命令的计划只提醒、不放确认按钮。 */
  private escalatePlans(quietAt: QuietAt, targets: ConversationRecord[], providers: ChannelProvider[], presence: DesktopPresence, nowMs: number): void {
    const { store } = this.deps;
    for (const c of this.channels.planEscalationCandidates()) {
      if (c.remoteApprovalLevel === 'L0' || this.old(c.plan.createdAt) || quietAt(store.tasks.getTask(c.plan.taskId)?.workspaceId)) continue;
      const preflight = store.plans.preflight(c.plan.id);
      // 开工预检还没查完：等结果出来再发（问题和选项要在同一张卡片上）
      if (preflight?.status === 'pending') continue;
      const linked = this.linkedConversation(c.plan);
      if (!linked && !shouldEscalateApproval(Date.parse(c.plan.createdAt), nowMs, presence, this.limits.escalationWaitMs)) continue;
      const base = this.planCardBase(c, preflight);
      store.transaction(() => {
        const event = this.channels.markPlanEscalated(c.plan.id, linked ? [linked.provider] : providers);
        if (!event) return;
        for (const conversation of linked ? [linked] : targets) this.deps.send(conversation, this.planCardFor(base, conversation, nowMs), planSubject(c.plan.id));
        this.deps.publish([event]);
      });
    }
  }

  private planCardBase(c: PlanCandidate, preflight: PlanPreflightRecord | undefined): PlanCardBase {
    const { store } = this.deps;
    const task = store.tasks.getTask(c.plan.taskId)!;
    const nodes = store.plans.nodes(c.plan.id);
    const lines = nodes.map((n) => ({
      title: n.title,
      // 卡片上写给人看的名字（开发助手 · Claude Code），不写角色和执行器的代码
      role: roleName(store, n.role),
      executor: runtimeLabel(n.executor ?? executorOfRole(store, task.workspaceId, n.role)),
      dependsOn: n.dependsOn.map((k) => nodes.find((x) => x.key === k)?.title ?? k),
      check: n.checkCommand ? [n.checkCommand.executable, ...n.checkCommand.args].join(' ') : null,
    }));
    const remote = canConfirmPlanRemotely(c.remoteApprovalLevel, nodes.some((n) => n.checkCommand !== null));
    const adds = addsText(rolesToAdd(store, task.workspaceId, nodes.map((n) => n.role)));
    const handOver = c.plan.proposedByRunId !== null && store.inspection.isHandOverRun(c.plan.proposedByRunId);
    return { c, nodes: lines, remote, preflight, share: canShareTask(store, task), shared: sharedOverride(store, task), adds, handOver };
  }

  /**
   * 一张计划卡片（每个会话各自的一次性按钮）。开工预检有问题、你还没选（AU-00）：问题和选项都在这张卡片上，
   * 按钮换成「重新检查 / 照常开工 / 改用共享当前分支 / 放弃」；确认类的按钮同样受远程审批等级约束。
   */
  private planCardFor({ c, nodes, remote, preflight, share, shared, adds, handOver }: PlanCardBase, conversation: ConversationRecord, nowMs: number): Card {
    const action = (kind: ChannelActionKind) =>
      this.channels.createAction({ conversationId: conversation.id, kind, targetId: c.plan.id, targetVersion: c.plan.version, ttlMs: this.limits.reviewActionTtlMs }).token;
    const notRemote = remote ? null : `这个计划带检查命令，项目「${c.workspaceName}」的远程审批等级是 ${c.remoteApprovalLevel}，请到电脑上确认。`;
    if (preflight?.status === 'issues' && !preflight.choice) {
      const buttons = [
        { label: '重新检查', token: action('preflight_recheck') },
        ...(remote ? [{ label: '照常开工', token: action('preflight_ignore') }] : []),
        ...(remote && share ? [{ label: '改用共享当前分支', token: action('preflight_shared') }] : []),
        { label: '放弃', token: action('reject_plan') },
      ];
      return planPreflightCard(c.taskTitle, c.plan.revision, nodes, [...preflightLines(preflight.issues), PREFLIGHT_CHOICES, ...(adds ? [adds] : []), ...(handOver ? [HANDOVER_PLAN_NOTE] : [])], buttons, notRemote);
    }
    const buttons = remote ? { confirm: action('confirm_plan'), reject: action('reject_plan') } : undefined;
    const auto = c.plan.autoConfirmAt ? `简单计划，不用确认：${autoConfirmClock(c.plan.autoConfirmAt, nowMs)}自动开始；想马上开始点「现在开始」，不想做点「退回」。` : null;
    const why = [handOver ? HANDOVER_PLAN_NOTE : null, adds, notRemote, auto, shared ? SHARED_OVERRIDE : null].filter(Boolean).join('\n') || null;
    return planCard(c.taskTitle, c.plan.revision, nodes, buttons, why, !!c.plan.autoConfirmAt);
  }

  /**
   * 开工预检有了结果（AU-00），或者在电脑上改了计划：还没发过卡片的照常按升级规则发；已经发过、计划还在等的，
   * 作废旧按钮，在原来那张卡片上换成现在这一版。
   */
  private onPlanChanged(planId: string): void {
    const { store } = this.deps;
    const plan = store.plans.getPlan(planId);
    if (!plan || plan.status !== 'proposed' || this.old(plan.createdAt)) return;
    if (!plan.escalatedAt) return queueMicrotask(() => this.escalate());
    this.refreshPlan(plan);
  }

  /**
   * 他回的是改之前的计划（plan-confirm-intent.ts）：发过的卡片换成现在这一版，他说话的那个聊天里没有的补一张。
   * 返回那个聊天里有没有卡片可看；不往手机发计划的项目（L0）没有。
   */
  showPlan(planId: string, sessionId: string): boolean {
    const { store } = this.deps;
    const plan = store.plans.getPlan(planId);
    const linked = this.linkedOf(sessionId);
    const task = plan && store.tasks.getTask(plan.taskId);
    if (!task || plan.status !== 'proposed' || !linked || store.tasks.getWorkspace(task.workspaceId)?.remoteApprovalLevel === 'L0') return false;
    return store.transaction(() => {
      const shown = this.refreshPlan(plan, linked);
      const event = shown && this.channels.markPlanEscalated(planId, [linked.provider]);
      if (event) this.deps.publish([event]);
      return shown;
    });
  }

  /** 作废旧按钮，每个收到过这张卡片的单聊换成现在这一版；also 是没收到过也要发的。 */
  private refreshPlan(plan: PlanRecord, also?: ConversationRecord): boolean {
    const { store } = this.deps;
    const planId = plan.id;
    const task = store.tasks.getTask(plan.taskId);
    const workspace = task && store.tasks.getWorkspace(task.workspaceId);
    if (!task || !workspace) return false;
    const base = this.planCardBase({ plan, remoteApprovalLevel: workspace.remoteApprovalLevel, workspaceName: workspace.name, taskTitle: task.title }, store.plans.preflight(planId));
    const subject = planSubject(planId);
    this.channels.voidActions(planId);
    const nowMs = this.deps.now().getTime();
    const seen = this.channels.activeDirectConversations().filter((c) => c.id !== also?.id && store.outbox.hasSubject(c.id, subject));
    for (const conversation of [...(also ? [also] : []), ...seen]) this.deps.send(conversation, this.planCardFor(base, conversation, nowMs), subject);
    return true;
  }

  /** 已升级的审批被处理（桌面、外部或过期）：作废按钮，并更新每个单聊里的那张卡片。 */
  private onApprovalDecided(approvalId: string, outcome = false): void {
    if (!outcome) this.channels.voidActions(approvalId);
    const context = this.channels.approvalContext(approvalId);
    if (!context?.approval.escalatedAt || context.approval.status === 'pending') return;
    // 合并外发的一组：全部处理完才更新那一条消息（组卡片不写结果，收到结果不用再发）
    const group = context.approval.groupId ? this.deps.store.runs.approvalsOfGroup(context.approval.groupId).filter((a) => a.escalatedAt) : [];
    if (group.length > 1) {
      if (outcome) return;
      if (group.some((a) => a.status === 'pending')) return;
      const subject = groupSubject(context.approval.groupId!);
      const card = approvalGroupDecidedCard(context, group);
      for (const conversation of this.channels.activeDirectConversations()) {
        if (this.deps.store.outbox.hasSubject(conversation.id, subject)) this.deps.send(conversation, card, subject);
      }
      return;
    }
    const card = approvalDecidedCard(context, context.approval.status, context.approval.decidedVia);
    const subject = approvalSubject(approvalId);
    // 只更新收到过（或正排队要收）审批卡片的会话
    for (const conversation of this.channels.activeDirectConversations()) {
      if (this.deps.store.outbox.hasSubject(conversation.id, subject)) this.deps.send(conversation, card, subject);
    }
  }

  /**
   * 排着、还没到过那个聊天的卡片还要不要发（断网时可能排上几个小时，P6-05）：期间在电脑上处理掉的不发了。
   * 认不出主题的照发；已经到过的不问这个，由各自的「更新那张卡片」处理。
   */
  wanted(subject: string): boolean {
    const { store } = this.deps;
    const [kind, id] = split(subject);
    switch (kind) {
      case 'approval':
        return store.runs.getApproval(id)?.status === 'pending';
      case 'approval-group':
        return store.runs.approvalsOfGroup(id).some((a) => a.status === 'pending');
      case 'question':
        return store.questions.get(id)?.status === 'open';
      case 'plan':
        return store.plans.getPlan(id)?.status === 'proposed';
      case 'action':
      case 'action-24h':
        return store.userActions.get(id)?.status === 'open';
      case 'decide': {
        const subtaskId = id.slice(0, id.lastIndexOf('@'));
        return this.decisionKey(subtaskId) === subject && decisionOf(store, store.tasks.getSubtask(subtaskId)) !== undefined;
      }
      case 'notice': {
        // 连着这个聊天的对话像它的回复一样照转；别的在电脑上看过就不用再说
        const notice = store.coordinator.getNotice(Number(id));
        return !!notice && !notice.answeredAt && (notice.kind === 'question' || notice.status !== 'read' || this.channels.conversationOfMainSession(notice.sessionId) !== undefined);
      }
      case 'delivery':
        return !store.focus.delivery(id)?.resolvedAt && this.wanted(id);
      case 'todo': {
        const at = id.indexOf(':');
        const fire = store.todos.fire(id.slice(0, at), id.slice(at + 1));
        const todo = fire && store.todos.get(fire.todoId);
        return !!todo && OPEN_TODO_STATUSES.includes(todo.status);
      }
      default:
        return true;
    }
  }

  /** 从备份恢复之前就有的事（P6-02）：他可能早就处理过了，不外发；电脑上的「待我处理」里都还在。 */
  private old(at: string): boolean {
    return beforeRestore(this.deps.store, at);
  }

  /** 定时调用：把满足升级条件的待审批发到所有已绑定的单聊；没有可发的单聊时不标记，绑定后再升级。 */
  escalate(): void {
    // 连着外部聊天的卡片不看单聊有没有、免打扰（和协调助手的回复一样当场转过去）
    this.remindLinkedActions(this.deps.now().getTime());
    // 先看有没有可发的单聊（便宜的查询），没有时不做联表扫描
    const targets = this.escalationTargets();
    if (targets.length === 0) return;
    // 免打扰期间不升级；结束后按等待时间照常升级（例外里的阻塞由 DeliveryService 发）。项目的时段只压那个项目的事（K3）
    if (this.deps.quiet?.(null)) return;
    const quietAt = this.quietCheck();
    const presence = this.deps.presence();
    const nowMs = this.deps.now().getTime();
    this.trackQuestionDelivery();
    // 已经在对话里问过（问题还开着、没有投递失败）的审批只通知那一次，不再另外外发
    const candidates = this.channels
      .escalationCandidates()
      .filter((c) => !this.old(c.approval.requestedAt))
      .filter((c) => !this.askedInConversation(c.approval.questionId) && !quietAt(this.deps.store.tasks.getTask(c.taskId)?.workspaceId))
      .filter((c) => shouldEscalateApproval(Date.parse(c.approval.requestedAt), nowMs, presence, this.limits.escalationWaitMs));
    const providers = [...new Set(targets.map((t) => t.provider))] as ChannelProvider[];
    this.escalateNotices(quietAt, targets, providers, presence, nowMs);
    this.escalatePlans(quietAt, targets, providers, presence, nowMs);
    this.escalateQuestions(quietAt, targets, presence, nowMs);
    this.escalateActions(quietAt, targets, presence, nowMs);
    this.escalateDecisions(quietAt, targets, presence, nowMs);
    // 同一组的审批合在一起发一条；组还在收（第一条到达后不到 approvalGroupMs）时先不发，免得拆成几条
    const groupMs = this.deps.approvalGroupMs ?? P1_DEFAULTS.approvalGroupMs;
    const groups = new Map<string, EscalationCandidate[]>();
    for (const c of candidates) {
      const key = c.approval.groupId ?? c.approval.id;
      const list = groups.get(key);
      if (list) list.push(c);
      else groups.set(key, [c]);
    }
    for (const group of groups.values()) {
      if (group[0]!.approval.groupId && nowMs - Date.parse(group[0]!.approval.requestedAt) < groupMs) continue;
      this.deps.store.transaction(() => {
        const marked = group.map((c) => ({ c, event: this.channels.markEscalated(c.approval.id, providers) })).filter((m) => m.event);
        if (marked.length === 0) return; // 期间已被处理或已升级
        for (const conversation of targets) {
          const again = marked.some((m) => this.maybeAsked(conversation, m.c.approval.questionId));
          if (marked.length === 1) this.sendApproval(conversation, marked[0]!.c, nowMs, again);
          else this.deps.send(conversation, secondCard(approvalGroupCard(marked.map((m) => m.c)), again), groupSubject(marked[0]!.c.approval.groupId!));
        }
        this.deps.publish(marked.map((m) => m.event!));
      });
    }
  }

  /** 这一趟升级里按项目问免打扰（同一个项目只问一次）。 */
  private quietCheck(): QuietAt {
    const known = new Map<string, boolean>();
    return (workspaceId) => {
      if (!workspaceId || !this.deps.quiet) return false;
      if (!known.has(workspaceId)) known.set(workspaceId, this.deps.quiet(workspaceId));
      return known.get(workspaceId)!;
    };
  }

  /** 协调助手的通知：和审批同一套升级规则（桌面没人看、锁屏、空闲）；在桌面看过的不再外发。每条只外发一次。 */
  private escalateNotices(quietAt: QuietAt, targets: ConversationRecord[], providers: ChannelProvider[], presence: DesktopPresence, nowMs: number): void {
    const { coordinator } = this.deps.store;
    for (const notice of coordinator.unescalatedNotices()) {
      if (this.old(notice.createdAt) || quietAt(coordinator.getMainSession(notice.sessionId)?.workspaceId)) continue;
      if (!shouldEscalateApproval(Date.parse(notice.createdAt), nowMs, presence, this.limits.escalationWaitMs)) continue;
      this.deps.store.transaction(() => {
        const event = coordinator.markNoticeEscalated(notice.id, providers);
        if (!event) return;
        for (const conversation of targets) {
          // 问题卡片的「回复这个问题」：每个会话各一个令牌（目标带会话，点了不作废别的渠道上的按钮）
          const reply = notice.kind === 'question' ? this.channels.createAction({ conversationId: conversation.id, kind: 'reply_question', targetId: `notice:${notice.id}@${conversation.id}`, ttlMs: QUESTION_REPLY_TTL_MS }).token : undefined;
          this.deps.send(conversation, noticeCard(notice, reply), `notice:${notice.id}`);
        }
        this.deps.publish([event]);
      });
    }
  }

  /** 问他的那张卡片在这个聊天里结果不明：他可能已经看到过一张了。 */
  private maybeAsked(conversation: ConversationRecord, questionId: string | null): boolean {
    return questionId !== null && this.deps.store.outbox.subjectStatus(conversation.id, questionSubject(questionId)) === 'unknown';
  }

  private sendApproval(conversation: ConversationRecord, c: EscalationCandidate, nowMs: number, again: boolean): void {
    const { approval } = c;
    const remote = canApproveRemotely(c.remoteApprovalLevel, approval);
    const ttlMs = Math.max(0, Date.parse(approval.expiresAt) - nowMs);
    // 命令被截短（看不到完整命令）：只给「拒绝」，写明完整内容在电脑上（AU-14 审）
    const clipped = remote && commandClippedForRemote(approval);
    // 拒绝总是允许；不能远程批准时只发提醒，不放按钮（避免只有「拒绝」一个按钮引起误会）
    const buttons = remote
      ? {
          ...(clipped ? {} : { approve: this.action(conversation, 'approve', approval.id, approval.version, ttlMs) }),
          deny: this.action(conversation, 'deny', approval.id, approval.version, ttlMs),
        }
      : undefined;
    const why = clipped
      ? COMMAND_CLIPPED_TEXT
      : remote
        ? null
        : approval.sensitive || approval.grantOp === 'read_sensitive'
          ? '涉及敏感路径（凭据、密钥之类），这里看不到对象，只能拒绝；请到电脑上看清楚再批。'
          : `这个项目的远程审批等级是 ${c.remoteApprovalLevel}，${approval.riskLevel === 'high' ? '高风险（含权限扩展、敏感路径的读取）' : '这类'}审批在这里只能拒绝；请到电脑上批，或把项目的远程审批等级调到 ${approval.riskLevel === 'high' ? 'L2' : 'L1 或 L2'}。`;
    this.deps.send(conversation, secondCard(approvalCard(c, buttons, why), again), approvalSubject(approval.id));
  }

  // ---- 协调助手在对话里问你的问题（0.3.8） ----

  private askedInConversation(questionId: string | null): boolean {
    if (!questionId) return false;
    const q = this.deps.store.questions.get(questionId);
    return !!q && q.status === 'open' && q.delivery !== 'failed';
  }

  /** 外部会话里的问题：发一张问题卡片（敏感路径只说要到电脑上确认）；按钮按远程审批等级。 */
  private onQuestionCreated(questionId: string): void {
    const q = this.deps.store.questions.get(questionId);
    if (!q) return;
    const conversation = this.channels.conversationOfMainSession(q.sessionId);
    if (!conversation || !this.reachable(conversation)) {
      if (q.delivery === 'pending') this.deps.store.questions.setDelivery(q.id, 'failed');
      return;
    }
    this.sendQuestion(conversation, q.id);
  }

  private sendQuestion(conversation: ConversationRecord, questionId: string): void {
    const q = this.deps.store.questions.get(questionId)!;
    const approvals = this.deps.approvals?.();
    const session = this.deps.store.coordinator.getMainSession(q.sessionId);
    const refusal = (item: (typeof q.items)[number]) => (approvals && session ? approvals.remoteRefusal(item, conversation.provider, session.workspaceId) : '请到电脑上处理');
    const ttlMs = 30 * 60 * 1000;
    const allowed = q.items.filter((i) => !refusal(i));
    const buttons = {
      accept: allowed.length === q.items.length ? this.action(conversation, 'question_accept', q.id, q.version, ttlMs) : null,
      reject: this.action(conversation, 'question_reject', q.id, q.version, ttlMs),
      items: q.items.length > 1 ? allowed.filter((i) => i.highImpact).map((i) => ({ label: i.target ?? i.label, token: this.action(conversation, 'question_item', `${q.id}|${i.ref}`, q.version, ttlMs) })) : [],
    };
    const blocked = q.items.filter((i) => refusal(i)).map((i) => (i.sensitive ? '有一项需要到电脑上确认' : `${i.label}：${refusal(i)}`));
    this.deps.send(conversation, questionCard(q, buttons, blocked), questionSubject(q.id));
  }

  /** 问题结束（文字回复、按钮、别处处理、被改写）：作废按钮，更新那张卡片。 */
  private onQuestionClosed(questionId: string): void {
    const q = this.deps.store.questions.get(questionId);
    if (!q) return;
    this.channels.voidActions(q.id);
    for (const item of q.items) this.channels.voidActions(`${q.id}|${item.ref}`);
    const subject = questionSubject(q.id);
    for (const conversation of this.channels.activeDirectConversations()) {
      if (this.deps.store.outbox.hasSubject(conversation.id, subject)) this.deps.send(conversation, questionClosedCard(q), subject);
    }
    const bound = this.channels.conversationOfMainSession(q.sessionId);
    if (bound && bound.kind !== 'dm' && this.deps.store.outbox.hasSubject(bound.id, subject)) this.deps.send(bound, questionClosedCard(q), subject);
  }

  // ---- 「需要你做」卡片（E1 3.3.1） ----

  /** 这个聊天里这张卡片发过（或正排队要发、发了没成功）：同一张卡片只提醒一次，发送失败也不再重发。 */
  private actionTried(conversation: ConversationRecord, subject: string): boolean {
    return this.deps.store.outbox.subjectStatus(conversation.id, subject) !== undefined || this.deps.store.outbox.hasSubject(conversation.id, subject);
  }

  /**
   * 卡片出在连着飞书 / Telegram 的对话里：当场发到那个聊天，做完在那里回（和协调助手的回复一样，不看桌面有没有人）。
   * 卡片关了（发回来了、不做了、作废）：更新收到过的那条。桌面对话的卡片按升级规则发到单聊（escalateActions）。
   */
  private onUserAction(actionId: string): void {
    const action = this.deps.store.userActions.get(actionId);
    if (!action) return;
    const subject = actionSubject(action.id);
    if (action.status !== 'open') {
      const bound = this.channels.conversationOfMainSession(action.sessionId);
      const received = [...this.channels.activeDirectConversations(), ...(bound && bound.kind !== 'dm' ? [bound] : [])];
      const closed = userActionClosedCard(action);
      for (const conversation of received) {
        for (const s of [subject, remindSubject(action.id)]) if (this.deps.store.outbox.hasSubject(conversation.id, s)) this.deps.send(conversation, closed, s);
      }
      return;
    }
    const linked = this.linkedOf(action.sessionId);
    if (linked && !this.actionTried(linked, subject)) this.deps.send(linked, userActionCard(action, true), subject);
  }

  /**
   * 桌面对话里的卡片：你不在电脑前（锁屏、空闲、或几分钟没处理）时发一条到已绑定的单聊；同一张卡片只发一次。
   * 发过之后等了 24 小时还没回：再发一条提醒，也只一次（还没发过第一条的先发第一条，不一次连发两条）。
   */
  private escalateActions(quietAt: QuietAt, targets: ConversationRecord[], presence: DesktopPresence, nowMs: number): void {
    const stale = new Set(staleUserActions(this.deps.store, nowMs).map((a) => a.id));
    for (const action of this.deps.store.userActions.allOpen()) {
      // 连着外部聊天的对话：卡片已经当场发到那个聊天（24 小时的提醒见 remindLinkedActions）
      if (this.channels.conversationOfMainSession(action.sessionId) || this.old(action.createdAt) || quietAt(action.workspaceId)) continue;
      if (!shouldEscalateApproval(Date.parse(action.createdAt), nowMs, presence, this.limits.escalationWaitMs)) continue;
      const first = actionSubject(action.id);
      const tried = (subject: string) => targets.some((c) => this.actionTried(c, subject));
      const [subject, reminder] = !tried(first) ? [first, false] : stale.has(action.id) && !tried(remindSubject(action.id)) ? [remindSubject(action.id), true] : [];
      if (subject) for (const conversation of targets) this.deps.send(conversation, userActionCard(action, false, reminder), subject);
    }
  }

  /** 连着外部聊天的对话里，卡片等了 24 小时还没回：在那个聊天里再提醒一次（和当场发卡片一样，不看桌面有没有人）。 */
  private remindLinkedActions(nowMs: number): void {
    for (const action of staleUserActions(this.deps.store, nowMs)) {
      const linked = this.linkedOf(action.sessionId);
      const subject = remindSubject(action.id);
      if (linked && !this.actionTried(linked, subject)) this.deps.send(linked, userActionCard(action, true, true), subject);
    }
  }

  // ---- 交给你决定的一步（AU-00 未达成、卡住，3.7） ----

  /**
   * 这一步的卡片按哪次交付记：交给你的那次（之后退回重做又交给你，是新的一张）；你点了「再审一次」、又没审成的也是新的一张。
   * back：1 取再审之前的那一张。
   */
  private decisionKey(subtaskId: string, back = 0): string | undefined {
    const run = this.deps.store.runs.latestRun(subtaskId);
    if (!run) return undefined;
    const again = reviewedAgain(this.deps.store, subtaskId, run.id) - back;
    return decisionSubject(subtaskId, again > 0 ? `${run.id}#${again}` : run.id);
  }

  /** 你在任何一端点了「再审一次」：这一步没离开待验收，原来那张卡片照样收掉。 */
  private onReviewAgain(subtaskId: string): void {
    this.channels.voidActions(subtaskId);
    this.closeDecision(subtaskId, this.decisionKey(subtaskId, 1), '你选了再审一次，审阅助手在重新看');
  }

  /** 提出这个任务的对话连着飞书 / Telegram：当场发到那个聊天（和「需要你做」一样，不看桌面有没有人）；桌面对话的按升级规则发（escalateDecisions）。 */
  private onDecision(subtaskId: string): void {
    const decision = decisionOf(this.deps.store, this.deps.store.tasks.getSubtask(subtaskId));
    const subject = this.decisionKey(subtaskId);
    const origin = decision && this.deps.store.coordinator.originSession(decision.subtask.taskId);
    const linked = origin && this.linkedOf(origin.sessionId);
    if (decision && subject && linked && !this.actionTried(linked, subject)) this.sendDecision(linked, decision, subject);
  }

  /** 桌面对话里交给你的一步：你不在电脑前（锁屏、空闲、或几分钟没处理）时发一条到已绑定的单聊，只发一次。 */
  private escalateDecisions(quietAt: QuietAt, targets: ConversationRecord[], presence: DesktopPresence, nowMs: number): void {
    const { store } = this.deps;
    for (const item of store.attention.list()) {
      if (item.kind !== 'review' || !item.stuck || !item.subtaskId || this.old(item.since) || quietAt(item.workspaceId)) continue;
      const origin = store.coordinator.originSession(item.taskId);
      if (origin && this.channels.conversationOfMainSession(origin.sessionId)) continue;
      if (!shouldEscalateApproval(Date.parse(item.since), nowMs, presence, this.limits.escalationWaitMs)) continue;
      const decision = decisionOf(store, store.tasks.getSubtask(item.subtaskId));
      const subject = this.decisionKey(item.subtaskId);
      if (!decision || !subject || targets.some((c) => this.actionTried(c, subject))) continue;
      for (const conversation of targets) this.sendDecision(conversation, decision, subject);
    }
  }

  /** 按钮只发到单聊（群里只通知）；合并没成的要在电脑上处理。按现在能做的出：没达成的「接受、换个做法、放弃」，卡住的「换个做法、放弃」。 */
  private sendDecision(conversation: ConversationRecord, d: NodeDecision, subject: string): void {
    const { subtask } = d;
    const remote = conversation.kind === 'dm' && !d.mergeFailed;
    const token = (kind: 'accept_review' | 'node_review' | 'node_rework' | 'node_abandon') => this.channels.createAction({ conversationId: conversation.id, kind, targetId: subtask.id, targetVersion: subtask.version, ttlMs: QUESTION_REPLY_TTL_MS }).token;
    const buttons = remote
      ? [...(d.unmet ? [{ label: '接受', token: token('accept_review'), style: 'primary' as const }] : []), ...(d.reviewAgain ? [{ label: '再审一次', token: token('node_review'), style: 'primary' as const }] : []), { label: '换个做法', token: token('node_rework'), style: d.unmet || d.reviewAgain ? ('default' as const) : ('primary' as const) }, { label: '放弃', token: token('node_abandon'), style: 'danger' as const }]
      : [];
    const where = remote ? null : d.mergeFailed ? '要在电脑上处理（任务群里这一步的卡片）。' : '请到单聊或电脑上处理。';
    const task = this.deps.store.tasks.getTask(subtask.taskId)?.title ?? null;
    this.deps.send(conversation, decisionCard(decisionHead(d), task, d.why, decisionChoices(d), buttons, where), subject);
  }

  /** 这一步离开「等你决定」（在任何一端选了）：收到过卡片的聊天更新成结果。 */
  private decisionClosed(subtaskId: string, to: SubtaskStatus): void {
    const unmet = this.deps.store.tasks.getSubtask(subtaskId)?.outcome === 'unmet';
    const result = to === 'succeeded' ? (unmet ? '你接受了，记为没达成' : '已通过') : to === 'failed' ? '你放弃了这一步' : to === 'cancelled' ? '任务已停止' : '你选了换个做法，接着做';
    this.closeDecision(subtaskId, this.decisionKey(subtaskId), result);
  }

  private closeDecision(subtaskId: string, subject: string | undefined, result: string): void {
    const { store } = this.deps;
    const subtask = store.tasks.getSubtask(subtaskId);
    if (!subject || !subtask?.planId) return;
    const received = this.channels.activeDirectConversations().filter((c) => store.outbox.hasSubject(c.id, subject));
    const origin = store.coordinator.originSession(subtask.taskId);
    const bound = origin && this.channels.conversationOfMainSession(origin.sessionId);
    if (bound && bound.kind !== 'dm' && store.outbox.hasSubject(bound.id, subject)) received.push(bound);
    if (received.length === 0) return;
    const head = decisionHead({ unmet: subtask.outcome === 'unmet', title: nodeTitle(store, subtask) });
    for (const conversation of received) this.deps.send(conversation, decisionClosedCard(head, result), subject);
  }

  /** 外部会话里问题的投递结果：送达记 sent；失败记 failed（之后这些审批照常按规则提醒，桌面一直可以处理）。 */
  private trackQuestionDelivery(): void {
    for (const q of this.deps.store.questions.allOpen()) {
      if (q.delivery !== 'pending') continue;
      const conversation = this.channels.conversationOfMainSession(q.sessionId);
      const status = conversation ? this.deps.store.outbox.subjectStatus(conversation.id, questionSubject(q.id)) : 'failed';
      if (status === 'sent') this.deps.store.questions.setDelivery(q.id, 'sent');
      else if (status === 'failed' || status === 'unknown') this.deps.store.questions.setDelivery(q.id, 'failed');
    }
  }

  /** 桌面对话里的问题：你不在电脑前（锁屏、空闲、或几分钟没处理）时，发一条问题卡片到已绑定的单聊，只发一次。 */
  private escalateQuestions(quietAt: QuietAt, targets: ConversationRecord[], presence: DesktopPresence, nowMs: number): void {
    for (const q of this.deps.store.questions.allOpen()) {
      if (q.delivery !== 'desktop' || q.escalatedAt || this.old(q.createdAt) || quietAt(this.deps.store.coordinator.getMainSession(q.sessionId)?.workspaceId)) continue;
      if (!shouldEscalateApproval(Date.parse(q.createdAt), nowMs, presence, this.limits.escalationWaitMs)) continue;
      if (!this.deps.store.questions.markEscalated(q.id)) continue;
      for (const conversation of targets) this.sendQuestion(conversation, q.id);
    }
  }
}
