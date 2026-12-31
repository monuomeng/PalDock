import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  type DecidedBy,
  type AttentionItem,
  type ProjectSetupView,
  AgentRole,
  CodedError,
  type ApprovalRecord,
  type TaskRequirementRecord,
  type AutoPolicy,
  type ApprovalChannel,
  type ApprovalDecision,
  type CheckCommand,
  type PersistentEvent,
  type PlanDetail,
  type PlanNodeView,
  type PlanRecord,
  type RemoteApprovalLevel,
  type ReviewDecision,
  type RunBinding,
  type RunDetail,
  type RunRecord,
  type StorePort,
  type SubtaskRecord,
  type TaskActions,
  type TaskDetail,
  type MemberProfile,
  type KeyNode,
  type KickoffView,
  type HostedProcessView,
  type TaskMemberView,
  type TaskRecord,
  type TaskSummary,
  type WorkspaceRecord,
  type UsageQuery,
  type ReworkReport,
  type UsageReport,
  type GraphNode,
  type MentionRecord,
} from '@paldock/contracts';
import { deriveScope, enforcementGaps, reviewUnfinished, subtaskMachine, taskMachine, waitingForText, workState } from '@paldock/domain';
import { isInside } from '@paldock/platform';
import { readCheckOutput } from './check-output.js';
import { commitStaged } from './git.js';
import * as setup from './project-setup.js';
import { planFromOutside } from './handover.js';
import { continuationPrompt, firstRunPrompt, nextStepPrompt, resumePrompt, titleOf } from './prompts.js';
import type { KickoffService } from './kickoff.js';
import type { ReviewGate } from './review-gate.js';
import type { RunSupervisor } from './run-supervisor.js';
import { agentOfRole, executorOfRole } from './agent-service.js';
import type { IntegrationService } from './integration.js';
import type { TaskGraphScheduler } from './task-graph-scheduler.js';
import { oldRunText, type OldRuns } from './old-runs.js';
import { requireSubtask, settleTask } from './transitions.js';
import { allowForTask } from './grant-exceptions.js';
import { keyNodes } from './key-nodes.js';
import { hostedView } from './hosted-processes.js';
import { teamTimeline, type DeliveryState, type TimelineSources, type TimelineUnit } from './team-timeline.js';
import type { LiveStatus } from './members.js';
import { memberProfile } from './member-profile.js';
import { reworkReport, usageReport } from './usage-report.js';
import { membersOf, memberViews, withMembers } from './members.js';
import { originSession, recentSessions } from './landing-session.js';
import { recordFormRequirement } from './requirements.js';
import { canShareTask, modeOf, sharedOverride } from './project-policy.js';
import { addRolesForTask, rolesToAdd, writesNothing } from './role-roster.js';
import { PERSONAL_SETTINGS_FIXED, personalRefusal } from './personal-space.js';
import { capRunDetail, foldPlan, foldRuns, mentionsForFrame } from './frame-caps.js';
import { coordinatorEvalOn } from './coordinator-eval.js';
import { awaitsUser, judgingReason, marksOf, requirementCheckOf, requirementReviewNotes, type RequirementMark } from './requirement-change.js';

export interface CreateTaskInput {
  /** 新任务的项目目录；接续任务时不填，项目取自来源任务。 */
  rootPath?: string | undefined;
  goal: string;
  check?: CheckCommand | undefined;
  checkConfirmed: boolean;
  idempotencyKey: string;
  /** 从外部渠道建任务时的来源会话，结果回发到这里。 */
  originConversationId?: string;
  /** 基于这个已结束的任务继续：同一项目，worktree 从它的分支出发。 */
  continuedFromTaskId?: string | undefined;
}

export interface TaskServiceDeps {
  store: StorePort;
  supervisor: RunSupervisor;
  /** 计划子任务重新开始时用节点的提示词；缺省时（测试）按任务目标。 */
  scheduler?: TaskGraphScheduler;
  /** 计划节点人工通过时合进任务集成分支；缺省时（测试）直接成功。 */
  integration?: IntegrationService;
  /** 验收闸门：审阅没出结论的，你点了再审一次。缺省时没有（测试）。 */
  gate?: Pick<ReviewGate, 'reviewAgain'>;
  /** 开工会（AU-13）：正常退出后重开，在它挂着的节点上点了接着做，由它接着开。缺省时没有（测试）。 */
  kickoff?: () => Pick<KickoffService, 'carryOn'> | undefined;
  /** 他动了这个任务（接着做、重新开始、再审、验收）：正常退出后重开时为它压着的照常起。 */
  touched?: (taskId: string) => void;
  /** 上次没退干净的执行器（P6-03）；缺省时没有（测试）。 */
  oldRuns?: Pick<OldRuns, 'list' | 'get'>;
  dataRoot: string;
  publish(events: PersistentEvent[]): void;
}

/** P1 只有开发助手一个角色。 */
const DEVELOPER = 'developer';

/** 被中断、或者停在额度上的 Run，有原生会话才能续做（新 Run 指回它、沿用同一 thread）。 */
export function resumePlan(latest: RunRecord | undefined): { threadId: string; resumesRunId: string } | undefined {
  // 被中断的；或打断并纠偏时停下的那一轮（干活的 Run 记了取消、这一步却没取消，AU-09 第 6 条）：调用方只对阻塞的这一步用
  // 额度用完停下的（A2）：会话还在，额度恢复后他点「继续」接着做；到了时间也不自动续
  const resumable = latest?.status === 'interrupted' || (latest?.status === 'cancelled' && latest.purpose === 'work') || latest?.endCode === 'run_quota' || latest?.endCode === 'resume_quota';
  return resumable && latest.nativeThreadId ? { threadId: latest.nativeThreadId, resumesRunId: latest.id } : undefined;
}

/** 已结束且建过 worktree 的任务，分支上有它的结果，可以基于它新建任务继续。 */
const canContinueFrom = (subtask: SubtaskRecord) => subtask.status === 'succeeded' && subtask.branch !== null;

const CANCELLED = '用户取消';
/** 子任务已经结束、取消任务时不再动它（failed 在子任务状态机里还能重新排队，但取消不碰它）。 */
const isFinished = (subtask: SubtaskRecord) => subtask.status === 'succeeded' || subtask.status === 'failed' || subtask.status === 'cancelled';

