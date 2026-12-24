import { createHash } from 'node:crypto';
import {
  AgentRole,
  CodedError,
  evalGroupOn,
  type EvalGroupsInput,
  type MentionJudgedBy,
  type MentionRecord,
  type PersistentEvent,
  type RunRecord,
  type RuntimeAdapter,
  type StorePort,
  type SteerAck,
  type SubtaskRecord,
  type TaskRecord,
  type TaskRequirementRecord,
  type TurnCheck,
} from '@paldock/contracts';
import { runMachine, taskMachine, taskRef, textHead } from '@paldock/domain';
import { awakeTimeout, type AwakeTimer } from '@paldock/platform';
import { evalGroups, evalOn } from './coordinator-eval.js';
import { capText, FRAME_CAPS } from './frame-caps.js';
import { landingSession, originSession } from './landing-session.js';
import { COORDINATOR_ROLE, memberNodeKey } from './members.js';
import { appendChange, dependentsOf, MAX_CHANGE_WORDS, memberNameOf } from './requirement-change.js';
import { HOST_SOURCE } from './stop-service.js';
import { nodeTitle } from './task-graph-scheduler.js';
import { settleTask } from './transitions.js';
import { errorText } from './util.js';
import type { LiveRunInfo, RunPlan } from './run-supervisor.js';
import { carryWake, PROGRESS_WAKE_MARK } from './wake-marks.js';

/** 投递服务用到的监管器能力（RunSupervisor 的一部分，测试里可以换）。 */
export interface MentionSupervisor {
  liveRunOf(subtaskId: string): LiveRunInfo | undefined;
  queuedPurpose(subtaskId: string): RunRecord['purpose'] | undefined;
  enqueue(subtaskId: string, plan: RunPlan): void;
  replyThread(subtaskId: string): string | undefined;
  cancel(subtaskId: string): boolean;
  correct(subtaskId: string, runId: string): boolean;
  steer(subtaskId: string, runId: string, mentionId: string, text: string): Promise<SteerAck>;
  adapter(runtime: string): RuntimeAdapter | undefined;
}

export interface MentionDeps {
  store: StorePort;
  supervisor: MentionSupervisor;
  publish(events: PersistentEvent[]): void;
  /** 协调助手那边排了唤醒，尽快处理。 */
  poke(sessionId: string): void;
  log(message: string): void;
  /** 答复轮最长多久（缺省 10 分钟），到了停掉、没答的记送达未知。 */
  replyTimeoutMs?: number;
  /** 改要求登记时工作区里的三类差异（AU-10），宿主写进任务群；没给时不写。 */
  requirementDiffs?(taskId: string): Promise<string>;
  /** 更正后已完成步骤的复核（决定 86，评估开关后）：标记、回执里加一句、唤醒协调助手。 */
  requirementReview?: () => { onCorrected(task: TaskRecord, withdrawn: string): { note: string; events: PersistentEvent[] } } | undefined;
}

const REPLY_TIMEOUT_MS = 10 * 60_000;

/** 插话交出去以后执行器怎么回的 → 投递记录的下一步。ended、not_sent 什么都没发出去，放回排队等下一次。 */
const AFTER_ACK: Record<SteerAck, Parameters<StorePort['mentions']['update']>[1] | 'requeue'> = {
  handed: { status: 'delivered' },
  ended: 'requeue',
  not_sent: 'requeue',
  rejected: { status: 'undelivered', reason: '执行器拒绝了这条消息' },
  unknown: { status: 'unknown', reason: '发出后没拿到回执，PalDock 不会自动重发' },
};

const STOPPED = '任务已叫停';
/** 排着时写在说明行上的原因（AU-09 3b）。 */
const WAIT = {
  queued: '这一步排着，开工时会带上',
  notStarted: '这一步还没开工，开工时会带上',
  review: '这一步在审阅，审完后开一轮答复',
  kickoff: '开工会这一轮结束后再交给它',
  starting: '它这一轮刚开始，准备好就交给它',
  busy: '这一步有别的 Run 在跑，跑完再交给它',
  interrupting: '正在打断它这一轮，核实执行器退出后续用原会话开新一轮，带上这句',
  correcting: '它这一轮正在按你的打断停下，开新一轮时一起带上',
} as const;
/** 这一步转到这几种状态时，排着的纠偏那句要改说明行或记未送达（holdCorrection）。 */
const HOLDS_CORRECTION: ReadonlySet<string> = new Set(['queued', 'blocked', 'failed', 'cancelled']);
/** 开工时带在这一轮开头的两种：排着的 @、打断并纠偏的那句（AU-09 第 6 条）。 */
const AT_START: ReadonlySet<string | null> = new Set(['turn_start', 'interrupt']);
/** 还会自己开工的步骤：@ 排着，开工时带上。卡住的要等你处理才会再开工，不算（开答复轮，监督线程 11:02Z）。 */
const WILL_START: ReadonlySet<string> = new Set(['draft', 'queued', 'waiting_dependency']);
const STARTED = { resumed: '新开了一轮答复（续用它原来的会话）', handoff: '新开一轮，带上之前的交接', fresh: '新开一轮（原来的会话续不上）' } as const;
const NO_REPLY = '答复轮结束时没有回复，PalDock 不会自动重发';
const REPLY_FAILED = '答复轮没正常结束，没拿到答复，PalDock 不会自动重发';
const NOT_STARTED_RUN = '这一轮没开起来，没能确认交到没有，PalDock 不会自动重发';
const CORRECTION_HELD = '这一步转阻塞了，还没开新一轮：你点「恢复」或「重新开始」时带上这句';
const CORRECTION_QUEUED = '上一轮已经停下，这一步排队开新一轮（续用原会话），开工时带上这句';
const CORRECTION_DROPPED = '这一步已经结束（放弃或取消），纠偏没有发出';
const RESTART_UNKNOWN = 'PalDock 重启时这条还在发送中，没能确认送到没有，PalDock 不会自动重发';

/**
 * 群里 @ 成员（AU-09）：你的原话记进任务群（发起对话里那一条，记上任务），投递记录先落盘再发；
 * 被 @ 的成员这一步正在跑就插话（Codex 同一轮 turn/steer，Claude 追加），协调助手收一条进度唤醒（不进主对话）。
 * 这一步没有在跑的 Run 时（3b）：排着要开工、还没开工的，开工时带在这一轮的开头；在审阅的等审完；
 * 其余开一轮只读的答复轮（续用它原来的会话，续不上就新开带上交接），最后的回复署名记进任务群，不唤醒协调助手、不推外部渠道。
 * 送达未知不自动重发，由你点「再发一次」或「不发了」。
 */
