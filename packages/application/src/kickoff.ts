import {
  AgentRole,
  CodedError,
  KICKOFF_MEMBER_DONE,
  noticeRef,
  type KickoffMemberRecord,
  type KickoffMemberStatus,
  type KickoffRecord,
  type McpToolArgs,
  type PersistentEvent,
  type PlanRecord,
  type RunRecord,
  type StorePort,
  type SubtaskRecord,
} from '@paldock/contracts';
import { headline, isSimplePlan, runMachine, taskMachine, taskRef } from '@paldock/domain';
import { awakeTimeout, type AwakeTimer } from '@paldock/platform';
import { memberOfDispatch, REVIEWER_ROLE } from './members.js';
import { kickoffAnswerPrompt, kickoffBriefText, kickoffPrompt, kickoffWorkBlock } from './prompts.js';
import { basisOf, MAX_REQUIREMENT } from './requirements.js';
import type { RunPlan } from './run-supervisor.js';
import { HOST_SOURCE } from './stop-service.js';
import { nodeOf, nodeTitle } from './task-graph-scheduler.js';
import { roleName } from './task-service.js';
import { settleTask } from './transitions.js';
import { MicroBatch } from './util.js';
import { PROGRESS_WAKE_MARK } from './wake-marks.js';

/** 你答开工会那张编号问题时，问题的关联键（user_notices.ask_native_id = 'kickoff:' + 开工会编号）。 */
export const KICKOFF_ASK = 'kickoff:';
/** 协调助手作答的那次唤醒的去重键（每次开工会一次）。 */
const answerWakeKey = (kickoffId: string) => `kickoff:${kickoffId}`;

/** 成员那一轮多久没交问题就停掉（2026-12-03 定：10 分钟，不卡住开工）。 */
const ROUND_TIMEOUT_MS = 10 * 60 * 1000;

/** 唤醒协调助手作答时摘要的开头（唤醒结束时据此找回开工会）。 */
const WAKE_HEAD = /^开工会 (kick_[0-9a-zA-Z_-]+)/;

export interface KickoffDeps {
  store: StorePort;
  supervisor: { enqueue(subtaskId: string, plan: RunPlan): void; cancel(subtaskId: string, as?: 'timed_out'): boolean };
  scheduler: { dispatch(subtaskId: string): void };
  /** 提出这个任务的对话（协调助手作答、问你都在这里）。 */
  sessionOfTask(taskId: string): string | undefined;
  /** 给主对话排了唤醒之后推一下。 */
  poke(sessionId: string): void;
  publish(events: PersistentEvent[]): void;
  log(message: string): void;
  /** 成员那一轮的时限（测试里调小）。 */
  roundTimeoutMs?: number;
}

/**
 * 开工会（AU-13，派发前澄清）：你确认计划后、节点开工前，每个有节点的角色（审阅不参加）在只读的一轮里看计划和你的原话，
 * 用 kickoff_questions 交问题或「没有疑问」；收齐后叫醒协调助手一次，用 answer_kickoff 逐条作答并写开工说明；
 * 要你拿主意的合成一张编号问题一次问完，你答完（或没有要问你的）才派工。成员那一轮失败、被停、超时都不卡住开工，卡上写明。
 * 你的回答和原话一起记成要求的新一版（kind kickoff），开工说明只作参考、不进版本。
 * 开工会那一轮挂在这个角色的第一个节点上，用的是之后干活的那个角色会话：开工时续用它，读过的代码和问答都还在。
 */
export class KickoffService {
  private readonly timers = new Map<string, AwakeTimer>();
  private readonly batch: MicroBatch<PersistentEvent>;
  /** 释放挂起的节点放到下一个微任务：开工会那一轮的 Run 在事件发出时还占着节点。 */
  private readonly release: MicroBatch<string>;
  private stopping = false;

  constructor(private readonly deps: KickoffDeps) {
    this.batch = new MicroBatch((event) => this.onEvent(event), deps.log, 'kickoff', (e) => String(e.seq));
    this.release = new MicroBatch((subtaskId) => deps.scheduler.dispatch(subtaskId), deps.log, 'kickoff release');
  }

  private get store() {
    return this.deps.store;
  }

