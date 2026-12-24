import type { AutoDecisionKind, PersistentEvent, RunRecord, RunResultRecord, StorePort, SubtaskRecord, TaskRecord } from '@paldock/contracts';
import { AgentRole, CodedError } from '@paldock/contracts';
import { HOSTED_PENDING, type HostedProcessRecord } from '@paldock/contracts';
import { checkFailedText, gateAfterReview, gateAfterWork, MAX_IDLE_ROUNDS, NO_PROGRESS, P1_DEFAULTS, REASON, runMachine } from '@paldock/domain';
import { commandLine, hostedGate, type HostedGate } from './hosted-processes.js';
import { outputTail, readCheckOutput } from './check-output.js';
import { checkReworkPrompt, HANDOFF_NUDGE_PROMPT, hostedReviewBlock, reviewPrompt, reviewReworkPrompt } from './prompts.js';
import { memberPreferenceBlock } from './preference-layer.js';
import { evalOn } from './coordinator-eval.js';
import { handoffCard } from './handoff-card.js';
import { unseenSince, waitingFor } from './requirement-change.js';
import { REVIEW_COPY_CHANGED, REVIEW_COPY_ESCAPED } from './review-copy.js';
import { basisOf } from './requirements.js';
import { idleTail } from './run-limits.js';
import { nearlySame, type RunPlan } from './run-supervisor.js';
import { handoffOf, nodeOf, nodeTitle } from './task-graph-scheduler.js';
import { roleName } from './task-service.js';
import { settleTask } from './transitions.js';
import { errorText, MicroBatch } from './util.js';

/** 按项目设置的隔离方式，这个角色会不会改东西（只读角色没有改动要审，交付直接通过）。 */
export const writableRole = (store: StorePort, workspaceId: string, role: string): boolean => store.projectSettings.role(workspaceId, role).isolation !== 'readonly';

/** 项目设置里勾了这个角色跳过审阅（范围和检查都过了直接合并）。 */
export const skipsReview = (store: StorePort, workspaceId: string, role: string): boolean =>
  (store.tasks.getWorkspace(workspaceId)?.autoPolicy.skipReviewRoles as readonly string[] | undefined)?.includes(role) ?? false;

export interface ReviewGateDeps {
  store: StorePort;
  supervisor: { enqueue(subtaskId: string, plan: RunPlan): void };
  publish(events: PersistentEvent[]): void;
  log(message: string): void;
  /** 通过后合进任务集成分支，合并成功才算子任务成功（没有集成分支的任务由它直接记成功）。 */
  integration: { merge(subtaskId: string): Promise<void> };
  limits?: { maxAutoReworks?: number };
  /** 数据目录：检查没过自动退回时读检查输出的末尾（4.7 第 1 条）；不给时退回说明里不带输出。 */
  dataRoot?: string;
  /** 开工会（AU-13）的开工说明：跟在验收依据后面，只作参考。延后取。 */
  kickoff?: () => { reviewBlock(subtask: SubtaskRecord): string | undefined } | undefined;
  /** 更正后重新核对（决定 86）：先跑这一步的检查命令，没过返回原因；没有检查命令或通过返回 undefined。 */
  recheck?: (subtask: SubtaskRecord) => Promise<string | undefined>;
  /** 复核没过、交给你时记时间线（决定 86，RequirementReviewService.note；开始重新核对由发起的一方记，它知道是谁定的）。 */
  noteReview?: (subtask: SubtaskRecord, step: 'failed' | 'to_user', reason: string) => void;
}

/** 重新核对没过（决定 86）：不回滚、不自动返工，交给你；下游照常继续。 */
export const REVERIFY_FAILED = (why: string) => `按现在的要求重新核对没通过（${why}）：不回滚、不自动返工，交给你决定；下游照常继续`;

const REVIEWER: AgentRole = 'reviewer';

/** 没交结论、宿主追问一次（评估开关后）：节点上的说明和自动处理记录。 */
export const NUDGE_NOTE = '这一轮结束时没有交接（submit_result），PalDock 在同一个会话里追问了一次';

/** 一次交付有没有东西：有改动（改动统计；没改动时提交号就是基线，不算）或交了交接（submit_result；只有最后一句话不算，被拒时它只是在说没做成）。 */
const produced = (result: RunResultRecord | undefined, handoff: string | undefined): boolean => !!(result?.diffStat?.trim() || handoff?.trim());

/**
 * 计划节点的验收闸门，事件驱动（与调度器一样在下一个微任务里处理，不在别人的事务里写库）：
 * - 工作 Run 的证据收好（run.result_collected）→ 越界或检查没通过交给人；否则可写角色交给审阅助手，只读角色直接通过；
 * - 审阅 Run 结束（run.status_changed 到终态）→ 按审阅助手经 MCP 交的结论通过、退回重做或交给人。
 * 规则在 domain 的 gateAfterWork / gateAfterReview；这里只读状态、写结论、派审阅和返工的 Run。
 * 所有写入带读到的版本，子任务已被别处改动（取消、人工覆盖）时不处理。
 */