export class MentionService {
  /** 开工时带上 @ 的 Run 怎么开的：续用原来的会话、新开带上交接（角色会话池）、新开（说明行用；只在内存里，重启后由 recoverSending 收尾）。 */
  private readonly started = new Map<string, 'resumed' | 'handoff' | 'fresh'>();
  /** 答复轮的计时（按 Run）：到时停掉，不让它一直占着这一步。 */
  private readonly timers = new Map<string, AwakeTimer>();
  /** 到时被停掉的答复轮（结束时说明行写超时）。 */
  private readonly expired = new Set<string>();

  constructor(private readonly deps: MentionDeps) {}

  private get store() {
    return this.deps.store;
  }

  /** 你在任务群里 @ 一个成员说一句（可以引用一条消息）。同一幂等键再提交返回原来那条。 */
  mention(input: { taskId: string; memberId: string; text: string; quotedMessageId?: number | null; idempotencyKey: string; interrupt?: boolean }): MentionRecord {
    const { store } = this;
    const task = store.tasks.getTask(input.taskId);
    if (!task || task.kind !== 'work') throw new CodedError('not_found', '找不到这个任务');
    const member = store.members.get(input.memberId);
    if (member?.taskId !== task.id) throw new CodedError('not_found', '这个任务里没有这个成员');
    if (member.role === COORDINATOR_ROLE) throw new CodedError('bad_request', '协调助手不用 @，直接在任务群里说就会交给它');
    if (task.stopRequestedAt) throw new CodedError('conflict', '任务已叫停，消息不会投递');
    const quoted = input.quotedMessageId == null ? null : store.messages.get(input.quotedMessageId);
    // 只能引用这个任务群里的消息：任务群里说的，或让协调助手提出这个任务的那几句（要求的来源消息）
    const inTask = quoted && (quoted.taskId === task.id || store.requirements.list(task.id).some((r) => r.sourceMessageIds.includes(quoted.id)));
    if (input.quotedMessageId != null && !inTask) throw new CodedError('not_found', '引用的消息不在这个任务群里');
    const id = `men_${createHash('sha256').update(`${task.id}:${input.idempotencyKey}`).digest('hex').slice(0, 24)}`;
    const existing = store.mentions.get(id);
    if (existing) return existing;

    const subtask = this.subtaskOf(task.id, member.id);
    if (!subtask) throw new CodedError('conflict', '这个成员现在没有负责的步骤');
    // 打断并纠偏（AU-09 第 6 条）：只停它自己这一步正在干活的那一轮；纠偏说明必填
    const live = input.interrupt ? this.deps.supervisor.liveRunOf(subtask.id) : undefined;
    if (input.interrupt && !input.text.trim()) throw new CodedError('bad_request', '打断要写纠偏说明：告诉它哪里不对、接下来怎么做');
    if (input.interrupt && (live?.purpose !== 'work' || live.memberId !== member.id)) throw new CodedError('conflict', '它这一步现在没有在干活，不用打断，直接 @ 它就行');
    const session = originSession(store, task.id) ?? landingSession(store, task.workspaceId, this.deps.publish);
    const name = this.nameOf(member.id);
    const { record, events } = store.transaction(() => {
      const message = store.messages.append(session.sessionId, 'user', `@${name} ${live ? '（打断并纠偏）' : ''}${input.text}`, null, null, null, null, task.id);
      const added = store.mentions.add({ id, taskId: task.id, subtaskId: subtask.id, memberId: member.id, body: input.text, messageId: message.record.id, quotedMessageId: quoted?.id ?? null })!;
      // 打断的那句先记下是纠偏、指向要停的那一轮（停之前落盘），由开新一轮时带上，不往这一轮里插
      const interrupting = live && store.mentions.update(id, { via: 'interrupt', targetRunId: live.runId, reason: WAIT.interrupting });
      if (interrupting) added.events.push(...interrupting.events);
      // 评估开关开着（AU-10）：先记「待判定」，依赖这一步的测试、审阅开工和判通过前等它判定完
      const judged = evalOn('requirement_change') ? store.mentions.judge(id, 'pending', null) : undefined;
      const summary = `${PROGRESS_WAKE_MARK}任务 #${taskRef(task.id)}「${task.title}」：用户在任务群里 @了${name}：「${input.text.slice(0, 300)}」。PalDock 直接交给它，由它自己答复（在任务群或它那一轮的执行记录里）；你只用来更新进度，不要转述。`;
      const wake = store.coordinator.addWake({ sessionId: session.sessionId, trigger: 'task_event', dedupeKey: `mention:${id}`, summary });
      // 评估开关开着：这次不单开一轮协调助手，只记进度（判成改要求时另有一次真的唤醒，那一轮会带上它；判成追问就到它下次开轮）
      const carried = wake && judged ? carryWake(store, wake.record.id) : [];
      return { record: judged?.record ?? added.record, events: [...message.events, ...added.events, ...(judged?.events ?? []), ...(wake?.events ?? []), ...carried] };
    });
    this.deps.publish(events);
    this.deps.poke(session.sessionId);
    // 这一轮刚好结束了、停不了：按普通的 @ 投（开工时带上或开答复轮）
    if (live && !this.deps.supervisor.correct(subtask.id, live.runId)) this.settle(id, { via: null, targetRunId: null, reason: null });
    void this.deliver(id);
    return store.mentions.get(id) ?? record;
  }

  /** 送达未知、未送达（不是因为叫停）的，你点「再发一次」：新开一行指向原来那条，照常投递。 */
  resend(id: string, idempotencyKey: string): MentionRecord {
    const original = this.store.mentions.get(id);
    if (!original) throw new CodedError('not_found', '找不到这条消息');
    if (original.status !== 'unknown' && original.status !== 'undelivered') throw new CodedError('conflict', '这条消息还在投递或已经送达');
    if (this.store.tasks.getTask(original.taskId)?.stopRequestedAt) throw new CodedError('conflict', '任务已叫停，不能再发');
    const resendId = `men_${createHash('sha256').update(`${id}:resend:${idempotencyKey}`).digest('hex').slice(0, 24)}`;
    const added = this.store.mentions.add({ ...original, id: resendId, resendOf: id });
    if (!added) return this.store.mentions.get(resendId)!;
    this.deps.publish(added.events);
    // 还在等判定的（AU-10）：判定跟着新发的那条走，原来那条不再挡下游
    if (original.judgement === 'pending') {
      this.judgeAs(id, null, null);
      added.record = this.judgeAs(resendId, 'pending', null);
    }
    void this.deliver(resendId);
    return added.record;
  }

  /** 送达未知的，你点「不发了」：记未送达，写明是你选的。 */
  drop(id: string): MentionRecord {
    const mention = this.store.mentions.get(id);
    if (!mention) throw new CodedError('not_found', '找不到这条消息');
    if (mention.status !== 'unknown' && mention.status !== 'queued') throw new CodedError('conflict', '这条消息已经送达或已经放弃');
    // 没送到就不用判定是不是改要求（AU-10）：不再挡下游
    if (mention.judgement === 'pending') this.judgeAs(id, null, null);
    return this.settle(id, { status: 'undelivered', reason: '你选了不发了' });
  }

