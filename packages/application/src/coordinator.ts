import { randomBytes } from 'node:crypto';
import {
  AgentRole,
  CodedError,
  noticeRef,
  SESSION_TITLE_MAX,
  type AgentRequestRecord,
  type ApprovalDecision,
  type ApprovalRecord,
  type ChannelProvider,
  type ConversationRecord,
  type ConversationDetail,
  type MainSessionRecord,
  type MessageRecord,
  type WorkspaceRecord,
  type NoticeRecord,
  type SessionOverview,
  type PersistentEvent,
  type StorePort,
  type TaskRecord,
  type UserActionRecord,
  type WakeRecord,
} from '@paldock/contracts';
import { memoryLayer, memoryLayerFromSent, MEMORY_LAYER_CLEARED, MEMORY_LAYER_MARKS, MEMORY_LAYER_UNREADABLE, withMemoryReplaced, effectivePreferences, isPlainConfirmation, isResumeFailure, isUnmetClosed, nowText, P3_DEFAULTS, layerFromSent, PREFERENCE_LAYER_MARKS, preferenceLayer, PREFERENCES_CLEARED, withReplacedNote, remoteChangeOf, runMachine, STYLE_MARK, STYLE_RESET, styleParagraph, taskMachine, taskRef, visibleLine, type P3Limits } from '@paldock/domain';
import { beforeRestore } from './restore-cutoff.js';
import { bodyForModel, handOverSaid, isOwnWords, openHandOvers, questionForModel, titleForModel } from './handover.js';
import { coordinatorMember } from './members.js';
import { delegateInstructions, delegatePrompt, soloReviewPrompt, WAKE_BUDGET, wakePrompt } from './prompts.js';
import { instructionsFor } from './role-prompts.js';
import { NOT_AN_ANSWER, questionSubject, SAY_AGAIN, type AnswerOrder, type Said } from './answer-order.js';
import { bindReply, cardFor, type UserActionService } from './user-actions.js';
import { decisionChoices, decisionHead, decisionOf, withDecisions } from './node-decisions.js';
import { capText, FRAME_CAPS } from './frame-caps.js';
import { allowForTask } from './grant-exceptions.js';
import { agentOfRole, executorOfRole } from './agent-service.js';
import { dirtyFiles } from './git.js';
import { nodeTitle } from './task-graph-scheduler.js';
import { errorText, MicroBatch, waitAtMost } from './util.js';
import { ASK_WAKE_MARK } from './approval-conversation.js';
import { HOST_SOURCE, isStopIntent } from './stop-service.js';
import { createSession, landingSession, originSession, recentSessions } from './landing-session.js';

/**
 * 进度唤醒（P4-19，2026-11-27 Willem 定）：节点交付通过验收、被退回重做时唤醒协调助手，由它判断要不要告诉你。
 * 这一轮的回复不进主对话（普通交接只留在任务详情里，不把审批弹窗换成一串进度消息）；要告诉你时它调 notify_user。
 */
/** 以前（2026-11-27 之前）给飞书、Telegram 单独建的对话：标题是「飞书 · …」「Telegram · …」。保留，新消息不再进去。 */
const isChannelOnlySession = (s: MainSessionRecord) => /^(?:飞书|Telegram) · /.test(s.title);

const PROGRESS_HINT = '\n这是团队的进度回报，你这一轮的回复不会发到对话里，也不会保存。只有需要用户决定、出了问题，或者整个任务收工时，才用 notify_user 告诉用户一句；普通交接不用说。';
/** 要唤醒协调助手的任务事件。carry：这一组评估开关开着时只记进度、不开轮（host_progress 开着时两种都不开）。 */
interface FoundEvent {
  sessionId: string;
  summary: string;
  taskId: string;
  carry?: 'team_finish' | 'host_progress';
}
/** 攒着的进度一轮最多取多少条（从最早的取，剩下的下一轮接着取）；逐条列的最多列最近几条。 */
const CARRY_TAKE = 200;
const CARRY_LINES = 50;
/** 攒着的话一轮最多合几句、合计多少字（唤醒提示词第一层太长会整层丢掉）。 */
const JOIN_MAX = 10;
const JOIN_CHARS = 6000;
/** 评估开关后（监督线程 2026-12-10，第二次探针协调助手每次进度都重读文件）：进度唤醒只更新进度。 */
const PROGRESS_ONLY = '只更新进度，不用读文件核对。';
/** 决定 83（评估开关后面）：只读角色的命令交协调助手判时，唤醒里只给这一类加的一句（钉住）。 */
export const READONLY_COMMAND_WAKE = '这是只读角色要跑的命令：确认它不写文件、不联网、不碰项目外的路径才 allow；看不出来就 unsure';
/** 决定 83 交协调助手判的只读角色命令：宿主记成 grantOp run_commands（别的路径不会拿它来问）。 */
export const isReadonlyCommandAsk = (a: Pick<ApprovalRecord, 'grantOp' | 'access'>): boolean => a.grantOp === 'run_commands' && a.access !== 'read';
/** 理由（执行器自述）在唤醒里最多给这么多字；命令本身全给。 */
const READONLY_REASON_MAX = 300;
/**
 * 决定 83 的命令全文：宿主只交 READONLY_DELEGATE_MAX 字以内、没有换行和看不见的字符的命令，所以审批内容的第一行就是整条命令；
 * 后面是执行器自述的理由：压成一行、去掉看不见的字符（visibleLine），截到 READONLY_REASON_MAX。
 */
function readonlyCommandText(detail: string): string {
  const [command = '', ...rest] = detail.split('\n');
  const reason = visibleLine(rest.join(' '));
  return `\n命令全文（${command.length} 字，没有截断）：${command}${reason ? `\n${reason.slice(0, READONLY_REASON_MAX)}` : ''}`;
}
import type { RunPlan, RunSupervisor } from './run-supervisor.js';
import { MEMORY_WAIT_MS, type MemoryService } from './memory-service.js';
import { lateWake, receiptInput } from './receipt-input.js';
import { carriedBecause, carryWake, gatedEventWake, PROGRESS_WAKE_MARK } from './wake-marks.js';
import { evalOn } from './coordinator-eval.js';
import { HOST_FACTS_CHARS, hostFacts } from './host-facts.js';
import { stoppedAtLimit } from './run-limits.js';
import { progressDigest } from './progress-digest.js';

export { PROGRESS_WAKE_MARK };

/** 请示转给你时问题的关联键前缀（user_notices.ask_native_id = 'req:' + 请示编号）。 */
const REQUEST_ASK = 'req:';
/** 开工会问你的那张编号问题（和 kickoff.ts 的 KICKOFF_ASK 相同；这里不引用它，免得循环依赖）。 */
const KICKOFF_ASK = 'kickoff:';