  /**
   * 计划确认后（PlanService.confirm 在派单之前调用）：要开就开一次，先挂起这版新加或改了的节点。
   * 不开的：项目关了「开工前先开会」、单人模式、简单计划、没有要开会的角色。返回开没开。
   */
  begin(plan: PlanRecord, created: readonly SubtaskRecord[], wasDraft: boolean): boolean {
    const { store } = this;
    const task = store.tasks.getTask(plan.taskId);
    const settings = task && store.projectSettings.get(task.workspaceId);
    if (!task || !settings?.kickoff || settings.mode === 'solo' || created.length === 0) return false;
    if (isSimplePlan(store.plans.nodes(plan.id), wasDraft)) return false;
    const members = firstNodeOfEachRole(created.filter((s) => s.role !== REVIEWER_ROLE));
    if (members.length === 0) return false;
    const { record, events } = store.kickoffs.create({ taskId: task.id, planId: plan.id, held: created.map((s) => s.id), members });
    this.deps.publish(events);
    for (const member of store.kickoffs.members(record.id)) this.startRound(record, member);
    return true;
  }

  /** 服务重启：还开着的开工会接着走。交过问题的不再问；还在问的那几个重新起一轮（上一轮已随重启中断）。 */
  resume(): number {
    const open = this.store.kickoffs.open();
    for (const kickoff of open) {
      const task = this.store.tasks.getTask(kickoff.taskId);
      if (!task || task.stopRequestedAt || taskMachine.isTerminal(task.status)) {
        this.stopKickoff(kickoff);
        continue;
      }
      this.resumeOne(kickoff);
    }
    return open.length;
  }

  private resumeOne(kickoff: KickoffRecord): void {
    if (kickoff.status === 'answering') return this.resumeAnswering(kickoff);
    if (kickoff.status !== 'asking') return;
    const waiting = this.store.kickoffs.members(kickoff.id).filter((m) => !done(m.status));
    for (const member of waiting) this.startRound(kickoff, member);
    if (waiting.length === 0) this.settle(kickoff.id);
  }

  /**
   * 正常退出后重开（0.6.0-p6.2）：不自己接着开（要花额度）。只等他回答的那些，把退出时打断的节点放回排队，他答完照常开工；
   * 还在问成员、等协调助手作答的留着，他在挂起的节点上点「重新开始」时由 carryOn 接着开。
   */
  rehold(): void {
    for (const kickoff of this.store.kickoffs.open()) if (kickoff.status === 'waiting_user') this.requeueHeld(kickoff);
  }

  /** 他在开工会挂着的节点上点了接着做：开工会从停下的地方接着开。这个节点没被开工会挂着时返回 false。 */
  carryOn(subtask: SubtaskRecord): boolean {
    const kickoff = this.store.kickoffs.holding(subtask.taskId, subtask.id);
    if (!kickoff) return false;
    this.requeueHeld(kickoff);
    if (kickoff.status !== 'waiting_user') this.resumeOne(kickoff);
    return true;
  }

  private requeueHeld(kickoff: KickoffRecord): void {
    const { store } = this;
    const blocked = kickoff.held.map((id) => store.tasks.getSubtask(id)).filter((s): s is SubtaskRecord => s?.status === 'blocked');
    this.publish(store.transaction(() => [...blocked.flatMap((s) => store.tasks.transitionSubtask(s.id, s.version, 'queued').events), ...settleTask(store, kickoff.taskId)]));
  }

  stop(): void {
    this.stopping = true;
    for (const timer of this.timers.values()) timer.stop();
    this.timers.clear();
  }

  onEvents(events: readonly PersistentEvent[]): void {
    if (this.stopping) return;
    for (const event of events) {
      if (event.type === 'run.created' || event.type === 'run.status_changed' || event.type === 'task.stop_requested' || event.type === 'wake.changed') this.batch.add(event);
    }
  }

