import { CodedError, type McpToolArgs, type PersistentEvent, type PlanNodeEdit, type PlanPreflightRecord, type PlanRecord, type PreflightChoice, type StorePort, type SubtaskRecord, type TaskRecord } from '@paldock/contracts';
import { isSimplePlan, OLD_REVIEWER_PLAN, P3_DEFAULTS, preflightLines, validatePlan } from '@paldock/domain';
import { handOverHoldsPlan, startedByUser } from './handover.js';
import { checkPlan } from './preflight.js';
import { canShareTask, modeOf, worksInProject, type TaskModeSource } from './project-policy.js';
import type { IntegrationService } from './integration.js';
import type { TaskGraphScheduler } from './task-graph-scheduler.js';
import { settleTask } from './transitions.js';
import { recordPlanRequirement } from './requirements.js';
import { addRolesForTask, rolesToAdd, writesNothing } from './role-roster.js';
import { beforeRestore } from './restore-cutoff.js';

export interface PlanServiceDeps {
  store: StorePort;
  scheduler: TaskGraphScheduler;
  /** 确认时建任务集成分支；缺省时（测试）不建，节点从项目 HEAD 出发、通过即成功。 */
  integration?: IntegrationService;
  /** 运行中改计划时中断被作废节点的 Run；缺省时（测试）不中断。 */
  supervisor?: { cancel(subtaskId: string): boolean };
  /** 开工会（AU-13）：确认后、派单前开；缺省时（测试）不开。 */
  kickoff?: { begin(plan: PlanRecord, created: readonly SubtaskRecord[], wasDraft: boolean): boolean };
  publish(events: PersistentEvent[]): void;
  log?: (message: string) => void;
  now?: () => number;
  /** 简单计划提出后等多久自动确认（测试里调小）。 */
  autoConfirmDelayMs?: number;
}

type Via = 'desktop' | 'feishu' | 'telegram';

/** 开工预检有问题时你的回答（AU-00）：重新检查、不需要这些文件照常开工、这个任务改用共享当前分支。放弃就是退回。 */
export type PreflightAction = 'recheck' | 'ignore' | 'shared';

/** 预检有问题时可以怎么选（卡片按钮和文字回复同一套说法）。 */
export const PREFLIGHT_CHOICES = '可以：提交后「重新检查」；不需要这些文件就「照常开工」；让这个任务「改用共享当前分支」（助手会直接在你的项目目录里改文件）；或者「放弃」这个计划。';

/** 正常退出后重开，取消自动确认时记的。 */
const QUIT_HELD = '上次退出 PalDock 时还没自动开始，重开后改回等你确认';

/** 预检还卡着开工：查完有问题、你还没选。 */
const blocking = (preflight: PlanPreflightRecord | undefined) => preflight?.status === 'pending' || (preflight?.status === 'issues' && !preflight.choice);

/**
 * 计划的用例：协调助手经 MCP 桥提出（只产生待确认的计划），用户在桌面确认或退回（带版本，先到者为准）。
 * 提出和确认时各校验一次：确认前角色设置可能已经变了。
 */
export class PlanService {
  /** 排定了自动确认的计划 → 计时器。 */
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly now: () => number;