/**
 * 当前允许的用户操作；界面只按它显示按钮，规则只在这里一处。计划子任务不能单独取消或被接续。
 * busy：子任务有 Run 在跑或排队（审阅中）；这时不能人工通过或退回，等这一轮结束。
 */
function actionsOf(subtask: SubtaskRecord, latest: RunRecord | undefined, busy = false): TaskActions {
  const blocked = subtask.status === 'blocked';
  const single = subtask.planId === null;
  const handed = !single && subtask.status === 'review' && subtask.gateStage === 'human' && !busy;
  return {
    cancel: single && !subtaskMachine.isTerminal(subtask.status),
    review: subtask.status === 'review' && !busy,
    continueFrom: single && canContinueFrom(subtask),
    resume: blocked && resumePlan(latest) !== undefined,
    restart: blocked,
    // 交给你的计划节点（未达成或卡住）也可以放弃：按失败处理，下游随之阻塞（AU-00）
    abandon: blocked || handed,
    ...(handed && reviewUnfinished(subtask.statusReason) ? { reviewAgain: true as const } : {}),
  };
}

/**
 * 管理窗口命令对应的用例。规则：用户操作都带客户端看到的版本号（先到者为准）；
 * 状态变更与事件同事务写入后立即广播；需要执行器参与的部分交给 RunSupervisor。
 */
export class TaskService {
  /** 正在结束任务提交（git commit 期间）的子任务；期间的取消、恢复一律返回冲突，避免分支已提交而状态写入失败。 */
  private readonly committing = new Set<string>();

  constructor(private readonly deps: TaskServiceDeps) {}

  private assertNotCommitting(subtaskId: string): void {
    if (this.committing.has(subtaskId)) throw new CodedError('conflict', '正在结束任务（提交到分支），请稍后再试');
  }

  private get store() {
    return this.deps.store;
  }

  private publish(events: PersistentEvent[]): void {
    if (events.length > 0) this.deps.publish(events);
  }

  async createTask(input: CreateTaskInput): Promise<TaskDetail> {
    const existing = this.store.tasks.findTaskByIdempotencyKey(input.idempotencyKey);
    if (existing) return this.getTask(existing.id);

    const { workspace, prompt } = input.continuedFromTaskId
      ? this.continuation(input.continuedFromTaskId, input.goal)
      : await this.freshStart(input.rootPath, input.goal);
    // 校验期间（await）可能已有同一幂等键的请求建好了任务
    const raced = this.store.tasks.findTaskByIdempotencyKey(input.idempotencyKey);
    if (raced) return this.getTask(raced.id);
    // 个人空间不派开发（AU-16）
    if (workspace.kind === 'personal') throw personalRefusal(this.store);
    // 你直接建的任务（新建任务页、飞书 / Telegram 的 /new、接续任务）不经过计划：用到的助手在同一个事务里加上，来源记这个任务；
    // 你自己建的就等于同意，撤掉过的也直接加回（AU-22）
    const { record, events } = this.store.transaction(() => {
      const created = this.store.tasks.createTask({
        workspaceId: workspace.id,
        title: titleOf(input.goal),
        goal: input.goal,
        role: DEVELOPER,
        checkCommand: input.check ?? null,
        checkConfirmed: input.checkConfirmed,
        idempotencyKey: input.idempotencyKey,
        originConversationId: input.originConversationId ?? null,
        continuedFromTaskId: input.continuedFromTaskId ?? null,
      });
      return { record: created.record, events: [...created.events, ...addRolesForTask(this.store, workspace.id, created.record.task.id, [DEVELOPER])] };
    });
    const requirement = recordFormRequirement(this.store, record.task);
    this.publish(events);
    this.deps.supervisor.enqueue(record.subtask.id, { prompt, origin: 'you' });
    // 刚写入的记录都在手里（RETURNING），不回查；Run 由监管器异步创建
    return { task: record.task, workspace, subtask: record.subtask, runs: [], actions: actionsOf(record.subtask, undefined), plan: null, requirement };
  }

  /** 登记项目（不建任务）：和建任务同一套校验。 */
  async addWorkspace(rootPath: string): Promise<WorkspaceRecord> {
    return this.register(await setup.checkExistingRepo(rootPath, this.deps.dataRoot));
  }

  /** 添加项目前看一下文件夹（AU-16，只读）。 */
  inspectFolder(path: string): Promise<ProjectSetupView> {
    return setup.inspectFolder(path, this.deps.dataRoot);
  }

  /** 按你确认过的初始化或做第一次提交，再登记（AU-16）。 */
  async initializeProject(path: string, confirmed: setup.ConfirmedSetup): Promise<WorkspaceRecord> {
    return this.register(await setup.initializeFolder(path, this.deps.dataRoot, confirmed));
  }

  /** 新建空项目并登记（AU-16）。 */
  async createProject(parent: string, name: string): Promise<WorkspaceRecord> {
    return this.register(await setup.createProject(parent, name, this.deps.dataRoot));
  }

  /** 登记项目；第一次登记的项目默认用当前工作区方式（2026-11-26 已定），已有项目保持原样。 */
  private register(root: string): WorkspaceRecord {
    const known = new Set(this.store.tasks.listWorkspaces().map((w) => w.id));
    const workspace = this.store.tasks.ensureWorkspace(basename(root), root);
    if (known.has(workspace.id)) return workspace;
    const { record, events } = this.store.tasks.setWorkspaceMode(workspace.id, workspace.version, 'current');
    this.publish(events);
    return record;
  }

  /**
   * 切了分支暂停后（只在桌面有入口）：continue 在新分支上继续（解除暂停，排队的接着跑；被中断的节点在任务页「重新开始」）；
   * cancel 解除暂停并取消这个项目里还没结束的计划任务。
   */
  resumeWorkspace(workspaceId: string, action: 'continue' | 'cancel'): void {
    if (!this.store.tasks.getWorkspace(workspaceId)) throw new CodedError('not_found', '项目不存在');
    if (action === 'cancel') {
      for (const taskId of this.store.plans.openPlanTasks()) if (this.store.tasks.getTask(taskId)?.workspaceId === workspaceId) this.cancelTask(taskId);
    }
    // 暂存区卡片还开着：在项目页选了继续 / 取消，就算保留现在的暂存区
    for (const op of this.store.git.openOps(workspaceId)) {
      // 已经批准、正在执行的不动（结果由执行那边记）
      if (op.kind === 'index' && !op.confirmedAt) this.publish(this.store.git.finishOp(op.id, op.version, 'cancelled', '你在「项目」页选了继续，保留了现在的暂存区').events);
    }
    this.publish(this.store.tasks.setPaused(workspaceId, null).events);
    this.deps.supervisor.kick();
  }