  private onEvent(event: PersistentEvent): void {
    if (this.stopping) return;
    switch (event.type) {
      case 'run.created':
        return this.linkRun(event.aggregateId);
      case 'run.status_changed':
        if (runMachine.isTerminal(event.payload.to)) this.runEnded(event.aggregateId);
        return;
      case 'task.stop_requested': {
        const kickoff = this.store.kickoffs.latestOfTask(event.aggregateId);
        if (kickoff && isOpen(kickoff)) this.stopKickoff(kickoff);
        return;
      }
      case 'wake.changed':
        if (event.payload.status === 'done' || event.payload.status === 'failed' || event.payload.status === 'dropped') this.wakeEnded(event.payload.wakeId);
        return;
    }
  }

  // ---- 成员这一轮 ----

  private startRound(kickoff: KickoffRecord, member: KickoffMemberRecord): void {
    const { store } = this;
    const subtask = store.tasks.getSubtask(member.subtaskId);
    const session = subtask && store.tasks.getSessionOfSubtask(subtask.id);
    const role = AgentRole.safeParse(member.role);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    if (!subtask || !session || !role.success || !task) {
      this.publish(store.kickoffs.setMember(kickoff.id, member.role, 'failed', { reason: '找不到这个成员的节点，没开成' }).events);
      return this.settle(kickoff.id);
    }
    const nodes = kickoff.held
      .map((id) => store.tasks.getSubtask(id))
      .filter((s): s is SubtaskRecord => s?.role === member.role)
      .map((s) => nodeOf(store, s) ?? { title: nodeTitle(store, s), goal: s.goal, paths: [] });
    const plan = store.plans.nodes(kickoff.planId).map((n) => ({ title: n.title, role: roleName(store, n.role) }));
    const prompt = kickoffPrompt({ role: roleName(store, member.role), nodes, plan, requirement: basisOf(store, task, subtask.id), taskGoal: task.goal });
    this.publish(store.kickoffs.setMember(kickoff.id, member.role, 'running', { reason: null }).events);
    this.deps.supervisor.enqueue(subtask.id, {
      prompt,
      review: { sessionId: session.id, role: role.data },
      kickoff: true,
      memberId: memberOfDispatch(store, task.id, subtask, false),
      wake: '开工会：只读看计划和用户的原话，交问题',
    });
  }

  private arm(kickoffId: string, role: string, subtaskId: string): void {
    const key = `${kickoffId}:${role}`;
    this.timers.get(key)?.stop();
    const timer = awakeTimeout(() => {
      this.timers.delete(key);
      const member = this.store.kickoffs.members(kickoffId).find((m) => m.role === role);
      if (!member || done(member.status)) return;
      const minutes = Math.max(1, Math.round((this.deps.roundTimeoutMs ?? ROUND_TIMEOUT_MS) / 60_000));
      this.publish(this.store.kickoffs.setMember(kickoffId, role, 'timeout', { reason: `${minutes} 分钟没交问题，已停掉这一轮` }).events);
      this.deps.supervisor.cancel(subtaskId, 'timed_out');
      this.settle(kickoffId);
    }, this.deps.roundTimeoutMs ?? ROUND_TIMEOUT_MS);
    this.timers.set(key, timer);
  }

  private disarm(kickoffId: string, role: string): void {
    const key = `${kickoffId}:${role}`;
    this.timers.get(key)?.stop();
    this.timers.delete(key);
  }

  /** 这次 Run 是哪个成员的开工会那一轮（Run 建出来时就记下；记下之前按节点找）。 */
  memberOfRun(run: RunRecord): { kickoff: KickoffRecord; member: KickoffMemberRecord } | undefined {
    if (run.purpose !== 'kickoff') return undefined;
    const { kickoffs, tasks } = this.store;
    const linked = kickoffs.memberOfRun(run.id);
    if (linked) return { kickoff: kickoffs.get(linked.kickoffId)!, member: linked };
    const subtask = tasks.getSubtask(run.subtaskId);
    const kickoff = subtask && kickoffs.holding(subtask.taskId, subtask.id);
    const member = kickoff && kickoffs.members(kickoff.id).find((m) => m.subtaskId === run.subtaskId && m.status === 'running');
    return kickoff && member ? { kickoff, member } : undefined;
  }

  private linkRun(runId: string): void {
    const run = this.store.runs.getRun(runId);
    const found = run && this.memberOfRun(run);
    if (!found || found.member.runId === runId) return;
    this.publish(this.store.kickoffs.setMember(found.kickoff.id, found.member.role, 'running', { runId }).events);
    // 从这一轮的 Run 建出来起算超时：同一角色在别的任务上占着位子时，排队的时间不算
    if (found.member.status === 'running') this.arm(found.kickoff.id, found.member.role, found.member.subtaskId);
  }