export class ReviewGate {
  private readonly batch: MicroBatch<{ kind: 'work' | 'review'; runId: string }>;
  private readonly maxAutoReworks: number;
  /**
   * 判了通过、但它或它的上游有 @ 还在等判定（AU-10）的节点：按节点记下是哪一次判定，判定完（mention.changed）重走一次。
   * 只在内存里：重启后交付还没过闸门的由 redoGate 重走，审阅中的由 restartReview 重审，同样会再等一次。
   */
  private readonly held = new Map<string, { kind: 'work' | 'review'; runId: string }>();

  constructor(private readonly deps: ReviewGateDeps) {
    this.maxAutoReworks = deps.limits?.maxAutoReworks ?? P1_DEFAULTS.maxAutoReworks;
    this.batch = new MicroBatch(
      ({ kind, runId }) => (kind === 'work' ? this.afterWork(runId) : this.afterReview(runId)),
      deps.log,
      'gate',
      ({ kind, runId }) => `${kind} ${runId}`,
    );
  }

  /** 判了通过、但它或它的上游还有 @ 等判定，先扣着没放行（只读）。 */
  isHeld(subtaskId: string): boolean {
    return this.held.has(subtaskId);
  }

  onEvents(events: readonly PersistentEvent[]): void {
    for (const event of events) {
      if (event.type === 'run.result_collected') this.batch.add({ kind: 'work', runId: event.aggregateId });
      // 这一轮起的常驻进程核实完了（AU-14）：之前先没判的交付接着判；还没交付的 afterWork 里会跳过
      else if (event.type === 'process.changed' && !(HOSTED_PENDING as readonly string[]).includes(event.payload.status)) this.batch.add({ kind: 'work', runId: event.payload.runId });
      else if (event.type === 'mention.changed') this.releaseHeld(event.payload.taskId);
      else if (event.type === 'run.status_changed' && runMachine.isTerminal(event.payload.to)) {
        const run = this.deps.store.runs.getRun(event.aggregateId);
        if (run?.purpose === 'review') this.batch.add({ kind: 'review', runId: run.id });
      }
    }
  }

  /** 节点子任务刚交付（review、还没过闸门），且这次 Run 是它最新的工作 Run。 */
  private freshDelivery(run: RunRecord): SubtaskRecord | undefined {
    const subtask = this.deps.store.tasks.getSubtask(run.subtaskId);
    if (!subtask?.planId || subtask.status !== 'review' || subtask.gateStage !== null) return undefined;
    return this.deps.store.runs.latestRun(subtask.id)?.id === run.id ? subtask : undefined;
  }

  afterWork(runId: string): void {
    const { store } = this.deps;
    const run = store.runs.getRun(runId);
    const subtask = run && this.freshDelivery(run);
    const result = subtask && store.runs.getResult(runId);
    if (!subtask || !result) return;
    // 这一轮起了长任务、还没叫醒过成员（AU-14）：交付先不判，节点等长任务结束；结束后调度器叫醒成员一次，那一轮再判
    if (store.processes.jobsWaiting(subtask.id).length > 0) return this.holdForJobs(subtask);
    // 交接时要你做事（E1 needsUser）：不判未达成、不判卡住，节点等你；你回了开新一轮（UserActionService.answerNode）
    const asked = store.userActions.openOfSubtask(subtask.id).filter((a) => a.runId === runId);
    if (asked.length > 0) return this.holdForUser(subtask, asked.map((a) => `「${a.title}」`).join('、'));
    // 这一轮要宿主启动的常驻进程还在等审批或在核实（AU-14）：先不判，核实完由 process.changed 再进来
    if (this.hostedOf(runId).pending) return;
    const role = AgentRole.safeParse(subtask.role);
    const task = store.tasks.getTask(subtask.taskId)!;
    if (this.nudgeHandoff(task, subtask, run!)) return;
    const evidence = this.withNudged(run!, result);
    const writable = writableRole(store, task.workspaceId, subtask.role);
    const decision = gateAfterWork({
      outOfScope: evidence.outOfScope ?? [],
      checkStatus: evidence.checkStatus,
      prepareStatus: evidence.prepareStatus,
      writable,
      deniedByHost: this.deniedByHost(subtask.id),
      produced: produced(evidence, store.runs.getHandoff(runId)?.summary),
      ...this.goalReport(runId),
      checkExitCode: evidence.checkExitCode,
      checkSeconds: evidence.checkDurationMs === null ? null : Math.round(evidence.checkDurationMs / 1000),
      ...this.reworkHistory(subtask.id),
    });
    // 连着几轮没有新改动也没有新结论（run_limits）：再退回、再审都是原地转，停下来交给你
    if (evalOn('run_limits') && decision.outcome !== 'passed' && !(decision.outcome === 'human' && decision.kind === 'unmet') && idleTail(store, subtask.id, nearlySame) >= MAX_IDLE_ROUNDS) {
      const said = store.runs.getHandoff(runId)?.summary;
      const reason = `${NO_PROGRESS}${decision.outcome === 'review' ? '' : `：${decision.reason}`}${said ? `。它上一轮说：${said.slice(0, 300)}` : ''}`;
      return this.deps.publish(store.tasks.setGateStage(subtask.id, subtask.version, 'human', { stage: 'check', outcome: 'human', runId, reason, kind: 'stuck' }).events);
    }
    switch (decision.outcome) {
      case 'rework':
        return this.reworkAfterCheck(task, subtask, run!, evidence, decision.reason);
      case 'human':
        return this.deps.publish(store.tasks.setGateStage(subtask.id, subtask.version, 'human', { stage: 'check', outcome: 'human', runId, reason: decision.reason, kind: decision.kind }).events);
      case 'passed':
        return this.pass(task, subtask, { stage: 'check', runId, reason: REASON.readOnly }, 'skip_review', `${REASON.readOnly}，直接通过`);
      case 'review': {
        // 项目设置里勾了这个角色跳过审阅：范围和检查都过了，直接合并，记一条
        if (role.success && skipsReview(store, task.workspaceId, role.data)) {
          const why = `项目设置跳过「${store.agents.getProfile(role.data)?.displayName ?? role.data}」的审阅；交付在范围内、检查通过`;
          return this.pass(task, subtask, { stage: 'check', runId, reason: '按项目设置跳过审阅' }, 'skip_review', why);
        }
        const { record, events } = store.tasks.setGateStage(subtask.id, subtask.version, 'review', { stage: 'check', outcome: 'passed', runId });
        this.deps.publish(events);
        return this.startReview(record, run!, evidence);
      }
    }
  }

