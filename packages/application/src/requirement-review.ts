import { CodedError, type McpToolArgs, type PersistentEvent, type RequirementReviewNote, type RequirementReviewStep, type StorePort, type SubtaskRecord, type TaskRecord, type WakeRecord } from '@paldock/contracts';
import { taskMachine, taskRef } from '@paldock/domain';
import { evalOn } from './coordinator-eval.js';
import { landingSession, originSession } from './landing-session.js';
import { marksOf, REQUIREMENT_REVIEW_AUDIT, requirementCheckOf, requirementReviewNotes, setRequirementCheck, type RequirementMark } from './requirement-change.js';
import type { ReviewGate } from './review-gate.js';
import { nodeTitle } from './task-graph-scheduler.js';
import { settleTask } from './transitions.js';
import { MAX_OPEN_ACTIONS } from './user-actions.js';
import { errorText } from './util.js';

/** 每次更正最多自动重新核对几步（决定 86 第 3 条）：按计划顺序，其余合成一张卡片问你。 */
export const AUTO_REVERIFY_LIMIT = 3;
/** 超出上限那张卡片：同一步最多问你几次（第一次没说到再问一次，还没说到交给你用节点决定卡片）。 */
const CARD_ASKS = 2;

const AUDIT = {
  timeline: REQUIREMENT_REVIEW_AUDIT,
  wake: 'requirement.review_wake',
  auto: 'requirement.auto_reverify',
  card: 'requirement.over_cap',
} as const;

type By = RequirementReviewNote['by'];

export interface RequirementReviewDeps {
  store: StorePort;
  publish(events: PersistentEvent[]): void;
  gate: () => ReviewGate | undefined;
  /** 叫协调助手开一轮（唤醒已写进库）。 */
  poke(sessionId: string): void;
  log(message: string): void;
}

/**
 * 更正后已完成步骤的复核（决定 86，全部在评估开关后面；关着时每个入口都直接返回）。
 * Willem 的原话：受影响的已完成成果标「要求已变化，待复核」，协调助手判断要不要重新验收，不能直接沿用旧验收结果，不自动撤销已有代码。
 * - 标记是算出来的（marksOf）；判过的结论记在子任务的两列上（迁移 066），理由和判定人记在审计（时间线）和事件里。
 * - 更正登记时：回执列出标记的步骤；任务没结束的唤醒协调助手（每个任务每次更正一条）；结束了的只标记。
 * - 协调助手用 review_requirement_change 判：仍有效记结论；要复核按计划顺序最多自动 3 步，其余合成一张「需要你做」卡片；拿不准交给你。
 * - 这一轮结束还没判的交给你（节点决定卡片），不反复唤醒；还有标记时任务不算完成（settleTask）。
 */
export class RequirementReviewService {
  constructor(private readonly deps: RequirementReviewDeps) {}

  private get store() {
    return this.deps.store;
  }

  /**
   * 更正登记以后（在更正的事务里调用）：回执里要加的话和事件。任务已经结束的只标记、写时间线，不唤醒；
   * 没结束的唤醒协调助手判（去重键带版本：每个任务每次更正一条）。
   */
  onCorrected(task: TaskRecord, withdrawn: string): { note: string; events: PersistentEvent[] } {
    const marks = marksOf(this.store, task.id);
    if (marks.length === 0) return { note: '', events: [] };
    const events = marks.flatMap((m) => this.record(m.subtask, 'marked', 'host', `要求更正了（撤掉「${withdrawn}」），这一步是按 v${m.used} 验收通过的，待复核`));
    const names = marks.map((m) => `「${nodeTitle(this.store, m.subtask)}」`).join('、');
    if (taskMachine.isTerminal(task.status)) {
      return { note: `${names}是按旧要求验收的，标成「要求已变化，待复核」；任务已经结束，不复核，要按现在的要求做请基于这个任务新建。`, events };
    }
    const wake = this.wake(task, marks, `用户更正了要求（撤掉「${withdrawn}」）`, `v${marks[0]!.current}`);
    return { note: `${names}是按旧要求验收的，标成「要求已变化，待复核」，协调助手会判要不要按现在的要求重新核对；判完之前任务不算完成。`, events: [...events, ...wake] };
  }