  /** 那一轮结束了还没交：成功结束算没交（按没有疑问处理），失败、被停照实记；然后看收齐没有。挂在这个节点上的派工此时才能放出去。 */
  private runEnded(runId: string): void {
    const run = this.store.runs.getRun(runId);
    const found = run && this.memberOfRun(run);
    if (!run || !found) return;
    const { kickoff, member } = found;
    if (member.status === 'running') {
      this.disarm(kickoff.id, member.role);
      const [status, reason]: [KickoffMemberStatus, string | null] =
        run.status === 'succeeded' ? ['silent', null] : run.status === 'cancelled' ? ['stopped', '这一轮被停掉了'] : ['failed', run.failureReason ?? '这一轮没跑成'];
      this.publish(this.store.kickoffs.setMember(kickoff.id, member.role, status, { reason }).events);
      this.settle(kickoff.id);
    }
    const current = this.store.kickoffs.get(kickoff.id)!;
    if (current.status === 'started') this.release.add(run.subtaskId);
  }

  /** kickoff_questions：成员交问题（空列表 = 没有疑问）。只在开工会那一轮、只交一次。 */
  submitQuestions(runId: string, questions: readonly string[]): { status: string; next: string } {
    const run = this.store.runs.getRun(runId);
    const found = run && this.memberOfRun(run);
    if (!found) throw new CodedError('bad_request', '这一轮不是开工会，kickoff_questions 只在开工会那一轮能用');
    const { kickoff, member } = found;
    if (member.status !== 'running' || kickoff.status !== 'asking') throw new CodedError('conflict', '这一轮已经交过了，或开工会已经往下走了');
    this.disarm(kickoff.id, member.role);
    const events = this.store.transaction(() => {
      if (questions.length > 0) this.store.kickoffs.addQuestions(kickoff.id, member.role, questions);
      return this.store.kickoffs.setMember(kickoff.id, member.role, questions.length > 0 ? 'asked' : 'clear', { runId }).events;
    });
    this.publish(events);
    this.settle(kickoff.id);
    return {
      status: questions.length > 0 ? 'asked' : 'clear',
      next: '已交给协调助手；这一轮到此结束，不要开始干活。回答会在开工时发给你',
    };
  }

  /** 收齐了（每个成员这一轮都结束了）：没有问题直接开工；有问题叫醒协调助手作答。 */
  private settle(kickoffId: string): void {
    const kickoff = this.store.kickoffs.get(kickoffId);
    if (!kickoff || kickoff.status !== 'asking') return;
    const members = this.store.kickoffs.members(kickoffId);
    if (!members.every((m) => done(m.status))) return;
    const missing = this.missing(members);
    const questions = this.store.kickoffs.questions(kickoffId);
    if (questions.length === 0) return this.start(kickoff, missing.length > 0 ? { note: `开工会上没有问题；${missing.join('；')}` } : {});
    const sessionId = this.deps.sessionOfTask(kickoff.taskId);
    if (!sessionId) return this.start(kickoff, { note: lines('找不到提出这个任务的对话，协调助手没能作答，按原计划开工', missing) });
    const task = this.store.tasks.getTask(kickoff.taskId)!;
    // 唤醒摘要有长度上限：这里只写一行，协调助手那一轮开始时由 wakeDetail 按库里的问题展开全文
    const summary = `开工会 ${kickoff.id}（任务 #${taskRef(task.id)}「${task.title}」）：成员交了 ${questions.length} 条问题，等你用 answer_kickoff 作答`;
    const events = this.store.transaction(() => {
      const moved = this.store.kickoffs.setStatus(kickoff.id, kickoff.version, 'answering', missing.length > 0 ? { note: missing.join('；') } : {});
      const wake = this.store.coordinator.addWake({ sessionId, trigger: 'task_event', dedupeKey: answerWakeKey(kickoff.id), summary: `${PROGRESS_WAKE_MARK}${summary}` });
      return [...moved.events, ...(wake?.events ?? [])];
    });
    this.publish(events);
    this.deps.poke(sessionId);
  }