  /** 工作区方式（只在桌面有入口）：当前工作区 / 独立 worktree。 */
  setWorkspaceMode(workspaceId: string, expectedVersion: number, mode: 'current' | 'worktree'): void {
    if (this.store.tasks.getWorkspace(workspaceId)?.kind === 'personal') throw new CodedError('bad_request', PERSONAL_SETTINGS_FIXED);
    this.publish(this.store.tasks.setWorkspaceMode(workspaceId, expectedVersion, mode).events);
  }

  /** 新任务：校验并登记项目。 */
  private async freshStart(rootPath: string | undefined, goal: string): Promise<{ workspace: WorkspaceRecord; prompt: string }> {
    if (!rootPath) throw new CodedError('bad_request', '请选择项目目录');
    const root = await setup.checkExistingRepo(rootPath, this.deps.dataRoot);
    return { workspace: this.register(root), prompt: firstRunPrompt(goal) };
  }

  /** 接续任务：项目取自来源任务（已登记、校验过）；来源必须已结束、有分支。提示词带上来源的目标和最后说明。 */
  private continuation(sourceTaskId: string, instruction: string): { workspace: WorkspaceRecord; prompt: string } {
    const source = this.store.tasks.getTask(sourceTaskId);
    const subtask = source && this.store.tasks.getSubtaskOfTask(source.id);
    const workspace = source && this.store.tasks.getWorkspace(source.workspaceId);
    if (!source || !subtask || !workspace) throw new CodedError('not_found', '要接续的任务不存在');
    if (!canContinueFrom(subtask)) throw new CodedError('bad_request', '只能接续已结束（已提交到分支）的任务');
    const latest = this.store.runs.latestRun(subtask.id);
    const finalMessage = (latest && this.store.runs.getResult(latest.id)?.finalMessage) ?? null;
    return { workspace, prompt: continuationPrompt({ goal: source.goal, finalMessage }, instruction) };
  }

  setRemoteApprovalLevel(workspaceId: string, expectedVersion: number, level: RemoteApprovalLevel): void {
    this.publish(this.store.tasks.setRemoteApprovalLevel(workspaceId, expectedVersion, level).events);
  }

  /** worktree 准备命令（只能在桌面设置）；null 为取消。 */
  setPrepareCommand(workspaceId: string, expectedVersion: number, command: CheckCommand | null): void {
    this.publish(this.store.tasks.setPrepareCommand(workspaceId, expectedVersion, command).events);
  }

  /** 任务列表；给了项目只列这个项目的。 */
  listTasks(limit: number, workspaceId?: string): TaskSummary[] {
    return workspaceId ? this.store.tasks.listTasksOfWorkspace(workspaceId, limit) : this.store.tasks.listTasks(limit);
  }

  getTask(taskId: string): TaskDetail {
    const oldRuns = this.deps.oldRuns?.list(taskId) ?? [];
    return { ...this.detailOf(taskId), ...(oldRuns.length > 0 ? { oldRuns } : {}) };
  }

  private detailOf(taskId: string): TaskDetail {
    const task = this.store.tasks.getTask(taskId);
    const workspace = task && this.store.tasks.getWorkspace(task.workspaceId);
    if (!task || !workspace) throw new CodedError('not_found', '任务不存在');
    const subtask = this.store.tasks.getSubtaskOfTask(task.id);
    const requirement = this.store.requirements.current(task.id) ?? null;
    // 团队动态、成员、关键节点读同一批派工、交接和助手名：这次请求里只读一次
    const sources = this.timelineSources();
    if (subtask) {
      const runs = this.withBinding(this.store.runs.runDetails(subtask.id));
      // 单子任务也有团队动态（P4-19）：当成只有一个节点
      const stopping = this.deps.supervisor.isStopping(subtask.id);
      const unit = { node: { key: subtask.id, role: subtask.role, title: task.title, goal: task.goal }, subtask, runs, ...(stopping ? { stopping } : {}) };
      const actions = actionsOf(subtask, runs.at(-1)?.run);
      // 协调助手主会话的对话任务不是派出去的活，没有团队动态
      if (task.kind === 'conversation') return { task, workspace, subtask, runs: foldRuns([runs])[0]!, actions, plan: null, requirement };
      const group = this.group(task.id, [unit], sources);
      const keyNodes = this.keyNodes(task, null, [unit], group.members ?? [], sources);
      // 团队动态、关键节点按全部执行算好了，回给界面时较早的折起
      return { task, workspace, subtask, runs: foldRuns([runs])[0]!, actions, plan: null, requirement, ...group, keyNodes, talk: this.talk(task, requirement), processes: this.processes(task) };
    }
    const latest = this.store.plans.latestPlan(task.id);
    if (!latest) throw new CodedError('not_found', '任务不存在');
    const none = { cancel: false, review: false, continueFrom: false, resume: false, restart: false, abandon: false };
    const detail = this.planDetail(task, latest, sources);
    const keyNodes = this.keyNodes(task, detail, detail.nodes, detail.members ?? [], sources);
    const kickoff = this.kickoffView(task.id, sources.nameOf);
    const folded = foldRuns(detail.nodes.map((n) => n.runs));
    const plan = { ...detail, nodes: detail.nodes.map((n, i) => ({ ...n, runs: folded[i]! })) };
    return { task, workspace, subtask: null, runs: [], actions: { ...none, cancel: !taskMachine.isTerminal(task.status) }, plan, requirement, keyNodes, talk: this.talk(task, requirement), kickoff, processes: this.processes(task) };
  }

  /** 任务起过的托管进程（进程卡，AU-14）。 */
  private processes(task: TaskRecord): HostedProcessView[] {
    return this.store.processes.ofTask(task.id).map((p) => hostedView(p, task.title));
  }

  /** 最近一次开工会（AU-13），带上成员名。 */
  private kickoffView(taskId: string, nameOf: (role: string) => string): KickoffView | null {
    const kickoff = this.store.kickoffs.latestOfTask(taskId);
    if (!kickoff) return null;
    const named = <T extends { role: string }>(rows: T[]) => rows.map((r) => ({ ...r, name: nameOf(r.role) }));
    return { kickoff, members: named(this.store.kickoffs.members(kickoff.id)), questions: named(this.store.kickoffs.questions(kickoff.id)) };
  }