  /** review_requirement_change：协调助手（或它转述的你在卡片上的回复）对一步待复核的结论。 */
  judge(runId: string, args: McpToolArgs<'review_requirement_change'>): { next: string } {
    const { store } = this;
    if (!evalOn('requirement_change')) throw new CodedError('bad_request', '没有这个工具');
    const run = store.runs.getRun(runId);
    const session = run?.sessionId ? store.coordinator.getMainSession(run.sessionId) : undefined;
    if (!run || !session) throw new CodedError('bad_request', '只有协调助手能判要求变了的步骤');
    const subtask = store.tasks.getSubtask(args.ref);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    if (!subtask || !task || task.workspaceId !== session.workspaceId) throw new CodedError('not_found', `找不到步骤 ${args.ref}`);
    const mark = marksOf(store, task.id).find((m) => m.subtask.id === subtask.id);
    if (!mark) throw new CodedError('conflict', '这一步现在没有待复核的标记（可能已经判过、在重新核对，或交给用户了）');
    const answer = this.answeredCard(task.id, subtask.id);
    const by: By = answer ? 'user' : 'coordinator';
    // 你在卡片上回了以后协调助手交的结论：记成你定的，理由里带你的原话（监督线程 2026-12-14 第 1 条）
    const reason = answer ? `你在卡片上回：「${answer.slice(0, 300)}」。${args.reason}` : args.reason;
    const check = requirementCheckOf(store, subtask.id);
    switch (args.verdict) {
      case 'still_valid':
        setRequirementCheck(store, subtask.id, { version: mark.current, verdict: 'still_valid' });
        this.deps.publish(store.transaction(() => [...this.record(subtask, 'still_valid', by, reason), ...settleTask(store, task.id)]));
        return { next: `已记下：「${nodeTitle(store, subtask)}」的旧验收在 v${mark.current} 下仍有效，理由原样进了时间线。` };
      case 'unsure':
        setRequirementCheck(store, subtask.id, { version: check.version, verdict: 'unsure' });
        this.gate().handToUser(subtask, `要求改过（v${mark.used} → v${mark.current}），${by === 'user' ? '你' : '协调助手'}拿不准旧验收还算不算数：${reason}`);
        return { next: '已交给用户决定（节点决定卡片）。' };
      case 'reverify':
        if (by === 'coordinator' && this.autoStarted(task.id, mark.current) >= AUTO_REVERIFY_LIMIT) return this.overCap(run.id, session, task, mark, reason);
        return this.startReverify(task, mark, by, reason);
    }
  }

  /** 桌面「重新核对」（决定 86）：你点的，不受自动上限；判过仍有效的也能推翻。 */
  async recheck(subtaskId: string, expectedVersion: number): Promise<void> {
    const { store } = this;
    if (!evalOn('requirement_change')) throw new CodedError('bad_request', '这个操作还没开放');
    const subtask = store.tasks.getSubtask(subtaskId);
    if (!subtask || subtask.status !== 'succeeded' || subtask.version !== expectedVersion) throw new CodedError('conflict', '这一步的状态已变化，请刷新');
    if (!this.canRecheck(subtask)) throw new CodedError('conflict', '这一步的要求没有变过，不用重新核对');
    const current = store.requirements.current(subtask.taskId, subtask.id)!.version;
    const reason = `你点了「重新核对」：按要求 v${current} 重新核对这一步`;
    setRequirementCheck(store, subtask.id, { version: requirementCheckOf(store, subtask.id).version, verdict: 'reverify' });
    this.deps.publish(this.record(subtask, 'reverify', 'user', reason));
    await this.gate().reverify(subtask, reason);
  }

  /** 桌面上这一步能不能点「重新核对」：待复核的，或协调助手判过仍有效的（你可以推翻）。 */
  canRecheck(subtask: SubtaskRecord): boolean {
    if (!evalOn('requirement_change') || subtask.status !== 'succeeded') return false;
    return marksOf(this.store, subtask.taskId).some((m) => m.subtask.id === subtask.id) || requirementCheckOf(this.store, subtask.id).verdict === 'still_valid';
  }