  /**
   * 重启恢复：计划里的步骤交付了、还没过闸门（进程在交付和闸门判定之间结束，或判定中途出错）。重走一次 afterWork
   * （freshDelivery 保证只处理还没判定的这次交付）；已经通过、合并已经开始的不管（合并有自己的恢复）。
   * 重走后仍没有结论的交给你并写明原因，这样它会出现在待我处理里，不会既卡住又看不见。
   * 返回 gated（重新判定了）、human（交给你）或 undefined（不是这种情况）。
   */
  redoGate(subtaskId: string): 'gated' | 'human' | undefined {
    const { store } = this.deps;
    const subtask = store.tasks.getSubtask(subtaskId);
    if (!subtask?.planId || subtask.status !== 'review' || subtask.gateStage !== null) return undefined;
    const work = store.runs.latestRun(subtask.id);
    const result = work && store.runs.getResult(work.id);
    if (result?.commitSha && store.merges.latestOf(subtask.id)?.sourceSha === result.commitSha) return undefined;
    // 这一轮要宿主启动的常驻进程还在等审批或核实（AU-14，启动审批重启后还在）：不算丢了，核实完闸门照常接着判
    if (work && result && this.hostedOf(work.id).pending) return 'gated';
    if (work && result) this.afterWork(work.id);
    const now = store.tasks.getSubtask(subtaskId)!;
    if (now.status !== 'review' || now.gateStage !== null || (result?.commitSha && store.merges.latestOf(now.id)?.sourceSha === result.commitSha)) return 'gated';
    const reason = result ? REASON.gateLost : REASON.resultLost;
    this.deps.publish(store.tasks.setGateStage(now.id, now.version, 'human', { stage: 'check', outcome: 'human', runId: work?.id ?? '', reason, kind: 'stuck' }).events);
    return 'human';
  }

  /** 重启恢复：审阅中的节点（审阅 Run 已被中断）用新的独立会话重新审阅同一次交付。 */
  restartReview(subtaskId: string): boolean {
    const { store } = this.deps;
    const subtask = store.tasks.getSubtask(subtaskId);
    if (subtask?.status !== 'review' || subtask.gateStage !== 'review') return false;
    const work = store.runs.latestRun(subtask.id);
    const result = work && store.runs.getResult(work.id);
    if (!work || !result) return false;
    this.startReview(subtask, work, result);
    return true;
  }

  /** 每轮审阅一个新的审阅助手会话（不沿用开发助手的会话和上下文），执行器按审阅角色的设置。 */
  private startReview(subtask: SubtaskRecord, work: RunRecord, result: RunResultRecord): void {
    const { store } = this.deps;
    const node = nodeOf(store, subtask) ?? { title: subtask.goal.slice(0, 40), goal: subtask.goal, paths: [] };
    const session = store.tasks.createSession(REVIEWER);
    const task = store.tasks.getTask(subtask.taskId)!;
    const prompt = reviewPrompt(
      node,
      { commitSha: result.commitSha, baseCommit: subtask.baseCommit ?? 'HEAD', diffStat: result.diffStat, handoff: handoffOf(store, work.id), ...(evalOn('handoff_card') ? { card: handoffCard(store, subtask) } : {}) },
      // 验收依据在前、按它判；开工说明在后只作参考（AU-13）
      [basisOf(store, task, subtask.id), this.deps.kickoff?.()?.reviewBlock(subtask), hostedReview(store.processes.ofRun(work.id)), memberPreferenceBlock(store, task.workspaceId, 'review')].filter(Boolean).join('\n\n'),
    );
    this.deps.supervisor.enqueue(subtask.id, { prompt, review: { sessionId: session.id, role: REVIEWER } });
  }