  /** 执行器回报插话走到哪一步（经 RunSupervisor）：已读到、这次 Run 处理了、Run 结束时还没处理到。 */
  onSteerStatus(runId: string, id: string, status: 'read' | 'handled' | 'unknown'): void {
    const mention = this.store.mentions.get(id);
    if (mention?.targetRunId !== runId) return;
    if (status === 'unknown') return void this.settle(id, { status: 'unknown', reason: '它这一轮结束时还没处理到这条消息，PalDock 不会自动重发' });
    // 执行器的回报可能先于插话的返回值到（Codex 同一轮采纳）：先记成已送达
    this.settle(id, { status: 'delivered', stage: status, ...(status === 'handled' ? { adoptedRunId: runId } : {}) });
  }

  /** 事件：这一步有 Run 开好了就把排着的投出去；任务叫停了就把排着的都记未投递。 */
  onEvents(events: readonly PersistentEvent[]): void {
    for (const event of events) {
      try {
        if (event.type === 'task.stop_requested') this.undeliverStopped(event.aggregateId);
        else if (event.type === 'subtask.status_changed' && HOLDS_CORRECTION.has(event.payload.to)) this.holdCorrection(event.aggregateId);
        else if (event.type === 'run.status_changed' && event.payload.to === 'running') this.onRunning(event.aggregateId);
        else if (event.type === 'run.status_changed' && runMachine.isTerminal(event.payload.to)) this.onRunEnded(event.aggregateId);
      } catch (error) {
        this.deps.log(`mention event ${event.type} failed: ${errorText(error)}`);
      }
    }
  }

  /** 投一条排着的：这一步有成员正在跑的 Run 就插话，发送前先把目标 Run 落盘。没有就接着排。 */
  async deliver(id: string): Promise<void> {
    const mention = this.store.mentions.get(id);
    if (mention?.status !== 'queued') return;
    if (this.store.tasks.getTask(mention.taskId)?.stopRequestedAt) return void this.settle(id, { status: 'undelivered', reason: STOPPED });
    // 打断并纠偏的那句不往哪一轮里插：等打断的那一轮核实退出后，开新一轮时带在开头（startNotes）
    if (mention.via === 'interrupt') return;
    const subtask = this.store.tasks.getSubtask(mention.subtaskId);
    if (!subtask || subtask.status === 'cancelled') return void this.settle(id, { status: 'undelivered', reason: '这一步已取消' });
    const { supervisor } = this.deps;
    const live = supervisor.liveRunOf(subtask.id);
    if (!live) {
      const queued = supervisor.queuedPurpose(subtask.id);
      if (queued) return this.wait(mention, queued === 'review' ? WAIT.review : queued === 'kickoff' ? WAIT.kickoff : WAIT.queued);
      if (WILL_START.has(subtask.status)) return this.wait(mention, WAIT.notStarted);
      // 打断的那一轮已经让出、还在核实退出（这一步仍是执行中）：不开答复轮，等纠偏开的新一轮一起带上；转阻塞时 holdCorrection 再投
      if (subtask.status === 'running' && this.correctionQueued(subtask.id)) return this.wait(mention, WAIT.correcting);
      return this.startReply(mention, subtask);
    }
    // 正在被打断的那一轮不插：等纠偏开的新一轮一起带上
    if (live.purpose === 'work' && this.correctionQueued(subtask.id)) return this.wait(mention, WAIT.correcting);
    // 它自己这一步的 Run（干活或答复轮）开好了就插话；别的 Run 在跑时等它跑完
    const own = live.memberId === mention.memberId && (live.purpose === 'work' || live.purpose === 'reply');
    if (!own) return this.wait(mention, live.purpose === 'review' ? WAIT.review : live.purpose === 'kickoff' ? WAIT.kickoff : WAIT.busy);
    if (!live.ready) return this.wait(mention, WAIT.starting);
    const sending = this.store.mentions.markSending(id, live.runId, live.runtime === 'codex' ? 'steer' : 'append');
    if (!sending) return;
    this.deps.publish(sending.events);
    let ack: SteerAck;
    try {
      ack = await supervisor.steer(mention.subtaskId, live.runId, id, this.steerText(mention, live.purpose));
    } catch (error) {
      this.deps.log(`mention ${id} steer failed: ${errorText(error)}`);
      ack = 'unknown';
    }
    const next = AFTER_ACK[ack];
    if (next === 'requeue') return void this.settle(id, { status: 'queued', targetRunId: null, via: null, reason: null });
    // 已经由执行器的回报记成已送达（带说明行）的不往回改；Claude 刚写进 stdin 记「已交给执行器」
    const current = this.store.mentions.get(id)!;
    if (current.status !== 'sending') return;
    this.settle(id, ack === 'handed' ? { status: 'delivered', stage: 'handed', reason: null } : next);
  }

  /**
   * Run 建好、起执行器之前（RunSupervisor.startNotes）：这一步排着的、给这个成员的 @ 带在这一轮的开头，记成发送中、指向这次 Run。
   * 只给干活和答复轮；审阅、开工会不带。
   */
  startNotes(run: RunRecord): string | undefined {
    if (run.purpose !== 'work' && run.purpose !== 'reply') return undefined;
    const notes: string[] = [];
    let corrected = false;
    for (const m of this.store.mentions.open()) {
      if (m.status !== 'queued' || m.subtaskId !== run.subtaskId || (run.memberId !== null && m.memberId !== run.memberId)) continue;
      // 纠偏那句只带给干活的新一轮：答复轮只读，带进去等于没做
      if (m.via === 'interrupt' && run.purpose !== 'work') continue;
      const sending = this.store.mentions.markSending(m.id, run.id, m.via === 'interrupt' ? 'interrupt' : 'turn_start');
      if (!sending) continue;
      this.deps.publish(sending.events);
      corrected ||= m.via === 'interrupt';
      notes.push(this.mentionBlock(m));
    }
    if (notes.length === 0) return undefined;
    const own = run.nativeThreadId !== null && run.nativeThreadId === this.deps.supervisor.replyThread(run.subtaskId);
    this.started.set(run.id, own ? 'resumed' : run.roleSessionId !== null ? 'handoff' : 'fresh');
    const head = run.purpose === 'reply' ? '' : corrected ? '用户的纠偏说明：\n\n' : '开工前用户在任务群里 @ 了你：\n\n';
    return `${head}${notes.join('\n\n')}\n\n${mentionTail(run.purpose)}`;
  }

