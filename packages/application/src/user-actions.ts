import { CodedError, USER_ACTION_INLINE_BYTES, USER_ACTION_INLINE_LINES, USER_ACTION_REMIND_MS, type ChannelProvider, type Change, type McpToolArgs, type NewUserAction, type PersistentEvent, type StorePort, type UserActionRecord } from '@paldock/contracts';
import { taskMachine } from '@paldock/domain';
import { actionSubject, remindSubject, type AnswerOrder, type AnswerVerdict } from './answer-order.js';
import { landingSession, originSession } from './landing-session.js';
import { userReplyPrompt } from './prompts.js';
import { settleTask } from './transitions.js';
import type { OutputService } from './output-service.js';
import { beforeRestore } from './restore-cutoff.js';

/** 一个对话里最多同时有几张卡片在等你：多了他也顾不过来，也免得对话详情一帧装不下。 */
export const MAX_OPEN_ACTIONS = 5;
/** 唤醒文字里带的卡片内容最多多少字（全文在卡片上和文件里）。 */
const WAKE_CONTENT_CHARS = 2000;

export interface UserActionDeps {
  store: StorePort;
  publish(events: PersistentEvent[]): void;
  /** 节点的卡片回了：开新一轮（续用同一个会话）。 */
  enqueue?: (subtaskId: string, plan: { prompt: string; threadId?: string }) => void;
  /** 太长的内容另存到任务的输出目录。 */
  outputs: () => OutputService | undefined;
}

const lineCount = (text: string) => text.split('\n').length;

/** 给协调助手的唤醒里，这张卡片写什么：它据此知道你回的是哪张、当时要你做什么。 */
export function actionBrief(action: UserActionRecord): string {
  const content = action.contentPath ? `内容在文件里：${action.contentPath}` : action.content ? `内容：\n${action.content.slice(0, WAKE_CONTENT_CHARS)}${action.content.length > WAKE_CONTENT_CHARS ? '\n……（后面略，全文在卡片上）' : ''}` : null;
  return [`卡片「${action.title}」`, ...action.steps.map((s, i) => `${i + 1}. ${s}`), content, `要发回：${action.sendBack}`].filter(Boolean).join('\n');
}

/**
 * 「需要你做」卡片（research-task-analysis.md 三、E1）：协调助手用 request_user_action 发；你在对话里回（或在卡片上「我发回来了」「不做了」），
 * 回复作为你的消息进对话、唤醒协调助手，唤醒里带上卡片原文。不加编号：只有一张在等时你的下一句话就是回复。
 */
export class UserActionService {
  constructor(private readonly deps: UserActionDeps) {}

  request(runId: string, args: McpToolArgs<'request_user_action'>): { actionId: string; next: string } {
    const { store } = this.deps;
    const run = store.runs.getRun(runId);
    const session = run?.sessionId ? store.coordinator.getMainSession(run.sessionId) : undefined;
    if (!run || !session) throw new CodedError('bad_request', '只有对话里的协调助手能发「需要你做」卡片');
    const where = { workspaceId: session.workspaceId, taskId: session.taskId, sessionId: session.sessionId, subtaskId: null, source: 'coordinator' as const };
    this.checkRoom(where.sessionId, `这个对话里已经有 ${MAX_OPEN_ACTIONS} 张卡片在等用户，先等他回，或在回复里问他还要不要做`);
    const { record, events } = this.insert(runId, where, args, this.content(runId, args));
    this.deps.publish(events);
    return { actionId: record.id, next: '卡片已经出在对话里了。这一轮到此结束，不要再说一遍卡片内容；他回复后 PalDock 会叫醒你，唤醒里带着这张卡片。' };
  }