  /**
   * 协调助手一轮结束（决定 86）：这一轮是判复核的唤醒，还没判的步骤（不在卡片上的）交给你，不再唤醒；
   * 这一轮是你回超出上限那张卡片的，卡片上还没说到的再问一次，问过两次的交给你。
   */
  roundEnded(wake: WakeRecord): void {
    if (!evalOn('requirement_change')) return;
    const { store } = this;
    try {
      for (const entry of store.audit.ofActor(`wake:${wake.id}`, AUDIT.wake)) {
        const marks = entry.target ? marksOf(store, entry.target) : [];
        for (const m of marks.filter((x) => !this.openCard(x.subtask.taskId, x.subtask.id))) this.gate().handToUser(m.subtask, '要求更正后，协调助手这一轮没对这一步给结论，交给你决定');
      }
      if (wake.messageId !== null) this.cardAnswered(wake);
    } catch (error) {
      this.deps.log(`requirement review after wake ${wake.id} failed: ${errorText(error)}`);
    }
  }

  /**
   * 事件（决定 86）：一步刚通过——为更正重新核对的，记「重新核对通过」；开工在更正之前、更正之后才交的那一轮（替换 6c6b618 交给你的做法），
   * 通过以后带标记，唤醒协调助手判（去重键带这一步：只唤醒一次）。
   */
  onEvents(events: readonly PersistentEvent[]): void {
    if (!evalOn('requirement_change')) return;
    for (const event of events) {
      if (event.type !== 'subtask.status_changed' || event.payload.to !== 'succeeded') continue;
      try {
        this.succeeded(event.aggregateId);
      } catch (error) {
        this.deps.log(`requirement review on ${event.aggregateId} failed: ${errorText(error)}`);
      }
    }
  }

  /** 这个任务里待复核的步骤（桌面标记和「N 步待复核」）。 */
  marks(taskId: string): RequirementMark[] {
    return marksOf(this.store, taskId);
  }

  /** 时间线上的复核记录，按时间。 */
  notes(taskId: string): RequirementReviewNote[] {
    return requirementReviewNotes(this.store, taskId);
  }

  /** 闸门在复核路上没过或交给你（ReviewGate.noteReview）：PalDock 记时间线。 */
  note(subtask: SubtaskRecord, step: 'failed' | 'to_user', reason: string): void {
    this.deps.publish(this.record(subtask, step, 'host', reason));
  }