  /**
   * 答复轮正常结束（RunSupervisor.onReplyFinished）：最后的回复署名记进任务群（正文按帧上限截，全文在执行记录里），
   * 这一轮交到的、还没答复的 @ 记「这一轮处理了」并挂上这条消息；回复为空的记送达未知。都已经用 reply_in_group 答过的不再记一条。
   */
  onReplyFinished(runId: string, finalMessage: string | null): void {
    const run = this.store.runs.getRun(runId);
    const open = this.store.mentions.ofRun(runId).filter((m) => m.status === 'delivered' && m.replyMessageId === null);
    this.started.delete(runId);
    if (!run || open.length === 0) return;
    const text = finalMessage?.trim();
    if (!text) {
      for (const m of open) this.settle(m.id, { status: 'unknown', reason: NO_REPLY });
      return;
    }
    const message = this.postReply(open[0]!, run, text);
    for (const m of open) this.settle(m.id, { stage: 'handled', adoptedRunId: runId, replyMessageId: message });
  }

  /**
   * 重启后核对上次停在「发送中」的（AU-09 第 4 条）：Claude 按投递编号（插话的 uuid）在会话记录里找，
   * 找到了算已读到，后面已经有答复算这一轮处理了；没找到、Codex（没有可查的记录）都记送达未知，不重发。
   */
  async recoverSending(): Promise<void> {
    // 打断收尾时重启（AU-09 第 6 条）：存储层把这一步转成了阻塞，事件没经过这里，纠偏那句的说明行在这里改
    for (const subtaskId of new Set(this.store.mentions.open().filter((m) => m.via === 'interrupt' && m.status === 'queued').map((m) => m.subtaskId))) this.holdCorrection(subtaskId);
    for (const m of this.store.mentions.open()) {
      if (m.status !== 'sending') continue;
      try {
        const run = m.targetRunId ? this.store.runs.getRun(m.targetRunId) : undefined;
        const adapter = run?.runtime === 'claude' ? this.deps.supervisor.adapter(run.runtime) : undefined;
        const check: TurnCheck =
          adapter && run?.nativeThreadId ? await adapter.checkTurn(run.nativeThreadId, m.id).catch((): TurnCheck => ({ status: 'not_found' })) : { status: 'not_found' };
        if (this.store.mentions.get(m.id)?.status !== 'sending') continue;
        if (check.status === 'not_found') this.settle(m.id, { status: 'unknown', reason: RESTART_UNKNOWN });
        else if (check.status === 'completed') this.settle(m.id, { status: 'delivered', stage: 'handled', adoptedRunId: run!.id });
        else this.settle(m.id, { status: 'delivered', stage: 'read' });
      } catch (error) {
        this.deps.log(`mention ${m.id} recover failed: ${errorText(error)}`);
      }
    }
  }

  /**
   * reply_in_group（评估开关后，监督线程 10:27Z 第 4–6 条）：只在这次 Run 有交到了、还没答的 @ 时能用，
   * 记「这一轮处理了」并挂上这条消息；不唤醒协调助手、不推外部渠道。答复不改判定（同一句话可能先回一句再登记改要求）。
   * 指哪一条（Codex 2026-12-14 审 b2b38bf P1：连续两条 @ 时默认取最早一条，把追问答成了第一条）：只有一条没答的可以不给 mentionId，多于一条必须给。
   */
  replyInGroup(runId: string, text: string, mentionId?: string): { messageId: number; mentionId: string } {
    const run = this.store.runs.getRun(runId);
    const target = this.pickMention(runId, mentionId, {
      tool: 'reply_in_group',
      open: (m) => m.replyMessageId === null,
      none: '这一轮没有等你答复的 @：reply_in_group 只用来答复用户在任务群里 @ 你的话，不用来闲聊或汇报进度',
      done: '这条 @ 已经答过了（一条只答一次）',
    });
    if (!run) throw new CodedError('bad_request', '找不到这一轮');
    const messageId = this.postReply(target, run, text);
    this.settle(target.id, { stage: 'handled', adoptedRunId: runId, replyMessageId: messageId });
    return { messageId, mentionId: target.id };
  }

  /**
   * record_requirement_change（评估开关后，AU-10）：被 @ 的成员判断这句话是在改这一步的要求时调用。
   * 对应这次 Run 交到了、还在等判定的 @：只有一条可以不给 mentionId，多于一条必须给；版本只由用户的原话生成，成员不转述。
   */
  recordChange(runId: string, mentionId?: string): { version: number; mentionId: string; note: string } {
    const target = this.pickMention(runId, mentionId, {
      tool: 'record_requirement_change',
      open: (m) => m.judgement === 'pending',
      none: '这一轮没有等判定的 @：record_requirement_change 只用来登记用户在任务群里 @ 你时改的要求',
      done: '这条 @ 已经判定过了（一条只登记一次）',
    });
    assertChangeable(target);
    // 登记的这一轮算看过新版本（只认当前版本验收时，它自己的结论不算按旧版本做的）
    this.settle(target.id, { adoptedRunId: runId });
    const { version, note } = this.applyChange(target, 'assistant');
    return { version, mentionId: target.id, note };
  }

  /**
   * 成员的工具指的是哪条 @：只认这次 Run 交到了、已送达的。给了 mentionId 的必须是其中一条、而且还能处理（open）；
   * 没给的只在能处理的只有一条时取它，多于一条报错并列出各条的编号和开头几个字，不再默认取最早一条。
   */
  private pickMention(runId: string, mentionId: string | undefined, rule: { tool: string; open: (m: MentionRecord) => boolean; none: string; done: string }): MentionRecord {
    // 查询按（created_at, rowid）排，同一毫秒的两条 @ 也按插入顺序（d912c47 的 CI 47328638547 在 macOS 上失败过）
    const delivered = this.store.mentions.ofRun(runId).filter((m) => m.status === 'delivered');
    if (mentionId !== undefined) {
      const target = delivered.find((m) => m.id === mentionId);
      if (!target) throw new CodedError('bad_request', `${mentionId} 不是这一轮交给你、已经送达的 @：mentionId 只能填这一轮收到的 @ 后面带的编号`);
      if (!rule.open(target)) throw new CodedError('bad_request', rule.done);
      return target;
    }
    const open = delivered.filter(rule.open);
    if (open.length === 0) throw new CodedError('bad_request', rule.none);
    if (open.length === 1) return open[0]!;
    const list = open.map((m) => `${m.id}「${m.body.slice(0, 12)}${m.body.length > 12 ? '…' : ''}」`).join('、');
    throw new CodedError('bad_request', `这一轮有 ${open.length} 条 @ 可以对应：${list}。请用 mentionId 指明是哪一条，再调用 ${rule.tool}`);
  }