  /** 运行记录的关键节点（AU-02 c 段）。 */
  private keyNodes(task: TaskRecord, plan: PlanDetail | null, units: readonly TimelineUnit[], members: TaskMemberView[], sources: TimelineSources): KeyNode[] {
    return keyNodes({
      task,
      requirements: this.store.requirements.list(task.id),
      plan,
      units,
      members,
      nameOf: sources.nameOf,
      handoffOf: sources.handoffOf!,
      dispatchesOf: sources.dispatchesOf!,
      requirementReviews: requirementReviewNotes(this.store, task.id),
    });
  }

  /**
   * 任务群发言流里记到这个任务上的话，和任务群输入框交给哪个对话（AU-02 b 段）：发起这个任务的对话；
   * 没有（新建任务页建的、对话删了）就是项目最近用过的对话（和 task.say 同一个规则，这里只看不建）。
   */
  private talk(task: TaskRecord, requirement: TaskRequirementRecord | null): NonNullable<TaskDetail['talk']> {
    const { messages, channels } = this.store;
    const origin = (requirement?.sourceMessageIds ?? []).flatMap((id) => messages.get(id) ?? []);
    const channel = task.originConversationId ? (channels.getConversation(task.originConversationId)?.provider ?? null) : null;
    const from = originSession(this.store, task.id);
    const target = from ?? recentSessions(this.store, task.workspaceId)[0];
    return { messages: messages.ofTask(task.id), origin, sessionId: target?.sessionId ?? null, sessionTitle: target?.title ?? null, fromChat: from !== undefined, since: messages.taskTrackingSince(), channel, mentions: mentionsForFrame(this.store.mentions.ofTask(task.id)) };
  }

  /** 最新一版计划的节点；确认后带上物化出的子任务和各自允许的操作（逐个验收、恢复）。 */
  /**
   * 最新一版计划的节点。确认后带上当前在执行的子任务（按节点键；运行中提出的新一版还没确认时，显示同名节点现在的状态）、
   * 允许的操作、实际会用的执行器和各次 Run（不含输出正文）。
   */
  /**
   * 等你决定的审批送到哪了（P4-16）：区分「还没问到你」和「在等你回答」；外发失败时说明桌面入口还在。
   * 回答时间从第一次问到你起算（不超过提出后的绝对上限），重新投递不延长。
   */
  private deliveryOf(approval: ApprovalRecord): DeliveryState {
    const left = Math.max(0, Math.round((Date.parse(approval.expiresAt) - Date.now()) / 60_000));
    const expiry = `${left} 分钟后过期（${approval.shownAt ? '从问到你时起算' : '还没问到你，问到时再给你回答时间'}），重发不延长`;
    const question = approval.questionId ? this.store.questions.get(approval.questionId) : undefined;
    if (!question || question.status !== 'open') return { state: 'not_delivered', text: `还没问到你：协调助手在写问题，拿不准时 PalDock 会直接问；${expiry}` };
    const where = `「${this.store.coordinator.getMainSession(question.sessionId)?.title ?? '对话'}」`;
    switch (question.delivery) {
      case 'desktop':
        return { state: 'waiting_you', text: `已在桌面对话${where}里问你；${expiry}` };
      case 'sent':
        return { state: 'waiting_you', text: `已发到外部聊天${where}，等你回答；${expiry}` };
      case 'pending':
        return { state: 'not_delivered', text: `正在发往外部聊天${where}，还没送到；${expiry}` };
      case 'failed':
        return { state: 'failed', text: `发往外部聊天失败；可以在桌面对话${where}或这里批；${expiry}` };
    }
  }

  /**
   * 每次执行实际在哪干活（P4-20）：授权记录里的工作方式和目录、开工快照里的分支和 HEAD；
   * 写到工作目录以外的能不能核实，按这个执行器在这个平台上的能力表（事前挡不住、也看不到的就是「无法核实」）。
   */
  private withBinding(raw: RunDetail[]): RunDetail[] {
    // 回给界面的长文封顶（一帧上限 1 MiB）
    return raw.map(capRunDetail).map((detail) => {
      const grant = this.store.grants.ofRun(detail.run.id);
      if (!grant) return detail;
      const snapshot = this.store.git.snapshot(detail.run.id);
      const enforcement = grant.enforcement.write_outside;
      const writeCheck = enforcement === 'sandbox' || enforcement === 'host_pre' ? ('enforced' as const) : ('unverifiable' as const);
      const binding: RunBinding = {
        workspaceMode: grant.workspaceMode,
        cwd: grant.scope.cwd,
        branch: snapshot?.branch ?? null,
        head: snapshot?.head ?? null,
        executor: grant.executor,
        writeCheck,
      };
      return { ...detail, binding };
    });
  }

  /** 任务群成员和各自现在的状态（AU-04）；没有团队动态的（还没开工、对话任务）为空。 */
  members(taskId: string): TaskMemberView[] {
    return membersOf(this.getTask(taskId));
  }

  /** 用量（AU-11）：按时间范围、一个维度拆分，可按模型筛选。只读，只走桌面。 */
  usageReport(query: UsageQuery): UsageReport {
    return usageReport(this.store, query, (role) => roleName(this.store, role));
  }

  /** 开工后的来回（AU-13 衡量）。 */
  reworkReport(range: { from: string; to: string }): ReworkReport {
    return reworkReport(this.store, range);
  }

  /** 成员资料（AU-05）：不给 runId 是现在的资料，给了是那次 Run 的资料。只走桌面。 */
  memberProfile(taskId: string, memberId: string, runId?: string | null): MemberProfile {
    return memberProfile(this.store, this.getTask(taskId), this.timelineSources().nameOf, memberId, runId);
  }

  /** 改成员的显示名（@ 认 ID，不受影响）；null 恢复成按角色生成。按记录推断的旧任务成员不能改。 */
  renameMember(memberId: string, name: string | null): void {
    const member = this.store.members.get(memberId);
    if (!member) throw new CodedError('not_found', '没有这个成员（改版前的任务成员是按记录推断的，不能改名）');
    const wanted = name?.trim();
    if (wanted && this.members(member.taskId).some((m) => m.id !== memberId && m.name === wanted)) {
      throw new CodedError('conflict', `这个任务里已经有叫「${wanted}」的成员了`);
    }
    this.publish(this.store.members.rename(memberId, name)?.events ?? []);
  }