export interface CoordinatorDeps {
  store: StorePort;
  /** 项目记忆（P5-12）：主对话那一轮的「项目记忆」一层；缺省时没有这一层。 */
  memory?: () => MemoryService | undefined;
  /** 等记忆那一层最多等多久（缺省 MEMORY_WAIT_MS；测试里调小）。 */
  memoryWaitMs?: number;
  supervisor: {
    enqueue(subtaskId: string, plan: RunPlan): void;
    isActive(subtaskId: string): boolean;
    cancel(subtaskId: string): boolean;
    forwardDecision(approval: ApprovalRecord, decision: ApprovalDecision): void;
    /** 交回你对专业助手提问的答复（2026-11-27）。 */
    answerQuestion?(runId: string, nativeRequestId: string, answer: string): boolean;
    /** 执行器进度：对话详情里「处理中」那一行的状态（AU-15）；没有时不给。 */
    progress?: RunSupervisor['progress'];
    /** 记一条宿主核实得了的动静（协调助手调用了 PalDock 工具）：回执里的「最近在」（AU-15）。 */
    noteActivity?: RunSupervisor['noteActivity'];
  };
  publish(events: PersistentEvent[]): void;
  log(message: string): void;
  now?: () => number;
  limits?: Partial<P3Limits>;
  /** 停止优先（P4-12）：你的话先给宿主看，叫停任务由宿主直接处理，不再唤醒协调助手。 */
  /** by：这句话从哪来（desktop / feishu / telegram / 外部客户端名），叫停时记作停止来源。 */
  /** taskId：任务群里说的话，只认停止这一个任务（AU-02 b 段）。 */
  /** messageId：这句话存成的消息（P5 待办记下原话出处用）。 */
  /** said：从手机来的话是什么时候发的（过后才收到时，话里的「今天」「10 分钟后」按它算）；order：它是不是在回答某张卡片。 */
  intercept?: (sessionId: string, text: string, source: string | null, by: string, taskId: string | null, messageId: number, said?: Date, order?: AnswerOrder) => { handled: false } | { handled: true; note: string };
  /** 对话里正在问用户的问题（0.3.8）：唤醒时附上，用户的话可能是在回答它。 */
  questionContext?: (sessionId: string, triggerMessageId: number | null) => string | undefined;
  /** 开工会（AU-13）：作答那次唤醒展开全部问题；你答了开工会那张编号问题时交给它。延后取（开工会依赖调度器）。 */
  kickoff?: () => { wakeDetail(summary: string): string | undefined; replyFromUser(kickoffId: string, text: string, messageId: number | null): boolean } | undefined;
  /** 「需要你做」卡片（E1）：节点在等的卡片你回了，交回那个步骤。延后取。 */
  userActions?: () => Pick<UserActionService, 'answerNode'> | undefined;
  /** 一次唤醒的那一轮结束了（决定 86：复核唤醒里还没判的步骤交给你）。 */
  roundEnded?: (wake: WakeRecord) => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** 启动时按事件游标补唤醒，每次取多少条事件。 */
const REPLAY_PAGE = 500;
/** 启动补唤醒时从游标往回多看多少条事件。 */
export const REPLAY_LOOKBACK = 200;
/** 处理过的「需要你做」卡片在对话详情里只带内容的前这么多字。 */
const CLOSED_ACTION_PREVIEW = 2000;
/** 卡片上的回复只显示第一行开头；全文是 replyMessageId 那条消息。 */
const ACTION_REPLY_PREVIEW = 200;
const clipText = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n……（后面略）` : text);
/**
 * 对话页一帧里的「需要你做」卡片：在等的最多 5 张，内容最多 400 行 / 64 KB（更长的存成文件），转义后也封在 64 KB；
 * 处理过的（最多 20 张）只带内容开头，回复只带开头（全文就是那条消息，不再重复一份）。
 */
const actionForFrame = (a: UserActionRecord): UserActionRecord =>
  a.status === 'open'
    ? { ...a, content: a.content && capText(a.content, FRAME_CAPS.detail, '在数据库里') }
    : { ...a, content: a.content && clipText(a.content, CLOSED_ACTION_PREVIEW), reply: a.reply && clipText(a.reply, ACTION_REPLY_PREVIEW) };
/** 运行快照里「这次为什么被唤醒」（AU-03）：触发方式 + 唤醒摘要。 */
const wakeText = (wake: WakeRecord) => `${wake.trigger === 'user_message' ? '你的消息' : '任务事件'}：${wake.summary}`;
const CHANNEL_NAME: Record<ChannelProvider, string> = { feishu: '飞书', telegram: 'Telegram' };

/**
 * 协调助手主会话与最小唤醒循环：你在对话里说的话、它提出的任务里的关键事件，各变成一次唤醒（wakes 带去重键）；
 * 同一会话串行，每次唤醒一次 Run，沿用上一次的原生会话。任务事件唤醒有频率限制，每次唤醒有请求上限。
 * 规则都在这里和 domain 的默认值里，模型只决定这一轮说什么、提什么计划。
 */
export class CoordinatorService {
  private readonly limits: P3Limits;
  private readonly now: () => number;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** 每个主会话上次发给协调助手的任务板（续用会话时没变就不重发）。 */
  private readonly lastBoard = new Map<string, string>();
  /** 每个主会话上次发给协调助手的偏好那一层（P5-04，同任务板：续用会话时没变就不重发）。 */
  private readonly lastPrefs = new Map<string, string>();
  /** 每个主会话上次发的项目记忆那一层（同偏好）。 */
  private readonly lastMemory = new Map<string, string>();
  /** 每个对话上次发出去的风格那一段（或改回平常那一句；没发为 undefined）。 */
  private readonly lastStyle = new Map<string, string | undefined>();
  /** 等项目记忆那一层的会话：在等 / 到点了（这一轮不带先走）。 */
  private readonly memoryWait = new Map<string, 'waiting' | 'late'>();
  private readonly memoryWaitMs: number;
  /** 正在跑的那一轮带着哪几条攒下的进度（唤醒编号 → 那几条的编号）：跑成了才记成带过，服务重启就当没带。 */
  private readonly carrying = new Map<number, number[]>();
  /** 合在正在跑的一轮里、那期间他说过停止的几句：那一轮没跑成，它们也不再自己开一轮。服务重启就忘，它们本来就和那一轮一起重排。 */
  private readonly stopped = new Set<number>();
  /** 每个主会话上次用的工作模式（团队 / 单人和隔离方式）；变了就新开会话，换一套角色说明。 */
  private readonly lastMode = new Map<string, string>();
  private readonly batch: MicroBatch<string>;
  /** 当天已就「自动唤醒达到上限」通知过的会话（不重复通知）。 */
  private readonly capNoticeDay = new Map<string, number>();
  /** 这次服务起来以后按事件游标补过唤醒没有（AU-09 第 5 条）。 */
  private replayed = false;

  constructor(private readonly deps: CoordinatorDeps) {
    this.limits = { ...P3_DEFAULTS, ...deps.limits };
    this.now = deps.now ?? Date.now;
    this.memoryWaitMs = deps.memoryWaitMs ?? MEMORY_WAIT_MS;
    this.batch = new MicroBatch((sessionId) => this.pump(sessionId), deps.log, 'wake');
  }

  private get store() {
    return this.deps.store;
  }

  /**
   * 服务启动：上次没跑完的唤醒（Run 已被中断）放回队列，沿用原生会话重新处理；频率计数按库里的开始时间照旧。
   * 返回放回队列的唤醒（重启恢复记事件用）。
   */
  start(): WakeRecord[] {
    const { record, events } = this.store.coordinator.requeueRunningWakes('服务重启，重新处理');
    this.deps.publish(events);
    this.replayUnwokenEvents();
    for (const sessionId of this.store.coordinator.sessionsWithPendingWakes()) this.schedule(sessionId);
    return record;
  }

  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  // ---- 会话 ----

  /**
   * 项目的主会话，最近活跃的在前、不含归档的；第一个就是打开对话页时的落点。
   * 一个都没有（都删了或都归档了）时新建一个空会话（见 landing-session.ts）。
   */
  sessions(workspaceId: string): MainSessionRecord[] {
    if (!this.store.tasks.getWorkspace(workspaceId)) throw new CodedError('not_found', '项目不存在');
    const visible = recentSessions(this.store, workspaceId);
    return visible.length > 0 ? visible : [this.newSession(workspaceId)];
  }

  /**
   * 全部项目的会话列表：在等你的、未读条数、最后一条消息（P4-10 对话页左栏）。
   * 每个项目里置顶的在前；归档的只在 includeArchived 时列出（对话页的「已归档」），/sessions、Ctrl+K 都不列。
   */
  overview(includeArchived = false): SessionOverview[] {
    const { coordinator, tasks, attention } = this.store;
    const waiting = new Set(attention.waitingSessions({ judging: evalOn('requirement_change') }));
    return tasks.listWorkspaces().flatMap((workspace) =>
      this.ordered(coordinator.mainSessions(workspace.id))
        .filter((session) => includeArchived || !session.archivedAt)
        .map((session) => {
          const last = coordinator.recentMessages(session.sessionId, 1)[0];
          return {
            session,
            workspaceName: workspace.name,
            waiting: waiting.has(session.sessionId),
            thinking: coordinator.runningWake(session.sessionId) !== undefined,
            unread: coordinator.notices(session.sessionId, 20).filter((n) => n.status === 'open').length,
            last: last ? { body: last.body.slice(0, 80), at: last.createdAt } : null,
            channel: coordinator.firstUserMessage(session.sessionId)?.channel ?? null,
            asks: coordinator.openQuestions(session.sessionId).map((n) => ({ id: n.id, text: n.body.slice(0, 120) })),
          };
        }),
    );
  }

  /**
   * 置顶的在前（按置顶先后），其余按创建顺序。顺序要稳定：/sessions 卡片上的编号就是 /switch 用的编号，
   * 不能因为来了新消息就变；桌面左栏按最近活跃排，在页面里排（见 chat.ts）。
   */
  private ordered(sessions: MainSessionRecord[]): MainSessionRecord[] {
    const pinned = sessions.filter((s) => s.pinnedAt).sort((a, b) => a.pinnedAt!.localeCompare(b.pinnedAt!));
    return [...pinned, ...sessions.filter((s) => !s.pinnedAt)];
  }

  // ---- 会话管理（2026-11-30，仿 Claude 侧边栏）：改名、置顶、归档、删除 ----

  /** 你改的名字：去掉换行和首尾空白，不能为空，最长 60 字；改过之后不再自动命名。 */
  renameSession(sessionId: string, title: string): MainSessionRecord {
    const name = title.replace(/\s+/g, ' ').trim();
    if (!name) throw new CodedError('bad_request', '会话名不能为空');
    if ([...name].length > SESSION_TITLE_MAX) throw new CodedError('bad_request', `会话名最长 ${SESSION_TITLE_MAX} 个字`);
    const changed = this.store.coordinator.renameMainSession(sessionId, name, 'user')!;
    this.deps.publish(changed.events);
    return changed.record;
  }

  pinSession(sessionId: string, pinned: boolean): MainSessionRecord {
    const { record, events } = this.store.coordinator.setSessionPinned(sessionId, pinned);
    this.deps.publish(events);
    return record;
  }

  archiveSession(sessionId: string, archived: boolean): MainSessionRecord {
    const { record, events } = this.store.coordinator.setSessionArchived(sessionId, archived);
    this.deps.publish(events);
    return record;
  }

  /**
   * 删掉会话（哪个都能删，2026-11-30 Willem 定）：里面有还没结束的任务、协调助手正在处理或有问题在等你时不能删，
   * 先停止或改为归档。任务记录留在「任务」页。返回接下来该打开的会话：项目里最近活跃的；删的是最后一个就新建一个空会话。
   */
  deleteSession(sessionId: string): { nextSessionId: string | null } {
    const session = this.session(sessionId);
    const { coordinator, plans, tasks, questions, messages } = this.store;
    // 这个对话提出的任务，加上任务群发言记在这个对话里的任务（AU-02 b 段：删对话会把那些话一起删掉）
    const related = [...plans.plansOfSession(sessionId, 200).map((p) => p.taskId), ...messages.tasksOfSession(sessionId)];
    const open = related.some((id) => {
      const task = tasks.getTask(id);
      return task !== undefined && !taskMachine.isTerminal(task.status);
    });
    if (open) throw new CodedError('conflict', '这个会话里还有进行中或等你确认的任务，先停止这些任务，或改为归档');
    if (coordinator.runningWake(sessionId) || coordinator.nextPendingWake(sessionId) || this.deps.supervisor.isActive(session.subtaskId)) throw new CodedError('conflict', '协调助手正在处理这个会话，等它处理完再删，或改为归档');
    if (questions.ofSession(sessionId, 20).some((q) => q.status === 'open')) throw new CodedError('conflict', '这个会话里还有问题在等你回答，先回答，或改为归档');
    // 存文件的审批（save_output）挂在对话这个任务上：删了对话就没处写「已存」了
    if (this.store.outputs.ofTask(session.taskId).some((o) => o.status === 'asking')) throw new CodedError('conflict', '这个会话里还有存文件的审批在等你，先批准或拒绝，或改为归档');
    // 协调助手各回合的快照里有对话里的原话：随对话一起删（AU-03）
    // 这个对话的会话级偏好也一起删（不然还算生效，页面写「已删除的对话」；监督审 f35801d J5），审计只记条数
    const { deleted, prefs } = this.store.transaction(() => {
      this.store.launches.deleteForSubtask(session.subtaskId);
      return { prefs: this.store.preferences.removeOfSession(sessionId), deleted: coordinator.deleteMainSession(sessionId) };
    });
    if (prefs.count) this.store.audit.append('user', 'pref.delete', sessionId, `session:${prefs.count}`);
    this.deps.publish([...prefs.events, ...deleted.events]);
    return { nextSessionId: landingSession(this.store, session.workspaceId, this.deps.publish).sessionId };
  }

  /** 自动命名：名字还是「会话 N」时，用第一条用户消息的前 20 个字（去掉换行）当名字；只发生一次，你改过名就不动。 */
  private autoTitle(sessionId: string, text: string): void {
    const session = this.store.coordinator.getMainSession(sessionId);
    if (!session || session.titleSource !== 'default' || !/^会话 \d+$/.test(session.title)) return;
    const name = [...text.replace(/\s+/g, ' ').trim()].slice(0, 20).join('');
    if (!name) return;
    const changed = this.store.coordinator.renameMainSession(sessionId, name, 'auto');
    if (changed) this.deps.publish(changed.events);
  }

  newSession(workspaceId: string, title?: string): MainSessionRecord {
    if (!this.store.tasks.getWorkspace(workspaceId)) throw new CodedError('not_found', '项目不存在');
    return createSession(this.store, workspaceId, this.deps.publish, title);
  }

  private session(sessionId: string): MainSessionRecord {
    const session = this.store.coordinator.getMainSession(sessionId);
    if (!session) throw new CodedError('not_found', '会话不存在');
    return session;
  }

  /** 对话任务对应的主会话 ID。 */
  sessionOfConversation(taskId: string): string {
    const subtask = this.store.tasks.getSubtaskOfTask(taskId);
    const session = subtask && this.store.tasks.getSessionOfSubtask(subtask.id);
    if (!session || session.kind !== 'main') throw new CodedError('not_found', '会话不存在');
    return session.id;
  }

  /** 会话详情（计划卡片由 TaskService.sessionPlans 补上）。 */
  detail(sessionId: string, limit: number): Omit<ConversationDetail, 'plans' | 'gitOps'> {
    const session = this.session(sessionId);
    const { coordinator } = this.store;
    const wakes = coordinator.listWakes(sessionId, 10);
    const running = wakes.find((w) => w.status === 'running');
    const supervisor = this.deps.supervisor;
    const messages = coordinator.recentMessages(sessionId, limit);
    return {
      session,
      // 原样给：chat.get 拼好整帧后用 fitConversation 按一帧的上限封顶
      messages,
      notices: coordinator.notices(sessionId, 20),
      wakes,
      receipt: running && supervisor.progress ? receiptInput(this.store, { progress: (id) => supervisor.progress!(id) }, running) : null,
      summary: coordinator.latestSummary(sessionId) ?? null,
      questions: this.store.questions.ofSession(sessionId, 20),
      userActions: this.store.userActions.ofSession(sessionId, 20).map(actionForFrame),
      coordinator: this.coordinatorAgent(session.workspaceId),
      runAgents: this.runAgents(messages),
    };
  }

  /** 这些消息各自来自哪次运行、那次用的执行器和模型（页面在消息时间上悬停时显示）。 */
  private runAgents(messages: readonly { runId: string | null }[]): Record<string, { executor: string; model: string | null }> {
    const out: Record<string, { executor: string; model: string | null }> = {};
    for (const runId of new Set(messages.map((m) => m.runId).filter((id): id is string => id !== null))) {
      const run = this.store.runs.getRun(runId);
      if (run) out[runId] = { executor: run.runtime, model: run.model };
    }
    return out;
  }

  /** 协调助手在这个项目里用的执行器和模型（单人模式用单人设置的执行器），和 wake 时选的一致。 */
  private coordinatorAgent(workspaceId: string): { executor: string; model: string | null; solo: boolean } {
    const settings = this.store.projectSettings.get(workspaceId);
    const solo = settings.mode === 'solo';
    return { ...agentOfRole(this.store, workspaceId, 'coordinator', solo ? settings.soloExecutor : null), solo };
  }

  /** 你在对话里说的话：存为消息，同一事务记一次唤醒；同一幂等键重复提交只算一次。 */
  /** source：外部 MCP 客户端的名称（P4-06），对话里显示「来自 Claude Desktop」。 */
  /** 返回这句话的消息和唤醒编号（重复提交时为 undefined）。 */
  send(sessionId: string, text: string, idempotencyKey: string, source: string | null = null): { messageId: number; wakeId: number } | undefined {
    const added = this.ingest(sessionId, text, `msg:${idempotencyKey}`, text, null, source);
    return added && { messageId: added.messageId, wakeId: added.wakeId };
  }

  /**
   * 「需要你做」卡片上的「我发回来了」「不做了」（E1）：作为你的话进这个对话，绑定这张卡片，唤醒协调助手。
   * 不做了的写成「不做「标题」：原因」。同一幂等键重复提交只算一次。
   */
  answerAction(actionId: string, expectedVersion: number, text: string, declined: boolean, idempotencyKey: string): void {
    const action = this.store.userActions.get(actionId);
    if (!action) throw new CodedError('not_found', '这张卡片不存在');
    const body = declined ? `不做「${action.title}」：${text}` : text;
    this.ingest(action.sessionId, body, `act:${idempotencyKey}`, declined ? text : body, null, null, null, { actionId, expectedVersion, declined });
  }

  /**
   * 任务群输入框里的一句话（AU-02 b 段）：交给发起这个任务的对话里的协调助手；没有发起对话（新建任务页直接建的）就交给项目最近活跃的对话。
   * 库里存原话并记上任务；「关于任务「标题」」只加在给协调助手的唤醒文字里。返回落在哪个对话。
   */
  sayAboutTask(taskId: string, text: string, idempotencyKey: string): { sessionId: string } {
    const task = this.store.tasks.getTask(taskId);
    if (!task || task.kind !== 'work') throw new CodedError('not_found', '找不到这个任务');
    const sessionId = this.sessionOfTask(taskId) ?? landingSession(this.store, task.workspaceId, this.deps.publish).sessionId;
    this.ingest(sessionId, text, `task:${idempotencyKey}`, `关于任务「${titleForModel(this.store, task)}」，用户在任务群里说：\n${text}`, null, null, taskId);
    return { sessionId };
  }

  /** 一句用户的话进主会话：消息和唤醒同一事务，去重键已有时什么都不写。taskId：说的是哪个任务（只记在消息上，正文是原话）。 */
  private ingest(
    sessionId: string,
    text: string,
    dedupeKey: string,
    summary: string,
    channel: ChannelProvider | null,
    source: string | null = null,
    taskId: string | null = null,
    pick?: Parameters<typeof bindReply>[4],
    said?: Said,
  ): { messageId: number; wakeId: number; handled: boolean } | undefined {
    this.session(sessionId);
    // 同一幂等键重发：这句已经进过对话，什么都不写（先于绑卡片：卡片已被第一次关掉，再绑会报「已经处理过」）
    if (this.store.coordinator.wakeByKey(dedupeKey)) return void this.schedule(sessionId);
    // 这句是计划里某一步在等的卡片的回复（指明了，或对话里只有这一张在等）：交回那一步，不唤醒协调助手。
    // 打字说「停止」之类的不算回复，照常交给宿主叫停
    const card = taskId || (!pick && isStopIntent(text)) ? undefined : cardFor(this.store, sessionId, pick, said?.order);
    if (card?.source === 'node') {
      const actions = this.deps.userActions?.();
      if (!actions) throw new CodedError('internal', '「需要你做」卡片的功能没启动');
      // 卡片上「不做了」时 text 是「不做「标题」：原因」、summary 是原因；交回那一步的是你的原话
      const ids = actions.answerNode(card, pick?.expectedVersion ?? card.version, pick ? summary : text, pick?.declined ?? false, { dedupeKey, channel, source });
      return ids && { ...ids, handled: true };
    }
    const added = this.store.transaction(() => {
      if (this.store.coordinator.wakeByKey(dedupeKey)) return undefined;
      // 对话里有在等你的「需要你做」卡片（E1）：唤醒带上卡片原文，只有一张或你指明了哪张时这句就是它的回复；任务群里说的话不算
      const bound = taskId ? undefined : bindReply(this.store, sessionId, text, summary, pick, said?.order);
      // 对话里有交给你决定的步骤（AU-00 卡片，3.7）：唤醒里也带上卡片原文
      const full = bound?.summary ?? summary;
      const wake = this.store.coordinator.addWake({ sessionId, trigger: 'user_message', dedupeKey, summary: taskId ? full : withDecisions(this.store, sessionId, full) });
      if (!wake) return undefined;
      const question = said && !taskId ? this.store.questions.openOf(sessionId) : undefined;
      const verdict = question && said!.order({ subjects: [questionSubject(question.id)], createdAt: question.createdAt });
      // 看引用或编号就知道在问题之后的，电脑的钟快了也不记成之前
      const sentAt = said?.sentAt && question && verdict === 'after' && said.sentAt < question.createdAt ? question.createdAt : (said?.sentAt ?? null);
      const message = this.store.messages.append(sessionId, 'user', text, null, channel, source, null, taskId, sentAt);
      this.store.coordinator.setWakeMessage(wake.record.id, message.record.id);
      // 不能算回答的当场记在问题上：换个说法再交、重启以后都不能再拿它来批
      if (question && verdict && verdict !== 'after') this.store.questions.refuse(question.id, message.record.id, NOT_AN_ANSWER[verdict]);
      const closed = bound?.close?.(message.record.id) ?? [];
      return { ids: { messageId: message.record.id, wakeId: wake.record.id }, unsure: verdict === 'unsure', events: [...message.events, ...wake.events, ...closed] };
    });
    if (added) {
      this.deps.publish(added.events);
      if (!taskId) this.autoTitle(sessionId, text);
      // 唤醒已和消息一起记下（幂等）；宿主处理掉的直接标为完成，协调助手不用再跑一轮
      // source：外部 MCP 客户端的名称（可信调用方身份，宿主据此限定它能停的任务）
      // 普通输入一律交给协调助手（2026-12-01 Willem 定）：即使对话里正好有一个待答问题，也不再自动当成答复；
      // 要答问题得明确回复（桌面「回复这个问题」、渠道引用问题或用 Q 编号开头），走 replyToQuestion
      // 任务群里说的话（taskId）：任务是确定的，只认「停止」并只停这一个；「确认」这类按对话找计划的口令不拦
      const handled =
        added.unsure && isPlainConfirmation(text)
          ? this.sayAgain(sessionId)
          : this.deps.intercept?.(sessionId, text, source, channel ?? source ?? 'desktop', taskId, added.ids.messageId, said?.sentAt ? new Date(said.sentAt) : undefined, said?.order);
      if (handled?.handled) this.deps.publish(this.store.coordinator.setWake(added.ids.wakeId, 'done', { note: handled.note }).events);
      this.schedule(sessionId);
      return { ...added.ids, handled: handled?.handled ?? false };
    }
    this.schedule(sessionId);
    return undefined;
  }

  /** 只说了一句「可以」、又分不清是不是在回答那个问题：宿主直接请他再说一次，不叫协调助手。 */
  private sayAgain(sessionId: string): { handled: true; note: string } {
    this.deps.publish(this.store.messages.append(sessionId, 'system', SAY_AGAIN, null, null, HOST_SOURCE).events);
    return { handled: true, note: '宿主：分不清在问题之前还是之后，请他再说一次' };
  }

  /**
   * 外部会话对应的主会话（2026-11-27 Willem 定：飞书、Telegram 不再单独建对话，并进原对话）：
   * 已经连着一个桌面会话（或你用 /switch 选过的）就沿用；否则接到这个项目最近活跃的未归档会话（没有被别的聊天连着的），
   * 一个都没有时新建一个空会话。以前单独建出来的「飞书 · …」「Telegram · …」对话保留，新消息不再进去。
   */
  externalSession(conversation: ConversationRecord, workspaceId: string): string {
    const current = conversation.mainSessionId ? this.store.coordinator.getMainSession(conversation.mainSessionId) : undefined;
    if (current && !isChannelOnlySession(current)) return current.sessionId;
    return this.attachExternal(conversation, workspaceId);
  }

  /**
   * 把外部聊天接到项目里最近活跃的会话（没有就新建一个），返回会话 ID。新聊天第一次说话时用；
   * 单聊里你明确 /use 了别的项目时也用它搬过去（AU-16 审：原来连着个人空间或别的项目的对话，/use 之后话还进旧对话）。
   */
  attachExternal(conversation: ConversationRecord, workspaceId: string): string {
    const target = this.recentSessionFor(conversation, workspaceId) ?? this.newSession(workspaceId).sessionId;
    const bound = conversation.mainSessionId
      ? this.store.channels.switchMainSession(conversation.id, target, workspaceId)
      : this.store.channels.setMainSession(conversation.id, target);
    return bound?.mainSessionId ?? target;
  }

  /** 项目里最近活跃的未归档会话，不含以前单独给渠道建的、已经连着别的聊天的。 */
  private recentSessionFor(conversation: ConversationRecord, workspaceId: string): string | undefined {
    const { channels } = this.store;
    return recentSessions(this.store, workspaceId).find((s) => {
      const other = channels.conversationOfMainSession(s.sessionId);
      return !isChannelOnlySession(s) && (!other || other.id === conversation.id);
    })?.sessionId;
  }

  /**
   * 外部渠道里的一句话进主会话：存为消息（标明渠道），同一事务记一次唤醒；同一入站事件只算一次。
   * summary 是交给协调助手的说明（拿不准是在答哪个问题时附上候选问题），缺省就是原话。
   * 返回宿主是否已经处理掉这句话（例如「结束这个任务」，处理掉的就不必再回执）和这次唤醒的编号（回执卡片跟着它更新，AU-15）；
   * 同一入站事件重复送来时返回 undefined。
   */
  receiveExternal(sessionId: string, text: string, channel: ChannelProvider, eventKey: string, summary = text, said?: Said): { handled: boolean; wakeId: number } | undefined {
    const added = this.ingest(sessionId, text, `ext:${eventKey}`, summary, channel, null, null, undefined, said);
    return added && { handled: added.handled, wakeId: added.wakeId };
  }

  /** 渠道里对编号问题的答复（旧入口，保留给调用方）：送达返回 true。 */
  answerQuestion(noticeId: number, text: string, channel: ChannelProvider, eventKey: string): boolean {
    return this.replyToQuestion(noticeId, text, channel, eventKey).status === 'delivered';
  }

  /**
   * 专业助手要问你（Claude 的 AskUserQuestion，2026-11-27 实测：原来被当成审批、问题内容也没取到）：
   * 在提出这个任务的对话里记一个待答问题（不是审批，不进审批计数），外部会话照问题的规则外发；你答了交回那次执行。
   * 没有可以问你的对话时返回 false。
   */
  askForExecutor(input: { runId: string; nativeRequestId: string; text: string }): boolean {
    const run = this.store.runs.getRun(input.runId);
    const subtask = run && this.store.tasks.getSubtask(run.subtaskId);
    const sessionId = subtask && this.sessionOfTask(subtask.taskId);
    if (!sessionId) return false;
    const { record, events } = this.store.transaction(() => {
      const notice = this.store.coordinator.addNotice({ sessionId, runId: input.runId, kind: 'question', body: input.text, askNativeId: input.nativeRequestId });
      // 问题也作为一条 PalDock 的消息出现在对话里（带编号，回复时可以引用）
      const message = this.store.messages.append(sessionId, 'system', `${noticeRef(notice.record.id)} ${input.text}`, null, null, HOST_SOURCE, undefined, subtask.taskId);
      return { record: notice.record, events: [...notice.events, ...message.events] };
    });
    this.deps.publish(events);
    this.deps.log(`ask ${noticeRef(record.id)} from run ${input.runId}`);
    return true;
  }

  /**
   * 协调助手把专业助手的请示转给你（要你拿主意）：在提出这个任务的对话里记一个待答问题（Q 编号），
   * 你答了直接交回发起请示的助手（作为这条请示的回复），不再经过协调助手。返回问题编号；没有可以问你的对话或请示已结束时返回 undefined。
   */
  askForRequest(request: AgentRequestRecord, question: string): string | undefined {
    const sessionId = this.sessionOfTask(request.taskId);
    if (!sessionId) return undefined;
    const parsed = AgentRole.safeParse(request.fromRole);
    const who = (parsed.success && this.store.agents.getProfile(parsed.data)?.displayName) || request.fromRole;
    const result = this.store.transaction(() => {
      const escalated = this.store.agentRequests.escalate(request.id, question);
      if (!escalated) return undefined;
      const notice = this.store.coordinator.addNotice({ sessionId, runId: request.runId, kind: 'question', body: question, askNativeId: `${REQUEST_ASK}${request.id}` });
      const message = this.store.messages.append(sessionId, 'system', `${noticeRef(notice.record.id)} ${who}请示，协调助手转给你：${question}`, null, null, HOST_SOURCE, undefined, request.taskId);
      return { ref: noticeRef(notice.record.id), events: [...escalated.events, ...notice.events, ...message.events] };
    });
    if (!result) return undefined;
    this.deps.publish(result.events);
    this.deps.log(`request ${request.id} escalated as ${result.ref}`);
    return result.ref;
  }

  /**
   * 把你的答复交回：请示转来的作为请示的回复；执行器自己问的交回那次执行。
   * 只有发起的那个节点还有正在跑的执行时才算送达（2026-12-01 P4-08：执行已经结束时，以前记成「已回复」却没人取，任务停在进行中）。
   */
  private deliverAsk(notice: NoticeRecord, text: string): boolean {
    if (!notice.askNativeId) return false;
    if (notice.askNativeId.startsWith(REQUEST_ASK)) {
      const request = this.store.agentRequests.get(notice.askNativeId.slice(REQUEST_ASK.length));
      if (!request || request.status !== 'open' || !this.deps.supervisor.isActive(request.subtaskId)) return false;
      const change = this.store.agentRequests.answer(request.id, text, null);
      if (change) this.deps.publish(change.events);
      return change !== undefined;
    }
    // 开工会那张问题：你的回答记成要求的新一版，然后开工（开工会已经不在等你时算没送达）
    if (notice.askNativeId.startsWith(KICKOFF_ASK)) {
      const answered = this.store.coordinator.getNotice(notice.id)?.answerMessageId ?? null;
      return this.deps.kickoff?.()?.replyFromUser(notice.askNativeId.slice(KICKOFF_ASK.length), text, answered) ?? false;
    }
    return notice.runId ? (this.deps.supervisor.answerQuestion?.(notice.runId, notice.askNativeId, text) ?? false) : false;
  }

  /**
   * 你明确回复了一个待答问题（2026-12-01 Willem 定：桌面「回复这个问题」、渠道引用问题或用 Q 编号开头才算回复）：
   * - 协调助手问的：记在对话里，问题标为已答，唤醒协调助手；
   * - 专业助手问的：交回那次执行；那次执行已经结束就是「没送达」——问题关掉（它不会再有人取），原对话里当场说明并保留原文，
   *   调用方给「把这句话发给协调助手」，不用重新输入；
   * - 问题已经答过 / 不存在：closed，调用方同样可以把原文转给协调助手。
   */
  replyToQuestion(
    noticeId: number,
    text: string,
    channel: ChannelProvider | null,
    eventKey: string,
    sentAt: string | null = null,
  ): { status: 'delivered'; noticeId: number } | { status: 'undelivered'; noticeId: number; text: string; sessionId: string } | { status: 'closed'; noticeId: number; text: string } {
    const notice = this.store.coordinator.getNotice(noticeId);
    if (!notice || notice.kind !== 'question') return { status: 'closed', noticeId, text };
    if (notice.answeredAt) {
      // 问题已经结束（提问的执行结束时会一并关掉、或已经答过）：同样在原对话里当场说明、保留原话（2026-12-01 实机验收发现：回复到一半问题被关掉）
      const body = `${noticeRef(notice.id)} 已经结束（提问的那次执行已经结束，或者已经答过），你的这句话没送达：\n「${text}」\n可以点「把这句话发给协调助手」转给它，不用重新输入。`;
      this.deps.publish(this.store.messages.append(notice.sessionId, 'system', body, null, null, HOST_SOURCE, undefined, this.taskOfRun(notice.runId)).events);
      return { status: 'closed', noticeId, text };
    }
    if (!notice.askNativeId) {
      this.answerCoordinatorQuestion(notice, text, channel, eventKey, sentAt);
      return { status: 'delivered', noticeId };
    }
    const events = this.store.transaction(() => {
      // 专业助手问的问题挂在它那次执行上：答复确定是针对那个任务的，记到任务上（任务群里看得到）
      const message = this.store.messages.append(notice.sessionId, 'user', `回复 ${noticeRef(notice.id)}：${text}`, null, channel, null, null, this.taskOfRun(notice.runId), sentAt);
      const answered = this.store.coordinator.answerNotice(notice.id, message.record.id, channel);
      return [...message.events, ...(answered?.events ?? [])];
    });
    this.deps.publish(events);
    if (this.deliverAsk(notice, text)) return { status: 'delivered', noticeId };
    // 没送达：在原对话里当场说清楚，原文留着（发回协调助手的按钮由桌面 / 渠道给）
    // 写进对话（桌面时间线里当场看得到）；渠道那边由回复卡片带按钮说明，不再另发通知
    const body = `${noticeRef(notice.id)} 的那次执行已经结束，你的这句话没送达：\n「${text}」\n可以点「把这句话发给协调助手」转给它，不用重新输入。`;
    this.deps.publish(this.store.messages.append(notice.sessionId, 'system', body, null, null, HOST_SOURCE, undefined, this.taskOfRun(notice.runId)).events);
    return { status: 'undelivered', noticeId, text, sessionId: notice.sessionId };
  }

  /** 协调助手问你的编号问题：记在提问的那个主会话里，问题标为已答（不再外发），唤醒提问的协调助手。 */
  private answerCoordinatorQuestion(notice: NoticeRecord, text: string, channel: ChannelProvider | null, eventKey: string, sentAt: string | null): void {
    const where = channel ? `在${CHANNEL_NAME[channel]}` : '在桌面上';
    const events = this.store.transaction(() => {
      const summary = `用户${where}回复了你的问题 ${noticeRef(notice.id)}（${questionForModel(this.store, notice)}）：\n${text}`;
      const wake = this.store.coordinator.addWake({ sessionId: notice.sessionId, trigger: 'user_message', dedupeKey: `ext:${eventKey}`, summary });
      if (!wake) return [];
      const message = this.store.messages.append(notice.sessionId, 'user', `回复 ${noticeRef(notice.id)}：${text}`, null, channel, null, null, null, sentAt);
      this.store.coordinator.setWakeMessage(wake.record.id, message.record.id);
      const answered = this.store.coordinator.answerNotice(notice.id, message.record.id, channel);
      return [...message.events, ...(answered?.events ?? []), ...wake.events];
    });
    this.deps.publish(events);
    this.schedule(notice.sessionId);
  }

  /** 会话里的通知在桌面看过了：不再外发。 */
  ack(sessionId: string): void {
    this.session(sessionId);
    this.deps.publish(this.store.coordinator.ackNotices(sessionId).events);
  }

  // ---- 事件 → 唤醒 ----

  onEvents(events: readonly PersistentEvent[]): void {
    for (const event of events) {
      try {
        this.onRunEvent(event);
      } catch (error) {
        this.deps.log(`coordinator event ${event.type} failed: ${errorText(error)}`);
      }
    }
    // 服务起来后第一批事件之前先补上次没处理的（游标只往前推，先处理新的一批会把旧的跳过去）；补的时候这一批也在里面
    if (this.replayed) this.wakeFromEvents(events);
    else this.replayUnwokenEvents();
  }

  /**
   * 启动时：上次事件已提交、还没按它生成唤醒就退出了的那几批，按事件游标补上（AU-09 第 5 条）。
   * 只重放生成唤醒这一步（taskEvent 只读库、建代批席位，都是幂等的）；Run 结束那一支不重放，没跑完的唤醒由 requeueRunningWakes 放回。
   */
  private replayUnwokenEvents(): void {
    this.replayed = true;
    // 往回多看一段：提交和广播之间如果隔了 await，后提交的一批可能先到、把游标推过了前一批（去重键挡重复）
    for (let events = this.store.coordinator.eventsAfterWakeCursor(REPLAY_PAGE, REPLAY_LOOKBACK); events.length > 0; ) {
      if (!this.wakeFromEvents(events)) return;
      events = this.store.coordinator.eventsAfterWakeCursor(REPLAY_PAGE);
    }
  }

  /**
   * 一批事件生成的唤醒和推进事件游标放在同一个事务里：只剩「事件已提交、这一批还没处理」一种崩溃时点，启动时补；
   * 唤醒的去重键 evt:事件号:task:任务 是第二道。单个事件出错只丢它自己的唤醒（和以前一样记日志），不挡这一批。
   * 事务提交以后才广播、推进会话。返回这一批有没有处理成（事务本身失败时游标没动）。
   */
  private wakeFromEvents(events: readonly PersistentEvent[]): boolean {
    if (events.length === 0) return true;
    const sessions = new Set<string>();
    let published: PersistentEvent[];
    try {
      published = this.store.transaction(() => {
        const out: PersistentEvent[] = [];
        for (const event of events) {
          try {
            this.store.transaction(() => this.wakeFor(event, out, sessions));
          } catch (error) {
            this.deps.log(`coordinator event ${event.type} failed: ${errorText(error)}`);
          }
        }
        this.store.coordinator.advanceWakeCursor(Math.max(...events.map((e) => e.seq)));
        return out;
      });
    } catch (error) {
      this.deps.log(`coordinator wake batch failed: ${errorText(error)}`);
      return false;
    }
    this.deps.publish(published);
    for (const sessionId of sessions) this.schedule(sessionId);
    return true;
  }

  /** 一个任务事件要唤醒协调助手的，记一条唤醒（同一事务里），要广播的事件放进 out。 */
  private wakeFor(event: PersistentEvent, out: PersistentEvent[], sessions: Set<string>): void {
    const found = this.taskEvent(event, out);
    // 叫停的任务（P4-21）：之后的事件（迟到的交付、阻塞、审批结果）都不再唤醒协调助手
    if (!found || this.store.tasks.getTask(found.taskId)?.stopRequestedAt) return;
    const wake = this.store.coordinator.addWake({ sessionId: found.sessionId, trigger: 'task_event', dedupeKey: `evt:${event.seq}:task:${found.taskId}`, summary: found.summary });
    if (!wake) return;
    out.push(...wake.events);
    // 只记进度的（评估开关后）：不开轮，下次协调助手真的开轮时带上
    if (found.carry && (evalOn(found.carry) || evalOn('host_progress'))) return void out.push(...carryWake(this.store, wake.record.id));
    sessions.add(found.sessionId);
  }

  /** 对话回合（协调助手自己的 Run）开始、结束：挂到唤醒上、收尾。 */
  private onRunEvent(event: PersistentEvent): void {
    const { store } = this;
    if (event.type === 'run.created' || (event.type === 'run.status_changed' && runMachine.isTerminal(event.payload.to))) {
      const run = store.runs.getRun(event.aggregateId);
      const session = run && this.mainSessionOfRun(run.id);
      if (!run || !session) return;
      const wake = store.coordinator.runningWake(session.sessionId);
      if (event.type === 'run.created') {
        // 续不上原生会话重排的唤醒还挂着失败的那次：换成这次（回复按唤醒找它处理的话，AU-02 b 段）
        const stale = wake?.runId && runMachine.isTerminal(store.runs.getRun(wake.runId)?.status ?? 'failed');
        if (wake && (!wake.runId || stale)) {
          this.deps.publish(store.coordinator.setWake(wake.id, 'running', { runId: run.id }).events);
          // 交接那一轮：记下这次 Run（之后提的计划、重启后都按它判）
          if (store.inspection.isHandOverWake(wake.id)) store.inspection.addHandOverRun(run.id, wake.id);
        }
        return;
      }
      if (wake) this.wakeEnded(wake, run.status, run.failureReason);
      if (wake && session.lane === 'delegate') this.handBack(wake);
      // 单人模式「改完让审阅助手看一遍」：这一轮成功、工作目录里有未提交的改动，先审再处理下一条消息
      if (wake && run.status === 'succeeded' && run.purpose === 'work') {
        const settings = store.projectSettings.get(session.workspaceId);
        if (settings.mode === 'solo' && settings.soloReview && settings.soloIsolation !== 'readonly') {
          void this.soloReview(session).finally(() => this.schedule(session.sessionId));
          return;
        }
      }
      return this.schedule(session.sessionId);
    }
  }

  /** 某次执行属于哪个工作任务；对话回合（协调助手）不算。 */
  private taskOfRun(runId: string | null): string | null {
    const subtask = runId ? this.store.tasks.getSubtask(this.store.runs.getRun(runId)?.subtaskId ?? '') : undefined;
    return (subtask && this.store.tasks.getTask(subtask.taskId)?.kind === 'work' && subtask.taskId) || null;
  }

  /** 发起这个任务的对话（计划的提出者 Run 所在的主会话）。 */
  sessionOfTask(taskId: string): string | undefined {
    return originSession(this.store, taskId)?.sessionId;
  }

  /** PalDock 在提出这个任务的对话里说一句（记到这个任务上），不开协调助手的轮；没有这样的对话就不说，任务页上看得到。 */
  hostSaysAbout(taskId: string, text: string): void {
    const sessionId = this.sessionOfTask(taskId);
    if (sessionId) this.deps.publish(this.store.messages.append(sessionId, 'system', text, null, null, HOST_SOURCE, 'paldock', taskId).events);
  }

  private nodeTitle(subtaskId: string): { taskId: string; title: string } | undefined {
    const subtask = this.store.tasks.getSubtask(subtaskId);
    return subtask?.planId ? { taskId: subtask.taskId, title: nodeTitle(this.store, subtask) } : undefined;
  }

  /** 要唤醒协调助手的任务事件，以及一行摘要；其余事件返回 undefined。 */
  private taskEvent(event: PersistentEvent, out: PersistentEvent[]): FoundEvent | undefined {
    const { store } = this;
    const at = (taskId: string, summary: string) => {
      const sessionId = this.sessionOfTask(taskId);
      const task = store.tasks.getTask(taskId);
      return sessionId && task ? { sessionId, taskId, summary: `任务 #${taskRef(task.id)}「${titleForModel(store, task)}」：${summary}` } : undefined;
    };
    switch (event.type) {
      case 'approval.requested':
      case 'approval.routed': {
        // 交给协调助手判断的审批（P4-15）：在项目的代批席位里开独立的协调回合，不排在主对话后面
        if (event.type === 'approval.routed' && event.payload.to !== 'coordinator') return undefined;
        const approval = store.runs.getApproval(event.aggregateId);
        if (approval?.routedTo !== 'coordinator' || approval.status !== 'pending') return undefined;
        const run = store.runs.getRun(approval.runId);
        const subtask = run && store.tasks.getSubtask(run.subtaskId);
        const task = subtask && store.tasks.getTask(subtask.taskId);
        if (!subtask || !task) return undefined;
        const desk = store.coordinator.delegateSession(task.workspaceId);
        out.push(...desk.events);
        const who = subtask.planId ? `节点「${nodeTitle(store, subtask)}」的${subtask.role}` : `任务「${task.title}」的助手`;
        const what = approval.purpose ? `\n${approval.purpose}` : '';
        const readonlyCommand = isReadonlyCommandAsk(approval);
        const kind = readonlyCommand ? READONLY_COMMAND_WAKE : approval.access === 'read' ? '只读、不含 shell' : '项目授权里这类操作可以由你代批';
        // 决定 83 的只读角色命令给全文（宿主只交 READONLY_DELEGATE_MAX 字以内、不带换行和看不见的字符的）；别的照旧截 800 字
        const content = approval.detail ? (readonlyCommand ? readonlyCommandText(approval.detail) : `\n请求内容：${approval.detail.slice(0, 800)}。`) : '';
        return {
          sessionId: desk.record.sessionId,
          taskId: task.id,
          summary:
            `审批 ${approval.id} 交给你判断（任务 #${taskRef(task.id)}「${task.title}」）：${who}要${approval.summary}。${what}` +
            `${content}\n` +
            `${kind}；请用 decide_approval 回复 allow / deny / unsure（拿不准就 unsure，交给用户）` +
            `${approval.fingerprint ? '；同一任务里同范围的后续请求也可以放行时 scope 填 task' : ''}。`,
        };
      }
      case 'agent_request.created': {
        // 专业助手的请示（P4-16）：同样在代批席位里开独立的协调回合，原话和编号一起给它；主对话不出声
        const request = store.agentRequests.get(event.aggregateId);
        const subtask = request && store.tasks.getSubtask(request.subtaskId);
        const task = subtask && store.tasks.getTask(subtask.taskId);
        if (!request || request.status !== 'open' || !subtask || !task) return undefined;
        const desk = store.coordinator.delegateSession(task.workspaceId);
        out.push(...desk.events);
        const who = subtask.planId ? `节点「${nodeTitle(store, subtask)}」的${request.fromRole}` : `任务「${task.title}」的${request.fromRole}`;
        return {
          sessionId: desk.record.sessionId,
          taskId: task.id,
          summary: `请示 ${request.id}（任务 #${taskRef(task.id)}「${task.title}」，${who}）原话：\n「${request.body}」\n请用 answer_request（requestId=${request.id}）原话回复。`,
        };
      }
      case 'subtask.status_changed': {
        const node = this.nodeTitle(event.aggregateId);
        if (!node) return undefined;
        // 到上限停下的（run_limits）：PalDock 已经在对话里说了做到哪，等你决定，不为每一步各开一轮
        if (event.payload.to === 'blocked' && stoppedAtLimit(store, node.taskId)) return undefined;
        if (event.payload.to === 'blocked') return at(node.taskId, `节点「${node.title}」阻塞${event.payload.reason ? `：${event.payload.reason}` : ''}`);
        if (event.payload.to !== 'succeeded') return undefined;
        // 节点交付通过验收（P4-19）：进度唤醒；这是最后一个节点时由任务收工的唤醒来说，不重复
        const task = store.tasks.getTask(node.taskId);
        if (!task || task.status === 'succeeded') return undefined;
        const run = store.runs.latestRun(event.aggregateId);
        const handoff = run && store.runs.getHandoff(run.id);
        return this.progress(at(node.taskId, `节点「${node.title}」交付并通过验收${handoff ? `。交接：${handoff.summary.slice(0, 300)}` : ''}`), true);
      }
      case 'gate.decided': {
        const node = this.nodeTitle(event.aggregateId);
        if (!node) return undefined;
        const why = event.payload.reason ? `：${event.payload.reason}` : '';
        if (event.payload.outcome === 'human' && stoppedAtLimit(store, node.taskId)) return undefined;
        if (event.payload.outcome === 'human') {
          const unmet = event.payload.kind === 'unmet';
          return this.handedToUser(at(node.taskId, `节点「${node.title}」${unmet ? '未达成，' : ''}交给用户处理${why}`), event.aggregateId);
        }
        // 退回重做（P4-19）：进度唤醒，由协调助手判断要不要说
        // 同一步第二次自动退回照旧开一轮（host_progress 开着时）：再退一次就交给用户了，值得它看一眼；前几次为什么退在宿主写的进度里
        if (event.payload.outcome === 'rework') return this.progress(at(node.taskId, `节点「${node.title}」被退回重做${why}`), store.runs.autoReworkCount(event.aggregateId) < 2);
        return undefined;
      }
      case 'task.status_changed': {
        const task = store.tasks.getTask(event.aggregateId);
        if (event.payload.to !== 'succeeded' || !task) return undefined;
        // 整个任务收工：协调助手在主对话里说一句（当前工作区方式没有集成分支，改动在你的工作区里）
        const where = task.integrationBranch
          ? `已合进集成分支 ${task.integrationBranch}，等用户自己合进他的分支`
          : '改动在用户的当前工作区里，还没提交；要提交、推送等用户在对话里说';
        // 用户接受了没达成的节点（AU-00）：不能说成「全部通过」
        const unmet = store.tasks.listSubtasks(task.id).filter(isUnmetClosed);
        if (unmet.length === 0) return at(task.id, `全部节点已通过，${where}`);
        const titles = unmet.map((s) => `「${nodeTitle(store, s)}」`).join('');
        return at(task.id, `全部节点已结束，但${titles}没有达成、是用户接受后关掉的，不能说成已完成；${where}`);
      }
      case 'plan.status_changed': {
        const plan = store.plans.getPlan(event.aggregateId);
        if (!plan) return undefined;
        if (event.payload.to === 'rejected') return at(plan.taskId, `计划第 ${plan.revision} 版被用户退回${event.payload.reason ? `，意见：${event.payload.reason}` : ''}`);
        // 确认时带了意见才唤醒：把意见交给协调助手
        if (event.payload.to === 'confirmed' && event.payload.reason) return at(plan.taskId, `计划第 ${plan.revision} 版已确认，用户的意见：${event.payload.reason}`);
        return undefined;
      }
      case 'approval.decided': {
        if (event.payload.status !== 'denied' && event.payload.status !== 'expired') return undefined;
        const approval = store.runs.getApproval(event.aggregateId);
        // 在对话里问过的：结果已经在对话里了，不再另外唤醒
        if (approval?.questionId) return undefined;
        // 从备份恢复之前提的，过期了不为它开一轮（P6-02）；他自己拒绝的照常
        if (event.payload.status === 'expired' && approval && beforeRestore(store, approval.requestedAt)) return undefined;
        const run = approval && store.runs.getRun(approval.runId);
        const node = run && this.nodeTitle(run.subtaskId);
        const denied = node && at(node.taskId, `节点「${node.title}」的审批${event.payload.status === 'denied' ? '被拒绝' : '过期（自动拒绝）'}：${approval!.summary}`);
        return denied && { ...denied, carry: 'host_progress' };
      }
      default:
        return undefined;
    }
  }

  /**
   * 节点交给你处理（2026-12-02 飞书复测：协调助手转述时丢了原因和一个可选做法，又把同一件事说了两遍、问题卡片还没有回复按钮）：
   * PalDock 自己在对话里问你（带编号，原因和可选做法原样），可以「回复这个问题」或引用回复，答复交给协调助手；
   * 协调助手这一轮不进主对话，也不要再 notify_user。
   */
  /**
   * 交给你决定的一步（AU-00 未达成、卡住）：对话里的卡片由 chat.get 按这一步的状态摆出来（3.7，和「需要你做」同一种样子），
   * 飞书、Telegram 由 ChannelNotifier 发同一张带按钮的卡片；不再发带 Q 编号的系统消息。协调助手这一轮只更新进度，回复不进主对话。
   */
  private handedToUser(found: FoundEvent | undefined, subtaskId: string): FoundEvent | undefined {
    if (!found) return found;
    const decision = decisionOf(this.store, this.store.tasks.getSubtask(subtaskId));
    const card = decision ? `「${decisionHead(decision)}」（原因${decision.why ? `：${decision.why}` : '在卡片上'}；可选：${decisionChoices(decision)}）` : '一张等他决定的卡片';
    return {
      ...found,
      carry: 'team_finish',
      summary: `${PROGRESS_WAKE_MARK}${found.summary}
PalDock 已经在对话里放了${card}，飞书、Telegram 上也会发同一张。你这一轮的回复不会发给用户，也不要再用 notify_user 告诉他同一件事；他在卡片上选了以后，这一步会按他的选择接着走，你会收到进度。`,
    };
  }

  /**
   * 只记进度、没单开一轮的唤醒（评估开关后）：这次开轮时放在开头带上。这一轮跑成了才记成带过（wakeEnded）：
   * 没跑成、被叫停、服务重启的，下一轮照样带。开关关着时不会有这种唤醒，返回空串。
   * host_progress 开着时换成宿主按库里现状写的一段（progress-digest.ts），任务事件那一轮还写上它那个任务的现状；
   * 只开别的组时照旧逐条带第一行，去掉进度标记。
   */
  private carriedInto(sessionId: string, wake: WakeRecord, shown: Set<string>): string {
    this.carrying.delete(wake.id);
    // 会记这种唤醒的：交给你处理（team_finish）、群里 @（requirement_change，判定以后另有真的唤醒）、普通进度（host_progress）
    const digested = evalOn('host_progress');
    if (!digested && !evalOn('team_finish') && !evalOn('requirement_change')) return '';
    const carried = this.store.coordinator.keptWakes(sessionId, CARRY_TAKE);
    if (digested) {
      const digest = progressDigest(this.store, carried, wake);
      if (!digest) return '';
      this.carrying.set(wake.id, digest.wakeIds);
      for (const id of digest.taskIds) shown.add(id);
      return `${digest.text}\n\n`;
    }
    if (carried.length === 0) return '';
    this.carrying.set(wake.id, carried.map((w) => w.id));
    const lines = carried.slice(-CARRY_LINES).map((w) => `- ${w.summary.replace(PROGRESS_WAKE_MARK, '').split('\n', 1)[0]}`);
    const more = carried.length - lines.length;
    return `（这之前还有 ${carried.length} 条进度，只记下了、没有单开一轮）\n${more > 0 ? `- 另有 ${more} 条更早的没列，要看现状用 get_status\n` : ''}${lines.join('\n')}\n\n`;
  }

  /** 进度唤醒的摘要：带上标记和说明（回复不进主对话）。ordinary：普通进度，host_progress 开着时只记、不开轮。 */
  private progress(found: FoundEvent | undefined, ordinary: boolean): FoundEvent | undefined {
    return found && { ...found, ...(ordinary ? { carry: 'host_progress' } : {}), summary: `${PROGRESS_WAKE_MARK}${found.summary}${PROGRESS_HINT}${evalOn('team_finish') ? PROGRESS_ONLY : ''}` };
  }

  // ---- 唤醒循环 ----

  /** 下一个微任务里推进会话（不在产生事件的事务里写库）。 */
  private schedule(sessionId: string): void {
    this.batch.add(sessionId);
  }

  /** 别处给这个会话排了唤醒（审批对话）：尽快处理。 */
  poke(sessionId: string): void {
    this.schedule(sessionId);
  }

  /** 会话空闲时取下一条唤醒；任务事件唤醒先过频率限制。 */
  private pump(sessionId: string): void {
    const { coordinator } = this.store;
    const session = coordinator.getMainSession(sessionId);
    if (!session || coordinator.runningWake(sessionId) || this.deps.supervisor.isActive(session.subtaskId)) return;
    // 项目记忆那一层要先从垫片读出正文：还没读过就先读，读完（读不到也算）再来；
    // 最多等 MEMORY_WAIT_MS（R3），到点这一轮不带这一层先走，下一轮照「变了才重发」补上
    const memory = this.memoryFor(session);
    if (memory && memory.layerItems(session.workspaceId) === undefined && coordinator.nextPendingWake(sessionId)) {
      const waiting = this.memoryWait.get(sessionId);
      if (waiting === undefined) {
        this.memoryWait.set(sessionId, 'waiting');
        void waitAtMost(memory.warm(session.workspaceId), this.memoryWaitMs)
          .then((r) => r.late && this.memoryWait.set(sessionId, 'late'), () => this.memoryWait.set(sessionId, 'late'))
          .finally(() => this.schedule(sessionId));
        return;
      }
      if (waiting === 'waiting') return;
      this.deps.log(`coordinator ${sessionId}: memory layer not ready after ${this.memoryWaitMs} ms, round goes without it`);
    }
    this.memoryWait.delete(sessionId);
    for (let wake = coordinator.nextPendingWake(sessionId); wake; wake = coordinator.nextPendingWake(sessionId)) {
      // 等用户决定的事不能拖：审批唤醒（含代批席位）不受任务事件唤醒的频率限制
      // 进度唤醒（P4-19）也不受限：它不打扰你，也不该挤掉阻塞、收工这些要紧的唤醒（它们不计入频率限制）
      if (session.lane === 'chat' && gatedEventWake(wake)) {
        const gate = this.eventGate(session);
        if (gate === 'drop') {
          const note = `今天的自动唤醒已达 ${this.limits.eventWakesPerDay} 次`;
          this.deps.publish(coordinator.setWake(wake.id, 'dropped', this.endedNote(wake, note, note)).events);
          this.recordDecision(session, 'wake_dropped', `${note}，跳过：${wake.summary}`);
          continue;
        }
        if (typeof gate === 'number') {
          // 任务事件唤醒在等频率间隔：不挡你的消息，先处理排在后面的用户消息
          this.retryAt(sessionId, gate);
          const message = coordinator.nextPendingWake(sessionId, 'user_message');
          return message ? this.startWake(session, this.joinMessages(session, message)) : undefined;
        }
      }
      return this.startWake(session, this.joinMessages(session, this.mergeProgress(wake)));
    }
  }

  /**
   * 进度唤醒出队时合并同一任务的（research-task-analysis.md 2.4.1）：协调助手长时间忙别的，同一任务攒下好几条进度时，
   * 只处理一次、用最新的那条，后面那几条记成合并掉了，摘要里写一共几条。交给你、收工这些不是进度唤醒，不合并。
   */
  private mergeProgress(wake: WakeRecord): WakeRecord {
    if (!wake.summary.startsWith(PROGRESS_WAKE_MARK)) return wake;
    const { coordinator } = this.store;
    const taskId = coordinator.wakeTask(wake.id);
    if (!taskId) return wake;
    const later = coordinator.pendingWakes(wake.sessionId).filter((w) => w.id > wake.id && w.summary.startsWith(PROGRESS_WAKE_MARK) && coordinator.wakeTask(w.id) === taskId);
    if (later.length === 0) return wake;
    const note = `合并到唤醒 #${wake.id}（同一任务的进度，只处理最新的一条）`;
    this.deps.publish(later.flatMap((w) => coordinator.setWake(w.id, 'dropped', { note }).events));
    const latest = later.at(-1)!.summary.slice(PROGRESS_WAKE_MARK.length);
    return { ...wake, summary: `${PROGRESS_WAKE_MARK}（这段时间同一任务共有 ${later.length + 1} 条进度，这是最新的一条）${latest}` };
  }

  /**
   * 攒着的几句话合成一轮（lean_rounds，评估开关后面）：协调助手忙的时候你连着说的几句，一起交给最后那句的那一轮，原话按先后全带上。
   * 用最后那句的唤醒开轮：核对「你这一轮说的」、计划的原话出处都按它算，前几句照旧算规划期间的补充。
   * 只合你本人直接说的、没有绑卡片、没有带任务、不是在答审批或问题的话；个人空间不合（记待办、改偏好要逐句核对原话）。
   * 前几句一直留在待处理里，这一轮跑成了才一起标完成：没跑成、服务重启，它们照样在。
   */
  private joinMessages(session: MainSessionRecord, wake: WakeRecord): WakeRecord {
    const { store } = this;
    if (!evalOn('lean_rounds') || session.lane !== 'chat' || store.tasks.getWorkspace(session.workspaceId)?.kind === 'personal') return wake;
    const batch: WakeRecord[] = [];
    let chars = 0;
    let channel: ChannelProvider | null | undefined;
    for (const { id } of [wake, ...store.coordinator.pendingWakes(session.sessionId).filter((w) => w.id > wake.id)]) {
      const next = store.coordinator.getWake(id)!;
      const message = next.trigger === 'user_message' && next.messageId !== null ? store.messages.get(next.messageId) : undefined;
      // 摘要和原话一字不差：没有绑卡片、没有带「关于任务」这些
      if (!isOwnWords(store, session.sessionId, message) || message.body !== next.summary || this.deps.questionContext?.(session.sessionId, message.id)) break;
      if (channel !== undefined && message.channel !== channel) break;
      channel = message.channel;
      chars += message.body.length;
      if (batch.length > 0 && (batch.length >= JOIN_MAX || chars > JOIN_CHARS)) break;
      batch.push(next);
    }
    const last = batch.at(-1);
    if (!last || batch.length === 1) return wake;
    const earlier = batch.slice(0, -1).map((w) => w.id);
    // 记在库里：回执跟着这一轮走；他叫停了这一轮建的任务、接着重启，这几句也不再处理
    this.deps.publish(store.coordinator.joinWakes(earlier, last.id));
    const said = (w: WakeRecord) => {
      const late = lateWake(store, w);
      return `${late ? `（${late}；话里的「今天」「多久以后」按发的时候算）` : ''}${w.summary}`;
    };
    return { ...last, summary: `（你忙的时候他连着说了 ${batch.length} 句，按先后；后面的可能在改前面的，一起处理、一次回复）\n${batch.map((w, i) => `${i + 1}. ${said(w)}`).join('\n')}` };
  }

  /** 任务事件唤醒能不能现在跑：可以返回 'go'，今天已满返回 'drop'（并通知你一次），太快返回要等的毫秒数。 */
  private eventGate(session: MainSessionRecord): 'go' | 'drop' | number {
    const now = this.now();
    const { count, lastStartedAt } = this.store.coordinator.eventWakesSince(session.sessionId, new Date(now - DAY_MS).toISOString(), PROGRESS_WAKE_MARK);
    if (count >= this.limits.eventWakesPerDay) {
      const day = Math.floor(now / DAY_MS);
      if (this.capNoticeDay.get(session.sessionId) !== day) {
        this.capNoticeDay.set(session.sessionId, day);
        this.notifyUser(session.sessionId, null, `今天任务事件已经自动唤醒协调助手 ${count} 次，达到上限；之后的任务事件不再自动唤醒，请到桌面查看任务，或直接在对话里说。`, false);
      }
      return 'drop';
    }
    const wait = lastStartedAt ? Date.parse(lastStartedAt) + this.limits.eventWakeMinIntervalMs - now : 0;
    return wait > 0 ? wait : 'go';
  }

  private retryAt(sessionId: string, delayMs: number): void {
    if (this.timers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      this.schedule(sessionId);
    }, delayMs);
    timer.unref();
    this.timers.set(sessionId, timer);
  }

  private startWake(session: MainSessionRecord, wake: WakeRecord): void {
    const { store } = this;
    this.deps.publish(store.coordinator.setWake(wake.id, 'running').events);
    // 代批席位：每次一个新的协调回合，只带这条审批，不带对话历史和任务板
    if (session.lane === 'delegate') {
      const project = store.tasks.getWorkspace(session.workspaceId)!;
      // 代批席位的回合挂在那个任务的协调助手成员上（AU-04）
      const taskId = store.coordinator.wakeTask(wake.id);
      const member = taskId && store.tasks.getTask(taskId) ? { memberId: coordinatorMember(store, taskId) } : {};
      return this.deps.supervisor.enqueue(session.subtaskId, { prompt: delegatePrompt(wake.summary), instructions: delegateInstructions(project), wake: wakeText(wake), ...member });
    }
    // 「交给助手看看」那一轮（独立审查第 2 条）：开一个一次性的会话，不续用、也不当作发过什么；之后的轮次接回交接之前的那个。
    // 单人还是团队、什么隔离方式都按只读起（审 2b9b2f7 K6）
    const handOver = store.inspection.isHandOverWake(wake.id);
    const before = store.inspection.latestRunOutsideHandOver(session.subtaskId);
    const latest = before && !before.threadUsedByHandOver ? store.runs.getRun(before.runId) : undefined;
    // 工作模式（2026-11-26 已定，项目级助手设置）：单人模式的主会话换一套说明和执行器；模式或执行器变了就新开会话
    const settings = store.projectSettings.get(session.workspaceId);
    const solo = settings.mode === 'solo';
    const modeKey = solo ? `solo:${settings.soloIsolation}` : 'team';
    const executor = (solo ? settings.soloExecutor : null) ?? executorOfRole(store, session.workspaceId, 'coordinator');
    const modeChanged = this.lastMode.has(session.sessionId) && this.lastMode.get(session.sessionId) !== modeKey;
    if (!handOver) this.lastMode.set(session.sessionId, modeKey);
    // 沿用上一次的原生会话；上次续做失败、从没有过、或者换了模式 / 执行器，就新开并注入摘要和最近的消息
    // 设置里点了「现在就让助手换新会话」（AU-20）：这次开新会话，开了就清掉记号（交接那一轮不清，留给下一轮）
    const freshRequested = store.coordinator.freshRequested(session.sessionId);
    // 主对话的会话太长就换新（context_budget，评估开关后面）：每一轮都要重读整个会话，越长每一轮越贵
    const length = evalOn('context_budget') && latest?.nativeThreadId ? this.threadLength(latest.nativeThreadId) : undefined;
    const reusable = !handOver && length !== 'full' && latest?.nativeThreadId && !isResumeFailure(latest.failureReason) && !modeChanged && !freshRequested && latest.runtime === executor;
    const threadId = reusable ? latest.nativeThreadId! : undefined;
    if (freshRequested && !handOver) store.coordinator.clearFresh(session.sessionId);
    const done = store.coordinator.doneWakes(session.sessionId);
    const summary = store.coordinator.latestSummary(session.sessionId);
    const summaryDue = done - (summary?.wakesDone ?? 0) >= this.limits.summaryEveryWakes;
    // context_budget：快换新时请旧会话写摘要（它还记得），新会话里不再请（它只看得到转述，会把好的那份盖掉），除非从没写过
    const askSummary = !handOver && (evalOn('context_budget') ? length === 'closing' || summaryDue || (!threadId && done > 0 && !summary) : (!threadId && done > 0) || summaryDue);
    const project = store.tasks.getWorkspace(session.workspaceId)!;
    // 续用会话时任务板没变就不重发（同一个服务进程里记着上次发的；重启后第一次照发）
    const board = this.board(session.workspaceId);
    const boardText = board.join('\n');
    const boardChanged = !threadId || this.lastBoard.get(session.sessionId) !== boardText;
    if (!handOver) this.lastBoard.set(session.sessionId, boardText);
    const preferences = this.preferenceLayerOf(session, project, threadId, !handOver);
    const memory = this.memoryLayerOf(session, threadId, !handOver);
    const style = this.styleOf(session.sessionId, threadId, !handOver);
    const question = this.deps.questionContext?.(session.sessionId, wake.messageId);
    // 开工会作答的唤醒：摘要只有一行，这里按库里的问题展开（AU-13）
    const summaryText = this.deps.kickoff?.()?.wakeDetail(wake.summary) ?? wake.summary;
    // 只记进度的那几条不给交接那一轮带：带过就不再带，主对话会漏掉
    const shown = new Set<string>();
    const carried = handOver ? '' : this.carriedInto(session.sessionId, wake, shown);
    const facts = evalOn('context_budget') && !threadId && !handOver ? hostFacts(store, session, shown) : undefined;
    // 他亲口说话的那一轮，带上交接之后它还没听到的那几句（只有真的开起来了才算带过，见 openHandOvers）
    const ownWords = wake.trigger === 'user_message' && wake.messageId !== null && isOwnWords(store, session.sessionId, store.messages.get(wake.messageId));
    const handOvers = ownWords ? openHandOvers(store, session.sessionId, session.subtaskId) : [];
    const said = handOverSaid(store, handOvers, randomBytes(6).toString('hex'));
    const prompt = wakePrompt({
      project,
      wake: { trigger: wake.trigger, summary: `${carried}${question ? `${summaryText}\n\n${question}` : summaryText}`, ...(handOver ? { handOver } : {}), ...(wake.trigger === 'user_message' && store.coordinator.joinedInto(wake).length === 0 ? { late: lateWake(store, wake) } : {}) },
      board: boardChanged ? board : null,
      ...(said ? { handOverSaid: said } : {}),
      ...(threadId ? {} : { fresh: this.freshContext(session.sessionId, wake, ownWords, handOvers) }),
      askSummary,
      ...(facts ? { facts } : {}),
      ...(preferences ? { preferences } : {}),
      ...(memory ? { memory } : {}),
      // 风格（P5-09）：跟着偏好层走，协调助手聊天这一轮才有；只按设置里的枚举值选
      ...(style ? { style } : {}),
      // 个人空间那一轮要记待办、算提醒时间：给它现在的本机时间（项目里不加，那边的提示词不变）
      ...(project.kind === 'personal' ? { now: nowText(new Date(this.now())) } : {}),
    }, WAKE_BUDGET + (facts ? HOST_FACTS_CHARS * 2 : 0));
    // 角色说明只在新开会话时给；续用时会话里已经有了
    const instructions = instructionsFor(store, project.id, 'coordinator', undefined, this.coordinatorAgent(project.id).executor);
    // 进度唤醒：这一轮的回复不进主对话，要告诉用户时它调 notify_user。
    // 要你决定的审批（2026-12-02 Willem 签收前核对）：问题卡片（suggest_decision，或 20 秒内没问时宿主自己问）就是给你看的那句话，
    // 这一轮的其余回复（「我会登记这次审批」之类）不再进主对话，同一件事不说两遍
    const quiet = wake.summary.startsWith(PROGRESS_WAKE_MARK) || wake.summary.startsWith(ASK_WAKE_MARK) ? { quiet: true } : {};
    const why = { wake: wakeText(wake), ...quiet, ...(handOver ? { readOnly: true as const } : {}) };
    this.deps.supervisor.enqueue(session.subtaskId, threadId ? { prompt, threadId, ...why } : { prompt, instructions, ...why });
  }

  /** 主对话的原生会话有多长：full 该换新了，closing 快到了（先请它写摘要）。 */
  private threadLength(nativeThreadId: string): 'ok' | 'closing' | 'full' {
    const { turns, tokens } = this.store.runs.threadUsage(nativeThreadId);
    const share = Math.max(turns / this.limits.chatSessionMaxTurns, tokens / this.limits.chatSessionMaxTokens);
    return share >= 1 ? 'full' : share >= this.limits.chatSessionClosing ? 'closing' : 'ok';
  }

  /** 单人模式改完后：工作目录（独立 worktree 或项目目录）有未提交的改动时，审阅助手在只读会话里看一遍，结论作为一条消息。 */
  private async soloReview(session: MainSessionRecord): Promise<void> {
    const { store } = this;
    const cwd = store.tasks.getSubtask(session.subtaskId)?.worktreePath ?? store.tasks.getWorkspace(session.workspaceId)!.rootPath;
    const changed = await dirtyFiles(cwd).catch(() => []);
    if (changed.length === 0) return;
    this.deps.supervisor.enqueue(session.subtaskId, { prompt: soloReviewPrompt(cwd), review: { sessionId: session.sessionId, role: 'reviewer' }, wake: '单人模式改完后，PalDock 自动请审阅助手看一遍' });
  }

  /**
   * 这一轮的偏好那一层（P5-04）：接着群的对话一律按群算（风格、项目规矩，含这个对话自己的会话级；不管它在哪个空间，监督 12-18 A1、A2），
   * 个人空间拿会话级和长期的全部种类，项目主对话拿会话、项目、长期（不含私事）。
   * 续用会话：和上次发的一样就不给；变了重发时标题下面写「以这次列的为准」；上次发过、现在一条都不生效了，发一句「都不再生效」。
   * record：记成「上次发过的」；交接那一轮的会话用完就扔，偏好、记忆、风格三层都不记（独立审查第 2 条）。
   */
  private preferenceLayerOf(session: MainSessionRecord, project: WorkspaceRecord, threadId: string | undefined, record: boolean): string | undefined {
    const group = this.store.channels.conversationOfMainSession(session.sessionId)?.kind === 'group';
    const audience = group ? 'group' : project.kind === 'personal' ? 'personal' : 'project';
    const layer = preferenceLayer(effectivePreferences(this.store.preferences.active(), { audience, workspaceId: project.id, sessionId: session.sessionId }, new Date(this.now())));
    const last = this.lastPrefs.has(session.sessionId) ? this.lastPrefs.get(session.sessionId) : threadId ? this.sentBefore(threadId) : undefined;
    if (record) this.lastPrefs.set(session.sessionId, layer);
    if (!threadId) return layer || undefined;
    if (last === layer) return undefined;
    if (!layer) return last ? PREFERENCES_CLEARED : undefined;
    return last ? withReplacedNote(layer) : layer;
  }

  /**
   * 风格那一段（P5-09）：不是「平常」时每一轮都给当前那一段；改回「平常」后，续用的会话里上次发出去的是风格那一段，
   * 这一轮给一次「改回了平常」，之后什么都不给（监督审 e7cd2ec N2）。从没带过的会话一个字不变；重启后从运行快照里查。
   */
  private styleOf(sessionId: string, threadId: string | undefined, record: boolean): string | undefined {
    const style = styleParagraph(this.store.briefs.settings().style);
    const last = this.lastStyle.has(sessionId) ? this.lastStyle.get(sessionId) : threadId ? this.styleSentBefore(threadId) : undefined;
    const now = style ?? (threadId && last !== undefined && last !== STYLE_RESET ? STYLE_RESET : undefined);
    // 新开的会话没有前面几轮；改回平常那一句发过以后记成它，下一轮不再发
    if (record) this.lastStyle.set(sessionId, now ?? (threadId ? last : undefined));
    return now;
  }

  private styleSentBefore(threadId: string): string | undefined {
    const body = this.store.launches.lastSentWith(threadId, [STYLE_MARK]);
    if (body === undefined) return undefined;
    return body.includes(STYLE_RESET) ? STYLE_RESET : STYLE_MARK;
  }

  /** 主对话那一轮给不给项目记忆那一层：项目的聊天主对话，接着群的不给（同偏好那一层按群算，监督审 V16）。 */
  private memoryFor(session: MainSessionRecord): MemoryService | undefined {
    if (session.lane !== 'chat' || this.store.channels.conversationOfMainSession(session.sessionId)?.kind === 'group') return undefined;
    return this.deps.memory?.();
  }

  /**
   * 项目记忆那一层（监督审 V11）：没有记忆时不给（提示词逐字节和原来一样）；读不到给一句；
   * 续用会话：和上次发的一样不给，变了重发写「以这次列的为准」，上次发过、现在没有了发一句「都不在了」。
   */
  private memoryLayerOf(session: MainSessionRecord, threadId: string | undefined, record: boolean): string | undefined {
    const memory = this.memoryFor(session);
    if (!memory) return undefined;
    const items = memory.layerItems(session.workspaceId);
    // 读过以后、开这一轮之前刚好变了（缓存作废）：这一轮不动这一层，下一轮再按新的发
    if (items === undefined) {
      void memory.warm(session.workspaceId);
      return undefined;
    }
    const layer = items === 'unavailable' ? MEMORY_LAYER_UNREADABLE : memoryLayer(items);
    const last = this.lastMemory.has(session.sessionId) ? this.lastMemory.get(session.sessionId) : threadId ? this.memorySentBefore(threadId) : undefined;
    if (record) this.lastMemory.set(session.sessionId, layer);
    if (!threadId) return layer || undefined;
    if (last === layer) return undefined;
    if (!layer) return last ? MEMORY_LAYER_CLEARED : undefined;
    return last ? withMemoryReplaced(layer) : layer;
  }

  private memorySentBefore(threadId: string): string | undefined {
    const body = this.store.launches.lastSentWith(threadId, MEMORY_LAYER_MARKS);
    return body === undefined ? undefined : memoryLayerFromSent(body);
  }

  /** 重启以后内存里没有记录：从这个原生会话的运行快照里找上次实际发出去的偏好那一层（没发过为 undefined）。 */
  private sentBefore(threadId: string): string | undefined {
    const body = this.store.launches.lastSentWith(threadId, PREFERENCE_LAYER_MARKS);
    return body === undefined ? undefined : layerFromSent(body);
  }

  /** 本项目任务板：本项目最近的 10 个任务（不含对话任务），每行一个。 */
  private board(workspaceId: string): string[] {
    return this.store.tasks
      .listTasksOfWorkspace(workspaceId, 10)
      .map(({ task, subtaskStatus }: { task: TaskRecord; subtaskStatus: string }) => `- #${taskRef(task.id)} ${titleForModel(this.store, task)}（${subtaskStatus}）`);
  }

  /**
   * 新开原生会话时的上下文：最新摘要、最近的消息（不含这次的）、FTS5 检索到的这个会话的历史片段。
   * 交接那一轮的回复：不是他亲口说话的轮次不带（ownWords、carried 见 bodyForModel）。
   */
  private freshContext(sessionId: string, wake: WakeRecord, ownWords: boolean, carried: readonly string[]) {
    const { coordinator, messages } = this.store;
    const recent = coordinator.recentMessages(sessionId, this.limits.contextMessages + 1);
    const shown = (wake.trigger === 'user_message' ? recent.slice(0, -1) : recent).slice(-this.limits.contextMessages);
    const shownIds = new Set(recent.map((m) => m.id));
    const history =
      wake.trigger === 'user_message'
        ? messages
            .search(wake.summary.slice(0, 50), 20)
            .filter((m) => m.sessionId === sessionId && !shownIds.has(m.id))
            .slice(0, this.limits.historySnippets)
            .map((m) => bodyForModel(this.store, m, ownWords, carried))
        : [];
    return { summary: coordinator.latestSummary(sessionId)?.body ?? null, messages: shown.map((m) => ({ role: m.role, body: bodyForModel(this.store, m, ownWords, carried) })), history };
  }

  /** 代批回合结束了还没决定的那条审批：交回给你（不等超时）。 */
  private handBack(wake: WakeRecord): void {
    const approvalId = /^审批 (\S+) 交给你判断/.exec(wake.summary)?.[1];
    const approval = approvalId && this.store.runs.getApproval(approvalId);
    if (!approval || approval.status !== 'pending' || approval.routedTo !== 'coordinator') return;
    const change = this.store.runs.routeApproval(approval.id, null, '协调助手这一轮没有给出决定');
    if (change) this.deps.publish(change.events);
  }

  /**
   * 叫停协调助手这一轮（AU-15 回执提醒的「叫停」）：只停这次唤醒自己在跑的那一轮。
   * 执行器在跑或在启动的中断它，Run 结束时唤醒照常记「没做成」；还排在并发上限后面（没开 Run）的从队列拿掉、直接记下，接着处理后面的。
   * 返回 'stopped'；这次唤醒已经结束返回 'ended'，还在排队（前面有别的）返回 'queued'。
   */
  stopRound(wakeId: number): 'stopped' | 'ended' | 'queued' {
    const { coordinator } = this.store;
    // 合在一轮里的那几句：叫停的就是那一轮
    const asked = coordinator.getWake(wakeId);
    const wake = asked?.status === 'pending' && asked.handling === 'joined' ? coordinator.getWake(asked.intoWake!) : asked;
    if (wake?.status === 'pending') return 'queued';
    if (wake?.status !== 'running') return 'ended';
    const session = coordinator.getMainSession(wake.sessionId);
    if (session && this.deps.supervisor.cancel(session.subtaskId)) return 'stopped';
    this.deps.publish(coordinator.setWake(wake.id, 'failed', this.endedNote(wake, '你叫停了', '你叫停了')).events);
    this.stopJoined(wake);
    this.schedule(wake.sessionId);
    return 'stopped';
  }

  /** 他在外部聊天里说了停止：正在跑的那一轮里合着的几句，以后跟那一轮走到底。 */
  stopSaid(sessionId: string): void {
    const running = this.store.coordinator.runningWake(sessionId);
    if (running) for (const id of this.store.coordinator.joinedInto(running)) this.stopped.add(id);
  }

  /** 叫停的是合在一起的那一轮：前几句也不再处理，不然叫停以后又为它们开一轮。 */
  private stopJoined(wake: WakeRecord): void {
    this.endJoined(this.store.coordinator.joinedInto(wake), '你叫停了');
  }

  /** 合在一轮里的这几句跟着没做成，不放回排队。 */
  private endJoined(ids: readonly number[], note: string): void {
    for (const id of ids) this.stopped.delete(id);
    this.deps.publish(ids.flatMap((id) => this.store.coordinator.setWake(id, 'failed', { note }).events));
  }

  /** 唤醒的 Run 结束：成功记 done；原生会话续不上时放回队列（下次新开）；其余记 failed。 */
  private wakeEnded(wake: WakeRecord, status: string, reason: string | null): void {
    const { coordinator } = this.store;
    const carried = this.carrying.get(wake.id) ?? [];
    this.carrying.delete(wake.id);
    // 续不上原生会话、放回队列重试的不算这一轮结束
    if (!isResumeFailure(reason)) this.deps.roundEnded?.(wake);
    const joined = coordinator.joinedInto(wake);
    if (status === 'succeeded') {
      for (const id of joined) this.stopped.delete(id);
      return this.deps.publish(
        this.store.transaction(() => [
          ...coordinator.setWake(wake.id, 'done').events,
          ...coordinator.tellWakes(carried, wake.id),
          // 这期间被宿主处理掉（叫停之类）的不再动
          ...joined.flatMap((id) => coordinator.setWake(id, 'done', { note: `和后面几句一起在唤醒 #${wake.id} 处理了` }).events),
        ]),
      );
    }
    // 叫停的，合进来的几句也停；说过停止的跟着这一轮没做成（续不上会话的还要重来，不算）；别的照旧排队
    if (status === 'cancelled') this.stopJoined(wake);
    else {
      if (!isResumeFailure(reason)) this.endJoined(joined.filter((id) => this.stopped.has(id)), reason ?? status);
      this.deps.publish(coordinator.releaseJoined(wake));
    }
    if (isResumeFailure(reason)) return this.deps.publish(coordinator.setWake(wake.id, 'pending', { note: '原生会话续不上，新开会话重试' }).events);
    this.deps.publish(coordinator.setWake(wake.id, 'failed', this.endedNote(wake, `这一轮没跑成：${reason ?? status}`, reason ?? status)).events);
  }

  /** 没开成或没跑成的唤醒写什么：host_progress 开着时任务事件留给下一轮带上（写为什么没跑成），别的照旧只写 plain。 */
  private endedNote(wake: WakeRecord, why: string, plain: string): { note: string; handling?: 'kept' } {
    const { coordinator } = this.store;
    if (!evalOn('host_progress') || wake.trigger !== 'task_event' || !coordinator.wakeTask(wake.id)) return { note: plain };
    // 代批席位每次都是新的一轮，不带攒下的进度
    return coordinator.getMainSession(wake.sessionId)?.lane === 'chat' ? { note: carriedBecause(why), handling: 'kept' } : { note: plain };
  }

  // ---- MCP 工具的后端 ----

  /** 这次 Run 所在的主会话（不是主会话的 Run 返回 undefined）。 */
  private mainSessionOfRun(runId: string): MainSessionRecord | undefined {
    const sessionId = this.store.runs.getRun(runId)?.sessionId;
    return sessionId ? this.store.coordinator.getMainSession(sessionId) : undefined;
  }

  /** 这次 Run 所在主会话正在跑的唤醒（不是主会话的 Run 返回 undefined）。 */
  private wakeOfRun(runId: string): { session: MainSessionRecord; wake: WakeRecord } | undefined {
    const session = this.mainSessionOfRun(runId);
    const wake = session && this.store.coordinator.runningWake(session.sessionId);
    return session && wake ? { session, wake } : undefined;
  }

  /**
   * 这次 Run 是你本人直接说的一句话唤醒的吗（P5 待办：等你确认的改完成）。只认桌面或单聊里你打的字；
   * 任务事件、群里、外部 MCP 客户端、任务群里的话都不算，判不了也不算。
   */
  ownWordsRound(runId: string): boolean {
    return this.ownWordsMessage(runId) !== undefined;
  }

  /** 唤醒这次 Run 的那句你本人直接说的话（P5-04 pref_save 要核对原文）；不是你本人那一轮为 undefined。 */
  ownWordsMessage(runId: string): MessageRecord | undefined {
    const found = this.wakeOfRun(runId);
    if (!found || found.wake.runId !== runId || found.wake.trigger !== 'user_message' || found.wake.messageId === null) return undefined;
    const message = this.store.messages.get(found.wake.messageId);
    return isOwnWords(this.store, found.session.sessionId, message) ? message : undefined;
  }

  /**
   * 这次 Run 是主对话正在跑的那一轮（不是代批席位、不是审阅）：偏好工具（P5-04）按它判给不给。
   * group：这个主对话接着项目群（群里的话不进偏好）。
   */
  chatRound(runId: string): { session: MainSessionRecord; group: boolean } | undefined {
    const found = this.wakeOfRun(runId);
    if (!found || found.wake.runId !== runId || found.session.lane !== 'chat') return undefined;
    return { session: found.session, group: this.store.channels.conversationOfMainSession(found.session.sessionId)?.kind === 'group' };
  }

  /**
   * 协调助手每调用一次工具计一次（模型请求次数的近似）：到软上限返回提醒；超过硬上限拒绝这次调用、中断这次 Run 并通知你。
   */
  onToolCall(runId: string): string | undefined {
    const found = this.wakeOfRun(runId);
    if (!found) return undefined;
    const count = this.store.coordinator.countRequest(found.wake.id);
    this.deps.supervisor.noteActivity?.(found.session.subtaskId, 'tool');
    if (count > this.limits.wakeHardRequests) {
      if (count === this.limits.wakeHardRequests + 1) {
        this.deps.supervisor.cancel(found.session.subtaskId);
        this.recordDecision(found.session, 'wake_aborted', `这次唤醒的请求超过 ${this.limits.wakeHardRequests} 次上限，已中断：${found.wake.summary}`);
        this.notifyUser(found.session.sessionId, runId, `这次唤醒的请求超过 ${this.limits.wakeHardRequests} 次上限，已强制停止。需要的话请在对话里告诉它接着做什么。`, false);
      }
      throw new CodedError('bad_request', `这次唤醒的请求已超过 ${this.limits.wakeHardRequests} 次上限，已停止`);
    }
    return count >= this.limits.wakeSoftRequests ? `这次唤醒已用 ${count} 次请求（上限 ${this.limits.wakeHardRequests}），请尽快收尾` : undefined;
  }

  /** 没经过用户的决定记进自动处理记录单（挂在会话的对话任务上）。 */
  private recordDecision(session: MainSessionRecord, kind: 'wake_dropped' | 'wake_aborted', reason: string): void {
    this.deps.publish(
      this.store.autoDecisions.record({ workspaceId: session.workspaceId, taskId: session.taskId, planId: null, subtaskId: null, kind, reason }).events,
    );
  }

  /**
   * 「交给助手看看」（P5 第三片，监督答复四、审 0490f63 K1/K3）：对话里只记宿主写的那一行（系统消息），资料那一段只放进这次唤醒的摘要（任务事件），
   * 所以这一轮不是你本人说的话；这一轮只能看和汇报（handOverRound），提的计划不自动确认。
   * 没给对话就用这个项目的第一个主对话。同一条命中上一次交接还在排队或在跑：不再开（busy）。
   */
  handOver(workspaceId: string, sessionId: string | null, hitId: string, line: string, prompt: string): { woke: string } | { busy: string } | 'other_session' {
    const { store } = this;
    // 同一条还在排队或在跑：不另开一轮，也不为它新建对话
    const inFlight = sessionId ? null : store.inspection.handOverInFlight(hitId);
    if (inFlight) return { busy: inFlight };
    // 没指定对话时落到最近活跃的未归档对话，一个都没有就新建（和通知、卡片同一个落点，审 6dc39c6 H1）
    const session = sessionId ? store.coordinator.getMainSession(sessionId) : landingSession(store, workspaceId, this.deps.publish);
    if (!session) return 'other_session';
    if (session.workspaceId !== workspaceId || session.lane !== 'chat') return 'other_session';
    let busy: string | null = null;
    const events = store.transaction(() => {
      busy = store.inspection.handOverInFlight(hitId);
      if (busy) return undefined;
      const message = store.messages.append(session.sessionId, 'system', line, null, null, HOST_SOURCE);
      const wake = store.coordinator.addWake({ sessionId: session.sessionId, trigger: 'task_event', dedupeKey: `handover:${hitId}:${message.record.id}`, summary: prompt });
      if (wake) store.inspection.addHandOver(wake.record.id, hitId);
      return [...message.events, ...(wake?.events ?? [])];
    });
    if (!events) return { busy: busy ?? session.sessionId };
    this.deps.publish(events);
    this.schedule(session.sessionId);
    return { woke: session.sessionId };
  }

  /** 这次 Run 是「交给助手看看」开的那一轮吗：只能看和汇报（MCP 网关按收的名单判），提的计划不自动确认。 */
  handOverRound(runId: string): boolean {
    if (this.store.inspection.isHandOverRun(runId)) return true;
    const found = this.wakeOfRun(runId);
    return found !== undefined && (found.wake.runId === null || found.wake.runId === runId) && this.store.inspection.isHandOverWake(found.wake.id);
  }

  /** notify_user：先在桌面，没人看时由渠道按审批升级规则外发。返回编号。 */
  notify(runId: string, message: string, question: boolean): { noticeId: number; ref: string } {
    const session = this.mainSessionOfRun(runId);
    if (!session) throw new CodedError('bad_request', '只有主会话里的协调助手能通知用户');
    const id = this.notifyUser(session.sessionId, runId, message, question);
    return { noticeId: id, ref: noticeRef(id) };
  }

  private notifyUser(sessionId: string, runId: string | null, body: string, question: boolean): number {
    const { record, events } = this.store.coordinator.addNotice({ sessionId, runId, kind: question ? 'question' : 'info', body });
    this.deps.publish(events);
    return record.id;
  }

  /**
   * decide_approval（审批分层，2026-11-26 已定；P4-15 扩到可代批的操作）：处理交给协调助手判断的审批——
   * 项目外只读（不含敏感路径），或项目授权里可以代批的操作。必须是同一个项目的主会话或代批席位，发起请求的 Run 不能自己批。
   * allow / deny 记审计 approval.coordinator，unsure 回到用户那里；scope 'task' 记成本任务的同范围例外。
   */
  decideApproval(
    runId: string,
    approvalId: string,
    decision: 'allow' | 'deny' | 'unsure',
    reason: string,
    scope: 'once' | 'task' = 'once',
    explain: { background?: string | undefined; suggestion?: string | undefined } = {},
  ): { status: string; next: string } {
    const { store } = this;
    const session = this.mainSessionOfRun(runId);
    if (!session) throw new CodedError('bad_request', '只有主会话里的协调助手能处理审批');
    const approval = store.runs.getApproval(approvalId);
    if (!approval) throw new CodedError('not_found', '审批不存在');
    if (approval.runId === runId) throw new CodedError('bad_request', '不能批自己发起的请求');
    const run = store.runs.getRun(approval.runId);
    const task = run && store.tasks.getTask(store.tasks.getSubtask(run.subtaskId)!.taskId);
    if (!task || task.workspaceId !== session.workspaceId) throw new CodedError('bad_request', '这条审批不在这个项目里');
    if (approval.status !== 'pending') return { status: approval.status, next: '这条审批已经处理过了' };
    if (approval.routedTo !== 'coordinator' || approval.sensitive || (approval.access !== 'read' && !approval.grantOp)) {
      throw new CodedError('bad_request', '这条审批没有交给你判断（敏感路径、推送合并、首次沙箱外运行之类的只能由用户批）');
    }
    // 远程变更（决定 85）只能用户批：宿主不会交过来，就算记录被改成交给协调助手也不认
    if (approval.kind === 'command' && [approval.summary, approval.detail].some((t) => t && remoteChangeOf(t))) {
      throw new CodedError('bad_request', '这条审批没有交给你判断（发布、部署、远程登录、云平台、改凭据之类的远程变更只能由用户批）');
    }
    const actor = `run:${runId}`;
    if (decision === 'unsure') {
      // 拿不准的理由记成转交原因（P4-19），不写进决定依据：之后是你决定的，依据不能算在你头上
      // 转给你时它补背景和建议（AU-06）；为什么要你决定就是转交原因（它拿不准的理由）
      const change = store.transaction(() => {
        store.runs.explainApproval(approvalId, explain);
        return store.runs.routeApproval(approvalId, null, `协调助手拿不准：${reason}`);
      });
      if (change) this.deps.publish(change.events);
      store.audit.append(actor, 'approval.coordinator', approval.summary.slice(0, 200), `unsure: ${reason.slice(0, 200)}`);
      return { status: 'pending', next: '已交给用户处理' };
    }
    const forTask = decision === 'allow' && scope === 'task' && !!approval.fingerprint;
    const change = store.transaction(() => {
      const decided = store.runs.decideApproval(approval.id, approval.version, decision === 'allow' ? 'approved' : 'denied', 'coordinator');
      if (forTask) allowForTask(store, decided.record, 'coordinator');
      store.runs.noteApproval(approval.id, reason);
      return decided;
    });
    store.audit.append(actor, 'approval.coordinator', approval.summary.slice(0, 200), `${decision}${forTask ? ':task' : ''}: ${reason.slice(0, 200)}`);
    this.deps.publish(change.events);
    this.deps.supervisor.forwardDecision(change.record, decision === 'allow' ? 'allow_once' : 'deny');
    return { status: change.record.status, next: decision === 'allow' ? (forTask ? '已允许，本任务内同范围的请求之后直接放行' : '已允许这一次') : '已拒绝' };
  }

  /** write_summary：滚动摘要带版本号存库；记下当时已完成的唤醒数，用来判断下一次。 */
  writeSummary(runId: string, body: string): { version: number } {
    const session = this.mainSessionOfRun(runId);
    if (!session) throw new CodedError('bad_request', '只有主会话里的协调助手能写摘要');
    const { record, events } = this.store.coordinator.writeSummary({ sessionId: session.sessionId, body, runId, wakesDone: this.store.coordinator.doneWakes(session.sessionId) });
    this.deps.publish(events);
    return { version: record.version };
  }
}