  /**
   * 你在任务群里替成员判定（AU-10）：它这一轮没正常结束、或消息送达未知时判定不了，只有你能点「只是问问」「按改要求处理」。
   * 已经判为改要求的再点「只是问问」：追加一条更正（内容回到改之前那一版），之前各轮看到的版本照旧，不改历史。
   */
  judge(id: string, judgement: 'question' | 'change'): MentionRecord {
    const mention = this.store.mentions.get(id);
    if (!mention) throw new CodedError('not_found', '找不到这条消息');
    if (mention.judgement === judgement) return mention;
    if (mention.judgement === null) throw new CodedError('conflict', '这条消息不用判定是不是改要求');
    if (judgement === 'change') return this.applyChange(mention, 'user').mention;
    if (mention.judgement === 'pending') return this.judgeAs(id, 'question', 'user');
    return this.correct(mention);
  }

  /**
   * 判为改要求：要求追加一版（上一版的内容 + 你这句原话，整个任务的，测试和审阅都按它验收），记判定，任务群里宿主回执一句，
   * 叫协调助手更新进度。这一步已经做完的回到待做、按新要求重做；依赖它、已经通过的节点验收作废，等它重做完再验。
   * 整个任务已经结束的不重开。
   */
  private applyChange(mention: MentionRecord, by: MentionJudgedBy): { version: number; note: string; mention: MentionRecord } {
    const { store } = this;
    const task = store.tasks.getTask(mention.taskId)!;
    const subtask = store.tasks.getSubtask(mention.subtaskId)!;
    const name = this.nameOf(mention.memberId);
    const title = nodeTitle(store, subtask);
    assertChangeable(mention);
    let redo = false;
    const result = store.transaction(() => {
      const previous = store.requirements.current(task.id, subtask.id);
      const addition = changeAddition(name, title, mention.body);
      const body = appendChange({ body: previous?.body ?? task.goal, version: previous?.version ?? null }, addition);
      const ids = [...(previous?.sourceMessageIds ?? []), ...(mention.messageId === null ? [] : [mention.messageId])];
      const requirement = store.requirements.add({ taskId: task.id, kind: 'change', source: 'message', body, sourceMessageIds: ids });
      const judged = store.mentions.judge(mention.id, 'change', by)!;
      const reopened = this.reopen(task, subtask, previous?.version ?? null, requirement.version);
      redo = reopened.redo;
      const note = `已把「${title}」的要求记成 v${requirement.version}（按你在群里 @${name} 说的原话），之后的测试和审阅按 v${requirement.version} 验收${reopened.note}。`;
      const events = [...judged.events, ...reopened.events, ...this.hostSays(task, note), ...this.wakeCoordinator(task, mention, `判为改要求，PalDock 记成要求 v${requirement.version}${reopened.note}`)];
      return { version: requirement.version, note, mention: judged.record, events };
    });
    this.deps.publish(result.events);
    this.postDiffs(task);
    if (redo) {
      const thread = store.runs.latestRun(subtask.id)?.nativeThreadId;
      this.deps.supervisor.enqueue(subtask.id, { prompt: redoPrompt(result.version, mention.body), continues: true, ...(thread ? { threadId: thread } : {}) });
    }
    return result;
  }

  /** 登记改要求后，把那一刻工作区里的三类差异写进任务群（git 要跑一会儿，不挡登记本身；失败只记日志）。 */
  private postDiffs(task: TaskRecord): void {
    const diffs = this.deps.requirementDiffs;
    if (!diffs) return;
    const pending: Promise<void> = diffs(task.id)
      .then((text) => {
        if (text) this.deps.publish(this.hostSays(task, text));
      })
      .catch((error: unknown) => this.deps.log(`requirement diffs for ${task.id} failed: ${errorText(error)}`))
      .finally(() => this.diffsPending.delete(pending));
    this.diffsPending.add(pending);
  }

  /** 改要求登记后还在算的三类差异（测试和退出时等它写完）。 */
  readonly diffsPending = new Set<Promise<void>>();

  /**
   * 「只是问问」更正一条已经判为改要求的：只撤掉这一条，追加一版 = 最初的要求（原话或开工确认单）+ 仍然有效的各条改动（按原来的先后）。
   * 历史版本不改（Codex 2026-12-14 审 b2b38bf P1：以前回到这一条之前那一版，后面登记的改动一起没了）。更正最后一条时和以前一样。
   */
  private correct(mention: MentionRecord): MentionRecord {
    const { store } = this;
    const task = store.tasks.getTask(mention.taskId)!;
    const all = store.requirements.list(task.id).filter((r) => r.status === 'active' && (r.subtaskId === null || r.subtaskId === mention.subtaskId));
    const change = all.findLast((r) => r.kind === 'change' && mention.messageId !== null && r.sourceMessageIds.at(-1) === mention.messageId);
    const result = store.transaction(() => {
      const judged = store.mentions.judge(mention.id, 'question', 'user')!;
      const rebuilt = change && this.withoutChange(task.id, all, change);
      if (!change || !rebuilt) return { mention: judged.record, events: judged.events };
      const requirement = store.requirements.add({ taskId: task.id, kind: 'correction', source: rebuilt.base.source, body: rebuilt.body, sourceMessageIds: rebuilt.sourceMessageIds });
      const kept = rebuilt.kept.length > 0 ? `，加上仍然有效的 ${rebuilt.kept.length} 条调整（${versions(rebuilt.kept)} 加的）` : '';
      const lost = rebuilt.skipped.length > 0 ? `；有 ${rebuilt.skipped.length} 条取不出原文，没有带上，见 ${versions(rebuilt.skipped)}` : '';
      const note =
        `已按你说的「只是问问」更正：撤掉了 @${this.nameOf(mention.memberId)} 的「${clipWords(mention.body)}」（v${change.version} 加的这一句），` +
        `现在的要求是 v${requirement.version}：v${rebuilt.base.version} 的内容${kept}${lost}。之前各轮按 v${change.version} 做的照旧记着；已经回到待做的步骤不自动撤回，要停的话直接说。`;
      // 按旧要求验收通过的步骤待复核（决定 86，评估开关后；关着时回执一字不变）
      const review = evalOn('requirement_change') ? this.deps.requirementReview?.()?.onCorrected(task, clipWords(mention.body)) : undefined;
      const said = review?.note ? `${note}${review.note}` : note;
      return { mention: judged.record, events: [...judged.events, ...(review?.events ?? []), ...this.hostSays(task, said)] };
    });
    this.deps.publish(result.events);
    return result.mention;
  }