  afterReview(reviewRunId: string): void {
    const { store } = this.deps;
    const review = store.runs.getRun(reviewRunId);
    const subtask = review && store.tasks.getSubtask(review.subtaskId);
    if (!review || !subtask || subtask.status !== 'review' || subtask.gateStage !== 'review') return;
    const verdict = store.runs.reviewOf(review.id);
    const decision = gateAfterReview({
      verdict,
      failure: review.status === 'succeeded' ? undefined : (review.failureReason ?? review.status),
      // 这次的退回已经记进去了，之前的轮数要减掉它
      ...this.reworkHistory(subtask.id, verdict?.decision === 'rework'),
      deniedByHost: this.deniedByHost(subtask.id),
      produced: this.workProduced(subtask.id),
      ...this.goalReport(store.runs.latestRun(subtask.id)?.id),
    });
    const task = store.tasks.getTask(subtask.taskId)!;
    // 审阅在副本里改了已跟踪的文件（review_copy）：它看到的可能已经不是交付本身，通过不自动采纳，交给你
    const copyTouched = decision.outcome === 'passed' ? this.copyTouchedTracked(review.id) : undefined;
    if (copyTouched !== undefined) {
      const reason = `审阅助手通过了，但它在副本里改了已跟踪的文件，看到的可能已经不是这次交付：${copyTouched}。通过结论不自动采纳，请你看一下`;
      return this.deps.publish(store.tasks.setGateStage(subtask.id, subtask.version, 'human', { stage: 'review', outcome: 'human', runId: review.id, reason, kind: 'stuck' }).events);
    }
    // 审阅期间副本外面有不该变的文件变了：交付可能已经被动过，通过不自动采纳，交给你
    const escaped = evalOn('review_copy') && decision.outcome === 'passed' ? store.audit.ofActor(`run:${review.id}`, REVIEW_COPY_ESCAPED).find((e) => e.result.includes(':touched:')) : undefined;
    if (escaped) {
      const reason = `审阅助手通过了，但审阅期间副本外面有文件变了：${escaped.target ?? '（没有记下文件名）'}。可能是审阅的命令写到了外面，也可能是你自己改的。通过结论不自动采纳，请你看一下`;
      return this.deps.publish(store.tasks.setGateStage(subtask.id, subtask.version, 'human', { stage: 'review', outcome: 'human', runId: review.id, reason, kind: 'stuck' }).events);
    }
    switch (decision.outcome) {
      case 'passed':
        return this.pass(task, subtask, { stage: 'review', runId: review.id }, 'review_passed', `审阅助手通过${verdict?.note ? `：${verdict.note}` : ''}`);
      case 'human':
        return this.deps.publish(
          store.tasks.setGateStage(subtask.id, subtask.version, 'human', { stage: 'review', outcome: 'human', runId: review.id, reason: decision.reason, kind: decision.kind }).events,
        );
      case 'rework':
        // 更正后重新核对的退回（决定 86）：不自动返工，交给你
        if (this.reverifying(subtask.id)) return this.reverifyFailed(subtask, review.id, decision.reason);
        this.recordDecision(task, subtask, 'review_rework', `审阅助手自动退回：${decision.reason}`);
        return this.rework(subtask, { stage: 'review', runId: review.id, reason: decision.reason }, `审阅退回：${decision.reason}`, reviewReworkPrompt(subtask.goal, decision.reason));
    }
  }

  /**
   * 这次工作 Run 的目标达成情况：自报的（AU-00 必填，没达成带交接摘要；没交接或没填算缺），
   * 加上宿主核实的这一轮起的常驻进程（AU-14，没达成带原因）。
   */
  private goalReport(runId: string | undefined): { goalUnmet?: string; goalMissing?: boolean; hostUnmet?: string } {
    if (runId === undefined) return { goalMissing: true };
    const hosted = this.hostedOf(runId);
    const host = !hosted.pending && hosted.unmet ? { hostUnmet: hosted.unmet.slice(0, 600) } : {};
    const handoff = this.deps.store.runs.getHandoff(runId);
    if (handoff?.goalMet === false) return { ...host, goalUnmet: handoff.summary.slice(0, 400) };
    return handoff?.goalMet === true ? host : { ...host, goalMissing: true };
  }