  /**
   * 开工会卡和开工时写明的：没问上的成员（失败、被停、超时），和没交问题就结束的（按没有疑问处理，但执行器可能把问题写在了回复里没调工具）。
   */
  private missing(members: readonly KickoffMemberRecord[]): string[] {
    const why: Partial<Record<KickoffMemberStatus, string>> = { failed: '这一轮没做成', stopped: '这一轮被叫停', timeout: '超时没交' };
    return members.flatMap((m) => {
      const name = roleName(this.store, m.role);
      if (m.status === 'silent') return [`${name}没交问题就结束了（按没有疑问处理）`];
      return why[m.status] ? [`${name}没问上（${m.reason ? headline(m.reason) : why[m.status]}）`] : [];
    });
  }

  // ---- 协调助手作答 ----

  /** answer_kickoff：逐条记下回答，写开工说明；有要你拿主意的合成一张编号问题，没有就开工。 */
  answer(runId: string, args: McpToolArgs<'answer_kickoff'>): { status: string; question?: string; next: string } {
    const { store } = this;
    const run = store.runs.getRun(runId);
    const session = run?.sessionId ? store.coordinator.getMainSession(run.sessionId) : undefined;
    const kickoff = store.kickoffs.get(args.kickoffId);
    const task = kickoff && store.tasks.getTask(kickoff.taskId);
    if (!session) throw new CodedError('bad_request', '只有主对话里的协调助手能答开工会');
    if (!kickoff || !task || task.workspaceId !== session.workspaceId) throw new CodedError('not_found', `这个项目里没有开工会 ${args.kickoffId}`);
    if (kickoff.status !== 'answering') throw new CodedError('conflict', kickoff.status === 'asking' ? '成员还在提问，等收齐再答' : '这次开工会已经答过了');
    const questions = new Map(store.kickoffs.questions(kickoff.id).map((q) => [q.id, q]));
    const unknown = args.answers.find((a) => !questions.has(a.questionId));
    if (unknown) throw new CodedError('bad_request', `开工会 ${kickoff.id} 里没有问题 ${unknown.questionId}`);
    const brief = kickoffBriefText(args.brief);
    // 问你的那几条按问题编号排：那张编号问题里的 1、2……和桌面开工会卡上的同一套编号
    const ask = args.answers.filter((a) => a.askUser).sort((a, b) => a.questionId - b.questionId);
    const answered = new Set(args.answers.filter((a) => a.askUser || a.answer).map((a) => a.questionId));
    const skipped = [...questions.keys()].filter((id) => !answered.has(id));
    const note = lines(kickoff.note, skipped.length > 0 ? [`协调助手没答第 ${skipped.join('、')} 条`] : []);
    store.transaction(() => {
      // 问你的那几条：协调助手给的建议也记下（answeredBy 为空，界面上写「协调助手的建议」），你答了以后换成你的回答
      for (const a of args.answers) {
        const answer = a.answer ?? null;
        store.kickoffs.answer(a.questionId, { answer, answeredBy: answer && !a.askUser ? 'coordinator' : null, askUser: a.askUser, later: a.later });
      }
    });
    if (ask.length === 0) {
      this.start(kickoff, { brief, ...(note ? { note } : {}) });
      return { status: 'started', next: '已开工：PalDock 把回答和开工说明发给成员。这一轮不用再告诉用户' };
    }
    const sessionId = this.deps.sessionOfTask(kickoff.taskId) ?? session.sessionId;
    const body = kickoffAskBody(
      task.title,
      ask.map((a) => {
        const q = questions.get(a.questionId)!;
        return { body: q.body, who: roleName(store, q.role), advice: a.answer ?? null };
      }),
    );
    const { ref, events } = store.transaction(() => {
      const notice = store.coordinator.addNotice({ sessionId, runId: null, kind: 'question', body, askNativeId: `${KICKOFF_ASK}${kickoff.id}` });
      const ref = noticeRef(notice.record.id);
      const message = store.messages.append(sessionId, 'system', `${ref} ${body}\n直接回复这个问题（一次答完各条），PalDock 记下后开工。`, null, null, HOST_SOURCE, undefined, task.id);
      const moved = store.kickoffs.setStatus(kickoff.id, kickoff.version, 'waiting_user', { brief, noticeId: notice.record.id, ...(note ? { note } : {}) });
      return { ref, events: [...notice.events, ...message.events, ...moved.events] };
    });
    this.publish(events);
    return { status: 'waiting_user', question: ref, next: `已合成一张编号问题（${ref}）问用户；他答完 PalDock 才开工。不要再用 notify_user 问同一件事` };
  }

