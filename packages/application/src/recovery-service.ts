import type { PersistentEvent, RecoveryItem, RecoveryKind, RecoveryReport, RuntimeAdapter, StorePort, SubtaskRecord, TaskRecord, TurnCheck } from '@paldock/contracts';
import { runtimeErrorKind } from '@paldock/contracts';
import { quotaSaid, REASON, subtaskMachine } from '@paldock/domain';
import type { ProcessList } from '@paldock/platform';
import { realProcessOps, verdictAfterRestart, type ProcessOps } from './exit-check.js';
import { oldRunText, type OldRuns } from './old-runs.js';
import type { CoordinatorService } from './coordinator.js';
import { titleForModel } from './handover.js';
import type { IntegrationService } from './integration.js';
import { CORRECTION_PROMPT, resumePrompt } from './prompts.js';
import type { ReviewGate } from './review-gate.js';
import type { RunPlan } from './run-supervisor.js';
import { HOST_SOURCE } from './stop-service.js';
import type { TaskGraphScheduler } from './task-graph-scheduler.js';
import { moveSubtask, settleTask } from './transitions.js';
import { errorText } from './util.js';

export interface RecoveryDeps {
  store: StorePort;
  supervisor: {
    enqueue(subtaskId: string, plan: RunPlan): void;
    /** 正常退出后重开：收拾的这一会儿，这些任务里不是他点的先不起，收拾完取走。 */
    holdTasks(taskIds: readonly string[]): void;
    takeParked(): Map<string, RunPlan>;
    adoptCompleted(runId: string, finalMessage: string | null): void;
    /** 目录解开了，排着的再推一次。 */
    kick?(): void;
    /** 跑这次 Run 的执行器（与监管器选执行器的规则一致）。 */
    adapter(name: string): RuntimeAdapter | undefined;
  };
  scheduler: TaskGraphScheduler;
  gate: ReviewGate;
  integration?: IntegrationService;
  coordinator?: CoordinatorService;
  /** 重启前叫停的任务收拾完后，在提出它的对话里如实说一句（StopService.reportAfterRestart）。 */
  stops?: { reportAfterRestart(taskId: string, runIds: string[]): void };
  /** 开工会（AU-13）：还开着的接着走（交过问题的不再问）。 */
  kickoff?: { resume(): number; rehold(): void };
  /** 上次没退干净的执行器（P6-03）：被打断的先核实它和它跑的命令，都没了才续做。缺省时不核实（测试）。 */
  oldRuns?: OldRuns;
  /** 列进程（重启后核实叫停时追踪到的进程，测试替换）；缺省用 platform 的实现。重启后只核实、不补杀。 */
  processes?: ProcessOps;
  publish(events: PersistentEvent[]): void;
  log(message: string): void;
  now?: () => Date;
}

const STOPPED = '已叫停，重启后不再续做';
/** 上次是正常退出：停在那时候的事都不自己接着做，写上这一句等他点。 */
export const QUIT_STOPPED = '上次退出 PalDock 时停下了';

/**
 * 服务启动时收拾 P3 的中间状态（存储层的 interruptActiveWork 已先跑过）：计划节点被中断的 Run 按原生会话查实后
 * 补记、续做或重做；排队中被打断的节点重新排队；审阅中的节点用新会话重新审；没结束的合并补记、重做或交给人；
 * 唤醒放回队列；通知照常升级；最后调度器重新推进每个没结束的任务图。每一项写一条 recovery.performed 事件。
 * P1 / P2 的单子任务不在这里自动恢复，仍由用户在「待我处理」里选。
 *
 * 上次是正常退出的（quiet，0.6.0-p6.2）：只收拾不花额度的（合并补记、清理），要起执行器的一律不自己起：审阅停在
 * 「再审一次」，该放行的步骤停在「重新开始」，唤醒压着等他说话，开工会等他点。分不清是不是正常退出的按崩溃走。
 */
export class RecoveryService {
  private readonly items: RecoveryItem[] = [];
  /** 这次启动里还没轮到恢复的 Run：核实完当场解开的由 recover 接着做，resumeAfter 不重做。 */
  private readonly ahead = new Set<string>();
  private readonly now: () => Date;

