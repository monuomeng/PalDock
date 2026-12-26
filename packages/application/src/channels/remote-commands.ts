import type { ApprovalConversation } from '../approval-conversation.js';
import { randomBytes } from 'node:crypto';
import {
  CodedError,
  HELD_TARGET,
  noticeRef,
  type NoticeRecord,
  type Card,
  type ChannelActionRecord,
  type ConversationRecord,
  type PersistentEvent,
  type StorePort,
  type TaskDetail,
  type TaskRecord,
  type WorkspaceRecord,
} from '@paldock/contracts';
import { canApproveRemotely, canConfirmPlanRemotely, COMMAND_CLIPPED_TEXT, commandClippedForRemote, lateNote, momentText, parseFocusDuration, passedText, taskIdPrefix, type P2Limits } from '@paldock/domain';
import { answerOrder, type AnswerOrder } from '../answer-order.js';
import type { DeliveryService } from '../delivery.js';
import type { HostedProcessService } from '../hosted-processes.js';
import type { CoordinatorService } from '../coordinator.js';
import type { PlanService } from '../plan-service.js';
import type { StewardService } from '../steward-service.js';
import { HOST_SOURCE, isStopIntent, onlyStops, type StopService } from '../stop-service.js';
import { personalSpaceOf } from '../personal-space.js';
import type { CreateTaskInput, TaskService } from '../task-service.js';
import {
  clip,
  confirmAbandonCard,
  confirmCancelCard,
  confirmCreateCard,
  confirmDoneCard,
  focusCard,
  heldCard,
  helpCard,
  sessionsCard,
  notice,
  noticeCard,
  QUESTION_REPLY_TTL_MS,
  projectsCard,
  recentTasksCard,
  statusOf,
  SUBTASK_LABEL,
  taskCard,
  taskHistoryCard,
  taskRef,
  tasksCard,
  undeliveredCard,
  warning,
} from './cards.js';
import type { InboundOutcome } from './channel-hub.js';
import type { InboundContext, InboundHandler } from './inbound-processor.js';
import { HELD_TTL_MS, heldMessages, heldOf, heldPayload, saidBeforeRestore } from './held.js';
import { personalWhere, type ReceiptService } from './receipts.js';
import { decisionOf } from '../node-decisions.js';
import { nodeTitle } from '../task-graph-scheduler.js';

export interface RemoteCommandsDeps {
  store: StorePort;
  tasks: TaskService;
  /**
   * 协调助手主会话（P3-10）：普通文字和对编号问题的答复交给它。缺省时（P2 的测试与单独使用渠道时）
   * 普通文字仍按 P2 的规则直接提议新建任务。
   */
  coordinator?: CoordinatorService;
  /** 计划确认卡片上的确认 / 退回。 */
  plans?: PlanService;
  /** 协调助手在对话里问你的问题（0.3.8）。 */
  approvals?: () => ApprovalConversation | undefined;
  /** 免打扰（P4-09）：/dnd。 */
  delivery?: () => DeliveryService | undefined;
  /** 停止任务（P4-21）：/cancel 确认后走 StopService（收尾清单发回原对话）；缺省时直接取消。 */
  stop?: () => StopService | undefined;
  /** 项目管家（P5 第三片）：巡检单聊卡片上的「知道了」「记成待办」「去 GitHub ›」。 */
  steward?: () => StewardService | undefined;
  /** 托管进程（AU-14）：/stop 名字 停掉一个在运行的进程。 */
  hosted?: () => HostedProcessService | undefined;
  /** 交给协调助手的一句话回一张原地更新的回执（AU-15）；缺省时照旧回「收到，已交给协调助手」。 */
  receipts?: ReceiptService;
  publish(events: PersistentEvent[]): void;
  /** 回复卡片；subject 非空时更新本会话里同主题的那张卡片。 */
  reply(conversation: ConversationRecord, card: Card, subject?: string): void;
  now: () => Date;
  limits: P2Limits;
}