  /** 闸门对照的托管进程（AU-14）：这一轮起的常驻进程，加这个节点起的长任务（长任务的结论在叫醒后的那一轮判）。 */
  private hostedOf(runId: string): HostedGate {
    const { store } = this.deps;
    const run = store.runs.getRun(runId);
    const jobs = run ? store.processes.ofSubtask(run.subtaskId).filter((p) => p.kind === 'job') : [];
    return hostedGate([...store.processes.ofRun(runId).filter((p) => p.kind === 'service'), ...jobs]);
  }

  /** 等长任务结束（AU-14）：交付后节点转等待，不占会话、不花额度；任务状态照常推导。 */
  private holdForJobs(subtask: SubtaskRecord): void {
    const { store } = this.deps;
    const names = store.processes.jobsWaiting(subtask.id).map((j) => `「${j.name}」`).join('、');
    this.deps.publish(store.transaction(() => [...store.tasks.transitionSubtask(subtask.id, subtask.version, 'waiting_dependency', `等长任务结束：${names}`).events, ...settleTask(store, subtask.taskId)]));
  }

  /** 等你做事（E1）：交付后节点转等待，不占会话；任务里写「等你」。 */
  private holdForUser(subtask: SubtaskRecord, titles: string): void {
    const { store } = this.deps;
    this.deps.publish(store.transaction(() => [...store.tasks.transitionSubtask(subtask.id, subtask.version, 'waiting_dependency', `等你：${titles}`).events, ...settleTask(store, subtask.taskId)]));
  }

  /**
   * 工作轮正常结束却没交 submit_result（评估开关后，监督线程 2026-12-10）：在同一个原生会话里追一句让它交，每个工作轮最多一次，
   * 追问的那一轮不再追。追问那一轮仍然没交，按现在的规矩交给你。记一条审计（handoff.nudge）和一条自动处理记录。
   * 要你做事、等长任务、等常驻进程核实的交付在前面已经分走了，不会走到这里。
   */
  private nudgeHandoff(task: TaskRecord, subtask: SubtaskRecord, run: RunRecord): boolean {
    const { store } = this.deps;
    if (!evalOn('team_finish') || !run.nativeThreadId || store.runs.getHandoff(run.id)) return false;
    if (this.nudged(run.id) || (run.resumesRunId !== null && this.nudged(run.resumesRunId))) return false;
    store.audit.append(`run:${run.id}`, 'handoff.nudge', subtask.id, 'sent');
    this.recordDecision(task, subtask, 'review_rework', NUDGE_NOTE);
    this.deps.publish(store.transaction(() => [...store.tasks.transitionSubtask(subtask.id, subtask.version, 'queued', NUDGE_NOTE).events, ...settleTask(store, subtask.taskId)]));
    this.deps.supervisor.enqueue(subtask.id, { prompt: HANDOFF_NUDGE_PROMPT, threadId: run.nativeThreadId, continues: true, resumesRunId: run.id, origin: 'gate' });
    return true;
  }

  private nudged(runId: string): boolean {
    return this.deps.store.audit.ofActor(`run:${runId}`, 'handoff.nudge', 1).length > 0;
  }

  /**
   * 追问那一轮只交接：判的是上一轮的交付。共享当前分支时每一轮按自己开工时的快照比，上一轮的改动不在这一轮里，
   * 所以越界的文件合在一起，改动统计这一轮没有时用上一轮的。不是追问那一轮的原样返回。
   */
  private withNudged(run: RunRecord, result: RunResultRecord): RunResultRecord {
    if (run.resumesRunId === null || !this.nudged(run.resumesRunId)) return result;
    const before = this.deps.store.runs.getResult(run.resumesRunId);
    if (!before) return result;
    const outOfScope = [...new Set([...(before.outOfScope ?? []), ...(result.outOfScope ?? [])])];
    return { ...result, outOfScope, diffStat: result.diffStat?.trim() ? result.diffStat : before.diffStat };
  }

  /**
   * 审阅副本里改了或删了已跟踪的文件（review_copy 的审计，run-supervisor 在这一轮记成成功之前记下）：返回文件名那一段；
   * 没改、只新建了文件、不在副本里审阅的返回 undefined。比不出来（tracked:unknown）也算改了。
   */
  private copyTouchedTracked(reviewRunId: string): string | undefined {
    const entry = this.deps.store.audit.ofActor(`run:${reviewRunId}`, REVIEW_COPY_CHANGED).at(-1);
    if (!entry || /:tracked:0(?::|$)/.test(entry.result)) return undefined;
    return entry.target ?? '（没有记下文件名）';
  }

  /** 最近一次工作 Run 有没有产出（改动或交接说明）。 */
  private workProduced(subtaskId: string): boolean {
    const { store } = this.deps;
    const work = store.runs.latestRun(subtaskId);
    return !!work && produced(store.runs.getResult(work.id), store.runs.getHandoff(work.id)?.summary);
  }