  /**
   * 撤掉 change 之后的要求（在更正的事务里、判定已改成追问之后调用）：从 change 之前最后一版原话或开工确认单（base）起，
   * 按版本先后接上仍然有效的改动——同一条消息的 @ 有任何一行现在判为改要求的（重发的几行消息相同，只有新发的那行带判定；
   * 同一条消息登记过多次的只取最后一次），一行都找不到的照旧保留。
   * 每条改动加的那段从它自己那一版取（那一版 = 上一版 + 空行 + 这段）；取不出来（上一版太长被省略过）时按 @ 的原话重写一遍；
   * 既取不出、又找不到 @ 的接不上，列进 skipped（回执里写明）。没有 base 返回 undefined。
   */
  private withoutChange(taskId: string, all: readonly TaskRequirementRecord[], change: TaskRequirementRecord) {
    const base = all.filter((r) => r.version < change.version && (r.kind === 'original' || r.kind === 'kickoff')).at(-1);
    if (!base) return undefined;
    const mentions = this.store.mentions.ofTask(taskId);
    const rowsOf = (r: TaskRequirementRecord) => mentions.filter((m) => m.messageId !== null && m.messageId === r.sourceMessageIds.at(-1));
    const mentionOf = (r: TaskRequirementRecord) => rowsOf(r).find((m) => m.judgement === 'change') ?? rowsOf(r).at(-1);
    const changes = all.filter((r) => r.kind === 'change' && r.version > base.version);
    const live = changes.filter((r, i) => {
      const rows = rowsOf(r);
      const latest = changes.findLastIndex((x) => x.sourceMessageIds.at(-1) === r.sourceMessageIds.at(-1)) === i;
      return latest && (rows.length === 0 || rows.some((m) => m.judgement === 'change'));
    });
    let body = base.body;
    let version = base.version;
    const sourceMessageIds = [...base.sourceMessageIds];
    const kept: number[] = [];
    const skipped: number[] = [];
    for (const r of live) {
      const previous = all.filter((x) => x.version < r.version).at(-1);
      const head = previous ? `${previous.body}\n\n` : null;
      const m = mentionOf(r);
      const subtask = m && this.store.tasks.getSubtask(m.subtaskId);
      const addition = head && r.body.startsWith(head) ? r.body.slice(head.length) : m && subtask ? changeAddition(this.nameOf(m.memberId), nodeTitle(this.store, subtask), m.body) : null;
      if (addition === null) {
        skipped.push(r.version);
        continue;
      }
      body = appendChange({ body, version }, addition);
      version = r.version;
      kept.push(r.version);
      sourceMessageIds.push(...r.sourceMessageIds.slice(-1));
    }
    return { base, body, sourceMessageIds, kept, skipped };
  }

  /**
   * 改要求后重开做完的节点（在 applyChange 的事务里）：被 @ 的这一步做完了就回到待做（事务提交后派它重做），
   * 依赖它、已经通过的节点回到等依赖（验收作废，写明是按哪一版做的）。任务已经结束的不动，回执里说明。
   */
  private reopen(task: TaskRecord, subtask: SubtaskRecord, from: number | null, to: number): { redo: boolean; note: string; events: PersistentEvent[] } {
    const { store } = this;
    if (taskMachine.isTerminal(task.status)) return { redo: false, note: '；这个任务已经结束，不重开，要按新要求做请基于这个任务新建', events: [] };
    const events: PersistentEvent[] = [];
    const redo = subtask.status === 'succeeded';
    if (redo) events.push(...store.tasks.reopenSubtask(subtask.id, subtask.version, 'queued', `要求改成了 v${to}，按新要求重做`).events);
    const voided = subtask.planId ? dependentsOf(store.plans.graph(task.id), subtask.id).filter((n) => n.status === 'succeeded') : [];
    const old = from === null ? '旧版本' : `v${from}`;
    for (const node of voided) events.push(...store.tasks.reopenSubtask(node.id, node.version, 'waiting_dependency', `按 ${old} 做的验收作废：要求改成了 v${to}`).events);
    if (events.length > 0) events.push(...settleTask(store, task.id));
    const parts = [redo ? '；这一步已经做完，回到待做：之前的改动保留，在它上面按新要求接着改' : '', voided.length > 0 ? `；${voided.map((n) => `「${n.title}」`).join('、')}按 ${old} 做的验收作废，等它重做完再验` : ''];
    return { redo, note: parts.join(''), events };
  }

  /** 宿主在任务群里说一句（发起对话里，记上任务）。 */
  private hostSays(task: TaskRecord, text: string): PersistentEvent[] {
    const session = originSession(this.store, task.id) ?? landingSession(this.store, task.workspaceId, this.deps.publish);
    return this.store.messages.append(session.sessionId, 'system', text, null, null, HOST_SOURCE, undefined, task.id).events;
  }

  /** 协调助手收一条进度唤醒（不进主对话），之后对这一步的派工按新版本说。 */
  private wakeCoordinator(task: TaskRecord, mention: MentionRecord, what: string): PersistentEvent[] {
    const session = originSession(this.store, task.id) ?? landingSession(this.store, task.workspaceId, this.deps.publish);
    const summary = `${PROGRESS_WAKE_MARK}任务 #${taskRef(task.id)}「${task.title}」：用户在任务群里 @${this.nameOf(mention.memberId)} 的话「${mention.body.slice(0, 300)}」${what}。之后对这一步的派工说明写明「在用户这次调整之后」，不要自己改要求。`;
    const wake = this.store.coordinator.addWake({ sessionId: session.sessionId, trigger: 'task_event', dedupeKey: `mention-change:${mention.id}`, summary });
    if (wake) queueMicrotask(() => this.deps.poke(session.sessionId));
    return wake?.events ?? [];
  }

  private judgeAs(id: string, judgement: MentionRecord['judgement'], by: MentionJudgedBy | null): MentionRecord {
    const judged = this.store.mentions.judge(id, judgement, by)!;
    this.deps.publish(judged.events);
    return judged.record;
  }

  /** Run 开起来了：开工时带上的记已读到（说明行写怎么带上的），排着的插话投出去。 */
  private onRunning(runId: string): void {
    const run = this.store.runs.getRun(runId);
    if (!run) return;
    for (const m of this.store.mentions.ofRun(runId)) {
      if (m.status !== 'sending' || !AT_START.has(m.via)) continue;
      this.settle(m.id, { status: 'delivered', stage: 'read', adoptedRunId: runId, reason: this.startedReason(run, m) });
    }
    if (run.purpose === 'reply' && !this.timers.has(runId)) this.arm(run);
    this.deliverQueuedOf(run.subtaskId);
  }