/** 命令里的任务编号（#a1b2c3）或分支名（paldock/<12 位>，前缀可配置，取最后一段）统一成 taskKey 的前缀。 */
const refOf = (arg: string) => arg.replace(/^#/, '').toLowerCase().split('/').at(-1) ?? '';

/** 群里只能看状态和建任务；继续、结束、取消、审批只在单聊（计划 P2-08、P2-10）。 */
// 回执提醒的「继续等」群里也能点；「叫停」只在单聊
const GROUP_ACTIONS = new Set<ChannelActionRecord['kind']>(['create_task', 'dismiss', 'switch_session', 'forward_to_coordinator', 'reply_question', 'receipt_wait']);
/** 带着参数就直接改东西的命令；别的只是看，或者还要再点一下。 */
const DIRECT_COMMANDS = new Set(['use', 'continue', 'dnd', 'switch']);
const DM_ONLY_COMMANDS = new Set(['cancel', 'continue', 'done', 'dnd', 'stop']);

/** 「正在回复」按人记：会话 + 绑定的账号。 */
const replyKey = (ctx: InboundContext) => `${ctx.conversation.id}|${ctx.account.id}`;

/** 回话和交给协调助手只用得着这些。 */
type Chat = Pick<InboundContext, 'conversation' | 'eventId' | 'sentAt' | 'dropped'>;

/** 一张确认卡片的编号：卡片上各按钮的共同目标，也是更新这张卡片的主题。 */
const newProposalId = () => `prop_${randomBytes(9).toString('base64url')}`;

/** 这句是不是点了按钮以后要说的那句：点之前就发了、过后才补投来的不是；分不清先后的请他再说一次。 */
const sinceClick = (order: AnswerOrder, clickedMs: number) => order({ subjects: [], createdAt: new Date(clickedMs).toISOString() });
const UNSURE_NEXT = '分不清这句是点按钮之前还是之后发的，没有处理，请再说一次。';

type Outcome = InboundOutcome | Promise<InboundOutcome>;

const errorText = (error: unknown) => (error instanceof CodedError ? error.message : '处理失败，请到电脑上查看');

/**
 * 已绑定账号在外部渠道能做的事：确定性命令（不经模型）、普通文字（单聊按当前任务续做，否则作为新任务目标、先发确认卡片），
 * 以及卡片按钮背后的一次性动作。所有改变状态的操作都调用与桌面相同的用例（TaskService）。
 */
export class RemoteCommands implements InboundHandler {
  constructor(private readonly deps: RemoteCommandsDeps) {}

  /**
   * 点了问题卡片上「回复这个问题」的人（2026-12-01）：会话 + 账号 → 在回复哪个问题、到什么时候。按人记，群里别人的话不会被当成答复。
   * 只放内存，重启丢了无妨（下一句就是普通消息，交给协调助手）；用掉、取消、发命令、叫停或过期就删。
   */
  private readonly replying = new Map<string, { noticeId: number; atMs: number; untilMs: number }>();

  /** 点了「换个做法」的人（AU-00 卡片，3.7）：下一句话就是新做法，交给那一步接着做。规则同上（按人记、只放内存、用掉或过期就删）。 */
  private readonly reworking = new Map<string, { subtaskId: string; version: number; atMs: number; untilMs: number }>();

  private get limits(): P2Limits {
    return this.deps.limits;
  }

  private get channels() {
    return this.deps.store.channels;
  }

  private say(ctx: Chat, card: Card, subject?: string): InboundOutcome {
    const late = lateNote(ctx.sentAt === undefined ? undefined : new Date(ctx.sentAt), this.deps.now());
    this.deps.reply(ctx.conversation, late ? { ...card, lines: [...card.lines, `（${late}）`] } : card, subject);
    return 'done';
  }

  /**
   * 普通文字：确定性命令照旧；「结束这个任务」交给宿主识别（P4-21）；明确回复编号问题（点了「回复这个问题」、引用问题、
   * 以 Q 编号开头）交给提问的一方；单聊里用 /continue 选中、正在待命或可接续的当前任务，仍当作它的下一步（你用命令明确选的）；
   * 其余一律交给协调助手（2026-12-01 Willem 定）。明确回复排在当前任务之前：以前单聊有待命任务时，引用问题的回复会被当成任务指令。
   */
  async text(ctx: InboundContext, text: string, replyTo?: string): Promise<InboundOutcome> {
    const trimmed = text.trim();
    const order = answerOrder(this.deps.store, { ...ctx, replyTo });
    const pending = this.pendingReply(ctx, order);
    // 发命令、叫停、取消都结束「正在回复」：之后的普通消息不会再被当成答复
    if (trimmed.startsWith('/')) {
      this.replying.delete(replyKey(ctx));
      this.reworking.delete(replyKey(ctx));
      return this.command(ctx, trimmed);
    }
    // 图片、文件等非文字消息由适配器转成空文本
    if (trimmed.length === 0) return this.say(ctx, notice('暂时只支持文字消息'));
    if (!onlyStops(trimmed) && saidBeforeRestore(this.deps.store, ctx, this.deps.now())) return this.hold(ctx, trimmed);
    const rework = this.pendingRework(ctx, order);
    if (rework && /^取消(回复)?[。.!！]?$/.test(trimmed)) {
      this.reworking.delete(replyKey(ctx));
      return this.say(ctx, notice('已取消', '这一步还在等你决定；接下来的消息照常交给协调助手。'));
    }
    if (rework?.unsure && !isStopIntent(trimmed)) return this.say(ctx, warning('没有交给这一步', UNSURE_NEXT));
    if (rework && !isStopIntent(trimmed)) {
      this.reworking.delete(replyKey(ctx));
      try {
        await this.deps.tasks.decideReview(rework.subtaskId, rework.version, 'rework', trimmed);
      } catch (error) {
        return this.say(ctx, warning('没有交给这一步', `${errorText(error)}。这句话没有发出去。`));
      }
      return this.say(ctx, notice('已按你说的新做法接着做', clip(trimmed, 200)));
    }
    if (pending !== undefined && /^取消回复[。.!！]?$/.test(trimmed)) {
      this.replying.delete(replyKey(ctx));
      return this.say(ctx, notice(`已取消回复 ${noticeRef(pending.noticeId)}`, '接下来的消息照常交给协调助手。'));
    }
    const current = ctx.conversation.kind === 'dm' ? this.detailOf(ctx.conversation.currentTaskId) : undefined;
    const coordinator = this.deps.coordinator;
    if (!coordinator) return current ? this.instruct(ctx, current, trimmed) : this.proposeTask(ctx, trimmed);
    // 「结束这个任务」优先（P4-21）：不当成对当前任务的返工指令，也不当成对待答问题的回复，交给宿主识别
    const stop = isStopIntent(trimmed);
    if (stop) {
      this.replying.delete(replyKey(ctx));
      return this.toCoordinator(ctx, coordinator, trimmed, order);
    }
    const named = pending && !pending.unsure ? undefined : this.questionOf(ctx, trimmed, replyTo);
    if (pending?.unsure && !named) return this.say(ctx, warning(`没有当成对 ${noticeRef(pending.noticeId)} 的回复`, UNSURE_NEXT));
    const question = pending && !pending.unsure ? { noticeId: pending.noticeId, text: trimmed } : named;
    if (question) {
      this.replying.delete(replyKey(ctx));
      return this.answer(ctx, coordinator, question);
    }
    if (current && (current.actions.review || current.actions.continueFrom)) return this.instruct(ctx, current, trimmed);
    return this.toCoordinator(ctx, coordinator, trimmed, order);
  }

  /** 恢复数据以前发的，不知道做过没有：不照做，留着等他点（手机的卡片、「待我处理」是同一件）。 */
  private hold(ctx: InboundContext, text: string): InboundOutcome {
    const target = HELD_TARGET + ctx.eventId;
    const { token } = this.channels.createAction({ conversationId: ctx.conversation.id, kind: 'forward_to_coordinator', targetId: target, payload: heldPayload({ text, sentAt: ctx.sentAt ?? null }), ttlMs: HELD_TTL_MS });
    this.heldChanged();
    return this.say(ctx, heldCard(text, token), target);
  }

  /** 在电脑上处理拦下的一句：再交给协调助手，或者不用了。 */
  settleHeld(token: string, forward: boolean): void {
    const held = this.channels.pendingActions(HELD_TARGET).find((a) => a.token === token);
    const conversation = held && this.channels.getConversation(held.conversationId);
    const action = conversation && this.channels.useAction(token, conversation.id);
    if (!action) throw new CodedError('conflict', '这句已经处理过了');
    if (forward) return this.releaseHeld(conversation, action);
    this.deps.reply(conversation, notice('这句不做了', clip(heldOf(action)!.text, 300)), action.targetId);
    this.heldChanged();
  }

  /** 他点了才交。话是旧的：「明天」这类按当时算，也不能拿来答现在的问题。 */
  private releaseHeld(conversation: ConversationRecord, action: ChannelActionRecord): void {
    const { text, sentAt } = heldOf(action)!;
    const coordinator = this.deps.coordinator;
    if (!coordinator) throw new CodedError('unavailable', '协调助手未启用');
    this.deps.reply(conversation, notice('再交给协调助手了', clip(text, 300)), action.targetId);
    this.heldChanged();
    this.toCoordinator({ conversation, eventId: `held:${action.token}`, ...(sentAt ? { sentAt } : {}) }, coordinator, text, () => 'other');
  }

  private heldChanged(): void {
    this.deps.publish([this.deps.store.restores.heldChanged(heldMessages(this.deps.store).length)]);
  }

  /** 这个人在这个聊天里点了「换个做法」、还没发新做法的那一步。 */
  private pendingRework(ctx: InboundContext, order: AnswerOrder): { subtaskId: string; version: number; unsure: boolean } | undefined {
    const pending = this.reworking.get(replyKey(ctx));
    if (pending && pending.untilMs > this.deps.now().getTime()) {
      const since = sinceClick(order, pending.atMs);
      return since === 'before' ? undefined : { ...pending, unsure: since === 'unsure' };
    }
    this.reworking.delete(replyKey(ctx));
    return undefined;
  }

  /** 这个人在这个聊天里正在回复的问题编号（点了「回复这个问题」还没用掉、没过期）。 */
  private pendingReply(ctx: InboundContext, order: AnswerOrder): { noticeId: number; unsure: boolean } | undefined {
    const pending = this.replying.get(replyKey(ctx));
    if (pending && pending.untilMs > this.deps.now().getTime()) {
      const since = sinceClick(order, pending.atMs);
      return since === 'before' ? undefined : { noticeId: pending.noticeId, unsure: since === 'unsure' };
    }
    this.replying.delete(replyKey(ctx));
    return undefined;
  }

  /**
   * 这句话是不是在明确回复某个编号问题（2026-12-01 Willem 定）：只认引用（回复）问题那条消息、或者用「Q 编号」开头；
   * 普通消息一律交给协调助手，即使只挂着一个待答问题也不当成答复，也不让你挑。
   */
  private questionOf(ctx: InboundContext, text: string, replyTo: string | undefined): { noticeId: number; text: string } | undefined {
    const quoted = replyTo ? /^notice:(\d+)$/.exec(this.channels.subjectOfMessage(ctx.conversation.id, replyTo) ?? '') : null;
    if (quoted) return { noticeId: Number(quoted[1]), text };
    const prefixed = /^(?:回复\s*)?Q(\d+)(?:[\s:：,，.。、]+|$)([\s\S]*)$/i.exec(text);
    if (prefixed && this.deps.store.coordinator.getNotice(Number(prefixed[1]))?.kind === 'question') return { noticeId: Number(prefixed[1]), text: prefixed[2]!.trim() || text };
    return undefined;
  }

  /** 明确回复编号问题：送达就说交给了谁；没送达 / 问题已经结束时原文留在卡片上，按钮把这句话原样发给协调助手，不用重新输入。 */
  private answer(ctx: InboundContext, coordinator: CoordinatorService, question: { noticeId: number; text: string }): InboundOutcome {
    const result = coordinator.replyToQuestion(question.noticeId, question.text, ctx.conversation.provider, ctx.eventId, ctx.sentAt);
    if (result.status === 'delivered') {
      const who = this.deps.store.coordinator.getNotice(question.noticeId)?.askNativeId ? '提问的助手' : '协调助手';
      return this.say(ctx, notice(`已把你的回复交给${who}（${noticeRef(question.noticeId)}）`, '它看完会在这里回复你。'));
    }
    const token = this.channels.createAction({ conversationId: ctx.conversation.id, kind: 'forward_to_coordinator', targetId: `notice:${question.noticeId}`, payload: question.text, ttlMs: this.limits.confirmActionTtlMs }).token;
    const head = result.status === 'undelivered' ? `${noticeRef(question.noticeId)} 没送达` : `${noticeRef(question.noticeId)} 已经答过或已结束`;
    const why = result.status === 'undelivered' ? '提问的那次执行已经结束，这句话没交到它手里。' : '这个问题已经不在等答复了。';
    return this.say(ctx, undeliveredCard(head, why, question.text, token));
  }

  /** 普通消息交给协调助手（不认问题编号：明确回复在 text() 里先分出去了）。 */
  private toCoordinator(ctx: Chat, coordinator: CoordinatorService, text: string, order: AnswerOrder): InboundOutcome {
    // 单聊没有默认项目：交给个人空间的协调助手（AU-16），回执上写明在个人空间答复；群里照旧要先设项目，不把私人空间接到群里
    const fallback = ctx.conversation.kind === 'group' ? undefined : personalSpaceOf(this.deps.store);
    const workspace = this.defaultWorkspace(ctx.conversation) ?? fallback;
    if (!workspace) return this.say(ctx, this.noProjectCard(ctx));
    const sessionId = coordinator.externalSession(ctx.conversation, workspace.id);
    if (onlyStops(text)) this.dropEarlier(ctx, sessionId);
    const summary = text;
    const received = coordinator.receiveExternal(sessionId, text, ctx.conversation.provider, ctx.eventId, summary, { sentAt: ctx.sentAt ?? null, order });
    // 宿主已经处理掉（叫停）：它的话会作为 PalDock 的消息转发到这里，不再回执
    if (received?.handled) return 'done';
    if (received && this.deps.receipts) {
      this.deps.receipts.open(ctx.conversation, received.wakeId);
      return 'done';
    }
    const where = workspace.kind === 'personal' ? `${personalWhere({ name: workspace.name, hasProjects: this.projects().length > 0 }, false)}。它会在这里回复你。` : `项目：${workspace.name}。它会在这里回复你；直接建任务请发 /new 内容。`;
    return this.say(ctx, notice('收到，已交给协调助手', where));
  }

  /**
   * 整句叫停：在它之前说、协调助手还没开始看的也不看了，免得叫停以后再去开工。过后才收到的叫停不碰，那些可能是后来说的。
   * 连同渠道那边作废的，在对话里说一声。
   */
  private dropEarlier(ctx: Chat, sessionId: string): void {
    const { store } = this.deps;
    const late = !!lateNote(ctx.sentAt === undefined ? undefined : new Date(ctx.sentAt), this.deps.now());
    const events = store.transaction(() => {
      const earlier = late ? [] : store.coordinator.pendingWakes(sessionId).filter((w) => w.trigger === 'user_message');
      const wakes = earlier.filter((w) => w.handling !== 'joined');
      // 合在正在跑的那一轮里的：已经在看了，不说「没有处理」；那一轮没跑成也不再单开
      const seen = earlier.filter((w) => w.handling === 'joined').flatMap((w) => store.coordinator.setWake(w.id, 'done', { note: '他叫停时，已经在和后面几句一起处理' }).events);
      const count = wakes.length + (ctx.dropped ?? 0);
      if (count === 0) return seen;
      return [...seen, ...wakes.flatMap((w) => store.coordinator.setWake(w.id, 'dropped', { note: '他叫停了' }).events), ...store.messages.append(sessionId, 'system', `叫停之前发的 ${count} 条没有处理，需要的话请再发一次。`, null, null, HOST_SOURCE).events];
    });
    this.deps.publish(events);
  }

  /** 当前任务的详情；任务已不存在时当作没有当前任务。 */
  private detailOf(taskId: string | null): TaskDetail | undefined {
    if (!taskId) return undefined;
    try {
      return this.deps.tasks.getTask(taskId);
    } catch {
      return undefined;
    }
  }

  /**
   * 单聊里给当前任务的一句话，按服务端给出的可用操作（与桌面同一套规则）：待命中就是下一步指令（同一 worktree、同一会话）；
   * 已结束且可接续就基于它新建任务；阻塞时请到电脑上处理；其余已结束的当作新任务目标；执行中不建任务。继续不发确认卡片（P2-10）。
   */
  private async instruct(ctx: InboundContext, { task, subtask, actions }: TaskDetail, instruction: string): Promise<InboundOutcome> {
    const ref = `#${taskRef(task.id)}`;
    try {
      if (actions.review && subtask) {
        await this.deps.tasks.decideReview(subtask.id, subtask.version, 'rework', instruction);
        return this.say(ctx, notice(`${ref} 继续执行`, clip(instruction, 200), '完成后会在这里通知你；想另起新任务请发 /new 内容。'));
      }
      if (actions.continueFrom) {
        const input = { continuedFromTaskId: task.id, goal: instruction, idempotencyKey: `channel:${ctx.conversation.id}:${ctx.eventId}` };
        await this.startTask(ctx, input, (created) => `已新建任务 #${created}，接着 ${ref} 做`);
        return 'done';
      }
      if (actions.restart) return this.say(ctx, warning(`${ref} 被阻塞`, '请到电脑上恢复、重新开始或放弃；想另起新任务请发 /new 内容。'));
      if (!actions.cancel) return this.proposeTask(ctx, instruction);
      return this.say(ctx, notice(`${ref} 还在执行`, '这句话没有发出去，等它停下后再发；想另起新任务请发 /new 内容。', `/cancel ${ref} 可以取消。`));
    } catch (error) {
      return this.say(ctx, warning('没有完成', errorText(error)));
    }
  }

  /** 建任务（确认卡片上点了确认，或接续已结束的任务）：结果回发本会话；单聊里成为当前任务。 */
  private async startTask(
    ctx: InboundContext,
    input: Pick<CreateTaskInput, 'rootPath' | 'continuedFromTaskId' | 'goal' | 'idempotencyKey'>,
    head: (ref: string) => string,
    subject?: string,
  ): Promise<void> {
    const detail = await this.deps.tasks.createTask({ ...input, checkConfirmed: false, originConversationId: ctx.conversation.id });
    if (ctx.conversation.kind === 'dm') this.channels.setCurrentTask(ctx.conversation.id, detail.task.id);
    this.say(ctx, notice(head(taskRef(detail.task.id)), detail.task.title, '完成或需要处理时会在这里通知你。'), subject);
  }

  private command(ctx: InboundContext, text: string): Outcome {
    const [head = '', ...rest] = text.split(/\s+/);
    const name = head.slice(1).toLowerCase();
    const arg = rest.join(' ').trim();
    const group = ctx.conversation.kind === 'group';
    if (arg && DIRECT_COMMANDS.has(name) && saidBeforeRestore(this.deps.store, ctx, this.deps.now())) {
      return this.say(ctx, warning('这个命令没有照做', `${clip(text, 200)} 是恢复数据以前发的，不知道当时做过没有。还要的话再发一次。`));
    }
    if (group && DM_ONLY_COMMANDS.has(name)) return this.say(ctx, warning('群里不能做这个操作', '继续、结束、取消任务请到单聊或电脑上操作。'));
    switch (name) {
      case 'start':
      case 'help':
        return this.say(ctx, helpCard(group));
      case 'projects':
        return this.say(ctx, projectsCard(this.visibleWorkspaces(ctx), ctx.conversation.defaultWorkspaceId));
      case 'use':
        return this.useWorkspace(ctx, arg);
      case 'tasks':
        return this.say(ctx, tasksCard(this.visibleTasks(ctx), ctx.conversation.currentTaskId));
      case 'status':
        return this.withTask(ctx, arg, (task) => {
          const detail = this.deps.tasks.getTask(task.id);
          return this.say(ctx, taskCard(detail.task, detail.workspace, statusOf(detail), detail.subtask?.statusReason ?? null));
        });
      case 'new':
        if (!arg) return this.say(ctx, notice('请带上新任务的目标', '例如：/new 给登录页加一个「记住我」'));
        return this.proposeTask(ctx, arg);
      case 'cancel':
        return this.withTask(ctx, arg, (task) => this.confirmCancel(ctx, task));
      case 'continue':
        return this.continueCommand(ctx, arg);
      case 'done':
        return this.withTask(ctx, arg, (task) => this.confirmDone(ctx, task));
      case 'dnd':
        return this.focusCommand(ctx, arg);
      case 'sessions':
        return this.sessionsList(ctx, arg);
      case 'switch':
        return this.switchSession(ctx, arg);
      case 'stop':
        return this.stopProcess(ctx, arg);
      default:
        return this.say(ctx, notice('不认识这个命令', '发送 /help 查看可用命令。'));
    }
  }

  /**
   * 群聊能看到的范围（Codex 复核 P1）：只有这个群的项目。单聊返回 undefined（不限）；群还没定项目时返回 null，什么都不列，
   * 免得把私人项目的名字、会话标题和最近的话发到群里。
   */
  private groupScope(ctx: InboundContext): WorkspaceRecord | null | undefined {
    if (ctx.conversation.kind !== 'group') return undefined;
    return this.defaultWorkspace(ctx.conversation) ?? null;
  }

  /**
   * /stop 名字（AU-14）：停掉一个托管的进程（在运行、启动中、没确认停掉的），按进程树核实后回结果；
   * 不带名字或找不到时列出在运行的。重名的不猜，请到电脑上的项目页停。
   */
  private async stopProcess(ctx: InboundContext, arg: string): Promise<InboundOutcome> {
    const hosted = this.deps.hosted?.();
    if (!hosted) return this.say(ctx, warning('停不了', '这里没有接上 PalDock 的进程管理，请到电脑上的项目页停。'));
    const live = this.deps.store.processes.active().filter((p) => p.status !== 'asking');
    const name = arg.replace(/^[「"']|[」"']$/g, '').trim();
    const hits = live.filter((p) => p.name === name);
    const listed = () => live.map((p) => `- 「${p.name}」（${p.kind === 'job' ? '长任务' : '常驻进程'}，项目 ${this.deps.store.tasks.getWorkspace(p.workspaceId)?.name ?? '?'}）`).join('\n');
    if (hits.length !== 1) {
      if (live.length === 0) return this.say(ctx, notice('现在没有在运行的进程', 'PalDock 托管的常驻进程和长任务都不在运行。'));
      const head = !name ? '在运行的进程' : hits.length > 1 ? `有 ${hits.length} 个叫「${name}」的进程` : `没有叫「${name}」的在运行`;
      const how = hits.length > 1 ? '重名的请到电脑上的项目页「常驻进程」里停。' : '发 /stop 名字 停掉其中一个。';
      return this.say(ctx, notice(head, listed(), how));
    }
    this.say(ctx, notice(`正在停「${name}」…`, '按进程树结束并核实，停完再告诉你。'));
    try {
      const after = await hosted.stopByUser(hits[0]!.id);
      if (after.status === 'stopped') return this.say(ctx, notice(`已停止「${name}」`, '按进程树核实过已经退出。'));
      return this.say(ctx, warning(`「${name}」没能确认停掉`, `${after.outcomeText ?? ''}。可以再发一次 /stop ${name}，或到电脑上的项目页看。`));
    } catch (error) {
      return this.say(ctx, warning('没有停', errorText(error)));
    }
  }

  /** 代码项目（不含个人空间，AU-16）：/projects、/use 编号、默认项目推断、/dnd 例外都只认项目，和加个人空间之前一样。 */
  private projects(): WorkspaceRecord[] {
    return this.deps.store.tasks.listWorkspaces().filter((w) => w.kind === 'project');
  }

  private visibleWorkspaces(ctx: InboundContext): WorkspaceRecord[] {
    const scope = this.groupScope(ctx);
    return scope === undefined ? this.projects() : scope ? [scope] : [];
  }

  private visibleTasks(ctx: InboundContext) {
    const scope = this.groupScope(ctx);
    const { tasks } = this.deps.store;
    if (scope === undefined) return tasks.listTasks(this.limits.taskListSize);
    return scope ? tasks.listTasksOfWorkspace(scope.id, this.limits.taskListSize) : [];
  }

  /** 没有可用项目时的回复：单聊列出项目；群里不列（只说怎么设）。 */
  private noProjectCard(ctx: Chat): Card {
    if (ctx.conversation.kind === 'group') return notice('这个群还没有设项目', '发送 /use <项目名> 设置，或在电脑上设置。');
    return projectsCard(this.projects(), null);
  }

  /** 可以切换的会话：单聊是所有项目的协调助手主会话，群里只有本群项目的；卡片编号、/switch 编号和按钮都用这一份列表。 */
  private switchable(ctx: InboundContext) {
    const all = this.deps.coordinator?.overview() ?? [];
    const scope = this.groupScope(ctx);
    const visible = scope === undefined ? all : scope ? all.filter((s) => s.session.workspaceId === scope.id) : [];
    return visible;
  }

  /** /sessions：列表加每个会话一个「切到」按钮（按钮绑定会话 ID，不靠编号）。 */
  private sessionsList(ctx: InboundContext, arg = ''): InboundOutcome {
    const scope = this.groupScope(ctx);
    if (scope === null) return this.say(ctx, this.noProjectCard(ctx));
    const sessions = this.switchable(ctx);
    const pageSize = 5;
    const pages = Math.max(1, Math.ceil(sessions.length / pageSize));
    const page = arg ? Number(arg) : 1;
    if ((arg && !/^\d+$/.test(arg)) || page < 1 || page > pages) {
      return this.say(ctx, notice('会话页码无效', `页码范围为 1–${pages}，发送 /sessions 查看第一页。`));
    }
    const offset = (page - 1) * pageSize;
    const proposal = newProposalId();
    const token = (sessionId: string) =>
      this.channels.createAction({ conversationId: ctx.conversation.id, kind: 'switch_session', targetId: proposal, payload: sessionId, ttlMs: this.limits.confirmActionTtlMs }).token;
    return this.say(ctx, sessionsCard(sessions.slice(offset, offset + pageSize), ctx.conversation.mainSessionId, scope?.name ?? null, token, { offset, pages, page }), proposal);
  }

  /**
   * /switch（P4-07，2026-11-26 已定）：单聊 `/switch <编号>`；群里 `/switch <编号>` 或 `/switch <本群项目名> <编号>`，编号都是 /sessions 卡片上的编号。
   * 群里只能切到本群项目的会话，错误提示也不提别的项目。不带参数显示当前会话。只有已绑定的账号能走到这里；每次切换写审计，旧会话里还在问你的问题提醒一句。
   */
  private switchSession(ctx: InboundContext, arg: string): InboundOutcome {
    const { conversation } = ctx;
    const { store } = this.deps;
    const scope = this.groupScope(ctx);
    if (scope === null) return this.say(ctx, this.noProjectCard(ctx));
    const current = conversation.mainSessionId ? store.coordinator.getMainSession(conversation.mainSessionId) : undefined;
    const shown = current && (!scope || current.workspaceId === scope.id) ? current : undefined;
    if (!arg) {
      const name = (id: string) => store.tasks.getWorkspace(id)?.name ?? '';
      if (shown) return this.say(ctx, notice(`当前会话：${name(shown.workspaceId)} · ${shown.title}`, '发送 /sessions 列出可以切换的会话。'));
      return this.say(ctx, notice(current ? '当前会话不在本群的项目里' : '还没有会话', '发送 /sessions 列出可以切换的会话。'));
    }
    const all = this.switchable(ctx);
    const parts = arg.split(/\s+/);
    const index = /^\d+$/.test(parts.at(-1) ?? '') ? Number(parts.pop()) : undefined;
    const project = parts.join(' ');
    if (scope && project && project !== scope.name) {
      return this.say(ctx, notice(`群里只能切到「${scope.name}」的会话`, `例如 /switch ${scope.name} 1；发送 /sessions 查看。`));
    }
    const target = index !== undefined && (scope || !project) ? all[index - 1] : undefined;
    if (!target) return this.sessionsList(ctx);
    return this.switchTo(ctx, target, shown);
  }

  private switchTo(ctx: InboundContext, target: ReturnType<RemoteCommands['switchable']>[number], shown: { sessionId: string; title: string } | undefined): InboundOutcome {
    const { conversation, account } = ctx;
    const { store } = this.deps;
    if (target.session.sessionId === conversation.mainSessionId) return this.say(ctx, notice(`已经在「${target.workspaceName} · ${target.session.title}」里了`));
    const switched = this.channels.switchMainSession(conversation.id, target.session.sessionId, target.session.workspaceId);
    if (!switched) return this.say(ctx, warning('这个会话已经连着另一个聊天', '同一个会话只能连一个外部聊天；请选别的会话，或在电脑上新建一个。'));
    store.audit.append(`channel:${account.id}`, 'channel.switch', target.session.sessionId, `ok:${conversation.kind}`);
    const lines = ['之后在这里说的话进这个会话，协调助手的回复也回到这里。'];
    const current = conversation.mainSessionId ? store.coordinator.getMainSession(conversation.mainSessionId) : undefined;
    if (current && store.questions.openOf(current.sessionId)) {
      const which = shown ? `「${shown.title}」` : '';
      lines.push(`原来的会话${which}里还有一个问题在等你回答，要回答请先 /switch 回去，或到电脑上处理。`);
    }
    return this.say(ctx, notice(`已切换到 ${target.workspaceName} · ${target.session.title}`, ...lines));
  }

  /** /dnd 2h [项目名]、/dnd off、/dnd（查看）。设例外只认项目名；要按任务设，在对话里跟协调助手说。 */
  private focusCommand(ctx: InboundContext, arg: string): InboundOutcome {
    const delivery = this.deps.delivery?.();
    if (!delivery) return this.say(ctx, notice('这里还不能设免打扰', '请在电脑上的 PalDock 托盘菜单里设置。'));
    const [first = '', ...rest] = arg.split(/\s+/);
    if (!first) return this.say(ctx, focusCard(delivery.view()));
    const parsed = parseFocusDuration(first);
    if (parsed === 'off') {
      const wasActive = delivery.view().active;
      return this.say(ctx, focusCard(wasActive ? delivery.end() : { ...delivery.view(), lastSummary: null }, wasActive));
    }
    if (parsed === undefined) return this.say(ctx, notice('没看懂时长', '例如 /dnd 2h、/dnd 90m、/dnd 1.5小时；最长 24 小时。/dnd off 结束。'));
    const name = rest.join(' ').trim();
    const workspace = name ? this.projects().find((w) => w.name === name) : undefined;
    if (name && !workspace) return this.say(ctx, projectsCard(this.projects(), ctx.conversation.defaultWorkspaceId));
    // 过后才收到的：从他发的时候算起
    const now = this.deps.now();
    const sent = ctx.sentAt ? new Date(ctx.sentAt) : now;
    const until = new Date(sent.getTime() + parsed);
    const minutes = Math.ceil((until.getTime() - now.getTime()) / 60_000);
    if (minutes < 1) return this.say(ctx, notice('免打扰没设', passedText(`/dnd ${arg}`, sent, momentText(until, now), now)));
    const view = delivery.set({ minutes, mode: 'exceptions', exceptions: workspace ? [{ kind: 'workspace', id: workspace.id }] : [] });
    return this.say(ctx, focusCard(view));
  }

  /** /use：单聊按编号或项目名；群里只认完整的项目名，认不出也不列出项目。 */
  private useWorkspace(ctx: InboundContext, arg: string): InboundOutcome {
    const workspaces = this.projects();
    const group = ctx.conversation.kind === 'group';
    const index = Number(arg);
    const chosen = !group && Number.isInteger(index) && index >= 1 ? workspaces[index - 1] : workspaces.find((w) => w.name === arg);
    if (!chosen && group) return this.say(ctx, notice('没有这个项目', '群里请写完整的项目名：/use <项目名>。'));
    if (!chosen) return this.say(ctx, projectsCard(workspaces, ctx.conversation.defaultWorkspaceId));
    const { conversation } = ctx;
    const change = this.channels.setConversation(conversation.id, conversation.version, {
      groupAllowed: conversation.groupAllowed,
      defaultWorkspaceId: chosen.id,
    });
    this.deps.publish(change.events);
    // 单聊连着别处（个人空间或别的项目）的对话：搬到这个项目最近活跃的对话，之后的话进那里
    const coordinator = this.deps.coordinator;
    const bound = change.record.mainSessionId ? this.deps.store.coordinator.getMainSession(change.record.mainSessionId) : undefined;
    if (!group && coordinator && bound && bound.workspaceId !== chosen.id) {
      const { store } = this.deps;
      const sessionId = coordinator.attachExternal(change.record, chosen.id);
      // 和 /switch 一样：记审计；原来的对话里还有问题在等你回答时提一句
      store.audit.append(`channel:${ctx.account.id}`, 'channel.switch', sessionId, `ok:use:${conversation.kind}`);
      const title = store.coordinator.getMainSession(sessionId)?.title ?? '';
      const lines = [`之后的话进「${chosen.name}」的对话「${title}」；直接发一句话即可在这个项目里新建任务。`];
      if (store.questions.openOf(bound.sessionId)) lines.push(`原来的对话「${bound.title}」里还有一个问题在等你回答，要回答请先 /switch 回去，或到电脑上处理。`);
      return this.say(ctx, notice(`默认项目：${chosen.name}`, ...lines));
    }
    return this.say(ctx, notice(`默认项目：${chosen.name}`, '直接发一句话即可在这个项目里新建任务。'));
  }

  /**
   * 命令的目标任务：`#a1b2c3`、`a1b2c3` 或分支名 `paldock/<12 位>`，在最近的任务里按编号前缀匹配；
   * 单聊里不带编号时用当前任务。
   */
  private withTask(ctx: InboundContext, arg: string, fn: (task: TaskRecord) => Outcome): Outcome {
    const ref = refOf(arg);
    if (!ref) {
      const current = ctx.conversation.kind === 'dm' && ctx.conversation.currentTaskId ? this.deps.store.tasks.getTask(ctx.conversation.currentTaskId) : undefined;
      return current ? fn(current) : this.say(ctx, notice('请带上任务编号', '例如 /status #a1b2c3；发送 /tasks 查看编号。'));
    }
    const prefix = taskIdPrefix(ref);
    const matches = prefix ? this.deps.store.tasks.findTasksByIdPrefix(prefix, 2) : [];
    const scope = this.groupScope(ctx);
    // 群里只认本群项目的任务；别的项目的任务当作没有（不说它存在）
    const visible = scope === undefined ? matches : matches.filter((t) => t.workspaceId === scope?.id);
    if (visible.length !== 1) return this.say(ctx, notice(visible.length === 0 ? '没有找到这个任务' : '编号不唯一，请多写几位'));
    return fn(visible[0]!);
  }

  /** /continue：不带参数列出最近的任务；带编号时设为当前任务，再带指令就直接继续。 */
  private async continueCommand(ctx: InboundContext, arg: string): Promise<InboundOutcome> {
    if (!arg) {
      const recent = this.deps.store.tasks.recentTasks(this.limits.taskListSize);
      // 列表卡片上的按钮共用一个目标：选了一个，其余作废（要看别的再发 /continue）
      const proposal = newProposalId();
      const select = (taskId: string) =>
        this.channels.createAction({ conversationId: ctx.conversation.id, kind: 'select_task', targetId: proposal, payload: taskId, ttlMs: this.limits.confirmActionTtlMs })
          .token;
      return this.say(ctx, recentTasksCard(recent, ctx.conversation.currentTaskId, this.deps.now(), select));
    }
    const [ref = '', ...rest] = arg.split(/\s+/);
    const instruction = rest.join(' ').trim();
    return this.withTask(ctx, ref, (task) => {
      const detail = this.select(ctx, task.id);
      return instruction ? this.instruct(ctx, detail, instruction) : this.say(ctx, taskHistoryCard(detail, this.deps.now()));
    });
  }

  /** 设为当前任务（之后这个单聊也会收到它的进度），返回它的详情。 */
  private select(ctx: InboundContext, taskId: string): TaskDetail {
    this.channels.setCurrentTask(ctx.conversation.id, taskId);
    return this.deps.tasks.getTask(taskId);
  }

  /** /done：只有待命中的任务能结束；先确认，点「结束任务」才提交。 */
  private confirmDone(ctx: InboundContext, task: TaskRecord): InboundOutcome {
    const detail = this.deps.tasks.getTask(task.id);
    const { subtask, actions } = detail;
    if (!actions.review || !subtask) {
      return this.say(ctx, notice(`#${taskRef(task.id)} 现在${SUBTASK_LABEL[statusOf(detail)]}`, '只有待命中的任务能结束。'));
    }
    // 以这张卡片为目标（不影响进度卡片上的「结束任务」）；子任务 ID 放在 payload，版本号核对先到者
    const proposal = newProposalId();
    const base = { conversationId: ctx.conversation.id, targetId: proposal, ttlMs: this.limits.confirmActionTtlMs };
    const confirm = this.channels.createAction({ ...base, kind: 'accept_review', targetVersion: subtask.version, payload: subtask.id });
    const dismiss = this.channels.createAction({ ...base, kind: 'dismiss', payload: '好的，任务继续待命。' });
    return this.say(ctx, confirmDoneCard(task, confirm.token, dismiss.token), proposal);
  }

  private confirmCancel(ctx: InboundContext, task: TaskRecord): InboundOutcome {
    const proposal = newProposalId();
    const base = { conversationId: ctx.conversation.id, targetId: proposal, ttlMs: this.limits.confirmActionTtlMs };
    const confirm = this.channels.createAction({ ...base, kind: 'cancel_task', payload: task.id });
    const dismiss = this.channels.createAction({ ...base, kind: 'dismiss', payload: '好的，不取消。' });
    return this.say(ctx, confirmCancelCard(task, confirm.token, dismiss.token), proposal);
  }

  /** 不以 / 开头的文字：在默认项目里新建任务，先发确认卡片（只有一个项目时直接用它）。 */
  private proposeTask(ctx: InboundContext, goal: string): InboundOutcome {
    const workspace = this.defaultWorkspace(ctx.conversation);
    if (!workspace) return this.say(ctx, this.noProjectCard(ctx));
    const proposal = newProposalId();
    const base = { conversationId: ctx.conversation.id, targetId: proposal, ttlMs: this.limits.confirmActionTtlMs };
    const confirm = this.channels.createAction({ ...base, kind: 'create_task', payload: JSON.stringify({ workspaceId: workspace.id, goal }) });
    const dismiss = this.channels.createAction({ ...base, kind: 'dismiss', payload: '好的，不新建任务。' });
    return this.say(ctx, confirmCreateCard(workspace, goal, confirm.token, dismiss.token), proposal);
  }

  private defaultWorkspace(conversation: ConversationRecord): WorkspaceRecord | undefined {
    if (conversation.defaultWorkspaceId) return this.deps.store.tasks.getWorkspace(conversation.defaultWorkspaceId);
    const all = this.projects();
    return all.length === 1 ? all[0] : undefined;
  }

  /** 卡片按钮：令牌必须属于本会话、未过期、未用过；用掉后同一张卡片上的其他按钮一并作废。 */
  async action(ctx: InboundContext, token: string): Promise<InboundOutcome> {
    const action = this.channels.useAction(token, ctx.conversation.id);
    if (!action) {
      this.deps.publish([this.channels.audit(ctx.conversation.id, ctx.conversation.provider, 'invalid_action')]);
      // 同一件事到过两张卡片时常点到后一张：是审批的，说准它是处理过了
      const late = this.channels.action(token, ctx.conversation.id);
      const decided = (late?.kind === 'approve' || late?.kind === 'deny') && !['pending', 'expired'].includes(this.deps.store.runs.getApproval(late.targetId)?.status ?? 'expired');
      this.say(ctx, notice('这个按钮已失效', decided ? '这个审批已经处理过了。' : '已经处理过、已过期，或者不属于这个会话。'));
      return 'rejected';
    }
    this.channels.voidActions(action.targetId);
    if (ctx.conversation.kind === 'group' && !GROUP_ACTIONS.has(action.kind)) {
      this.deps.publish([this.channels.audit(ctx.conversation.id, ctx.conversation.provider, 'not_allowed_here')]);
      this.say(ctx, warning('群里不能做这个操作', '请到单聊或电脑上处理。'));
      return 'rejected';
    }
    try {
      await this.perform(ctx, action);
    } catch (error) {
      this.say(ctx, warning('没有完成', errorText(error)));
    }
    return 'done';
  }

  private async perform(ctx: InboundContext, action: ChannelActionRecord): Promise<void> {
    const { tasks } = this.deps;
    switch (action.kind) {
      case 'dismiss':
        this.say(ctx, notice(action.payload ?? '好的。'), action.targetId);
        return;
      case 'create_task': {
        const { workspaceId, goal } = JSON.parse(action.payload!) as { workspaceId: string; goal: string };
        const workspace = this.deps.store.tasks.getWorkspace(workspaceId);
        if (!workspace) throw new CodedError('not_found', '项目已不存在');
        const input = { rootPath: workspace.rootPath, goal, idempotencyKey: `channel:${action.token}` };
        return this.startTask(ctx, input, (ref) => `已新建任务 #${ref}`, action.targetId);
      }
      case 'cancel_task': {
        const task = this.deps.store.tasks.getTask(action.payload!);
        const stop = this.deps.stop?.();
        if (stop) {
          // 收尾清单发到提出任务的对话；那个对话就是这里的主会话时，它的「正在停止 / 已停止」会转发过来，不再重复回复
          const reported = stop.stopTask(action.payload!, ctx.conversation.provider);
          if (reported && ctx.conversation.mainSessionId && this.deps.coordinator?.sessionOfTask(action.payload!) === ctx.conversation.mainSessionId) return;
        } else tasks.cancelTask(action.payload!, ctx.conversation.provider);
        // 来源就是本会话的任务，结果通知会发「已取消」，不再重复回复
        const head = task && task.originConversationId !== ctx.conversation.id ? `已取消 #${taskRef(task.id)}` : '正在取消…';
        this.say(ctx, notice(head), action.targetId);
        return;
      }
      case 'approve':
      case 'deny':
        return this.decideApproval(ctx, action);
      case 'accept_review':
        // 进度卡片上的按钮以子任务为目标；/done 确认卡片以卡片为目标，子任务在 payload
        await tasks.decideReview(action.payload ?? action.targetId, action.targetVersion!, 'accept');
        return;
      case 'continue_task': {
        const detail = this.select(ctx, action.targetId);
        const ref = `#${taskRef(action.targetId)}`;
        if (!detail.actions.review) this.say(ctx, notice(`已切换到 ${ref}`, `它现在${SUBTASK_LABEL[statusOf(detail)]}。`));
        else this.say(ctx, notice(`请直接回复 ${ref} 的下一步`, '你的下一句话会作为指令，在同一个工作目录里接着做。'));
        return;
      }
      case 'select_task':
        this.say(ctx, taskHistoryCard(this.select(ctx, action.payload!), this.deps.now()));
        return;
      case 'forward_to_coordinator': {
        if (heldOf(action)) return this.releaseHeld(ctx.conversation, action);
        // 没送达的那句话原样交给协调助手（普通消息的路子），不用重新输入；它本来答的是别的问题
        const coordinator = this.deps.coordinator;
        if (!coordinator) throw new CodedError('unavailable', '协调助手未启用');
        this.toCoordinator(ctx, coordinator, action.payload ?? '', () => 'other');
        return;
      }
      case 'receipt_stop':
      case 'receipt_wait': {
        const wakeId = Number(action.targetId.slice('wake:'.length));
        const receipts = this.deps.receipts;
        if (!receipts) throw new CodedError('unavailable', '回执未启用');
        receipts.settleStall(ctx.conversation, wakeId, receipts.onAction(action.kind, wakeId));
        return;
      }
      case 'node_rework': {
        // 这一步还在等你决定才进入「换个做法」：下一句话就是新做法
        const subtask = this.deps.store.tasks.getSubtask(action.targetId);
        if (!decisionOf(this.deps.store, subtask) || subtask!.version !== action.targetVersion) throw new CodedError('conflict', '这一步已经处理过了');
        const nowMs = this.deps.now().getTime();
        for (const [key, entry] of this.reworking) if (entry.untilMs <= nowMs) this.reworking.delete(key);
        this.reworking.set(replyKey(ctx), { subtaskId: subtask!.id, version: subtask!.version, atMs: nowMs, untilMs: nowMs + this.limits.confirmActionTtlMs });
        this.say(ctx, notice(`请写「${nodeTitle(this.deps.store, subtask!)}」的新做法`, '你的下一句话会交给这一步，在原来的工作目录里接着做；发「取消」改回普通消息。'));
        return;
      }
      case 'node_abandon': {
        if (action.payload === 'confirmed') {
          tasks.recover(action.targetId.split('@')[0]!, action.targetVersion!, 'abandon');
          return;
        }
        // 先确认一次：确认卡片以自己为目标，子任务放在目标里（作废原卡片的按钮不影响它）
        const subtask = this.deps.store.tasks.getSubtask(action.targetId);
        if (!decisionOf(this.deps.store, subtask) || subtask!.version !== action.targetVersion) throw new CodedError('conflict', '这一步已经处理过了');
        const proposal = `${subtask!.id}@${newProposalId()}`;
        const base = { conversationId: ctx.conversation.id, targetId: proposal, ttlMs: this.limits.confirmActionTtlMs };
        const confirm = this.channels.createAction({ ...base, kind: 'node_abandon', targetVersion: subtask!.version, payload: 'confirmed' });
        const dismiss = this.channels.createAction({ ...base, kind: 'dismiss', payload: '好的，这一步还在等你决定，可以到电脑上处理。' });
        this.say(ctx, confirmAbandonCard(nodeTitle(this.deps.store, subtask!), confirm.token, dismiss.token), proposal);
        return;
      }
      case 'reply_question': {
        // 这个聊天进入「正在回复 Qn」：下一句文字就是对它的明确回复；问题已经结束就直接说，不进入回复状态
        const noticeId = Number(/^notice:(\d+)@/.exec(action.targetId)?.[1]);
        const question = this.deps.store.coordinator.getNotice(noticeId);
        if (!question || question.kind !== 'question' || question.answeredAt) throw new CodedError('conflict', `${noticeRef(noticeId)} 已经答过或已结束，不用再回复；有话直接发给协调助手`);
        const nowMs = this.deps.now().getTime();
        // 顺手清掉过期没用的（点了按钮再没发话的聊天），表不会越攒越多
        for (const [key, entry] of this.replying) if (entry.untilMs <= nowMs) this.replying.delete(key);
        this.replying.set(replyKey(ctx), { noticeId, atMs: nowMs, untilMs: nowMs + this.limits.confirmActionTtlMs });
        // 按钮是一次性令牌：原卡片换上新令牌，取消或过期后还能再点
        const token = this.channels.createAction({ conversationId: ctx.conversation.id, kind: 'reply_question', targetId: action.targetId, ttlMs: QUESTION_REPLY_TTL_MS }).token;
        this.say(ctx, noticeCard(question, token), `notice:${noticeId}`);
        this.say(ctx, notice(`正在回复 ${noticeRef(noticeId)}`, '直接发你的答复；发「取消回复」改回普通消息。'));
        return;
      }
      case 'switch_session': {
        // 按点的时候的范围重新核对：群项目改了、会话删了都不切
        const target = this.switchable(ctx).find((s) => s.session.sessionId === action.payload);
        if (!target) throw new CodedError('not_found', '这个会话已经不能切换了，请重新发送 /sessions');
        const current = ctx.conversation.mainSessionId ? this.deps.store.coordinator.getMainSession(ctx.conversation.mainSessionId) : undefined;
        const scope = this.groupScope(ctx);
        this.switchTo(ctx, target, current && (!scope || current.workspaceId === scope.id) ? current : undefined);
        return;
      }
      case 'confirm_plan':
      case 'reject_plan':
      case 'preflight_recheck':
      case 'preflight_ignore':
      case 'preflight_shared':
        return this.decidePlan(ctx, action);
      case 'question_accept':
      case 'question_reject':
      case 'question_item': {
        // 问题卡片上的按钮：和桌面、文字回复共用同一次决定（问题带版本）；渠道权限由审批对话按远程审批等级核对
        const approvals = this.deps.approvals?.();
        if (!approvals) throw new CodedError('unavailable', '审批对话功能未启用');
        const [questionId, ref] = action.targetId.split('|');
        const kind = action.kind === 'question_accept' ? 'accept' : action.kind === 'question_reject' ? 'reject' : 'item';
        await approvals.decideByButton(questionId!, action.targetVersion!, kind, ref, ctx.conversation.provider);
        return;
      }
      case 'watch_ack':
      case 'watch_todo':
      case 'watch_link':
        return this.watchAction(ctx, action);
    }
  }

  /**
   * 巡检单聊卡片（P5 第三片）：「知道了」「记成待办」走和桌面同一套方法（待办的来源记这个渠道，不经协调助手）；
   * 「去 GitHub ›」回网址（点的时候再核一次是这个仓库的）。回执是宿主写的，不带外部标题。
   */
  private watchAction(ctx: InboundContext, action: ChannelActionRecord): void {
    const steward = this.deps.steward?.();
    if (!steward) throw new CodedError('unavailable', '项目管家没有启用');
    const hitId = action.payload!;
    if (action.kind === 'watch_link') {
      const link = steward.hitLink(hitId);
      this.say(ctx, link ? notice('去 GitHub', link) : notice('这条没有能打开的网址了'));
      return;
    }
    const result = action.kind === 'watch_ack' ? steward.acknowledge(hitId) : steward.hitToTodo(hitId, ctx.conversation.provider);
    this.say(ctx, result.ok ? notice(result.text) : warning('没有完成', result.text));
  }

  /**
   * 计划确认卡片：确认受项目的远程审批等级约束（L1 只能确认不带检查命令的计划，L2 都能），在点的时候按当前等级重新判断；
   * 退回总是允许。先到者为准（计划版本号）；结果由计划状态事件统一更新卡片。
   */
  private async decidePlan(ctx: InboundContext, action: ChannelActionRecord): Promise<void> {
    const { store } = this.deps;
    const plans = this.deps.plans;
    const plan = store.plans.getPlan(action.targetId);
    const task = plan && store.tasks.getTask(plan.taskId);
    const workspace = task && store.tasks.getWorkspace(task.workspaceId);
    if (!plans || !plan || !workspace) throw new CodedError('not_found', '计划不存在');
    if (plan.status !== 'proposed' || plan.version !== action.targetVersion) throw new CodedError('conflict', '这个计划已经处理过了');
    if (action.kind === 'reject_plan') return plans.reject(plan.id, plan.version, '在手机上退回', ctx.conversation.provider);
    // 重新检查不确认计划，不受远程审批等级约束；结果由预检事件更新卡片
    if (action.kind === 'preflight_recheck') return void (await plans.resolvePreflight(plan.id, plan.version, 'recheck', ctx.conversation.provider));
    const hasChecks = store.plans.nodes(plan.id).some((n) => n.checkCommand !== null);
    if (!canConfirmPlanRemotely(workspace.remoteApprovalLevel, hasChecks)) {
      throw new CodedError('bad_request', hasChecks ? '这个计划带检查命令，按项目的远程审批等级只能在电脑上确认' : '这个项目的计划只能在电脑上确认');
    }
    if (action.kind === 'preflight_ignore' || action.kind === 'preflight_shared') {
      await plans.resolvePreflight(plan.id, plan.version, action.kind === 'preflight_ignore' ? 'ignore' : 'shared', ctx.conversation.provider);
      return;
    }
    await plans.confirm(plan.id, plan.version, undefined, ctx.conversation.provider);
  }

  /** 远程审批：只在已绑定的单聊里；项目的远程审批等级与审批类别都允许时才能批准，拒绝总是允许。 */
  private decideApproval(ctx: InboundContext, action: ChannelActionRecord): void {
    const context = this.channels.approvalContext(action.targetId);
    if (!context || context.approval.status !== 'pending') throw new CodedError('conflict', '这个审批已经处理过了');
    const approve = action.kind === 'approve';
    if (approve && (context.approval.sensitive || context.approval.grantOp === 'read_sensitive')) {
      throw new CodedError('bad_request', '这个审批涉及敏感路径，这里只能拒绝；请到电脑上看清楚再批');
    }
    if (approve && commandClippedForRemote(context.approval)) throw new CodedError('bad_request', COMMAND_CLIPPED_TEXT);
    if (approve && !canApproveRemotely(context.remoteApprovalLevel, context.approval)) {
      const need = context.approval.riskLevel === 'high' ? 'L2' : 'L1 或 L2';
      throw new CodedError('bad_request', `这个项目的远程审批等级是 ${context.remoteApprovalLevel}，这个审批在这里只能拒绝；请到电脑上批，或把远程审批等级调到 ${need}`);
    }
    // 成功后卡片由审批决定事件统一更新（桌面、各渠道一致），这里不另外回复
    this.deps.tasks.decideApproval(context.approval.id, action.targetVersion!, approve ? 'allow_once' : 'deny', ctx.conversation.provider);
  }
}