  /** 最近一次工作 Run 里被 PalDock 拒绝的操作（受保护路径），取最后一条的原因；没有时 undefined。 */
  private deniedByHost(subtaskId: string): string | undefined {
    const { store } = this.deps;
    const work = store.runs.latestRun(subtaskId);
    if (!work) return undefined;
    const denied = store.audit.ofActor(`run:${work.id}`, 'approval.auto').filter((e) => e.result === 'deny:protected_path');
    const last = denied.at(-1);
    return last ? (last.target?.split(' ⟶ ').at(-1) ?? '受保护的位置') : undefined;
  }

  /** 没经过用户的决定记进自动处理记录单。 */
  private recordDecision(task: TaskRecord, subtask: SubtaskRecord, kind: AutoDecisionKind, reason: string): void {
    this.deps.publish(
      this.deps.store.autoDecisions.record({ workspaceId: task.workspaceId, taskId: task.id, planId: subtask.planId, subtaskId: subtask.id, kind, reason }).events,
    );
  }

  /**
   * 判了通过（AU-10 两道之后才算）：它自己或它的上游有 @ 还在等判定的，先不判，判定完再走一次；
   * 做出这个结论的那次 Run 用的要求版本不是当前版本的，不算通过，交给你（协调助手安排按新版本重跑）。
   */
  private pass(task: TaskRecord, subtask: SubtaskRecord, decision: { stage: 'check' | 'review'; runId: string; reason?: string }, kind: AutoDecisionKind, why: string): void {
    const { store } = this.deps;
    if (waitingFor(store, task.id, subtask.id, { withOwn: true })) {
      this.held.set(subtask.id, { kind: decision.stage === 'review' ? 'review' : 'work', runId: decision.runId });
      return;
    }
    // 上游在这一步干活那一轮开工之后被改要求重开（还没重做完，或已经重做完、这一步自己的要求没变）：结论作废，回到等依赖，
    // 上游通过后自动再来一轮。看干活那一轮（审阅那一轮开得晚，版本可能已经是新的），不看谁先跑完
    const work = store.runs.latestRun(subtask.id)?.id ?? decision.runId;
    const upstream = this.staleVersion(task, subtask, work);
    const reopened = this.reopenedUpstream(task, subtask) ?? (upstream?.upstreamOnly ? upstream.upstream : undefined);
    if (reopened) {
      const reason = `上游「${reopened}」改了要求、回到待做：这一轮是按它旧的结果做的，结论作废，等它重做完再来一轮`;
      return this.deps.publish(store.transaction(() => [...store.tasks.transitionSubtask(subtask.id, subtask.version, 'waiting_dependency', reason).events, ...settleTask(store, task.id)]));
    }
    const stale = this.staleVersion(task, subtask, decision.runId);
    // 只差了更正（决定 86，替换 6c6b618 交给你的做法）：照常通过，通过后打「待复核」标记，交协调助手判
    if (stale && !stale.onlyCorrections) {
      const reason = `这次验收是按要求 v${stale.used} 做的，之后要求改成了 v${stale.current}：要按 v${stale.current} 重新验收才能通过`;
      return this.deps.publish(store.tasks.setGateStage(subtask.id, subtask.version, 'human', { ...decision, outcome: 'human', reason, kind: 'stuck' }).events);
    }
    this.recordDecision(task, subtask, kind, why);
    this.accept(subtask, decision);
  }

  /**
   * 这一轮在跑时，它依赖的步骤被改要求重开了（AU-10，评估开关后）：依赖没全部通过，这一轮的结论是按上游旧结果做的，不能算。
   * 返回重开的那个上游的标题；都通过了返回 undefined。
   */
  private reopenedUpstream(task: TaskRecord, subtask: SubtaskRecord): string | undefined {
    if (!evalOn('requirement_change')) return undefined;
    const graph = this.deps.store.plans.graph(task.id);
    const deps = graph.find((n) => n.id === subtask.id)?.dependsOn ?? [];
    // 上游为更正在复核（重新核对或交给你，决定 86）：没有重做，这一步的结论照常算
    return graph.find((n) => deps.includes(n.id) && n.status !== 'succeeded' && !this.reverifying(n.id))?.title;
  }

  /**
   * 只认当前版本（AU-10，评估开关后）：这次 Run 开工之后要求又改过、而且改的是这一步或它的上游，返回两个版本号。
   * 不算的：改的是别的分支上的步骤；是这次 Run 自己登记的改动（它看过新版本）；开工时没记版本（改版前的 Run）。
   * 更正（监督线程 2026-12-14 定，和改要求用同一个范围）：更正那一版按被撤的那条 @ 是哪一步的算，被撤的改动那一版也按它的 @ 算（不看判定，
   * 不套用「自己登记的」豁免）；在这一步和上游之外的不算。被撤的是哪条看不出来（前一版和它的来源消息差不出、找不到 @）时照旧算没看过。
   */
  private staleVersion(task: TaskRecord, subtask: SubtaskRecord, runId: string): ({ used: number; current: number } & NonNullable<ReturnType<typeof unseenSince>>) | undefined {
    const { store } = this.deps;
    if (!evalOn('requirement_change')) return undefined;
    const used = store.launches.get(runId)?.requirementVersion ?? null;
    const current = store.requirements.current(task.id, subtask.id)?.version;
    if (used === null || current === undefined || used >= current) return undefined;
    const found = unseenSince(store, task.id, subtask.id, used, runId);
    return found && { used, current, ...found };
  }