  /** 协调助手作答的那次唤醒开始时，把一行摘要展开成全部问题（编号和原文）；不是开工会的唤醒返回 undefined。 */
  wakeDetail(summary: string): string | undefined {
    const id = WAKE_HEAD.exec(summary.replace(PROGRESS_WAKE_MARK, ''))?.[1];
    const kickoff = id ? this.store.kickoffs.get(id) : undefined;
    const task = kickoff && this.store.tasks.getTask(kickoff.taskId);
    if (!kickoff || !task) return undefined;
    const members = this.store.kickoffs.members(kickoff.id);
    const prompt = kickoffAnswerPrompt({
      kickoffId: kickoff.id,
      task: { ref: taskRef(task.id), title: task.title },
      questions: this.store.kickoffs.questions(kickoff.id).map((q) => ({ id: q.id, who: roleName(this.store, q.role), body: q.body })),
      missing: this.missing(members),
    });
    return `${PROGRESS_WAKE_MARK}${prompt}`;
  }

  /**
   * 重启时停在等协调助手作答：作答那次唤醒还在（被重启打断的由协调助手重新放回队列）就等它跑；
   * 已经结束了（结束的消息没来得及处理）或找不到，按原计划开工并写明，不让挂起的节点一直挂着。
   */
  private resumeAnswering(kickoff: KickoffRecord): void {
    const wake = this.store.coordinator.wakeByKey(answerWakeKey(kickoff.id));
    if (wake && (wake.status === 'pending' || wake.status === 'running')) return;
    if (wake) return this.wakeEnded(wake.id);
    this.start(kickoff, { note: lines(kickoff.note, ['重启后找不到协调助手作答的那次唤醒，按原计划开工']) });
  }

  /** 协调助手那一轮结束了还没作答：不卡住，按原计划开工并写明。 */
  private wakeEnded(wakeId: number): void {
    const wake = this.store.coordinator.getWake(wakeId);
    const id = wake && WAKE_HEAD.exec(wake.summary.replace(PROGRESS_WAKE_MARK, ''))?.[1];
    const kickoff = id ? this.store.kickoffs.get(id) : undefined;
    if (!kickoff || kickoff.status !== 'answering') return;
    const why = wake!.status === 'done' ? '协调助手这一轮没有作答' : `协调助手这一轮没做成（${wake!.note ?? wake!.status}）`;
    this.start(kickoff, { note: lines(kickoff.note, [`${why}，按原计划开工`]) });
  }

  // ---- 你答 ----

  /** 你答了那张编号问题（桌面、飞书、Telegram 任一处，问题本身在三处同步为已答）：记成要求的新一版，开工。 */
  replyFromUser(kickoffId: string, text: string, messageId: number | null): boolean {
    const { store } = this;
    const kickoff = store.kickoffs.get(kickoffId);
    const task = kickoff && store.tasks.getTask(kickoff.taskId);
    if (!kickoff || !task || kickoff.status !== 'waiting_user') return false;
    const asked = store.kickoffs.questions(kickoff.id).filter((q) => q.askUser);
    const current = store.requirements.current(task.id);
    const body = [
      current?.body ?? task.goal,
      `开工会上问你的（${asked.map((q, i) => `${i + 1}. ${q.body}`).join('；')}），你的回答：\n${text}`,
    ].join('\n\n');
    store.transaction(() => {
      for (const q of asked) store.kickoffs.answer(q.id, { answer: text, answeredBy: 'user', askUser: true, later: q.later });
      store.requirements.add({
        taskId: task.id,
        kind: 'kickoff',
        source: 'message',
        body: body.length > MAX_REQUIREMENT ? `${body.slice(0, MAX_REQUIREMENT)}…（后面截断）` : body,
        sourceMessageIds: [...(current?.sourceMessageIds ?? []), ...(messageId ? [messageId] : [])],
      });
    });
    this.start(kickoff, {});
    return true;
  }