  constructor(private readonly deps: PlanServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * 服务启动：重启前排定、还没到点（或已过点）的自动确认重新排上；上次查到一半服务就停了的开工预检重新查（查完照常排自动确认、发卡片）。
   *
   * 上次是正常退出的（quiet，0.6.0-p6.2）：不分过没过点，一律改回等你确认；预检照样查完，查完也不排。返回本来会自动开始、
   * 现在等你确认的那些。
   */
  async start(quiet = false): Promise<string[]> {
    const { plans } = this.deps.store;
    const scheduled = plans.pendingAutoConfirms();
    for (const plan of scheduled) quiet ? this.cancelAuto(plan, QUIT_HELD) : this.arm(plan.id, Date.parse(plan.autoConfirmAt!));
    const checked = await Promise.all(plans.pendingPreflights().map(async (plan) => ((await this.runPreflight(plan, quiet)).held ? [plan.id] : [])));
    return quiet ? [...scheduled.map((p) => p.id), ...checked.flat()] : [];
  }

  /** 取消排定的自动确认，计划回到等你确认，记一条自动处理决定。 */
  private cancelAuto(plan: PlanRecord, reason: string, expectedVersion = plan.version): void {
    const { store } = this.deps;
    clearTimeout(this.timers.get(plan.id));
    this.timers.delete(plan.id);
    const { workspaceId } = store.tasks.getTask(plan.taskId)!;
    this.deps.publish(
      store.transaction(() => [
        ...store.plans.setAutoConfirm(plan.id, expectedVersion, null).events,
        ...store.autoDecisions.record({ workspaceId, taskId: plan.taskId, planId: plan.id, subtaskId: null, kind: 'plan_auto_withdrawn', reason }).events,
      ]),
    );
  }

  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /** 可以派单的角色：设置里有的，不含协调助手。 */
  private specialistRoles(): Set<string> {
    return new Set(this.deps.store.agents.listProfiles().map((p) => p.role).filter((role) => role !== 'coordinator'));
  }

  /**
   * 依赖两端的工作区要一样（Codex 复审 P1）：「直接在项目目录里改」的节点和用 worktree（或只读）的节点之间有依赖时，
   * 下游拿不到上游的改动——直接写入的改动不进集成分支，worktree 节点的改动也不在你的工作区里。提出和确认时都查。
   */
  private assertSameWorkspace(task: TaskModeSource, nodes: readonly { key: string; role: string; dependsOn: readonly string[] }[]): void {
    const direct = (role: string) => worksInProject(this.deps.store, task, role);
    const byKey = new Map(nodes.map((n) => [n.key, n]));
    const crossing = nodes.flatMap((n) =>
      n.dependsOn.flatMap((dep) => {
        const upstream = byKey.get(dep);
        return upstream && direct(upstream.role) !== direct(n.role) ? [`${dep} → ${n.key}`] : [];
      }),
    );
    if (crossing.length === 0) return;
    throw new CodedError(
      'bad_request',
      `这些依赖的两端一个直接在项目目录里改、一个用独立 worktree 或只读，下游拿不到上游的改动：${crossing.join('、')}。请让它们用同一种工作区（在「项目 → 助手」里改隔离方式），或去掉这些依赖`,
    );
  }

  /**
   * 协调助手这次 Run 所在的项目里提出计划；带 taskId 时给那个草稿任务提新一版。
   * 提出后马上做开工预检（AU-00）：查完没问题才排自动确认；有问题时计划卡片上列出来等你选。
   */
  propose(proposedByRunId: string, args: McpToolArgs<'propose_plan'>): Promise<{ plan: PlanRecord; preflight: PlanPreflightRecord }> {
    const { store } = this.deps;
    const run = store.runs.getRun(proposedByRunId);
    const subtask = run && store.tasks.getSubtask(run.subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    if (!task) throw new CodedError('not_found', '找不到这次 Run 所在的任务');
    if (store.projectSettings.get(task.workspaceId).mode === 'solo') {
      throw new CodedError('bad_request', '这个项目是单人模式：不拆计划，直接在工作目录里动手做');
    }
    const target = args.taskId ? store.tasks.getTask(args.taskId) : undefined;
    // 叫停的任务（P4-21）不能再出新版计划：停止中协调助手那一轮还在跑也一样
    if (target?.stopRequestedAt) throw new CodedError('conflict', '这个任务已经叫停，不能再提新版计划；要接着做请提一个新任务');
    // 没启用的角色不拦（AU-22）：计划卡片上列出「确认后会加上」，你确认时宿主加上
    validatePlan(args.nodes, this.specialistRoles());
    this.assertSameWorkspace(target ?? { workspaceId: task.workspaceId, workspaceMode: null }, args.nodes.map((n) => ({ ...n, dependsOn: n.dependsOn ?? [] })));
    const { record, events } = store.plans.propose({
      workspaceId: task.workspaceId,
      title: args.title,
      goal: args.goal,
      nodes: args.nodes,
      proposedByRunId,
      ...(args.taskId ? { taskId: args.taskId } : {}),
    });
    this.deps.publish([...events, ...store.plans.setPreflight(record.id, 'pending', []).events]);
    // 校验和写入是同步的（不对时当场抛错），预检要跑 git，异步
    return this.runPreflight(record).then(({ preflight }) => ({ plan: store.plans.getPlan(record.id) ?? record, preflight }));
  }

  /**
   * 查一次并记下结果。没问题时先排自动确认、再发预检事件：渠道收到事件就发卡片，卡片上要写对「马上开始」还是「待确认」。
   * hold：查完也不排自动确认（正常退出后重开）；held 说这个计划本来会排上。
   */
  private async runPreflight(plan: PlanRecord, hold = false): Promise<{ preflight: PlanPreflightRecord; held: boolean }> {
    // 查的过程出错也要落一个结果，不能让计划一直停在「查着」：记 skipped，不拦开工
    const { status, issues } = await checkPlan(this.deps.store, plan, this.deps.log).catch((error: Error) => {
      this.deps.log?.(`preflight ${plan.id} failed: ${error.message}`);
      return { status: 'skipped' as const, issues: [] };
    });
    const { record, events } = this.deps.store.plans.setPreflight(plan.id, status, issues);
    const now = this.deps.store.plans.getPlan(plan.id) ?? plan;
    const held = hold && this.eligible(now);
    if (status !== 'issues' && !hold) this.maybeScheduleAutoConfirm(now);
    this.deps.publish(events);
    return { preflight: record, held };
  }

  /**
   * 开工预检有问题时你的回答：重新检查（提交后）；不需要这些文件照常开工；这个任务改用共享当前分支（只在节点开工前、
   * 项目用独立 worktree 时）。后两个和确认一起记下（谁在哪一端选的），可带意见；确认的权限由调用方先按远程审批等级核对。
   */
  async resolvePreflight(planId: string, expectedVersion: number, action: PreflightAction, via: Via = 'desktop', note?: string): Promise<PlanPreflightRecord> {
    const { store } = this.deps;
    const plan = store.plans.getPlan(planId);
    const preflight = store.plans.preflight(planId);
    if (!plan || !preflight) throw new CodedError('not_found', '计划不存在或没有开工预检');
    if (plan.version !== expectedVersion || plan.status !== 'proposed') throw new CodedError('conflict', '计划已被修改或已处理，请刷新');
    if (preflight.status !== 'issues' || preflight.choice) throw new CodedError('conflict', '开工预检没有要你选的了');
    if (action === 'recheck') return (await this.runPreflight(plan)).preflight;
    await this.confirm(planId, expectedVersion, note, via, action);
    return store.plans.preflight(planId)!;
  }

  /**
   * 简单计划（2026-11-26 已定）：项目开着「简单计划自动确认」时，排定在一小段时间后自动确认；这段时间里可以撤回，
   * 撤回后计划留在待确认。不马上确认是为了让撤回来得及：确认后节点立刻派单，就撤不回了。
   */
  private maybeScheduleAutoConfirm(plan: PlanRecord): PlanRecord {
    if (!this.eligible(plan)) return plan;
    const at = this.now() + (this.deps.autoConfirmDelayMs ?? P3_DEFAULTS.autoConfirmDelayMs);
    const { record, events } = this.deps.store.plans.setAutoConfirm(plan.id, plan.version, new Date(at).toISOString());
    this.deps.publish(events);
    this.arm(plan.id, at);
    return record;
  }

  private eligible(plan: PlanRecord): boolean {
    const { store } = this.deps;
    const task = store.tasks.getTask(plan.taskId);
    const workspace = task && store.tasks.getWorkspace(task.workspaceId);
    if (blocking(store.plans.preflight(plan.id))) return false;
    const nodes = store.plans.nodes(plan.id);
    if (!task || !workspace) return false;
    // 「交给助手看看」那一轮提的（审 0490f63 K1）、交接之后他还没说过话时提的（独立审查第 2 条）：永远要他确认，到点、重启后都按这里判
    if (handOverHoldsPlan(store, plan)) return false;
    // 只认他本人在桌面上或单聊里说的话开的那一轮提的，别的都等他确认
    if (!startedByUser(store, plan.proposedByRunId)) return false;
    // 从备份恢复之前提的（P6-02）：不自动开始
    if (beforeRestore(store, plan.createdAt)) return false;
    // 提出以后你改过的：到点、重新检查、重启后都不自动开始，等你确认改过的这一版
    if (store.plans.editedAt(plan.id)) return false;
    const roles = nodes.map((n) => n.role);
    // 你撤掉过的助手要加回来（AU-22）：要你点确认，不自动开始
    const readds = rolesToAdd(store, task.workspaceId, roles).some((a) => a.removedByYou);
    // 不改任何文件的计划：等你选「确认」还是「改成直接查」，不自动开始
    if (readds || writesNothing(store, task.workspaceId, roles)) return false;
    return workspace.autoPolicy.autoConfirmSimplePlans && plan.status === 'proposed' && isSimplePlan(nodes, task.status === 'draft');
  }

  private arm(planId: string, at: number): void {
    clearTimeout(this.timers.get(planId));
    const timer = setTimeout(() => {
      this.timers.delete(planId);
      this.fireAutoConfirm(planId).catch((error) => this.deps.log?.(`auto confirm ${planId} failed: ${(error as Error).message}`));
    }, Math.max(0, at - this.now()));
    // 不拖住进程退出：重启后由 start() 重新排定
    timer.unref?.();
    this.timers.set(planId, timer);
  }

  /** 到点：再核对一次（期间可能被改成带检查命令、关掉了开关、已手动处理），仍然满足才确认，并记一条自动处理决定。 */
  private async fireAutoConfirm(planId: string): Promise<void> {
    const { store } = this.deps;
    const plan = store.plans.getPlan(planId);
    if (!plan || plan.status !== 'proposed' || !plan.autoConfirmAt) return;
    if (!this.eligible(plan)) {
      // 不再满足：取消排定，留给你确认
      this.deps.publish(store.plans.setAutoConfirm(plan.id, plan.version, null).events);
      return;
    }
    try {
      await this.confirm(plan.id, plan.version, undefined, null);
    } catch (error) {
      // 正在确认的那一会儿你改了计划：没确认成，排定已经随那次修改取消，等你确认
      if (store.plans.editedAt(planId)) return;
      throw error;
    }
    const task = store.tasks.getTask(plan.taskId)!;
    const reason = '简单计划（只有 1 个节点、不带检查命令），按项目设置自动确认';
    this.deps.publish(store.autoDecisions.record({ workspaceId: task.workspaceId, taskId: task.id, planId: plan.id, subtaskId: null, kind: 'plan_auto_confirmed', reason }).events);
  }

  /** 撤回自动确认：只在还没确认时可以；计划留在待确认，记一条自动处理决定。 */
  withdrawAutoConfirm(planId: string, expectedVersion: number): void {
    const { store } = this.deps;
    const plan = store.plans.getPlan(planId);
    if (!plan) throw new CodedError('not_found', '计划不存在');
    if (plan.status !== 'proposed' || !plan.autoConfirmAt) throw new CodedError('conflict', '计划已经确认或没有排定自动确认，不能撤回');
    this.cancelAuto(plan, '你撤回了自动确认，计划留在待确认', expectedVersion);
  }

  /**
   * 确认（可带意见，交给协调助手）。草稿任务：先建任务集成分支（从项目当前 HEAD；确认因版本冲突失败时分支留着，下次复用），
   * 按节点建子任务，没有依赖的立即交给监管器。运行中的任务：按新旧两版对照替换节点，被作废的节点中断 Run，
   * 再让调度器按新的依赖推进一次。
   */
  async confirm(planId: string, expectedVersion: number, note?: string, via: Via | null = 'desktop', choice?: PreflightChoice): Promise<void> {
    const { store } = this.deps;
    const plan = store.plans.getPlan(planId);
    if (!plan) throw new CodedError('not_found', '计划不存在');
    if (plan.version !== expectedVersion || plan.status !== 'proposed') throw new CodedError('conflict', '计划已被修改或已处理，请刷新');
    // 老计划（2026-12-04 以前提的）里审阅助手当执行者：说清怎么办，不只报「计划不合法」
    if (store.plans.nodes(planId).some((n) => n.role === 'reviewer')) throw new CodedError('bad_request', OLD_REVIEWER_PLAN);
    validatePlan(store.plans.nodes(planId), this.specialistRoles());
    const task = store.tasks.getTask(plan.taskId)!;
    if (task.stopRequestedAt) throw new CodedError('conflict', '这个任务已经叫停，计划不能再确认');
    const preflight = await this.preflightGate(plan, task, choice);
    const shared = (choice ?? preflight?.choice) === 'shared';
    // 选了「这个任务改用共享当前分支」：按确认后的方式核对和建分支（方式由确认写进任务）
    const effective: TaskModeSource = shared && task.status === 'draft' ? { ...task, workspaceMode: 'current' } : task;
    this.assertSameWorkspace(effective, store.plans.nodes(planId));
    // 共享当前工作区：大家都在项目目录里，不建任务集成分支、不合并
    const current = modeOf(store, effective) === 'current';
    if (this.deps.integration && task.status === 'draft' && !current) await this.deps.integration.ensureBranch(task);
    // 计划里用到还没启用的助手：和确认在同一个事务里加上，记下因为这个任务（AU-22）
    const { record, events } = store.transaction(() => {
      const added = addRolesForTask(store, task.workspaceId, task.id, store.plans.nodes(planId).map((n) => n.role));
      const confirmed = store.plans.confirm(planId, expectedVersion, note?.trim() || null, via, choice);
      return { record: confirmed.record, events: [...added, ...confirmed.events] };
    });
    // 第一次确认时记下你的原话（含这次确认写的意见），之后审阅和测试按它验收（AU-00）
    recordPlanRequirement(store, task);
    this.deps.publish(events);
    for (const id of record.cancelled) this.deps.supervisor?.cancel(id);
    // 开工会（AU-13）：这版新加或改了的节点先挂起，开完会才派（派单时调度器按挂起跳过）
    this.deps.kickoff?.begin(store.plans.getPlan(planId)!, record.created, task.status === 'draft');
    for (const subtask of record.created) if (subtask.status === 'queued') this.deps.scheduler.dispatch(subtask.id);
    if (task.status !== 'draft') {
      this.deps.scheduler.advance(task.id);
      this.deps.publish(store.transaction(() => settleTask(store, task.id)));
    }
  }

  /**
   * 确认前核对开工预检。还在查（比如查到一半服务重启了）就当场再查一次；查出了问题：带着你的选择（照常开工 / 改用共享）
   * 就放行，没选就先重新查一次（你可能已经提交了），还有问题就不确认、说明怎么选。
   */
  private async preflightGate(plan: PlanRecord, task: TaskRecord, choice?: PreflightChoice): Promise<PlanPreflightRecord | undefined> {
    let preflight = this.deps.store.plans.preflight(plan.id);
    if (!blocking(preflight)) {
      if (choice) throw new CodedError('conflict', '开工预检没有要你选的了');
      return preflight;
    }
    if (preflight!.status === 'issues' && choice) {
      if (choice === 'shared' && !canShareTask(this.deps.store, task)) {
        throw new CodedError('bad_request', '这个任务的节点已经开工或已经在共享当前分支上，不能再改它的工作区方式');
      }
      return preflight;
    }
    ({ preflight } = await this.runPreflight(plan));
    if (preflight.status !== 'issues') return preflight;
    throw new CodedError('conflict', [...preflightLines(preflight.issues), PREFLIGHT_CHOICES].join('\n'));
  }

  /** 确认前改一个节点：先在副本上校验整份计划，通过才写入。排定了自动确认的一并取消，改过的计划等你确认。 */
  editNode(planId: string, expectedVersion: number, edit: PlanNodeEdit): void {
    const { store } = this.deps;
    const plan = store.plans.getPlan(planId);
    if (!plan) throw new CodedError('not_found', '计划不存在');
    if (plan.status !== 'proposed') throw new CodedError('conflict', '计划已确认或已处理，不能再改');
    const nodes = store.plans.nodes(planId).map((n) => {
      if (n.key !== edit.nodeKey) return n;
      if (edit.kind === 'executor') return { ...n, executor: edit.executor };
      if (edit.kind === 'check') return { ...n, checkCommand: edit.check, check: edit.check ?? undefined };
      return n;
    });
    if (edit.kind !== 'remove') validatePlan(nodes, this.specialistRoles());
    const task = store.tasks.getTask(plan.taskId)!;
    // 先写完再发事件：渠道收到「改过了」就换卡片，那时已经是「待确认」
    this.deps.publish(
      store.transaction(() => {
        const { record, events } = store.plans.editNode(planId, expectedVersion, edit);
        if (!record.autoConfirmAt) return events;
        return [
          ...events,
          ...store.plans.setAutoConfirm(planId, record.version, null).events,
          ...store.autoDecisions.record({ workspaceId: task.workspaceId, taskId: task.id, planId, subtaskId: null, kind: 'plan_auto_withdrawn', reason: '你改了计划，取消了自动确认，等你确认' }).events,
        ];
      }),
    );
    clearTimeout(this.timers.get(planId));
    this.timers.delete(planId);
  }

  reject(planId: string, expectedVersion: number, note?: string, via: Via = 'desktop'): void {
    if (!this.deps.store.plans.getPlan(planId)) throw new CodedError('not_found', '计划不存在');
    clearTimeout(this.timers.get(planId));
    this.timers.delete(planId);
    this.deps.publish(this.deps.store.plans.reject(planId, expectedVersion, note?.trim() || null, via).events);
  }
}