  /**
   * 更正后重新核对（决定 86，评估开关后）：已通过的这一步回到审阅，同一次交付按现在的要求重验，不重做。
   * 顺序和正常交付一样：先跑检查命令，没过直接交给你；通过（或没有检查命令）再起审阅助手（新会话）。审过照常合并（已合过的同一提交不再合）。
   */
  async reverify(subtask: SubtaskRecord, reason: string): Promise<void> {
    const { store } = this.deps;
    const work = store.runs.latestRun(subtask.id);
    const result = work && store.runs.getResult(work.id);
    if (!work || !result) throw new CodedError('conflict', '这一步找不到上次的交付，没法重新核对');
    const reopened = store.transaction(() => {
      const moved = store.tasks.reopenSubtask(subtask.id, subtask.version, 'review', reason.slice(0, 500));
      const staged = store.tasks.setGateStage(moved.record.id, moved.record.version, 'review', { stage: 'check', outcome: 'passed', runId: work.id, reason: '按现在的要求重新核对' });
      store.audit.append(`subtask:${subtask.id}`, 'requirement.reverify', work.id, 'started');
      return { record: staged.record, events: [...moved.events, ...staged.events, ...settleTask(store, subtask.taskId)] };
    });
    this.deps.publish(reopened.events);
    // 检查命令没能跑起来（临时 worktree 建不出、git 出错）也交给你，不让这一步停在审阅中
    const failed = await this.deps.recheck?.(reopened.record).catch((error: unknown) => `检查没能跑起来：${errorText(error)}`);
    const now = store.tasks.getSubtask(subtask.id);
    if (now?.status !== 'review' || now.gateStage !== 'review') return;
    if (failed) return this.reverifyFailed(now, work.id, failed);
    this.startReview(now, work, result);
  }

  /** 交给你决定（决定 86：拿不准、协调助手这一轮没给结论）：已通过的这一步回到审阅、交给人，用节点决定卡片。 */
  handToUser(subtask: SubtaskRecord, reason: string): void {
    const { store } = this.deps;
    const runId = store.runs.latestRun(subtask.id)?.id ?? subtask.id;
    const changed = store.transaction(() => {
      const moved = store.tasks.reopenSubtask(subtask.id, subtask.version, 'review', reason.slice(0, 500));
      store.audit.append(`subtask:${subtask.id}`, 'requirement.reverify', runId, 'to_user');
      const human = store.tasks.setGateStage(moved.record.id, moved.record.version, 'human', { stage: 'review', outcome: 'human', runId, reason, kind: 'stuck' });
      return { record: human.record, events: [...moved.events, ...human.events, ...settleTask(store, subtask.taskId)] };
    });
    this.deps.publish(changed.events);
    this.deps.noteReview?.(changed.record, 'to_user', reason);
  }

  /**
   * 这一步此刻正在为更正复核（决定 86，重新核对或交给你）：在审阅中，审的、等你判的是已经通过过的同一次交付，没有重做。
   * 放弃了（失败）、又被改要求回到待做的都不算（监督线程审 fe0232b 第 1 条）。
   */
  reverifying(subtaskId: string): boolean {
    return this.deps.store.tasks.getSubtask(subtaskId)?.status === 'review' && this.reverifyOpen(subtaskId);
  }

  /** 为更正开始的复核还没收尾：最近一次工作 Run 上最后一条复核记录不是「收尾」（通过时 closeReverify 记）。 */
  reverifyOpen(subtaskId: string): boolean {
    if (!evalOn('requirement_change')) return false;
    const work = this.deps.store.runs.latestRun(subtaskId)?.id;
    const last = work ? this.deps.store.audit.ofActor(`subtask:${subtaskId}`, 'requirement.reverify').filter((e) => e.target === work).at(-1) : undefined;
    return last !== undefined && last.result !== 'done';
  }

  /** 复核通过了：收尾，之后这一步不再算在复核中。 */
  closeReverify(subtaskId: string): void {
    const work = this.deps.store.runs.latestRun(subtaskId)?.id;
    if (work) this.deps.store.audit.append(`subtask:${subtaskId}`, 'requirement.reverify', work, 'done');
  }