  /**
   * 计划节点的成员交接时带了 needsUser（3.2）：卡片出在任务的发起对话里（没有发起对话的落到项目最近活跃的对话），节点等你。
   * 卡片和交接（handoff，submit_result 记交接）在同一个事务里写：交接没写成就不留卡片。返回交接，事件里加上卡片的，由调用方在事务后一起发。
   * 太长的内容先另存（文件不在事务里）。闸门见到这张卡片不判未达成、不判卡住（ReviewGate.afterWork）；你回了由 answerNode 开新一轮。
   */
  requestFromNode<T>(runId: string, args: McpToolArgs<'request_user_action'>, handoff: () => Change<T>): Change<T> {
    const { store } = this.deps;
    const run = store.runs.getRun(runId);
    const subtask = run && store.tasks.getSubtask(run.subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    if (!run || !subtask?.planId || !task) throw new CodedError('bad_request', '只有计划里的步骤能在交接时要用户做事');
    const session = originSession(store, task.id) ?? landingSession(store, task.workspaceId, this.deps.publish);
    const where = { workspaceId: task.workspaceId, taskId: task.id, sessionId: session.sessionId, subtaskId: subtask.id, source: 'node' as const };
    // 成员没法「在回复里问他」：这一步先按没达成交接
    this.checkRoom(where.sessionId, `对话里已经有 ${MAX_OPEN_ACTIONS} 张卡片在等用户，这次出不了卡片。这一步先用 submit_result 交接，goalMet 填 false，写清楚缺什么、要用户提供什么`);
    const content = this.content(runId, args);
    return store.transaction(() => {
      const card = this.insert(runId, where, args, content);
      const done = handoff();
      return { record: done.record, events: [...card.events, ...done.events] };
    });
  }

  /**
   * 节点的卡片你回了（卡片上「我发回来了」「不做了」，或对话里只有这一张在等时打的字）：你的话进对话，
   * 记一次已办完的唤醒（只为同一幂等键重发只算一次，协调助手不跑），卡片关掉；节点放回排队、续用同一个会话开新一轮，
   * 带上卡片和你的原话。不记审阅结论，不算返工。返回消息和唤醒编号；重发的返回 undefined。
   */
  answerNode(
    action: UserActionRecord,
    expectedVersion: number,
    text: string,
    declined: boolean,
    via: { dedupeKey: string; channel: ChannelProvider | null; source: string | null },
  ): { messageId: number; wakeId: number } | undefined {
    const { store } = this.deps;
    const subtask = action.subtaskId ? store.tasks.getSubtask(action.subtaskId) : undefined;
    if (!subtask) throw new CodedError('not_found', '等这张卡片的步骤不在了');
    const done = store.transaction(() => {
      const wake = store.coordinator.addWake({ sessionId: action.sessionId, trigger: 'user_message', dedupeKey: via.dedupeKey, summary: `对计划里那一步的卡片「${action.title}」的回复，已交回那一步` });
      if (!wake) return undefined;
      const message = store.messages.append(action.sessionId, 'user', declined ? `不做「${action.title}」：${text}` : text, null, via.channel, via.source, null, action.taskId);
      store.coordinator.setWakeMessage(wake.record.id, message.record.id);
      const finished = store.coordinator.setWake(wake.record.id, 'done', { note: '交回计划里的那一步' });
      const closed = store.userActions.close(action.id, expectedVersion, declined ? 'declined' : 'answered', text, message.record.id);
      // 步骤还在等你（没被叫停、没被别处改过）才放回排队
      const resume = subtask.status === 'waiting_dependency' && store.userActions.openOfSubtask(subtask.id).length === 0;
      const moved = resume ? store.tasks.transitionSubtask(subtask.id, subtask.version, 'queued', declined ? `你不做「${action.title}」` : `你发回来了「${action.title}」`).events : [];
      return {
        ids: { messageId: message.record.id, wakeId: wake.record.id },
        events: [...message.events, ...wake.events, ...finished.events, ...closed.events, ...moved, ...(resume ? settleTask(store, subtask.taskId) : [])],
        resume,
      };
    });
    if (!done) return undefined;
    this.deps.publish(done.events);
    if (done.resume) {
      const thread = store.runs.latestRun(subtask.id)?.nativeThreadId;
      this.deps.enqueue?.(subtask.id, { prompt: userReplyPrompt(subtask.goal, action, text, declined), ...(thread ? { threadId: thread } : {}) });
    }
    return done.ids;
  }

  /** 任务叫停或结束：节点在等你的卡片作废（等的那一方已经不在了）。 */
  onEvents(events: readonly PersistentEvent[]): void {
    for (const event of events) {
      if (event.type === 'task.stop_requested' || (event.type === 'task.status_changed' && taskMachine.isTerminal(event.payload.to))) this.voidOfTask(event.aggregateId);
    }
  }

  private voidOfTask(taskId: string): void {
    const { store } = this.deps;
    const open = store.tasks.listSubtasks(taskId).flatMap((s) => store.userActions.openOfSubtask(s.id));
    if (open.length > 0) this.deps.publish(store.transaction(() => open.flatMap((a) => store.userActions.close(a.id, a.version, 'void', null, null).events)));
  }

  private checkRoom(sessionId: string, full: string): void {
    if (this.deps.store.userActions.openOfSession(sessionId).length >= MAX_OPEN_ACTIONS) throw new CodedError('bad_request', full);
  }

  /** 卡片上摆的内容：太长的另存到任务的输出目录（和 save_output 同一个地方、同样的规则），卡上写文件名和大小。 */
  private content(runId: string, args: McpToolArgs<'request_user_action'>): Pick<NewUserAction, 'content' | 'contentPath' | 'contentBytes'> {
    const content = args.content ?? null;
    const bytes = content ? Buffer.byteLength(content, 'utf8') : 0;
    const long = content !== null && (bytes > USER_ACTION_INLINE_BYTES || lineCount(content) > USER_ACTION_INLINE_LINES);
    return long ? { content: null, contentPath: this.saveLong(runId, args.contentName ?? '需要你做.txt', content), contentBytes: bytes } : { content, contentPath: null, contentBytes: bytes };
  }

  private insert(runId: string, where: Pick<NewUserAction, 'workspaceId' | 'taskId' | 'sessionId' | 'subtaskId' | 'source'>, args: McpToolArgs<'request_user_action'>, content: Pick<NewUserAction, 'content' | 'contentPath' | 'contentBytes'>) {
    return this.deps.store.userActions.create({ ...where, ...content, runId, title: args.title, steps: args.steps, sendBack: args.sendBack });
  }

  private saveLong(runId: string, name: string, content: string): string {
    const outputs = this.deps.outputs();
    if (!outputs) throw new CodedError('internal', '内容太长、要另存，但存文件的功能没启动');
    const saved = outputs.save(runId, { name, content });
    if (!saved.path) throw new CodedError('internal', '内容太长、另存没成功');
    return saved.path;
  }
}

/** 这句话对这张卡片算不算回复（手机来的才要判）。 */
const verdictOn = (a: UserActionRecord, order?: AnswerOrder): AnswerVerdict => order?.({ subjects: [actionSubject(a.id), remindSubject(a.id)], createdAt: a.createdAt }) ?? 'after';

/** 说这句话的时候已经在等的卡片（分不清的也列着）：过后才收到的话，不是在回答它发出以后才有的卡片。 */
const openSince = (store: StorePort, sessionId: string, order?: AnswerOrder) =>
  store.userActions.openOfSession(sessionId).filter((a) => ['after', 'unsure'].includes(verdictOn(a, order)));

/** 这句话是哪张卡片的回复：指明了的（卡片上的按钮）那张；没指明时对话里只有一张在等（不分来源）就是它，分不清先后的不算。 */
export function cardFor(store: StorePort, sessionId: string, pick?: { actionId: string }, order?: AnswerOrder): UserActionRecord | undefined {
  const open = openSince(store, sessionId, order);
  const chosen = pick ? open.find((a) => a.id === pick.actionId) : open.length === 1 && verdictOn(open[0]!, order) === 'after' ? open[0] : undefined;
  if (pick && !chosen) throw new CodedError('conflict', '这张卡片已经处理过了，请刷新');
  return chosen;
}

/**
 * 你在对话里说了一句话：这个对话里有在等你的卡片时，给协调助手的唤醒加上卡片原文。
 * 这句是协调助手那张卡片的回复（cardFor）：卡片记成你发回来了（或不做了）。节点的卡片不走这里（CoordinatorService 交回那一步）。
 * 有两张以上又没指明：不替你关，唤醒里列出来，协调助手按内容判断，判断不了问一句；节点的卡片写明要他在卡片上点。
 */
export function bindReply(
  store: StorePort,
  sessionId: string,
  text: string,
  summary: string,
  pick?: { actionId: string; expectedVersion: number; declined: boolean },
  order?: AnswerOrder,
): { summary: string; close?: (messageId: number) => PersistentEvent[] } {
  const chosen = cardFor(store, sessionId, pick, order);
  if (chosen) {
    const declined = pick?.declined ?? false;
    const head = declined ? '【用户不做「需要你做」卡片上的事】' : '【这是对「需要你做」卡片的回复】';
    return {
      summary: `${head}\n${actionBrief(chosen)}\n\n${declined ? '不做的原因' : '用户回复'}：\n${summary}`,
      close: (messageId) => store.userActions.close(chosen.id, pick?.expectedVersion ?? chosen.version, declined ? 'declined' : 'answered', text, messageId).events,
    };
  }
  const open = openSince(store, sessionId, order);
  if (open.length === 0) return { summary };
  const list = open.map((a) => `「${a.title}」${a.source === 'node' ? '（计划里的一步在等）' : ''}`).join('');
  const nodes = open.some((a) => a.source === 'node') ? '计划里的一步在等的卡片，他要在卡片上点「我发回来了」才交得回去，回复里提醒他一句；' : '';
  return { summary: `${summary}\n\n（这个对话里有 ${open.length} 张「需要你做」卡片在等他：${list}。${nodes}按内容判断他回的是哪张；判断不了就问他一句。）` };
}

/** 等了 24 小时还没回的卡片（再提醒一次用）。从备份恢复之前就有的不再提醒（P6-02）。 */
export const staleUserActions = (store: StorePort, nowMs: number): UserActionRecord[] => store.userActions.allOpen().filter((a) => Date.parse(a.createdAt) <= nowMs - USER_ACTION_REMIND_MS && !beforeRestore(store, a.createdAt));