  /** 任务群（AU-04）：团队动态和成员一起算；发言挂成员 ID。 */
  private group(taskId: string, units: readonly TimelineUnit[], sources = this.timelineSources()): Pick<TaskDetail, 'timeline' | 'members'> {
    const { entries, states } = teamTimeline(units, sources);
    const assigned = new Map(this.store.members.steps(taskId).map((s) => [s.nodeKey, s.memberId]));
    const live = units.map((u) => ({ ...u, live: this.liveStatus(u.subtask) }));
    const members = memberViews(this.store.members.ofTask(taskId), assigned, live, states, { nameOf: sources.nameOf, dispatchesOf: sources.dispatchesOf! });
    return { timeline: { entries: withMembers(entries, members, units, sources.nameOf), states }, members };
  }

  /**
   * 成员这一步现在的进展（4.7 第 2 条，和协调助手的回执同一个判断）：在等托管的长任务跑完、
   * 或执行器在跑（最近在做什么、在等批准 / 回答、10 分钟没动静、命令跑了多久没输出）；都不是为 undefined。
   */
  private liveStatus(subtask: SubtaskRecord | null | undefined): LiveStatus | undefined {
    if (!subtask) return undefined;
    const nowMs = Date.now();
    const job = this.store.processes.ofSubtask(subtask.id).find((p) => p.kind === 'job' && p.outcome === null && p.launchedAt);
    if (job) return { text: waitingForText({ kind: 'job', label: job.name, sinceMs: Date.parse(job.launchedAt!) }, nowMs), waiting: true };
    const progress = this.deps.supervisor.progress(subtask.id);
    if (progress?.state !== 'running') return undefined;
    return { text: workState(progress, nowMs).text, waiting: !!progress.waitingFor };
  }

  /** 团队动态从哪些真实记录拼（P4-16 / P4-19）。助手名、交接、派工在这一批里记住，同一次请求里几处共用只读一次。 */
  private timelineSources(): TimelineSources {
    const once = <K, V>(read: (key: K) => V) => {
      const seen = new Map<K, V>();
      return (key: K) => (seen.has(key) ? seen.get(key)! : seen.set(key, read(key)).get(key)!);
    };
    return {
      nameOf: once((role: string) => roleName(this.store, role)),
      auditOf: (runId) => this.runAudit(runId),
      deliveryOf: (approval) => this.deliveryOf(approval),
      requestsOf: (subtaskId) => this.store.agentRequests.ofSubtask(subtaskId),
      handoffOf: once((runId: string) => this.store.runs.getHandoff(runId)),
      dispatchesOf: once((subtaskId: string) => this.store.dispatches.ofSubtask(subtaskId)),
    };
  }

  /** 这个任务里待判定的 @，按步分组（各组内按加入顺序）。 */
  private judgingByStep(taskId: string): Map<string, MentionRecord[]> {
    const byStep = new Map<string, MentionRecord[]>();
    for (const m of this.store.mentions.judgingOfTask(taskId)) {
      const list = byStep.get(m.subtaskId);
      if (list) list.push(m);
      else byStep.set(m.subtaskId, [m]);
    }
    return byStep;
  }

  /** 这一步在等你判定的 @：它自己的，或它直接依赖的上游的（和调度器、闸门等的是同一批）。byStep 是这个任务里待判定的 @ 按步分组。 */
  /** 通过了的一步在要求更正后的复核状态（决定 86）：待复核，或协调助手判过仍有效（你可以推翻）。 */
  private requirementReviewOf(subtask: SubtaskRecord, marks: ReadonlyMap<string, RequirementMark>): PlanNodeView['requirementReview'] {
    const mark = marks.get(subtask.id);
    if (mark) return { marked: true, text: `要求改过（v${mark.used} → v${mark.current}），待复核：协调助手判要不要按现在的要求重新核对`, canRecheck: true };
    const check = requirementCheckOf(this.store, subtask.id);
    return check.verdict === 'still_valid' && check.version !== null ? { marked: false, text: `要求改过，协调助手判旧验收在 v${check.version} 下仍有效`, canRecheck: true } : undefined;
  }

  private judgingOf(graph: readonly GraphNode[], byStep: ReadonlyMap<string, MentionRecord[]>, subtaskId: string): PlanNodeView['judging'] {
    const deps = graph.find((n) => n.id === subtaskId)?.dependsOn ?? [];
    for (const id of [subtaskId, ...deps]) {
      const mention = byStep.get(id)?.find((m) => awaitsUser(this.store, m));
      if (mention) return { mentionId: mention.id, text: judgingReason(this.store, mention) };
    }
    return undefined;
  }

  /** 团队动态要的宿主记录：放行 / 拒绝（approval.auto）和叫停时点（run.stop），按时间。 */
  private runAudit(runId: string) {
    const actor = `run:${runId}`;
    return [...this.store.audit.ofActor(actor, 'approval.auto'), ...this.store.audit.ofActor(actor, 'run.stop'), ...this.store.audit.ofActor(actor, 'readonly.changed')].sort((a, b) => a.at.localeCompare(b.at));
  }