  // ---- 开工、叫停 ----

  /** 开工：放出挂起的节点（排着队的派出去；在等上游的照常等，调度器推进时派）。 */
  private start(kickoff: KickoffRecord, patch: { brief?: string; note?: string }): void {
    const current = this.store.kickoffs.get(kickoff.id)!;
    if (!isOpen(current)) return;
    this.publish(this.store.kickoffs.setStatus(current.id, current.version, 'started', patch).events);
    for (const id of current.held) this.release.add(id);
  }

  private stopKickoff(kickoff: KickoffRecord): void {
    for (const member of this.store.kickoffs.members(kickoff.id)) this.disarm(kickoff.id, member.role);
    const current = this.store.kickoffs.get(kickoff.id)!;
    if (isOpen(current)) this.publish(this.store.kickoffs.setStatus(current.id, current.version, 'stopped', { note: '任务叫停，开工会一并停掉' }).events);
  }

  // ---- 开工时发给成员的 ----

  /**
   * 挂起过这个节点的开工会已经开工时，这个节点干活要带上的：这个角色在会上问的和得到的回答、你在会上的回答、开工说明；
   * 以及开工会那一轮的原生会话（干活时续用它）。没开过会的节点返回 undefined。
   */
  workContext(subtask: SubtaskRecord): { block: string; threadId: string | undefined } | undefined {
    const { store } = this;
    const kickoff = store.kickoffs.heldBy(subtask.taskId, subtask.id);
    if (kickoff?.status !== 'started') return undefined;
    const answers = store.kickoffs
      .questions(kickoff.id)
      .filter((q) => q.role === subtask.role || q.answeredBy === 'user')
      .map((q) => ({ body: q.body, answer: q.answer, by: q.answeredBy === 'user' ? '用户' : q.answeredBy === 'coordinator' ? '协调助手' : null }));
    const block = kickoffWorkBlock({ answers, brief: kickoff.brief });
    const member = store.kickoffs.members(kickoff.id).find((m) => m.role === subtask.role);
    const threadId = member?.runId ? (store.runs.getRun(member.runId)?.nativeThreadId ?? undefined) : undefined;
    return block || threadId ? { block, threadId } : undefined;
  }

  /** 审阅看的开工说明（跟在验收依据后面，只作参考）。 */
  reviewBlock(subtask: SubtaskRecord): string | undefined {
    const kickoff = this.store.kickoffs.heldBy(subtask.taskId, subtask.id);
    return kickoff?.status === 'started' && kickoff.brief ? kickoffWorkBlock({ answers: [], brief: kickoff.brief }) : undefined;
  }

  private publish(events: PersistentEvent[]): void {
    if (events.length > 0) this.deps.publish(events);
  }
}

/** 开工会问你的那张编号问题的正文（桌面对话、飞书、Telegram 是同一张）。 */
export function kickoffAskBody(taskTitle: string, items: readonly { body: string; who: string; advice: string | null }[]): string {
  const lines = items.map((q, i) => `${i + 1}. ${q.body}（${q.who}问的）${q.advice ? `\n   协调助手的建议：${q.advice}` : ''}`);
  return `开工会要你拿主意（任务「${taskTitle}」），答完就开工：\n${lines.join('\n')}`;
}

const isOpen = (k: KickoffRecord) => k.status === 'asking' || k.status === 'answering' || k.status === 'waiting_user';
const done = (status: KickoffMemberStatus) => KICKOFF_MEMBER_DONE.includes(status);
const lines = (head: string | null, rest: readonly string[]) => [head, ...rest].filter(Boolean).join('；');

/** 每个角色一轮，挂在它的第一个节点上（按确认时建出来的顺序）。 */
function firstNodeOfEachRole(subtasks: readonly SubtaskRecord[]): { role: string; subtaskId: string }[] {
  const first = new Map<string, string>();
  for (const s of subtasks) if (!first.has(s.role)) first.set(s.role, s.id);
  return [...first].map(([role, subtaskId]) => ({ role, subtaskId }));
}