  /**
   * Run 结束了：开工时带上、还没开起来的记送达未知；干活那一轮正常做完的记「这一轮处理了」；
   * 答复轮没正常结束的，交到了还没答的记送达未知（叫停的记未送达）。排着的 @ 等 Run 让出这一步再走（onRunReleased）。
   */
  private onRunEnded(runId: string): void {
    const run = this.store.runs.getRun(runId);
    if (!run) return;
    const stopped = !!this.store.tasks.getTask(this.store.tasks.getSubtask(run.subtaskId)?.taskId ?? '')?.stopRequestedAt;
    const timedOut = this.expired.delete(runId);
    this.timers.get(runId)?.stop();
    this.timers.delete(runId);
    for (const m of this.store.mentions.ofRun(runId)) {
      if (AT_START.has(m.via) && m.status === 'sending') this.settle(m.id, stopped ? { status: 'undelivered', reason: STOPPED } : { status: 'unknown', reason: NOT_STARTED_RUN });
      else if (m.status !== 'delivered' || m.replyMessageId !== null) continue;
      else if (run.purpose === 'reply' && run.status !== 'succeeded') this.settle(m.id, stopped ? { status: 'undelivered', reason: STOPPED } : { status: 'unknown', reason: timedOut ? this.timeoutReason() : REPLY_FAILED });
      else if (run.purpose === 'work' && run.status === 'succeeded' && AT_START.has(m.via)) this.settle(m.id, { stage: 'handled' });
    }
    // 这一轮正常结束、交到了、它没登记改要求的（AU-10）：记为追问，放行下游。没正常结束、送达未知的留着等你判定
    if (run.status === 'succeeded' && (run.purpose === 'work' || run.purpose === 'reply')) {
      for (const m of this.store.mentions.ofRun(runId)) if (m.status === 'delivered' && m.judgement === 'pending') this.judgeAs(m.id, 'question', 'host');
    }
    if (run.purpose !== 'reply' || run.status !== 'succeeded') this.started.delete(runId);
  }

  /** 答复轮开起来后计时：到时还在跑就停掉（只停这一轮，不动节点）。 */
  private arm(run: RunRecord): void {
    const timer = awakeTimeout(() => {
      this.timers.delete(run.id);
      if (this.deps.supervisor.liveRunOf(run.subtaskId)?.runId !== run.id) return;
      this.expired.add(run.id);
      this.deps.supervisor.cancel(run.subtaskId);
    }, this.deps.replyTimeoutMs ?? REPLY_TIMEOUT_MS);
    this.timers.set(run.id, timer);
  }

  private timeoutReason(): string {
    const minutes = Math.max(1, Math.round((this.deps.replyTimeoutMs ?? REPLY_TIMEOUT_MS) / 60_000));
    return `答复轮 ${minutes} 分钟没答完，已停掉，PalDock 不会自动重发`;
  }

  /** 这一步的 Run 让出来了（RunSupervisor.onRunReleased）：排着的 @ 再走一次，该开答复轮的开。 */
  onRunReleased(subtaskId: string): void {
    try {
      this.deliverQueuedOf(subtaskId);
    } catch (error) {
      this.deps.log(`mention redeliver ${subtaskId} failed: ${errorText(error)}`);
    }
  }

  /**
   * 打断并纠偏那句还排着时这一步的状态变了（AU-09 第 6 条）：重新排队的（纠偏后放回待做、重启后续用原会话重新排队）说明行写开工时带上；
   * 转阻塞（打断后核实不了退出，或打断收尾时重启被转成阻塞）的接着排，说明行改成等你恢复或重新开始时带上
   * （开新一轮时 startNotes 带在开头，只带一次）；放弃、取消了的记未送达。
   */
  private holdCorrection(subtaskId: string): void {
    const status = this.store.tasks.getSubtask(subtaskId)?.status;
    for (const m of this.store.mentions.open()) {
      if (m.status !== 'queued' || m.subtaskId !== subtaskId) continue;
      // 等打断收尾的普通 @：这一步有了去向就再投一次（排队的开工时带上，阻塞的开答复轮）
      if (m.via !== 'interrupt') {
        if (m.reason === WAIT.correcting) void this.deliver(m.id);
        continue;
      }
      if (status === 'queued') this.wait(m, CORRECTION_QUEUED);
      else if (status === 'blocked') this.wait(m, CORRECTION_HELD);
      else if (status === 'failed' || status === 'cancelled') this.settle(m.id, { status: 'undelivered', reason: CORRECTION_DROPPED });
    }
  }

  /** 这一步有排着的纠偏那句（打断还没收尾，或收尾后还没开新一轮）。 */
  private correctionQueued(subtaskId: string): boolean {
    return this.store.mentions.open().some((m) => m.status === 'queued' && m.via === 'interrupt' && m.subtaskId === subtaskId);
  }

  private deliverQueuedOf(subtaskId: string): void {
    for (const m of this.store.mentions.open()) if (m.status === 'queued' && m.subtaskId === subtaskId) void this.deliver(m.id);
  }

  /** 接着排，说明行写为什么（原因没变不再写一次）。 */
  private wait(mention: MentionRecord, reason: string): void {
    if (mention.reason !== reason) this.settle(mention.id, { reason });
  }

  /**
   * 开一轮答复（3b）：续用这一步最近一次干活的会话（执行器没换时），续不上就按角色会话池新开、带上之前的交接；
   * 只读，不改节点状态、不占尝试次数。排着的 @ 在这一轮开头一起带上（startNotes）。
   */
  private startReply(mention: MentionRecord, subtask: SubtaskRecord): void {
    const { store, supervisor } = this.deps;
    const session = store.tasks.getSessionOfSubtask(subtask.id);
    const role = AgentRole.safeParse(subtask.role);
    if (!session || !role.success) return void this.settle(mention.id, { status: 'undelivered', reason: '找不到这一步的会话，开不了答复轮' });
    const threadId = supervisor.replyThread(subtask.id);
    supervisor.enqueue(subtask.id, {
      prompt: REPLY_PROMPT,
      review: { sessionId: session.id, role: role.data },
      reply: true,
      ...(threadId ? { threadId } : {}),
      memberId: mention.memberId,
      wake: '答复轮：用户在任务群里 @ 了它，这一步没有在跑',
    });
    // 并发满了排在后面：写明排着
    if (store.mentions.get(mention.id)?.status === 'queued' && supervisor.queuedPurpose(subtask.id)) this.wait(mention, WAIT.queued);
  }

  private startedReason(run: RunRecord, mention: MentionRecord): string {
    if (mention.via === 'interrupt') return '打断了上一轮，续用原会话新开一轮，带上了这句';
    if (run.purpose !== 'reply') return '开工时带上了';
    return STARTED[this.started.get(run.id) ?? 'resumed'];
  }

  /** 答复轮的回复记进任务群：署名这个成员（speaker member:成员编号），挂在任务上，不唤醒协调助手、不推外部渠道。 */
  private postReply(mention: MentionRecord, run: RunRecord, text: string): number {
    const { store } = this;
    const task = store.tasks.getTask(mention.taskId)!;
    const session = originSession(store, task.id) ?? landingSession(store, task.workspaceId, this.deps.publish);
    const body = capText(text, FRAME_CAPS.message, '在执行记录里');
    const message = store.messages.append(session.sessionId, 'assistant', body, run.id, null, null, memberSpeaker(mention.memberId), task.id);
    this.deps.publish(message.events);
    return message.record.id;
  }