  private planDetail(task: TaskRecord, plan: PlanRecord, sources = this.timelineSources()): PlanDetail {
    const subtasks = new Map(this.store.tasks.listSubtasks(task.id).map((s) => [s.nodeKey, s]));
    const pending = plan.status === 'proposed' && !taskMachine.isTerminal(task.status);
    const grant = this.store.grants.project(task.workspaceId);
    const workspaceMode = modeOf(this.store, task);
    // 等你判定的 @（AU-10）只在评估开关开着时有
    const graph = coordinatorEvalOn() && !pending ? this.store.plans.graph(task.id) : undefined;
    // 一次按任务查完再按步分组，不每个节点各查一次
    const byStep = graph && this.judgingByStep(task.id);
    // 要求更正后待复核的步骤（决定 86）：也只在评估开关开着时算
    const marks = graph && new Map(marksOf(this.store, task.id).map((m) => [m.subtask.id, m]));
    const nodes: PlanNodeView[] = this.store.plans.nodes(plan.id).map((node) => {
        const { executor, model } = agentOfRole(this.store, task.workspaceId, node.role, node.executor);
        const subtask = subtasks.get(node.key) ?? null;
        const name = sources.nameOf(node.role);
        const gaps = pending ? enforcementGaps(executor, process.platform, deriveScope(grant, { role: node.role, workspaceMode: workspaceMode, cwd: '', projectRoot: '', verify: null })) : [];
        if (!subtask) return { node, subtask, actions: null, gate: null, merge: null, executor, model, roleName: name, gaps, runs: [] };
        // 各次 Run 不带输出正文（详情页每次事件都会重读）；闸门取最近一次工作 Run 的证据和结论
        const runs = this.withBinding(this.store.runs.runDetails(subtask.id, { messages: false }));
        const latest = runs.findLast((r) => r.run.purpose === 'work');
        const gate = latest ? { result: latest.result, reviews: latest.reviews } : null;
        const merge = this.store.merges.latestOf(subtask.id) ?? null;
        const stopping = this.deps.supervisor.isStopping(subtask.id);
        // 在等你做事（E1）：只看等待中的节点，免得每个节点都去查
        const card = subtask.status === 'waiting_dependency' ? this.store.userActions.openOfSubtask(subtask.id)[0] : undefined;
        const asking = card && { actionId: card.id, title: card.title, sessionId: card.sessionId };
        const judging = graph && byStep && this.judgingOf(graph, byStep, subtask.id);
        const requirementReview = marks && subtask.status === 'succeeded' ? this.requirementReviewOf(subtask, marks) : undefined;
        return {
          node,
          subtask,
          actions: actionsOf(subtask, latest?.run, this.deps.supervisor.isActive(subtask.id)),
          gate,
          merge,
          executor,
          model,
          roleName: name,
          gaps,
          runs,
          ...(stopping ? { stopping } : {}),
          ...(asking ? { asking } : {}),
          ...(judging ? { judging } : {}),
          ...(requirementReview ? { requirementReview } : {}),
        };
      });
    // 团队动态（P4-16）：确认后才有记录
    const group = nodes.some((n) => n.subtask) ? this.group(task.id, nodes, sources) : {};
    return {
      plan,
      nodes,
      ...group,
      preflight: this.store.plans.preflight(plan.id) ?? null,
      adds: pending ? rolesToAdd(this.store, task.workspaceId, nodes.map((n) => n.node.role)) : [],
      readOnlyPlan: pending && writesNothing(this.store, task.workspaceId, nodes.map((n) => n.node.role)),
      canShare: pending && canShareTask(this.store, task),
      sharedOverride: sharedOverride(this.store, task),
      actions: { confirm: pending, reject: pending, edit: pending },
      confirmedRevision: this.store.plans.confirmedPlan(task.id)?.revision ?? null,
      taskStatus: task.status,
      ...(pending && planFromOutside(this.store, plan) ? { fromHandOver: true as const } : {}),
    };
  }

  /** 自动处理设置（只能在桌面改）；没给的项沿用现在的设置。 */
  setAutoPolicy(workspaceId: string, expectedVersion: number, policy: Partial<AutoPolicy>): void {
    const workspace = this.store.tasks.getWorkspace(workspaceId);
    if (!workspace) throw new CodedError('not_found', '项目不存在');
    this.publish(this.store.tasks.setAutoPolicy(workspaceId, expectedVersion, { ...workspace.autoPolicy, ...policy }).events);
  }

  /**
   * 待我处理的卡片（AU-18 稿 v2-a）：审批带上审批本身；落在某一步上的条目带上这一步是哪个助手、叫什么、能做的决定
   * （和任务群「等你决定」卡同一个 actionsOf）；等你确认的计划带上第几版、几步、哪个对话里提的、开工预检；
   * 等你判定的 @（AU-10，评估开关开着时才有）写明等你判定 @谁 的那句。
   */
  attentionCards(): AttentionItem[] {
    const { store } = this;
    const { nameOf } = this.timelineSources();
    return store.attention.list({ judging: coordinatorEvalOn() }).map((item) => {
      if (item.kind === 'judgement') {
        const mention = store.mentions.get(item.itemId);
        if (mention) item = { ...item, reason: judgingReason(store, mention) };
      }
      if (item.kind === 'plan') {
        const plan = store.plans.getPlan(item.itemId);
        if (!plan) return item;
        const origin = store.coordinator.originSession(item.taskId);
        const preflight = store.plans.preflight(plan.id) ?? null;
        const task = store.tasks.getTask(item.taskId);
        const canShare = !!task && preflight?.status === 'issues' && canShareTask(store, task);
        return { ...item, plan: { revision: plan.revision, version: plan.version, steps: store.plans.nodes(plan.id).length, sessionId: origin?.sessionId ?? null, conversation: origin?.title ?? null, preflight, canShare } };
      }
      const approval = item.kind === 'approval' ? store.runs.getApproval(item.itemId) : undefined;
      const subtask = item.subtaskId ? store.tasks.getSubtask(item.subtaskId) : undefined;
      const node = subtask?.planId && subtask.nodeKey ? store.plans.node(subtask.planId, subtask.nodeKey) : undefined;
      const step = subtask && {
        title: node?.title ?? item.title,
        roleName: nameOf(subtask.role),
        subtask,
        actions: actionsOf(subtask, store.runs.latestRun(subtask.id), this.deps.supervisor.isActive(subtask.id)),
        merge: store.merges.latestOf(subtask.id) ?? null,
      };
      const lock = subtask?.status === 'blocked' ? this.deps.oldRuns?.get(store.runs.latestRun(subtask.id)?.id ?? '') : undefined;
      return { ...item, ...(lock ? { reason: `${oldRunText(lock)}，没有续做` } : {}), ...(approval ? { approval } : {}), ...(step ? { step } : {}) };
    });
  }

  /** 会话里协调助手提出的计划，每一版一张卡片（对话页在消息流里显示，可以直接确认）。 */
  sessionPlans(sessionId: string, limit = 10): PlanDetail[] {
    const plans = this.store.plans.plansOfSession(sessionId, limit);
    // 同一任务只有最新一版带节点和团队动态（各版的节点共用同样的子任务，带一次就够）；被取代的那几版折成一行
    const newest = new Map(plans.map((p) => [p.taskId, p.id]));
    const sources = this.timelineSources();
    return plans.map((plan) => {
      const task = this.store.tasks.getTask(plan.taskId)!;
      return newest.get(plan.taskId) === plan.id ? this.planDetail(task, plan, sources) : foldPlan(plan, this.store.plans.nodes(plan.id).length, task.status);
    });
  }