  constructor(private readonly deps: RecoveryDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** 这次启动恢复了什么（桌面「待我处理」顶部列出）。 */
  report(): RecoveryItem[] {
    return [...this.items];
  }

  private record(kind: RecoveryKind, targetId: string, outcome: string, detail: string | null = null): void {
    this.deps.publish([this.deps.store.recordRecovery({ kind, targetId, outcome, detail })]);
    this.items.push({ kind, targetId, outcome, detail, at: this.now().toISOString() });
  }

  async recover(report: RecoveryReport, quiet = false): Promise<RecoveryItem[]> {
    if (!quiet) return this.recoverAll(report, false);
    this.deps.supervisor.holdTasks(this.deps.store.plans.openPlanTasks());
    try {
      return await this.recoverAll(report, true);
    } finally {
      // 重做的合并在后台跑，合完会放行下游：等它合完
      await this.deps.integration?.idle();
      await new Promise((resolve) => setImmediate(resolve));
      for (const [subtaskId, plan] of this.deps.supervisor.takeParked()) this.attempt(`park ${subtaskId}`, () => this.park(subtaskId, plan));
      // 上面这几件的事件也可能要叫醒协调助手：等它们记下来，再划线
      await new Promise((resolve) => setImmediate(resolve));
      this.deps.coordinator?.endQuiet();
    }
  }

  /** 收拾时本来要起的这一步：不起，停在他能点的地方。 */
  private park(subtaskId: string, plan: RunPlan): void {
    const { store } = this.deps;
    const subtask = store.tasks.getSubtask(subtaskId);
    // 开工会、答复轮不改步骤的状态，原来停在哪就在哪
    if (!subtask || plan.kickoff || plan.reply) return;
    if (plan.review) return void this.deps.gate.pauseReview(subtaskId, QUIT_STOPPED);
    if (subtask.status !== 'queued') return;
    const why = subtask.statusReason ? `${QUIT_STOPPED}；${subtask.statusReason}` : QUIT_STOPPED;
    // 和起不来时一样的走法：排队 → 执行中 → 阻塞，没有真的起 Run
    this.deps.publish(store.transaction(() => [...moveSubtask(store, subtask.id, 'running').events, ...moveSubtask(store, subtask.id, 'blocked', why).events, ...settleTask(store, subtask.taskId)]));
    this.record('queued', subtask.id, '没有自己接着做', '上次是正常退出：等你点');
  }

  private async recoverAll(report: RecoveryReport, quiet: boolean): Promise<RecoveryItem[]> {
    const { store, oldRuns } = this.deps;
    for (const run of report.interruptedRuns) this.ahead.add(run.id);
    // 先核实上次的执行器退了没有：没退干净的锁着目录，下面排队的、重新审阅的都等它
    await oldRuns?.check().catch((error) => this.deps.log(`old runs check failed: ${errorText(error)}`));
    // 合并先收拾：节点的成功与否决定后面的调度
    for (const item of (await this.deps.integration?.recover().catch((error) => (this.deps.log(`recover merges failed: ${errorText(error)}`), []))) ?? []) {
      this.record('merge', item.targetId, item.outcome, item.detail);
    }
    // 重启前叫停的任务先收拾（P4-21）：停止意图证明不能续做，它的 Run、节点都不再排队，唤醒作废；退出状态另行核实
    // 叫停时追踪到的进程按身份核实（只核实、不补杀）：先列一次进程，下面同步处理
    const processes = store.tasks.stopsToSettle().length > 0 ? await (this.deps.processes ?? realProcessOps).list() : ({ ok: false, reason: 'list_failed', detail: '没有要核实的任务' } as const);
    const handled = this.attempt('stops', () => this.settleStops(processes)) ?? new Set<string>();
    this.attempt('stopped messages', () => this.dropStoppedMessages());
    // 唤醒放回队列：后面哪一项出错都不影响主会话继续处理
    const wakes = this.attempt('wakes', () => this.deps.coordinator?.start(quiet) ?? []) ?? [];
    for (const wake of wakes) this.record('wake', wake.sessionId, '唤醒放回队列', wake.summary.slice(0, 200));
    for (const interrupted of report.interruptedRuns) {
      this.ahead.delete(interrupted.id);
      const run = store.runs.getRun(interrupted.id);
      const subtask = run && store.tasks.getSubtask(run.subtaskId);
      if (!run || !subtask?.planId || run.purpose !== 'work' || handled.has(subtask.id)) continue;
      handled.add(subtask.id);
      // 核实的这一会儿他自己点了「继续」「重新开始」或「放弃」：按他点的
      if (subtask.status !== 'blocked') continue;
      const lock = oldRuns?.get(run.id);
      if (lock) {
        this.record('run', subtask.id, '没有续做', `${oldRunText(lock)}。它停下以后接着做`);
        continue;
      }
      await this.recoverRun(run.id, subtask).catch((error) => this.deps.log(`recover run ${run.id} failed: ${errorText(error)}`));
    }
    // 他在核实时点的「继续」还排着：解开的那一下 resumeAfter 让给了这里，不推会一直排下去。
    // 等它推完再往下：他点的先于下面放行的别的步骤
    this.deps.supervisor.kick?.();
    await Promise.resolve();
    for (const { id, from } of report.blockedSubtasks) {
      const subtask = store.tasks.getSubtask(id);
      if (from !== 'queued' || handled.has(id) || !subtask?.planId || subtask.status !== 'blocked') continue;
      // 开工会还挂着的节点（AU-13）：回到排队，不派，开完会再派
      if (store.kickoffs.holding(subtask.taskId, id)) this.attempt(`rehold ${id}`, () => this.rehold(subtask));
      else this.attempt(`requeue ${id}`, () => this.requeueQueued(subtask));
    }
    const kickoffs = this.attempt('kickoffs', () => (quiet ? (this.deps.kickoff?.rehold(), 0) : (this.deps.kickoff?.resume() ?? 0))) ?? 0;
    if (kickoffs > 0) this.record('kickoff', 'kickoffs', '开工会接着开', `${kickoffs} 次开工会还没开完：交过问题的不再问，没交的重新问一轮`);
    this.attempt('reviews', () => this.restartReviews(quiet));
    // 在重新审阅之后：重走判定时派出的审阅不会再被上面重派一次
    this.attempt('gates', () => this.redoGates());
    const notices = store.coordinator.unescalatedNotices().length;
    if (notices > 0) this.record('notice', 'notices', '通知继续按升级规则外发', `${notices} 条还没在桌面看过`);
    this.attempt('reschedule', () => this.reschedule());
    oldRuns?.watch();
    return this.report();
  }

  /**
   * 上次的执行器退干净了（或者他看过、说没有在跑）：那一步还停在原处就照旧恢复；他自己选过重新开始、放弃的不再动。
   * resume 为 false（数据换过）时只解开，留给他选。
   */
  async resumeAfter(runId: string, resume: boolean): Promise<void> {
    const { store } = this.deps;
    if (this.ahead.has(runId)) return;
    const run = store.runs.getRun(runId);
    const subtask = run && store.tasks.getSubtask(run.subtaskId);
    if (resume && subtask?.planId && subtask.status === 'blocked' && run?.status === 'interrupted' && run.purpose === 'work' && store.runs.latestRun(subtask.id)?.id === runId && !store.tasks.getTask(subtask.taskId)?.stopRequestedAt) {
      await this.recoverRun(runId, subtask).catch((error) => this.deps.log(`recover run ${runId} failed: ${errorText(error)}`));
    }
    this.deps.supervisor.kick?.();
  }

  /**
   * 重启前叫停的任务（P4-21）：叫停时还活着（exit_state = pending）、这次被重启打断的 Run 记为取消，没结束的节点一律取消，任务按节点结算，
   * 排着的唤醒作废——一律不续做、不重新排队。退出状态按叫停时的进程快照逐个核实身份（P4-21 补强）：
   * 采集完整且全部已退出才记「已退出」；没有快照（重启发生在快照落库之前、旧数据）时，主进程已退出也只记
   * 「主进程已退出，子进程状态待核实」。重启后只核实、不补杀，也不补说「已停止」。
   * 返回这些任务的子任务（后面的续做、重新排队都跳过它们）。
   */
  private settleStops(processes: ProcessList): Set<string> {
    const { store } = this.deps;
    const skip = new Set<string>();
    for (const task of store.tasks.stopsToSettle()) {
      const subtasks = store.tasks.listSubtasks(task.id);
      // 先记下来：这个任务的收拾即使出错，后面的续做、重新排队也照样跳过它们
      for (const s of subtasks) skip.add(s.id);
      this.attempt(`stop ${task.id}`, () => this.settleStop(task, subtasks, processes));
    }
    return skip;
  }

  /** 一个叫停的任务：等核实退出的 Run 按 PID 核实（这次被重启打断的记为取消），没结束的节点取消，任务结算，唤醒作废。 */
  private settleStop(task: TaskRecord, subtasks: SubtaskRecord[], processes: ProcessList): void {
    const { store } = this.deps;
    const checked: string[] = [];
    const events = store.transaction(() => {
      const out: PersistentEvent[] = [];
      for (const subtask of subtasks) {
        for (const { run } of store.runs.runDetails(subtask.id, { messages: false })) {
          if (run.exitState !== 'pending') continue;
          if (run.status === 'interrupted') out.push(...store.runs.transitionRun(run.id, run.version, 'cancelled', STOPPED, 'stopped').events);
          const verdict = verdictAfterRestart(store.runs.getExitTree(run.id), { pid: run.pid, startedAt: run.rootStartedAt }, processes);
          out.push(...store.runs.setExitState(run.id, verdict.state, verdict.note, verdict.tracked));
          checked.push(run.id);
        }
        const current = store.tasks.getSubtask(subtask.id)!;
        if (!subtaskMachine.isTerminal(current.status)) out.push(...store.tasks.transitionSubtask(current.id, current.version, 'cancelled', STOPPED).events);
      }
      return [...out, ...settleTask(store, task.id, STOPPED), ...store.coordinator.dropTaskWakes(task.id, '任务已叫停')];
    });
    if (events.length === 0) return;
    this.deps.publish(events);
    const unverified = checked.filter((id) => store.runs.getRun(id)?.exitState === 'unverified').length;
    this.record('stop', task.id, '叫停的任务不续做', checked.length > 0 ? `核实了 ${checked.length} 个执行的退出：${checked.length - unverified} 个已退出，${unverified} 个待核实` : null);
    this.deps.stops?.reportAfterRestart(task.id, checked);
  }

  /**
   * 重启前正在处理他的一句话，那句话建出来的任务已经被他叫停了：不再处理，在那个对话里说一声。
   * 不放回队列和说的那一句同一事务：再断一次也不会既没处理又没说。
   */
  private dropStoppedMessages(): void {
    const { store } = this.deps;
    const dropped: { sessionId: string; titles: string }[] = [];
    const events = store.transaction(() => {
      const { record, events: out } = store.coordinator.dropStoppedMessages();
      for (const { wake, tasks } of record) {
        const titles = tasks.map((t) => `「${titleForModel(store, t)}」`).join('、');
        store.audit.append('host', 'wake.dropped_stopped', wake.sessionId, `wake:${wake.id} tasks:${tasks.map((t) => t.id).join(',')}`.slice(0, 500));
        out.push(...store.messages.append(wake.sessionId, 'system', `PalDock 重启过。你叫停了${titles}，那句话没有再处理，需要的话再说一次。`, null, null, HOST_SOURCE).events);
        dropped.push({ sessionId: wake.sessionId, titles });
      }
      return out;
    });
    if (events.length === 0) return;
    this.deps.publish(events);
    for (const { sessionId, titles } of dropped) this.record('wake', sessionId, '那句话没有再处理', `它建的${titles}已经叫停`.slice(0, 200));
  }

  /** 每一项单独兜底：一项出错只记日志，不打断其余的恢复。 */
  private attempt<T>(what: string, fn: () => T): T | undefined {
    try {
      return fn();
    } catch (error) {
      this.deps.log(`recover ${what} failed: ${errorText(error)}`);
      return undefined;
    }
  }

  /** 计划节点被中断的工作 Run：按原生 thread + turn 查实。 */
  private async recoverRun(runId: string, subtask: SubtaskRecord): Promise<void> {
    const { store } = this.deps;
    const run = store.runs.getRun(runId)!;
    const adapter = this.deps.supervisor.adapter(run.runtime);
    const check: TurnCheck =
      adapter && run.nativeThreadId && run.nativeTurnId
        ? await adapter.checkTurn(run.nativeThreadId, run.nativeTurnId).catch((): TurnCheck => ({ status: 'not_found' }))
        : { status: 'not_found' };
    switch (check.status) {
      case 'completed':
        this.deps.supervisor.adoptCompleted(run.id, check.finalMessage);
        return this.record('run', subtask.id, '补记结果', '重启后核对到这一轮已经完成，照常收集证据并验收');
      case 'failed': {
        const kind = check.kind ?? runtimeErrorKind(check.message);
        // 重启后才读到：原文里的「5pm 恢复」按那一轮的时候算，不按现在
        const reason = REASON.runFailed(run.runtime, kind, check.message, quotaSaid(kind, check.message, { at: new Date(run.startedAt) }));
        this.deps.publish(store.runs.transitionRun(run.id, run.version, 'failed', reason, `run_${kind}`).events);
        return this.record('run', subtask.id, '记为失败', reason);
      }
      default: {
        const resume = run.nativeThreadId ? { threadId: run.nativeThreadId, resumesRunId: run.id } : undefined;
        this.requeue(subtask, resume ? '重启前没做完，按原会话续做' : '重启前没做完，重新开始', resume);
      }
    }
  }

  /**
   * 排队中被重启打断的节点重新排队。打断并纠偏之后、新一轮还没起来时重启的（AU-09 第 6 条：上一轮干活的 Run 记了取消、
   * 纠偏那句还排着）：续用被打断那一轮的会话，提示词同纠偏后新开的那一轮，纠偏原话照样在开工时带上；其余用新会话重派。
   */
  private requeueQueued(subtask: SubtaskRecord): void {
    const { store } = this.deps;
    const latest = store.runs.latestRun(subtask.id);
    const correcting = store.mentions.open().some((m) => m.subtaskId === subtask.id && m.via === 'interrupt' && m.status === 'queued');
    if (correcting && latest?.status === 'cancelled' && latest.nativeThreadId) {
      const resume = { threadId: latest.nativeThreadId, resumesRunId: latest.id };
      return this.requeue(subtask, '打断并纠偏后还没开新一轮就被重启打断：续用被打断那一轮的会话，重新排队', resume, CORRECTION_PROMPT);
    }
    this.requeue(subtask, '排队中被重启打断，重新排队');
  }

  /** 阻塞 → 排队，交给监管器：有原生会话就续做，否则按节点的提示词重新开始。 */
  private requeue(subtask: SubtaskRecord, outcome: string, resume?: { threadId: string; resumesRunId: string }, resumeWith?: string): void {
    const { store } = this.deps;
    this.deps.publish(
      store.transaction(() => [...store.tasks.transitionSubtask(subtask.id, subtask.version, 'queued').events, ...settleTask(store, subtask.taskId)]),
    );
    const prompt = resume ? (resumeWith ?? resumePrompt(subtask.goal)) : this.deps.scheduler.promptFor(store.tasks.getSubtask(subtask.id)!);
    this.deps.supervisor.enqueue(subtask.id, { prompt, ...(resume ?? {}), ...(resumeWith ? { continues: true } : {}), origin: 'restart' });
    this.record('queued', subtask.id, outcome);
  }

  /** 开工会挂着的节点：阻塞 → 排队，等开工会开完由它派。 */
  private rehold(subtask: SubtaskRecord): void {
    const { store } = this.deps;
    this.deps.publish(store.transaction(() => [...store.tasks.transitionSubtask(subtask.id, subtask.version, 'queued').events, ...settleTask(store, subtask.taskId)]));
    this.record('queued', subtask.id, '开工会还没开完，回到排队等开工');
  }

  /** 审阅中的节点（审阅 Run 已被中断）：新的独立会话重新审。 */
  private restartReviews(quiet: boolean): void {
    for (const subtask of this.deps.store.tasks.subtasksInReview()) {
      if (quiet) this.attempt(`review ${subtask.id}`, () => this.deps.gate.pauseReview(subtask.id, QUIT_STOPPED));
      else if (this.attempt(`review ${subtask.id}`, () => this.deps.gate.restartReview(subtask.id))) this.record('review', subtask.id, '用新会话重新审阅');
    }
  }

  /** 交付了、还没过闸门的步骤：重走一次判定，仍没结论的交给你。 */
  private redoGates(): void {
    for (const subtask of this.deps.store.tasks.deliveredBeforeGate()) {
      const outcome = this.attempt(`gate ${subtask.id}`, () => this.deps.gate.redoGate(subtask.id));
      if (outcome) this.record('review', subtask.id, outcome === 'gated' ? '重启后重新判定交付' : '重启后判定不了，交给你');
    }
  }

  /** 每个没结束的计划任务重新推进一次，把就绪的节点交给监管器。 */
  private reschedule(): void {
    for (const taskId of this.deps.store.plans.openPlanTasks()) {
      const released = this.deps.scheduler.advance(taskId);
      if (released.length > 0) this.record('schedule', taskId, '重新推进任务图', `放行 ${released.length} 个节点`);
    }
  }
}