  private succeeded(subtaskId: string): void {
    const { store } = this;
    const subtask = store.tasks.getSubtask(subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    if (!subtask?.planId || !task) return;
    const current = store.requirements.current(task.id, subtask.id)?.version;
    if (current !== undefined && this.gate().reverifyOpen(subtask.id)) {
      this.gate().closeReverify(subtask.id);
      // 重新核对过了：审阅助手通过的记 PalDock，没过交给你、你点了通过的记你
      const work = store.runs.latestRun(subtask.id);
      const byUser = work ? store.runs.reviewsOfRun(work.id).findLast((r) => r.decision === 'accept')?.decidedBy === 'user' : false;
      setRequirementCheck(store, subtask.id, { version: current, verdict: 'reverify' });
      this.deps.publish(this.record(subtask, 'reverified', byUser ? 'user' : 'host', byUser ? `你看过以后点了通过（按要求 v${current}）` : `按要求 v${current} 重新核对通过`));
      return;
    }
    const mark = marksOf(store, task.id).find((m) => m.subtask.id === subtask.id);
    if (!mark || taskMachine.isTerminal(task.status)) return;
    const events = [...this.record(subtask, 'marked', 'host', `这一轮是按 v${mark.used} 开工的，之后要求更正过，通过后待复核`), ...this.wake(task, [mark], '这一步开工以后用户更正过要求', `v${mark.current}:${subtask.id}`)];
    this.deps.publish(events);
  }

  private startReverify(task: TaskRecord, mark: RequirementMark, by: By, reason: string): { next: string } {
    const { store } = this;
    setRequirementCheck(store, mark.subtask.id, { version: requirementCheckOf(store, mark.subtask.id).version, verdict: 'reverify' });
    if (by === 'coordinator') store.audit.append(`task:${task.id}`, AUDIT.auto, mark.subtask.id, `v${mark.current}`);
    const why = by === 'user' ? reason : `协调助手：${reason}`;
    this.deps.publish(this.record(mark.subtask, 'reverify', by, reason));
    void this.gate()
      .reverify(mark.subtask, why)
      .catch((error: unknown) => this.deps.log(`reverify ${mark.subtask.id} failed: ${errorText(error)}`));
    return { next: `「${nodeTitle(store, mark.subtask)}」开始按 v${mark.current} 重新核对（先跑检查命令，再由审阅助手重审同一次交付，不重做）。` };
  }

  /**
   * 超出自动上限（乙，监督线程 2026-12-14）：在发起对话里出一张「需要你做」卡片，列出这几步和协调助手的理由；同一个任务只留一张，
   * 后来的并进去（旧的作废、新的列全）。对话里卡片满了的，这一步直接交给你（节点决定卡片）。
   */
  private overCap(runId: string, session: { sessionId: string; taskId: string; workspaceId: string }, task: TaskRecord, mark: RequirementMark, reason: string): { next: string } {
    const { store } = this;
    const open = this.cardsOf(task.id).filter((c) => c.action?.status === 'open');
    const listed = new Map(open.flatMap((c) => c.steps.map((s) => [s.subtaskId, s.reason] as const)));
    listed.set(mark.subtask.id, reason);
    const room = store.userActions.openOfSession(session.sessionId).length - open.length < MAX_OPEN_ACTIONS;
    if (!room) {
      this.gate().handToUser(mark.subtask, `要求改过，协调助手觉得要重新核对（${reason}），自动核对已满 ${AUTO_REVERIFY_LIMIT} 步、对话里的卡片也满了，交给你决定`);
      return { next: '对话里的卡片满了，这一步已交给用户决定（节点决定卡片）。' };
    }
    const steps = [...listed].map(([id, why]) => `「${nodeTitle(store, store.tasks.getSubtask(id)!)}」：${why}`);
    const content = `这几步是按旧要求验收通过的，协调助手觉得要按现在的要求重新核对；每次更正最多自动核对 ${AUTO_REVERIFY_LIMIT} 步，这几步要你定。`;
    const events = store.transaction(() => {
      const voided = open.flatMap((c) => store.userActions.close(c.action!.id, c.action!.version, 'void', null, null).events);
      const card = store.userActions.create({
        workspaceId: session.workspaceId,
        taskId: session.taskId,
        sessionId: session.sessionId,
        runId,
        subtaskId: null,
        source: 'coordinator',
        title: `任务 #${taskRef(task.id)}「${task.title}」要求改过，这几步要不要重新核对`,
        steps,
        content,
        contentPath: null,
        contentBytes: Buffer.byteLength(content, 'utf8'),
        sendBack: '回「都核对」「都算数」，或逐条说哪几步要核对',
      });
      for (const id of listed.keys()) store.audit.append(`task:${task.id}`, AUDIT.card, id, card.record.id);
      store.audit.append(`card:${card.record.id}`, AUDIT.card, task.id, 'listed');
      return [...voided, ...card.events, ...this.record(mark.subtask, 'over_cap', 'coordinator', reason)];
    });
    this.deps.publish(events);
    return { next: `自动核对已满 ${AUTO_REVERIFY_LIMIT} 步，「${nodeTitle(store, mark.subtask)}」并进了给用户的卡片；这一步不用再说一遍卡片内容。` };
  }

  /** 你回了超出上限那张卡片的那一轮结束：卡片上还没判的再问一次（问过两次的交给你）。 */
  private cardAnswered(wake: WakeRecord): void {
    const { store } = this;
    const session = store.coordinator.getMainSession(wake.sessionId);
    if (!session) return;
    for (const action of store.userActions.ofSession(wake.sessionId, 20).filter((a) => a.replyMessageId === wake.messageId)) {
      for (const taskId of this.tasksOfCard(action.id)) {
        const left = marksOf(store, taskId).filter((m) => this.cardsOf(taskId).some((c) => c.action?.id === action.id && c.steps.some((s) => s.subtaskId === m.subtask.id)));
        const again = left.filter((m) => this.asked(taskId, m.subtask.id) < CARD_ASKS);
        for (const m of left.filter((x) => !again.includes(x))) this.gate().handToUser(m.subtask, '要求改过，卡片上问了你两次都没说到这一步，交给你决定');
        const task = store.tasks.getTask(taskId);
        const run = wake.runId ?? action.runId;
        for (const m of again) if (task) this.overCap(run, session, task, m, '上次回复里没说到这一步');
      }
    }
  }

  /** 这张卡片列的是哪个任务的步骤（一张卡片只属于一个任务）。 */
  private tasksOfCard(actionId: string): string[] {
    return [...new Set(this.store.audit.ofActor(`card:${actionId}`, AUDIT.card).flatMap((e) => (e.target ? [e.target] : [])))];
  }

  /** 任务的超出上限卡片和上面的步骤（审计记录，按时间）。 */
  private cardsOf(taskId: string): { action: ReturnType<StorePort['userActions']['get']>; steps: { subtaskId: string; reason: string }[] }[] {
    const { store } = this;
    const byCard = new Map<string, string[]>();
    for (const e of store.audit.ofActor(`task:${taskId}`, AUDIT.card)) if (e.target) byCard.set(e.result, [...(byCard.get(e.result) ?? []), e.target]);
    const reasons = new Map(this.notes(taskId).filter((n) => n.step === 'over_cap').map((n) => [n.subtaskId, n.reason]));
    return [...byCard].map(([id, steps]) => ({ action: store.userActions.get(id), steps: steps.map((s) => ({ subtaskId: s, reason: reasons.get(s) ?? '' })) }));
  }

  private openCard(taskId: string, subtaskId: string): boolean {
    return this.cardsOf(taskId).some((c) => c.action?.status === 'open' && c.steps.some((s) => s.subtaskId === subtaskId));
  }

  /** 这一步在已经回了的卡片上、回了之后还没判：你的原话。 */
  private answeredCard(taskId: string, subtaskId: string): string | undefined {
    const last = this.cardsOf(taskId).filter((c) => c.steps.some((s) => s.subtaskId === subtaskId)).at(-1)?.action;
    // 「不做」不算你定的（监督线程审 fe0232b 第 3 条）：按协调助手记，照样受自动上限
    return last?.status === 'answered' ? (last.reply ?? '') : undefined;
  }

  private asked(taskId: string, subtaskId: string): number {
    return this.cardsOf(taskId).filter((c) => c.steps.some((s) => s.subtaskId === subtaskId)).length;
  }

  private autoStarted(taskId: string, version: number): number {
    return this.store.audit.ofActor(`task:${taskId}`, AUDIT.auto).filter((e) => e.result === `v${version}`).length;
  }

  /** 唤醒协调助手判这几步（不是只记进度的）；去重键带版本，同一次更正只一条。 */
  private wake(task: TaskRecord, marks: readonly RequirementMark[], what: string, key: string): PersistentEvent[] {
    const { store } = this;
    const session = originSession(store, task.id) ?? landingSession(store, task.workspaceId, this.deps.publish);
    const lines = marks.map((m, i) => `${i + 1}. 「${nodeTitle(store, m.subtask)}」（步骤编号 ${m.subtask.id}，按 v${m.used} 验收通过）`);
    const summary =
      `任务 #${taskRef(task.id)}「${task.title}」：${what}，现在的要求是 v${marks[0]!.current}。下面这几步是按旧版本验收通过的，标成了「要求已变化，待复核」：\n${lines.join('\n')}\n` +
      `对每一步用 review_requirement_change 给结论：旧验收仍有效（still_valid，理由原样给用户看）、要按现在的要求重新核对（reverify，按列出的顺序最多自动核对前 ${AUTO_REVERIFY_LIMIT} 步，其余 PalDock 合成一张卡片问用户），或拿不准（unsure，交给用户）。` +
      '不要自己改代码或派工重做；这一轮结束还没给结论的步骤交给用户决定。';
    const wake = store.coordinator.addWake({ sessionId: session.sessionId, trigger: 'task_event', dedupeKey: `requirement-review:${task.id}:${key}`, summary });
    if (!wake) return [];
    store.audit.append(`wake:${wake.record.id}`, AUDIT.wake, task.id, 'added');
    queueMicrotask(() => this.deps.poke(session.sessionId));
    return wake.events;
  }

  /** 时间线一条（审计，按任务查）+ 事件（桌面刷新）。 */
  private record(subtask: SubtaskRecord, step: RequirementReviewStep, by: By, reason: string): PersistentEvent[] {
    const { store } = this;
    const version = store.requirements.current(subtask.taskId, subtask.id)?.version ?? 1;
    const text = reason.slice(0, 1000);
    store.audit.append(`task:${subtask.taskId}`, AUDIT.timeline, subtask.id, JSON.stringify({ step, by, version, reason: text }));
    return [store.tasks.requirementReviewed(subtask.id, { taskId: subtask.taskId, step, by, version, reason: text.slice(0, 500) })];
  }

  private gate(): ReviewGate {
    const gate = this.deps.gate();
    if (!gate) throw new CodedError('internal', '验收闸门没启动');
    return gate;
  }
}