  /** 任务详情里折起的那次执行：点开时取全部内容，和 task.get 一样封顶、带上在哪干活。 */
  getRun(runId: string): RunDetail {
    const detail = this.store.runs.runDetail(runId);
    if (!detail) throw new CodedError('not_found', '这次执行不存在');
    return this.withBinding([detail])[0]!;
  }

  /**
   * 执行中的 Run 由监管器中断，收尾时置为 cancelled；其余状态直接取消。by 记叫停来源（desktop / feishu / telegram / coordinator …）。
   * 停止意图先落库（P4-21）：从这一刻起不再派工（监管器拒绝入队）、旧审批不再生效、迟到的回报不推进调度也不唤醒协调助手、
   * 重启后不续做；还在等回复的请示当场结束，排着的任务事件唤醒作废。「已经停完」另由各 Run 的退出核实证明。
   */
  cancelTask(taskId: string, by = 'desktop', sessionId: string | null = null): void {
    const task = this.store.tasks.getTask(taskId);
    if (!task) throw new CodedError('not_found', '任务不存在');
    const subtask = this.store.tasks.getSubtaskOfTask(taskId);
    // 先校验能不能停（已结束、正在提交），再写停止意图：停不了的不能留下「已叫停」的永久标记
    if (subtask) this.assertNotCommitting(subtask.id);
    else {
      if (taskMachine.isTerminal(task.status)) throw new CodedError('conflict', '任务已经结束');
      for (const s of this.store.tasks.listSubtasks(task.id)) if (!isFinished(s)) this.assertNotCommitting(s.id);
    }
    if (!taskMachine.isTerminal(task.status)) {
      this.publish(
        this.store.transaction(() => [
          ...this.store.tasks.requestStop(taskId, by, sessionId),
          ...this.store.coordinator.dropTaskWakes(taskId, '任务已叫停'),
          ...this.store.agentRequests.cancelOfTask(taskId, '任务已叫停'),
        ]),
      );
    }
    if (!subtask) return this.cancelGraph(task);
    if (!this.deps.supervisor.cancel(subtask.id)) this.close(subtask, 'cancelled', CANCELLED);
  }

  /**
   * 取消按计划拆分的任务：还在等确认的计划退回、任务直接取消；已确认的，运行中的子任务交给监管器中断
   * （收尾时记为取消），其余没结束的同一事务直接取消。任务状态随子任务推导。调用方已校验过能停。
   */
  private cancelGraph(task: TaskRecord): void {
    const subtasks = this.store.tasks.listSubtasks(task.id).filter((s) => !isFinished(s));
    const idle = subtasks.filter((s) => !this.deps.supervisor.cancel(s.id));
    this.publish(
      this.store.transaction(() => {
        if (task.status === 'draft') {
          const plan = this.store.plans.latestPlan(task.id);
          return [
            ...(plan?.status === 'proposed' ? this.store.plans.reject(plan.id, plan.version, '任务已取消').events : []),
            ...this.store.tasks.transitionTask(task.id, task.version, 'cancelled', CANCELLED).events,
          ];
        }
        return [...idle.flatMap((s) => this.cancelEvents(s)), ...settleTask(this.store, task.id, CANCELLED)];
      }),
    );
  }

  /** 子任务直接结束（取消或放弃）；被中断的最新 Run 一并结束。 */
  private cancelEvents(subtask: SubtaskRecord, status: 'cancelled' | 'failed' = 'cancelled', reason = CANCELLED, by?: DecidedBy): PersistentEvent[] {
    const latest = this.store.runs.latestRun(subtask.id);
    return [
      ...(latest?.status === 'interrupted' ? this.store.runs.transitionRun(latest.id, latest.version, status, reason, status === 'failed' ? 'given_up' : 'stopped').events : []),
      ...this.store.tasks.transitionSubtask(subtask.id, subtask.version, status, reason, by).events,
    ];
  }

  /**
   * 先到者为准（版本号）。via 记录决定来自桌面还是哪个外部渠道。
   * 权限扩展（项目外写入、联网、敏感路径的读取等）2026-11-26 起你可以「允许一次」；外部渠道能不能批由远程审批规则决定。
   */
  /** scope 'task'（P4-15）：「本任务内同范围都允许」，同范围的后续请求由宿主直接放行（见 allowForTask）。 */
  decideApproval(approvalId: string, expectedVersion: number, decision: ApprovalDecision, via: ApprovalChannel = 'desktop', scope: 'once' | 'task' = 'once'): void {
    const approval = this.store.runs.getApproval(approvalId);
    if (!approval) throw new CodedError('not_found', '审批不存在');
    if (scope === 'task' && (decision !== 'allow_once' || !approval.fingerprint)) throw new CodedError('bad_request', '这条审批不能按「本任务内同范围」批');
    const change = this.store.transaction(() => {
      const decided = this.store.runs.decideApproval(approval.id, expectedVersion, decision === 'allow_once' ? 'approved' : 'denied', via);
      if (scope === 'task') allowForTask(this.store, decided.record, 'you');
      return decided;
    });
    this.publish(change.events);
    this.deps.supervisor.forwardDecision(change.record, decision);
  }

