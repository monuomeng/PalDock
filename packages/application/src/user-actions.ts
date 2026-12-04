import { CodedError, USER_ACTION_INLINE_BYTES, USER_ACTION_INLINE_LINES, type McpToolArgs, type NewUserAction, type PersistentEvent, type StorePort, type UserActionRecord } from '@paldock/contracts';
import { taskMachine } from '@paldock/domain';
import { landingSession, originSession } from './landing-session.js';
import { userReplyPrompt } from './prompts.js';
import { settleTask } from './transitions.js';
import type { OutputService } from './output-service.js';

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
    const record = this.create(runId, { workspaceId: session.workspaceId, taskId: session.taskId, sessionId: session.sessionId, subtaskId: null, source: 'coordinator' }, args);
    return { actionId: record.id, next: '卡片已经出在对话里了。这一轮到此结束，不要再说一遍卡片内容；他回复后 PalDock 会叫醒你，唤醒里带着这张卡片。' };
  }

  /**
   * 计划节点的成员交接时带了 needsUser（3.2）：卡片出在任务的发起对话里（没有发起对话的落到项目最近活跃的对话），节点等你。
   * 闸门见到这张卡片不判未达成、不判卡住（ReviewGate.afterWork）；你回了由 answerNode 开新一轮。
   */
  requestFromNode(runId: string, args: McpToolArgs<'request_user_action'>): UserActionRecord {
    const { store } = this.deps;
    const run = store.runs.getRun(runId);
    const subtask = run && store.tasks.getSubtask(run.subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    if (!run || !subtask?.planId || !task) throw new CodedError('bad_request', '只有计划里的步骤能在交接时要用户做事');
    const session = originSession(store, task.id) ?? landingSession(store, task.workspaceId, this.deps.publish);
    return this.create(runId, { workspaceId: task.workspaceId, taskId: task.id, sessionId: session.sessionId, subtaskId: subtask.id, source: 'node' }, args);
  }

  /**
   * 节点的卡片你回了（卡片上「我发回来了」「不做了」）：你的话进发起对话（不唤醒协调助手），卡片关掉，
   * 节点放回排队、续用同一个会话开新一轮，带上卡片和你的原话。不记审阅结论，不算返工。
   * 同一张卡片同样的话重发（网络重发）：已经这样关了就当处理过。
   */
  answerNode(action: UserActionRecord, expectedVersion: number, text: string, declined: boolean): void {
    const { store } = this.deps;
    const status = declined ? 'declined' : 'answered';
    if (action.status === status && action.reply === text) return;
    const subtask = action.subtaskId ? store.tasks.getSubtask(action.subtaskId) : undefined;
    if (!subtask) throw new CodedError('not_found', '等这张卡片的步骤不在了');
    const events = store.transaction(() => {
      const message = store.messages.append(action.sessionId, 'user', declined ? `不做「${action.title}」：${text}` : text, null, null, null, null, action.taskId);
      const closed = store.userActions.close(action.id, expectedVersion, status, text, message.record.id);
      // 步骤还在等你（没被叫停、没被别处改过）才放回排队
      const resume = subtask.status === 'waiting_dependency' && store.userActions.openOfSubtask(subtask.id).length === 0;
      const moved = resume ? store.tasks.transitionSubtask(subtask.id, subtask.version, 'queued', declined ? `你不做「${action.title}」` : `你发回来了「${action.title}」`).events : [];
      return { all: [...message.events, ...closed.events, ...moved, ...(resume ? settleTask(store, subtask.taskId) : [])], resume };
    });
    this.deps.publish(events.all);
    if (!events.resume) return;
    const thread = store.runs.latestRun(subtask.id)?.nativeThreadId;
    this.deps.enqueue?.(subtask.id, { prompt: userReplyPrompt(subtask.goal, action, text, declined), ...(thread ? { threadId: thread } : {}) });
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

  private create(runId: string, where: Pick<NewUserAction, 'workspaceId' | 'taskId' | 'sessionId' | 'subtaskId' | 'source'>, args: McpToolArgs<'request_user_action'>): UserActionRecord {
    const { store } = this.deps;
    if (store.userActions.openOfSession(where.sessionId).length >= MAX_OPEN_ACTIONS) {
      throw new CodedError('bad_request', `这个对话里已经有 ${MAX_OPEN_ACTIONS} 张卡片在等用户，先等他回，或在回复里问他还要不要做`);
    }
    const content = args.content ?? null;
    const bytes = content ? Buffer.byteLength(content, 'utf8') : 0;
    // 太长的另存到任务的输出目录（和 save_output 同一个地方、同样的规则），卡上写文件名和大小
    const long = content !== null && (bytes > USER_ACTION_INLINE_BYTES || lineCount(content) > USER_ACTION_INLINE_LINES);
    const contentPath = long ? this.saveLong(runId, args.contentName ?? '需要你做.txt', content) : null;
    const { record, events } = store.userActions.create({
      ...where,
      runId,
      title: args.title,
      steps: args.steps,
      content: long ? null : content,
      contentPath,
      contentBytes: bytes,
      sendBack: args.sendBack,
    });
    this.deps.publish(events);
    return record;
  }

  private saveLong(runId: string, name: string, content: string): string {
    const outputs = this.deps.outputs();
    if (!outputs) throw new CodedError('internal', '内容太长、要另存，但存文件的功能没启动');
    const saved = outputs.save(runId, { name, content });
    if (!saved.path) throw new CodedError('internal', '内容太长、另存没成功');
    return saved.path;
  }
}

/**
 * 你在对话里说了一句话：这个对话里有在等你的卡片时，给协调助手的唤醒加上卡片原文。
 * 指明了卡片（卡片上的按钮），或者只有一张在等：这句就是那张的回复，卡片记成你发回来了（或不做了）。
 * 有两张以上又没指明：不替你关，唤醒里列出来，协调助手按内容判断，判断不了问一句。
 */
export function bindReply(
  store: StorePort,
  sessionId: string,
  text: string,
  summary: string,
  pick?: { actionId: string; expectedVersion: number; declined: boolean },
): { summary: string; close?: (messageId: number) => PersistentEvent[] } {
  const open = store.userActions.openOfSession(sessionId).filter((a) => a.source === 'coordinator');
  const chosen = pick ? open.find((a) => a.id === pick.actionId) : open.length === 1 ? open[0] : undefined;
  if (pick && !chosen) throw new CodedError('conflict', '这张卡片已经处理过了，请刷新');
  if (chosen) {
    const declined = pick?.declined ?? false;
    const head = declined ? '【用户不做「需要你做」卡片上的事】' : '【这是对「需要你做」卡片的回复】';
    return {
      summary: `${head}\n${actionBrief(chosen)}\n\n${declined ? '不做的原因' : '用户回复'}：\n${summary}`,
      close: (messageId) => store.userActions.close(chosen.id, pick?.expectedVersion ?? chosen.version, declined ? 'declined' : 'answered', text, messageId).events,
    };
  }
  if (open.length === 0) return { summary };
  const list = open.map((a) => `「${a.title}」`).join('');
  return { summary: `${summary}\n\n（这个对话里有 ${open.length} 张「需要你做」卡片在等他：${list}。按内容判断他回的是哪张；判断不了就问他一句。）` };
}
