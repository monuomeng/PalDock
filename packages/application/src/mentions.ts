import { createHash } from 'node:crypto';
import { CodedError, type MentionRecord, type PersistentEvent, type RuntimeAdapter, type StorePort, type SteerAck, type SubtaskRecord, type TurnCheck } from '@paldock/contracts';
import { taskRef, textHead } from '@paldock/domain';
import { landingSession, originSession } from './landing-session.js';
import { COORDINATOR_ROLE, memberName, memberNodeKey } from './members.js';
import { roleName } from './task-service.js';
import { errorText } from './util.js';
import { PROGRESS_WAKE_MARK } from './wake-marks.js';

/** 投递服务用到的监管器能力（RunSupervisor 的一部分，测试里可以换）。 */
export interface MentionSupervisor {
  liveRunOf(subtaskId: string): { runId: string; memberId: string | null; runtime: string; ready: boolean } | undefined;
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
}

/** 插话交出去以后执行器怎么回的 → 投递记录的下一步。ended、not_sent 什么都没发出去，放回排队等下一次。 */
const AFTER_ACK: Record<SteerAck, Parameters<StorePort['mentions']['update']>[1] | 'requeue'> = {
  handed: { status: 'delivered' },
  ended: 'requeue',
  not_sent: 'requeue',
  rejected: { status: 'undelivered', reason: '执行器拒绝了这条消息' },
  unknown: { status: 'unknown', reason: '发出后没拿到回执，PalDock 不会自动重发' },
};

const STOPPED = '任务已叫停';
const RESTART_UNKNOWN = 'PalDock 重启时这条还在发送中，没能确认送到没有，PalDock 不会自动重发';

/**
 * 群里 @ 成员（AU-09）：你的原话记进任务群（发起对话里那一条，记上任务），投递记录先落盘再发；
 * 被 @ 的成员这一步正在跑就插话（Codex 同一轮 turn/steer，Claude 追加），协调助手收一条进度唤醒（不进主对话）。
 * 这一步没有在跑的 Run 时先排着（答复轮、开工时带上随 AU-10 做）。送达未知不自动重发，由你点「再发一次」或「不发了」。
 */
export class MentionService {
  constructor(private readonly deps: MentionDeps) {}

  private get store() {
    return this.deps.store;
  }

  /** 你在任务群里 @ 一个成员说一句（可以引用一条消息）。同一幂等键再提交返回原来那条。 */
  mention(input: { taskId: string; memberId: string; text: string; quotedMessageId?: number | null; idempotencyKey: string }): MentionRecord {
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
    const session = originSession(store, task.id) ?? landingSession(store, task.workspaceId, this.deps.publish);
    const name = this.nameOf(member.id);
    const { record, events } = store.transaction(() => {
      const message = store.messages.append(session.sessionId, 'user', `@${name} ${input.text}`, null, null, null, null, task.id);
      const added = store.mentions.add({ id, taskId: task.id, subtaskId: subtask.id, memberId: member.id, body: input.text, messageId: message.record.id, quotedMessageId: quoted?.id ?? null })!;
      const summary = `${PROGRESS_WAKE_MARK}任务 #${taskRef(task.id)}「${task.title}」：用户在任务群里 @了${name}：「${input.text.slice(0, 300)}」。PalDock 直接交给它，由它自己在群里答复；你只用来更新进度，不要转述。`;
      const wake = store.coordinator.addWake({ sessionId: session.sessionId, trigger: 'task_event', dedupeKey: `mention:${id}`, summary });
      return { record: added.record, events: [...message.events, ...added.events, ...(wake?.events ?? [])] };
    });
    this.deps.publish(events);
    this.deps.poke(session.sessionId);
    void this.deliver(id);
    return record;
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
    void this.deliver(resendId);
    return added.record;
  }

  /** 送达未知的，你点「不发了」：记未送达，写明是你选的。 */
  drop(id: string): MentionRecord {
    const mention = this.store.mentions.get(id);
    if (!mention) throw new CodedError('not_found', '找不到这条消息');
    if (mention.status !== 'unknown' && mention.status !== 'queued') throw new CodedError('conflict', '这条消息已经送达或已经放弃');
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
        else if (event.type === 'run.status_changed' && event.payload.to === 'running') this.deliverQueuedOfRun(event.aggregateId);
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
    const live = this.deps.supervisor.liveRunOf(mention.subtaskId);
    if (!live?.ready || live.memberId !== mention.memberId) return;
    const sending = this.store.mentions.markSending(id, live.runId, live.runtime === 'codex' ? 'steer' : 'append');
    if (!sending) return;
    this.deps.publish(sending.events);
    let ack: SteerAck;
    try {
      ack = await this.deps.supervisor.steer(mention.subtaskId, live.runId, id, this.steerText(mention));
    } catch (error) {
      this.deps.log(`mention ${id} steer failed: ${errorText(error)}`);
      ack = 'unknown';
    }
    const next = AFTER_ACK[ack];
    if (next === 'requeue') return void this.settle(id, { status: 'queued', targetRunId: null, via: null });
    // 已经由执行器的回报记成已送达（带说明行）的不往回改；Claude 刚写进 stdin 记「已交给执行器」
    const current = this.store.mentions.get(id)!;
    if (current.status !== 'sending') return;
    this.settle(id, ack === 'handed' ? { status: 'delivered', stage: 'handed' } : next);
  }

  /**
   * 重启后核对上次停在「发送中」的（AU-09 第 4 条）：Claude 按投递编号（插话的 uuid）在会话记录里找，
   * 找到了算已读到，后面已经有答复算这一轮处理了；没找到、Codex（没有可查的记录）都记送达未知，不重发。
   */
  async recoverSending(): Promise<void> {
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

  private deliverQueuedOfRun(runId: string): void {
    const run = this.store.runs.getRun(runId);
    if (!run) return;
    for (const m of this.store.mentions.open()) if (m.status === 'queued' && m.subtaskId === run.subtaskId) void this.deliver(m.id);
  }

  private undeliverStopped(taskId: string): void {
    for (const m of this.store.mentions.ofTask(taskId)) if (m.status === 'queued') this.settle(m.id, { status: 'undelivered', reason: STOPPED });
  }

  private settle(id: string, change: Parameters<StorePort['mentions']['update']>[1]): MentionRecord {
    const updated = this.store.mentions.update(id, change)!;
    this.deps.publish(updated.events);
    return updated.record;
  }

  /** 插进执行器的那句话：你的原话，引用的消息附在后面。 */
  private steerText(mention: MentionRecord): string {
    const quoted = mention.quotedMessageId == null ? null : this.store.messages.get(mention.quotedMessageId);
    const quote = quoted ? `\n\n用户引用了这条消息：\n${textHead(quoted.body, Number.MAX_SAFE_INTEGER, 6000).text}` : '';
    return `用户在任务群里 @你 说：\n${mention.body}${quote}\n\n请在群里直接答复用户；如果这改变了你这一步的要求，按新的要求做。`;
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
    const member = this.store.members.get(memberId)!;
    const sameRole = this.store.members.ofTask(member.taskId).filter((m) => m.role === member.role).length;
    return memberName(member, sameRole, (role) => roleName(this.store, role));
  }
}