  private undeliverStopped(taskId: string): void {
    for (const m of this.store.mentions.ofTask(taskId)) if (m.status === 'queued') this.settle(m.id, { status: 'undelivered', reason: STOPPED });
  }

  private settle(id: string, change: Parameters<StorePort['mentions']['update']>[1]): MentionRecord {
    const updated = this.store.mentions.update(id, change)!;
    this.deps.publish(updated.events);
    return updated.record;
  }

  /** 插进执行器的那句话：你的原话（引用的消息附在后面），再加怎么答复。 */
  private steerText(mention: MentionRecord, purpose: RunRecord['purpose']): string {
    return `${this.mentionBlock(mention)}\n\n${mentionTail(purpose)}`;
  }

  private mentionBlock(mention: MentionRecord): string {
    const quoted = mention.quotedMessageId == null ? null : this.store.messages.get(mention.quotedMessageId);
    const quote = quoted ? `\n\n用户引用了这条消息：\n${textHead(quoted.body, Number.MAX_SAFE_INTEGER, 6000).text}` : '';
    // 评估开关开着时带上编号：同一轮收到好几条时，reply_in_group、record_requirement_change 用它指明是哪一条（Codex 2026-12-14 审 b2b38bf P1）
    const id = evalOn('group_reply') || evalOn('requirement_change') ? MENTION_ID_LINE(mention.id) : '';
    return `用户在任务群里 @你 说${id}：\n${mention.body}${quote}`;
  }

  /** 成员现在负责的步骤：有正在跑的 Run 的那一步，否则还没做完的第一步，都没有就最后一步。 */
  private subtaskOf(taskId: string, memberId: string): SubtaskRecord | undefined {
    const keys = new Set(this.store.members.steps(taskId).filter((s) => s.memberId === memberId).map((s) => s.nodeKey));
    const mine = this.store.tasks.listSubtasks(taskId).filter((s) => keys.has(memberNodeKey(s)));
    return (
      mine.find((s) => this.deps.supervisor.liveRunOf(s.id)?.memberId === memberId) ??
      mine.find((s) => s.status !== 'succeeded' && s.status !== 'cancelled') ??
      mine.at(-1)
    );
  }

  private nameOf(memberId: string): string {
    return memberNameOf(this.store, memberId);
  }
}

/** 交给成员的 @ 带的编号（评估开关后，钉住）：reply_in_group、record_requirement_change 的 mentionId 填它。 */
export const MENTION_ID_LINE = (id: string): string => `（编号 ${id}，答复或登记时用 mentionId 指明）`;

/** 任务群里成员发言的 speaker（答复轮的回复、reply_in_group）。 */
export const memberSpeaker = (memberId: string): string => `member:${memberId}`;

/** 改要求那一版在上一版后面加的一段（applyChange 写、更正重建时也按它重写）。 */
const changeAddition = (name: string, title: string, words: string) => `你在任务群里 @${name}（「${title}」这一步）改的要求：\n${words}`;

/** 回执里列的版本号：v3、v5。 */
const versions = (list: readonly number[]) => list.map((v) => `v${v}`).join('、');

/** 回执里引用原话的开头几个字。 */
const clipWords = (words: string) => (words.length > 20 ? `${words.slice(0, 20)}…` : words);

/** 你那句原话要完整进新一版要求：超过上限的不登记，说上限（不悄悄截）。 */
function assertChangeable(mention: MentionRecord): void {
  if (mention.body.length <= MAX_CHANGE_WORDS) return;
  throw new CodedError('bad_request', `这句话有 ${mention.body.length} 字，超过 ${MAX_CHANGE_WORDS} 字，不能整句记成要求：请用户把要改的地方精简后重新 @`);
}

/** 做完的步骤因为改要求回到待做（AU-10）：续用它原来的会话，按新版本接着改。 */
const redoPrompt = (version: number, words: string) =>
  [
    `用户在任务群里改了这一步的要求，PalDock 记成了 v${version}。用户的原话：`,
    words,
    '这一步之前已经做完。在原来的基础上按新要求接着做，做完照常用 submit_result 交接，并写明这次改了什么。',
  ].join('\n\n');

/** 答复轮的开头：只读、不改文件，最后的回复就是给用户的答复。用户的原话由 startNotes 接在后面。 */
const REPLY_PROMPT = [
  '这是答复轮：用户在任务群里 @ 了你，你这一步现在没有在跑，PalDock 开这一轮让你答复。',
  '这一轮只读：可以看文件、跑只读的命令，不能改文件，也不要开始干活或返工。',
  '答复要直接、具体；不知道的说不知道，需要先查的说清楚查了什么。',
].join('\n');

/**
 * 怎么答复（监督线程 10:16Z 第 2 条、10:27Z 第 7 条）：答复轮的最后回复就是群里的答复；干活那一轮里，
 * group_reply 开着用 reply_in_group 答，关着在这一轮的回复里答（会出现在执行记录里）。
 * requirement_change 开着时改要求由它判断、用 record_requirement_change 登记（AU-10）；关着时不自己改，由协调助手安排。
 * 两组都开、都关时和拆开关之前的两份逐字相同；只开一组的两份是拆的时候新写的（拆分方案第二节）。
 */
export function mentionTail(purpose: RunRecord['purpose'], groups: EvalGroupsInput = evalGroups()): string {
  const judging = evalGroupOn(groups, 'requirement_change');
  const replying = evalGroupOn(groups, 'group_reply');
  if (judging) {
    // AU-10：改要求由它自己判断、用 record_requirement_change 登记，版本由 PalDock 按用户原话生成
    const judge =
      '先判断这句话是只是问问，还是在改这一步的要求：改要求就调用 record_requirement_change 登记（PalDock 按用户的原话记成新版本，你不用转述）；' +
      '两种理解做法不同、上下文又确实分不清时，先追问一句。';
    if (purpose === 'reply') return `${judge}你这一轮最后的回复会署你的名记进任务群，直接写给用户。这一轮只读，登记了改要求的，PalDock 会安排按新要求重做。`;
    if (replying) return `${judge}用 reply_in_group 在任务群里答复用户（一条 @ 答一次）；登记了改要求的按新要求接着做，否则答完接着做你这一步。`;
    return `${judge}在这一轮的回复里答复用户（会出现在执行记录里）；登记了改要求的按新要求接着做，否则答完接着做你这一步。`;
  }
  const keep = '不要因为这句话自己改这一步的要求：要改的话说清楚你理解的改动，由协调助手安排。';
  if (purpose === 'reply') return `你这一轮最后的回复会署你的名记进任务群，直接写给用户。${keep}`;
  // 只开 group_reply：答复进任务群，改要求照旧由协调助手安排
  if (replying) return `用 reply_in_group 在任务群里答复用户（一条 @ 答一次），答完接着做你这一步。${keep}`;
  return `在这一轮的回复里答复用户（会出现在执行记录里），答完接着做你这一步。${keep}`;
}