  /**
   * 待命中的任务：意见绑定到产生证据的那次（最新）Run。「结束任务」（accept）把 worktree 的改动提交到 PalDock 分支（不合并）；
   * 「继续」（rework，必须带下一步指令）新开一次 Run，沿用 worktree 和原生会话，旧 Run 的证据保留。
   */
  async decideReview(subtaskId: string, expectedVersion: number, decision: ReviewDecision, note?: string): Promise<void> {
    this.assertNotCommitting(subtaskId);
    const subtask = requireSubtask(this.store, subtaskId, 'review', expectedVersion);
    // 计划节点审阅中（审阅 Run 在跑或排队）时不能人工覆盖，等这一轮结束
    if (this.deps.supervisor.isActive(subtaskId)) throw new CodedError('conflict', '审阅助手正在审这次交付，请等它结束');
    const reason = note?.trim() ?? '';
    if (decision !== 'accept' && !reason) throw new CodedError('bad_request', '请写下一步要做什么');
    this.deps.touched?.(subtask.taskId);
    const run = this.store.runs.latestRun(subtaskId)!;
    const task = this.store.tasks.getTask(subtask.taskId)!;

    // 计划节点人工通过（或冲突处理后重试）：和闸门通过一样合进任务集成分支，合并成功才算成功
    if (decision === 'accept' && subtask.planId && this.deps.integration) {
      this.publish(this.store.runs.addReview(run.id, 'accept', note ?? null).events);
      // 你在桌面上处理过（例如手动解决冲突后提交）：合节点分支当前的提交
      return this.deps.integration.merge(subtaskId, 'head');
    }
    if (decision === 'accept') {
      this.committing.add(subtaskId);
      try {
        if (subtask.worktreePath) await commitStaged(subtask.worktreePath, `paldock: ${task.title}`);
      } finally {
        this.committing.delete(subtaskId);
      }
      this.publish(
        this.store.transaction(() => [
          ...this.store.runs.addReview(run.id, 'accept', note ?? null).events,
          ...this.store.tasks.transitionSubtask(subtaskId, expectedVersion, 'succeeded').events,
          ...settleTask(this.store, task.id),
        ]),
      );
      return;
    }
    this.publish(
      this.store.transaction(() => [
        ...this.store.runs.addReview(run.id, 'rework', reason).events,
        ...this.store.tasks.transitionSubtask(subtaskId, expectedVersion, 'queued', reason).events,
        ...settleTask(this.store, task.id),
      ]),
    );
    this.deps.supervisor.enqueue(subtaskId, {
      origin: 'you',
      prompt: nextStepPrompt(subtask.planId ? subtask.goal : task.goal, reason),
      ...(run.nativeThreadId ? { threadId: run.nativeThreadId } : {}),
    });
  }

  /**
   * 被中断（阻塞）的子任务：恢复 = 新 Run 续做同一 thread 并指回原 Run；重新开始 = 新 Run、新 thread；
   * 放弃 = 失败。恢复失败不会静默新建会话，由用户再选。
   * 再审一次 = 审阅那一轮没出结论，用同一次交付起一次新的审阅，这一步做完的不重做。
   */
  recover(subtaskId: string, expectedVersion: number, action: 'resume' | 'restart' | 'abandon' | 'review'): void {
    this.assertNotCommitting(subtaskId);
    if (action === 'review') {
      const subtask = requireSubtask(this.store, subtaskId, 'review', expectedVersion);
      if (!this.deps.gate || !actionsOf(subtask, undefined, this.deps.supervisor.isActive(subtaskId)).reviewAgain) throw new CodedError('conflict', '这一步现在不用再审');
      return this.deps.gate.reviewAgain(subtask, () => this.deps.touched?.(subtask.taskId));
    }
    if (action === 'abandon' && this.store.tasks.getSubtask(subtaskId)?.gateStage === 'human') return this.abandonNode(subtaskId, expectedVersion);
    const subtask = requireSubtask(this.store, subtaskId, 'blocked', expectedVersion);
    if (action === 'abandon') return this.close(subtask, 'failed', '用户放弃', 'user');

    // 开工会还没开完、退出时打断的：先把会开完，不跳过去直接干活
    const kickoff = this.store.kickoffs.holding(subtask.taskId, subtaskId) ? this.deps.kickoff?.() : undefined;
    const plan = kickoff || action === 'restart' ? {} : resumePlan(this.store.runs.latestRun(subtaskId));
    // 做不了的先拦下，再放开压着的：不然这一步没续成，那段对话里压着的话却自己接着回了
    if (!plan) throw new CodedError('bad_request', '这次执行无法续做，请选择重新开始或放弃');
    this.deps.touched?.(subtask.taskId);
    if (kickoff?.carryOn(subtask)) return;
    const task = this.store.tasks.getTask(subtask.taskId)!;
    this.publish(
      this.store.transaction(() => [
        ...this.store.tasks.transitionSubtask(subtaskId, expectedVersion, 'queued').events,
        ...settleTask(this.store, task.id),
      ]),
    );
    // 重新开始是新会话：接续任务要重新带上来源任务的上下文，计划子任务带节点目标与上游交接
    const restart = () => {
      if (subtask.planId && this.deps.scheduler) return this.deps.scheduler.promptFor(subtask);
      return task.continuedFromTaskId ? this.continuation(task.continuedFromTaskId, task.goal).prompt : firstRunPrompt(task.goal);
    };
    const goal = subtask.planId ? subtask.goal : task.goal;
    this.deps.supervisor.enqueue(subtaskId, { prompt: action === 'resume' ? resumePrompt(goal) : restart(), ...plan, origin: 'you' });
  }

  /** 放弃交给你的计划节点（未达成或卡住）：节点记失败、保留是哪种结局，下游由调度器按上游失败阻塞。 */
  private abandonNode(subtaskId: string, expectedVersion: number): void {
    const subtask = requireSubtask(this.store, subtaskId, 'review', expectedVersion);
    if (this.deps.supervisor.isActive(subtaskId)) throw new CodedError('conflict', '这一步还在运行，请等它结束');
    const reason = subtask.outcome === 'unmet' ? '未达成，你放弃了这一步' : '你放弃了这一步';
    this.publish(
      this.store.transaction(() => [...this.store.tasks.transitionSubtask(subtaskId, expectedVersion, 'failed', reason, 'user').events, ...settleTask(this.store, subtask.taskId, reason)]),
    );
  }

  /** 取消或放弃：被中断的最新 Run、子任务、任务同一事务进入终态。 */
  private close(subtask: SubtaskRecord, status: 'cancelled' | 'failed', reason: string, by?: DecidedBy): void {
    this.publish(this.store.transaction(() => [...this.cancelEvents(subtask, status, reason, by), ...settleTask(this.store, subtask.taskId, reason)]));
  }

  /** 读检查命令的脱敏输出；文件被删时如实说明。 */
  checkOutput(runId: string): string {
    const result = this.store.runs.getResult(runId);
    if (!result?.checkOutputRef) throw new CodedError('not_found', '这次 Run 没有检查输出');
    return readCheckOutput(this.deps.dataRoot, result.checkOutputRef) ?? '（证据文件缺失：可能已被删除，或从不含该文件的备份恢复）';
  }
}

/** 角色的显示名（团队动态里的「开发助手」「测试助手」）。 */
export function roleName(store: StorePort, role: string): string {
  const parsed = AgentRole.safeParse(role);
  return (parsed.success && store.agents.getProfile(parsed.data)?.displayName) || role;
}