  private reverifyFailed(subtask: SubtaskRecord, runId: string, why: string): void {
    const reason = REVERIFY_FAILED(why);
    this.deps.publish(this.deps.store.tasks.setGateStage(subtask.id, subtask.version, 'human', { stage: 'review', outcome: 'human', runId, reason, kind: 'unmet' }).events);
    this.deps.noteReview?.(subtask, 'failed', reason);
  }

  /** @ 判定完了：这个任务里先没判的节点，不再等的重走一次（freshDelivery、gateStage 保证只处理还没判的那次）。 */
  private releaseHeld(taskId: string): void {
    const { store } = this.deps;
    for (const [subtaskId, held] of this.held) {
      const subtask = store.tasks.getSubtask(subtaskId);
      if (!subtask || subtask.taskId !== taskId) continue;
      if (waitingFor(store, taskId, subtaskId, { withOwn: true })) continue;
      this.held.delete(subtaskId);
      this.batch.add(held);
    }
  }

  /** 通过：合进任务集成分支，合并成功子任务才成功（放行下游由调度器按事件做）。 */
  private accept(subtask: SubtaskRecord, decision: { stage: 'check' | 'review'; runId: string; reason?: string }): void {
    this.deps.publish([this.deps.store.tasks.gateDecided(subtask.id, { ...decision, outcome: 'passed' })]);
    void this.deps.integration.merge(subtask.id);
  }

  /**
   * 之前已经自动退回了几次、每一轮为什么（检查退回加审阅退回，你点的不算），和上限。
   * 审阅这一次的退回已经记进去了（current），算「之前」时减掉它。
   */
  private reworkHistory(subtaskId: string, current = false): { previousReworks: number; maxAutoReworks: number; rounds: string[] } {
    const all = this.deps.store.runs.autoReworks(subtaskId);
    const before = current ? all.slice(0, -1) : all;
    const rounds = before.map((r) => (r.decidedBy === 'host' ? (r.note ?? checkFailedText(null)) : `审阅退回：${r.note ?? '（没有写理由）'}`));
    return { previousReworks: before.length, maxAutoReworks: this.maxAutoReworks, rounds };
  }

  /**
   * 检查没过、自动退回（4.7 第 1 条）：记一条 PalDock 做的验收结论（和审阅退回合计计数）、一条自动处理记录，
   * 回到同一成员的会话，退回说明带检查命令、退出码和输出末尾。
   */
  private reworkAfterCheck(task: TaskRecord, subtask: SubtaskRecord, work: RunRecord, result: RunResultRecord, reason: string): void {
    const { store } = this.deps;
    const n = store.runs.autoReworkCount(subtask.id) + 1;
    this.deps.publish(store.runs.addReview(work.id, 'rework', reason, undefined, 'host').events);
    this.recordDecision(task, subtask, 'review_rework', `${reason}，自动退回`);
    const check = nodeOf(store, subtask)?.checkCommand;
    const output = result.checkOutputRef && this.deps.dataRoot ? readCheckOutput(this.deps.dataRoot, result.checkOutputRef) : null;
    const prompt = checkReworkPrompt(subtask.goal, { command: check ? commandLine(check) : null, exitCode: result.checkExitCode, tail: output === null ? null : outputTail(output) });
    const status = `${reason}，已自动退回给${roleName(store, subtask.role)}，第 ${n} 次（最多 ${this.maxAutoReworks} 次）`;
    this.rework(subtask, { stage: 'check', runId: work.id, reason }, status, prompt);
  }

  /** 退回：回到同一成员的会话（最近一次工作 Run 的 thread）接着改。 */
  private rework(subtask: SubtaskRecord, decision: { stage: 'check' | 'review'; runId: string; reason: string }, status: string, prompt: string): void {
    const { store } = this.deps;
    const work = store.runs.latestRun(subtask.id);
    this.deps.publish(
      store.transaction(() => [
        store.tasks.gateDecided(subtask.id, { ...decision, outcome: 'rework' }),
        ...store.tasks.transitionSubtask(subtask.id, subtask.version, 'queued', status.slice(0, 500)).events,
        ...settleTask(store, subtask.taskId),
      ]),
    );
    this.deps.supervisor.enqueue(subtask.id, { prompt, ...(work?.nativeThreadId ? { threadId: work.nativeThreadId } : {}) });
  }
}

/** 审阅任务包里的托管进程一段（AU-14）：只列常驻进程，状态写宿主核实到的。 */
function hostedReview(processes: readonly HostedProcessRecord[]): string {
  const STATE: Record<string, string> = { running: '在运行', exited: '已退出', stopped: '已停止', stopping: '正在停止', denied: '没有启动' };
  const items = processes
    .filter((p) => p.kind === 'service')
    .map((p) => ({ name: p.name, command: commandLine(p.command), state: `${STATE[p.status] ?? p.status}${p.outcomeText ? `，${p.outcome === 'met' ? '已达成' : '没达成'}：${p.outcomeText.split('\n', 1)[0]}` : ''}` }));
  return hostedReviewBlock(items);
}
