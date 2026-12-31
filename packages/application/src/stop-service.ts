import { CodedError, noticeRef, type PersistentEvent, type StorePort, type SubtaskRecord, type TaskRecord } from '@paldock/contracts';
import { approvalRef, lateNote, taskIdPrefix, taskMachine, taskRef } from '@paldock/domain';
import { clientSinceHeSpoke, titleForModel } from './handover.js';
import { isSolo } from './project-policy.js';
import { nodeTitle } from './task-graph-scheduler.js';
import { roleName } from './task-service.js';

/** 停止是最高优先级的控制操作（P4-12，2026-11-27 已定）：宿主先识别，不排在协调助手后面。 */
export interface StopDeps {
  store: StorePort;
  /** TaskService.cancelTask：先写停止意图，再拦新派单和审批、撤销待批、中断 Run。by 是叫停来源。 */
  cancelTask(taskId: string, by: string, sessionId: string | null): void;
  supervisor: { cancel(subtaskId: string): boolean; isActive(subtaskId: string): boolean; liveRunId(subtaskId: string): string | undefined };
  /** 任务是哪个主会话提出的（CoordinatorService.sessionOfTask）。 */
  sessionOfTask(taskId: string): string | undefined;
  publish(events: PersistentEvent[]): void;
  log(message: string): void;
  now?: () => number;
}

/** 宿主写进对话的消息的来源标记：桌面显示为 PalDock，外部渠道照常转发。 */
export const HOST_SOURCE = 'paldock';

/** 按编号（整个的，或者 #a1b2c3 这样的短编号）找这个项目里的任务；别的项目的、对不上唯一一个的都当没有。 */
export function taskInProject(store: StorePort, ref: string, workspaceId: string): TaskRecord | undefined {
  const direct = store.tasks.getTask(ref);
  if (direct) return direct.workspaceId === workspaceId ? direct : undefined;
  const prefix = taskIdPrefix(ref.replace(/^#/, '').toLowerCase());
  const found = prefix ? store.tasks.findTasksByIdPrefix(prefix, 2).filter((t) => t.workspaceId === workspaceId) : [];
  return found.length === 1 ? found[0] : undefined;
}

/** 「结束哪个？」的回答只在这段时间内有效。 */
const CHOICE_TTL_MS = 10 * 60 * 1000;

const STOP_VERB = '(?:结束|停止|取消|终止|中止|停掉|叫停|停下)';
const STOP_CLAUSE = new RegExp(`${STOP_VERB}掉?(?:这个|这项|这次|当前|那个|刚才的|它的|所有|全部)?(?:的)?(?:任务|工作|清理|活儿?|执行|运行|开发|测试|打包)|^(?:停|停下|停止|别做了|不要做了|不做了|别干了|stop|cancel)$`, 'i');
const NEGATED = new RegExp(`(?:不要|别|不用|先不|不必|无需|没必要|不想)${STOP_VERB}`);
const ASKING = /[?？]|吗|怎么|如何|为什么|为啥|能不能|可不可以|是否|哪里|在哪/;
const REF = /#?\b([0-9a-f]{6,32})\b/g;
const ALL = /^(?:全部|都|都结束|全部结束|所有|都停|都停了)$/;
const NEVERMIND = /^(?:不结束了|不用了|算了不停|继续吧?|先不)$/;

/**
 * 一句话是不是要结束任务：按逗号、句号分句，某一句是「结束这个任务」之类且这一句不是否定、不是提问。
 * 例如「干个活怎么这么费劲，结束这个任务吧」算；「取消任务的按钮在哪」「先不要停」不算。
 */
export function isStopIntent(text: string): boolean {
  return text
    .split(/[，,。.;；!！\n]+/)
    .map((clause) => clause.trim().replace(/^(?:请|帮我|你|那就|那|就)+/, ''))
    .some((clause) => {
      if (clause === '' || NEGATED.test(clause) || ASKING.test(clause)) return false;
      return STOP_CLAUSE.test(clause) || STOP_CLAUSE.test(clause.replace(/(?:吧|啊|呀|哦|嘛|一下)+$/, ''));
    });
}

/** 整句只说了叫停，没带别的话。 */
export const onlyStops = (text: string): boolean => isStopIntent(text) && text.split(/[，,。.;；!！\n]+/).filter((part) => part.trim() !== '').length === 1;

type Handled = { handled: false } | { handled: true; note: string };

/** 一次叫停要等的：在哪个对话里说、叫停时还活着的 Run（等它们核实退出）、撤销了哪些审批。 */
interface Stopping {
  sessionId: string;
  /** 任务的原对话（提出它的会话）和叫停所在的不同时，回执也写进那里（2026-11-27 实测：飞书叫停，原对话看不出已停）。 */
  originSessionId?: string;
  runIds: string[];
  revoked: { id: string; summary: string }[];
  /** 叫停时它启动的、还在运行的托管进程（AU-14 规则 2：一并停，核实后才说已停止）。 */
  hosted: string[];
}

const EXECUTOR_LABEL: Record<string, string> = { codex: 'Codex', claude: 'Claude' };

/**
 * 对话里叫停任务：
 * - 原对话里只有一个可能的任务就直接取消；有多个时只问一句「结束哪个」，下一句回编号（或「全部」）即可；
 * - 取消由宿主执行，顺序是拦住新派单和审批 → 撤销待批 → 中断活动 Run（见 RunSupervisor.cancel）；
 * - 进程还没退出时说「正在停止」，确认后再说「已停止」；晚到的批准或协调回复不会让任务复活（审批已作废、任务已终态）。
 * 协调助手另有 cancel_task 工具，落到同一个操作。
 */
export class StopService {
  private readonly choices = new Map<string, { taskIds: string[]; at: number }>();
  /** 正在停止、要在执行器确认退出后补一份收尾清单的任务。 */
  private readonly stopping = new Map<string, Stopping>();
  private readonly now: () => number;

  constructor(private readonly deps: StopDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * 你在主会话里说的一句话（消息已存）。宿主处理掉了就不再唤醒协调助手。
   * source 是外部 MCP 客户端的名称（桌面和飞书 / Telegram 为 null）：外部客户端只能停这个会话自己提出的任务，
   * 不退到整个项目（绑定单会话的令牌不能停止其他会话的任务）。
   */
  intercept(sessionId: string, text: string, source: string | null, by = 'conversation', said?: Date): Handled {
    const trimmed = text.trim();
    const choice = this.choices.get(sessionId);
    if (choice && this.now() - choice.at <= CHOICE_TTL_MS && !(said && choice.at > said.getTime())) {
      const picked = this.pick(choice.taskIds, trimmed);
      if (picked === 'nevermind') {
        this.choices.delete(sessionId);
        this.say(sessionId, '好，不结束了。');
        return { handled: true, note: '宿主：取消了「结束哪个」' };
      }
      if (picked) {
        this.choices.delete(sessionId);
        this.stop(sessionId, picked, by);
        return { handled: true, note: '宿主：按你的选择结束任务' };
      }
    }
    if (!isStopIntent(trimmed)) return { handled: false };
    const late = lateNote(said, new Date(this.now()));
    const all = this.candidates(sessionId, trimmed, source !== null);
    // 过后才收到的「停止」：说的是那时候在做的，之后才开始的不停
    const candidates = late ? all.filter((t) => Date.parse(t.createdAt) <= said!.getTime()) : all;
    if (late && all.length > 0 && candidates.length === 0) {
      this.say(sessionId, `${late}，那以后才开始的${all.map((t) => `「${titleForModel(this.deps.store, t)}」`).join('、')}没有停。要停就再说一次。`);
      return { handled: true, note: '宿主：这句早于现有的任务，没停' };
    }
    if (candidates.length === 1) {
      this.stop(sessionId, [candidates[0]!.id], by);
      return { handled: true, note: '宿主：结束任务' };
    }
    if (candidates.length > 1) {
      this.choices.set(sessionId, { taskIds: candidates.map((t) => t.id), at: this.now() });
      const lines = candidates.map((t, i) => `${i + 1}. ${titleForModel(this.deps.store, t)}（#${taskRef(t.id)}）`);
      this.say(sessionId, `你要结束哪个任务？回复编号，或回复「全部」：\n${lines.join('\n')}`);
      return { handled: true, note: '宿主：问结束哪个' };
    }
    // 单人模式：这个对话里正在干活的就是协调助手自己这一轮
    const session = this.deps.store.coordinator.getMainSession(sessionId);
    if (session && isSolo(this.deps.store, session.workspaceId) && this.deps.supervisor.isActive(session.subtaskId) && !this.roundSince(sessionId, said)) {
      this.deps.supervisor.cancel(session.subtaskId);
      this.say(sessionId, '正在停止这一轮：正在中断执行，还在等的审批一并撤销。');
      return { handled: true, note: '宿主：中断单人模式这一轮' };
    }
    // 没有可停的任务（2026-11-27 实测：协调助手先问了函数名、还没提计划时说「结束这个任务」）：宿主直接说清楚，
    // 并收掉这个对话里协调助手还没答的问题，不再交给协调助手。外部客户端只能停自己提出的任务，照旧交给协调助手判断
    if (source === null) {
      // 晚到的不收问题：在等的可能是他说完以后才问的
      const closed = late ? { ids: [], events: [] } : this.deps.store.coordinator.closeOpenQuestions(sessionId);
      this.deps.publish(closed.events);
      const refs = closed.ids.map((id) => noticeRef(id)).join('、');
      this.say(sessionId, `这个对话里还没有开始的任务，没有要停的。${refs ? `协调助手还没等到答复的问题（${refs}）也一并收掉了。` : ''}${late ? `（${late}）` : ''}`);
      return { handled: true, note: '宿主：没有可停的任务' };
    }
    return { handled: false };
  }

  /**
   * 任务群里说的话（AU-02 b 段）：任务是确定的，「停止」「结束这个任务」直接停这一个，不按对话找、不问结束哪个。
   * 别的口令（「确认」之类）不拦，交给协调助手。回执写进交给的对话并记到这个任务上，任务群里看得到。
   */
  interceptTask(sessionId: string, taskId: string, text: string, by: string): Handled {
    if (!isStopIntent(text.trim())) return { handled: false };
    const task = this.deps.store.tasks.getTask(taskId);
    if (!task || taskMachine.isTerminal(task.status)) {
      this.say(sessionId, `「${task ? titleForModel(this.deps.store, task) : '这个任务'}」已经结束了，没有要停的。`, taskId);
      return { handled: true, note: '宿主：任务已结束，没有要停的' };
    }
    this.stop(sessionId, [taskId], by, false, taskId);
    return { handled: true, note: '宿主：结束任务（任务群里说的）' };
  }

  /**
   * 协调助手的 cancel_task：只能结束它所在项目里的任务。这一轮是外部 MCP 客户端的消息触发的（调用方身份随唤醒带来），
   * 一个都不结束，让它问他。
   */
  cancelFromTool(runId: string, ref: string): { status: 'stopped' | 'stopping'; taskId: string; next: string } {
    const { store } = this.deps;
    const run = store.runs.getRun(runId);
    const session = run?.sessionId ? store.coordinator.getMainSession(run.sessionId) : undefined;
    if (!session) throw new CodedError('bad_request', '只有主会话里的协调助手能结束任务');
    const task = taskInProject(store, ref, session.workspaceId);
    if (!task) throw new CodedError('not_found', `这个项目里没有任务 ${ref}`);
    const wake = store.coordinator.runningWake(session.sessionId);
    const trigger = wake?.messageId ? store.messages.get(wake.messageId) : undefined;
    if (trigger?.source) throw new CodedError('bad_request', `这一轮是外部客户端「${trigger.source}」的消息触发的，不能替用户结束任务；要结束的话请问他，他自己说了再办`);
    const client = wake?.trigger === 'task_event' ? clientSinceHeSpoke(store, session.sessionId) : undefined;
    if (client) throw new CodedError('bad_request', `用户上次说话之后，外部客户端「${client}」又发过话，这一轮不能替用户结束任务；要结束的话请问他，他自己说了再办`);
    if (taskMachine.isTerminal(task.status)) throw new CodedError('conflict', '任务已经结束');
    const stopped = this.stop(session.sessionId, [task.id], 'coordinator');
    return { status: stopped ? 'stopped' : 'stopping', taskId: task.id, next: stopped ? '任务已停止，已告诉用户' : '正在停止，执行器退出后 PalDock 会告诉用户「已停止」' };
  }

  /**
   * 停止中的任务：到了终态、而且叫停时还活着的 Run 都核实过退出（P4-21），才发收尾清单。
   * 只有都核实「已退出」才说「已停止」；有核实不了的说「停止已请求，退出状态待核实」。
   */
  onEvents(events: readonly PersistentEvent[]): void {
    const touched = new Set<string>();
    for (const event of events) {
      if (event.type === 'task.status_changed' && taskMachine.isTerminal(event.payload.to)) touched.add(event.aggregateId);
      if (event.type === 'run.exit_checked') {
        for (const [taskId, entry] of this.stopping) if (entry.runIds.includes(event.aggregateId)) touched.add(taskId);
      }
      if (event.type === 'process.changed' && this.stopping.has(event.payload.taskId)) touched.add(event.payload.taskId);
    }
    for (const taskId of touched) this.finishIfSettled(taskId);
  }

  /**
   * 桌面按钮、渠道里的 /cancel（P4-21）：和对话里叫停走同一个操作，收尾清单发到提出这个任务的对话。
   * 和对话里不同，停不了（任务已结束、正在提交）直接报错给按下按钮的人。返回收尾清单是否发到了对话里。
   */
  stopTask(taskId: string, by: string): boolean {
    const task = this.deps.store.tasks.getTask(taskId);
    if (!task) throw new CodedError('not_found', '任务不存在');
    if (taskMachine.isTerminal(task.status)) throw new CodedError('conflict', '任务已经结束');
    const sessionId = this.deps.sessionOfTask(taskId);
    if (!sessionId) {
      this.deps.cancelTask(taskId, by, null);
      return false;
    }
    this.stop(sessionId, [taskId], by, true);
    return true;
  }

  /**
   * 重启时收拾过的叫停任务（RecoveryService 调用）：停止意图证明了不续做；退出状态按恢复时的核实如实说。
   * runIds 是这次恢复里核实过退出的 Run。
   */
  reportAfterRestart(taskId: string, runIds: string[]): void {
    const task = this.deps.store.tasks.getTask(taskId);
    // 发回叫停的那个对话；桌面按钮叫停的发到提出任务的对话
    const sessionId = task?.stopSessionId ?? this.deps.sessionOfTask(taskId);
    if (!sessionId || !task) return;
    const lines = this.summary(task, { sessionId, runIds, revoked: [], hosted: [] });
    this.say(sessionId, [`PalDock 重启过。「${titleForModel(this.deps.store, task)}」重启前已经叫停，没有续做。`, ...lines].join('\n'));
  }

  /** 取消并在对话里如实说明；全部已停时返回 true。 */
  private stop(sessionId: string, taskIds: string[], by: string, strict = false, taskId: string | null = null): boolean {
    const lines: string[] = [];
    let allStopped = true;
    for (const taskId of taskIds) {
      const task = this.deps.store.tasks.getTask(taskId);
      if (!task || taskMachine.isTerminal(task.status)) continue;
      const revoked = this.pendingApprovals(taskId);
      const subtasks = this.deps.store.tasks.listSubtasks(taskId);
      // 叫停时还活着的 Run：收尾清单要等它们核实退出
      const runIds = subtasks.map((s) => this.deps.supervisor.liveRunId(s.id)).filter((id): id is string => id !== undefined);
      const origin = this.deps.sessionOfTask(taskId);
      const hosted = this.deps.store.processes.ofTask(taskId).filter((p) => p.status === 'starting' || p.status === 'running' || p.status === 'stopping').map((p) => p.id);
      const entry: Stopping = { sessionId, runIds, revoked, hosted, ...(origin && origin !== sessionId ? { originSessionId: origin } : {}) };
      this.stopping.set(taskId, entry);
      try {
        this.deps.cancelTask(taskId, by, sessionId);
      } catch (error) {
        this.stopping.delete(taskId);
        if (strict) throw error;
        lines.push(`「${titleForModel(this.deps.store, task)}」没能停止：${error instanceof Error ? error.message : String(error)}`);
        allStopped = false;
        continue;
      }
      // 叫停时就同步结束了的（没有在跑的 Run）：取消过程中 onEvents 已经发过收尾清单
      if (!this.stopping.has(taskId)) continue;
      if (this.settled(taskId, entry)) {
        this.stopping.delete(taskId);
        const summary = this.summary(this.deps.store.tasks.getTask(taskId)!, entry);
        lines.push(...summary);
        if (entry.originSessionId) this.say(entry.originSessionId, summary.join('\n'));
        continue;
      }
      allStopped = false;
      const running = subtasks.filter((s) => this.deps.supervisor.isActive(s.id)).length;
      const revokedText = revoked.length > 0 ? `撤销了 ${revoked.length} 条待批` : '没有待批项';
      const waiting = running > 0 ? `正在中断 ${running} 个执行，退出后告诉你` : '正在等执行器进程确认退出';
      const line = `正在停止「${titleForModel(this.deps.store, task)}」：已拦住新的派单和审批，${revokedText}，${waiting}。`;
      lines.push(line);
      if (entry.originSessionId) this.say(entry.originSessionId, line);
    }
    if (lines.length > 0) this.say(sessionId, lines.join('\n'), taskId);
    return allStopped;
  }

  private finishIfSettled(taskId: string): void {
    const entry = this.stopping.get(taskId);
    if (!entry || !this.settled(taskId, entry)) return;
    this.stopping.delete(taskId);
    const summary = this.summary(this.deps.store.tasks.getTask(taskId)!, entry).join('\n');
    this.say(entry.sessionId, summary);
    if (entry.originSessionId) this.say(entry.originSessionId, summary);
  }

  private exitChecked(state: string | null | undefined): boolean {
    return state === 'exited' || state === 'unverified';
  }

  /** 任务到了终态，叫停时还活着的 Run 都有了退出核实结果。 */
  private settled(taskId: string, entry: Stopping): boolean {
    const task = this.deps.store.tasks.getTask(taskId);
    if (!task || !taskMachine.isTerminal(task.status) || !entry.runIds.every((id) => this.exitChecked(this.deps.store.runs.getRun(id)?.exitState))) return false;
    // 托管进程停过一次（停掉了、或停止中且记了这次停的时间 = 没能确认停掉）
    return entry.hosted.every((id) => {
      const p = this.deps.store.processes.get(id);
      return !p || (p.status !== 'starting' && p.status !== 'running' && (p.status !== 'stopping' || p.endedAt !== null));
    });
  }

  /**
   * 收尾清单（P4-21）：第一行是总结，之后逐项列出每个节点停在哪（进程已退出 / 退出状态待核实 / 没开始即取消 / 叫停前已结束）
   * 和撤销的审批。只有全部核实「已退出」才说「已停止」。
   */
  private summary(task: TaskRecord, entry: Stopping): string[] {
    const { store } = this.deps;
    const waited = new Set(entry.runIds);
    let unverified = 0;
    let tracked = 0;
    const items = store.tasks.listSubtasks(task.id).map((subtask) => {
      const name = this.nameOf(subtask);
      const run = store.runs.latestRun(subtask.id);
      if (run && waited.has(run.id)) {
        const executor = EXECUTOR_LABEL[run.runtime] ?? run.runtime;
        if (run.exitState === 'exited') {
          tracked += run.exitTracked ?? 0;
          // 只说核实到了哪里（P4-21 补强，Willem 2026-11-30）：叫停前已经脱离的后代不在追踪范围里
          return `- ${name}（${executor}）：已中断，${run.exitTracked ? `已追踪的 ${run.exitTracked} 个进程均已退出` : run.exitTracked === 0 ? '没有要追踪的进程' : '进程已退出'}`;
        }
        unverified++;
        const why = run.exitNote;
        return `- ${name}（${executor}）：已叫停，退出状态待核实${why ? `（${why}）` : ''}`;
      }
      if (subtask.status === 'cancelled') return run ? `- ${name}：已取消` : `- ${name}：还没开始，已取消，不会再启动`;
      return `- ${name}：叫停前已${subtask.status === 'succeeded' ? '完成' : '结束'}`;
    });
    let stuck = 0;
    const processes = entry.hosted.flatMap((id) => {
      const p = store.processes.get(id);
      if (!p) return [];
      if (p.status === 'stopped') return [`- 常驻进程「${p.name}」：已停止，进程树核实退出`];
      if (p.status !== 'stopping') return [`- 常驻进程「${p.name}」：叫停前已经退出`];
      stuck++;
      return [`- 常驻进程「${p.name}」：${p.outcomeText ?? '没能确认停掉'}；可以在项目页再停一次`];
    });
    // 短编号 + 一句描述（2026-11-27 实测：原来列的是 appr_… 全编号）
    const approvals = entry.revoked.map((a) => `- 撤销了审批 ${approvalRef(a.id)}：${a.summary.length > 40 ? `${a.summary.slice(0, 39)}…` : a.summary}`);
    const stuckText = stuck > 0 ? `有 ${stuck} 个常驻进程没能确认停掉` : '';
    const head =
      unverified === 0 && stuck === 0
        ? `已停止「${titleForModel(this.deps.store, task)}」：${tracked > 0 ? `已追踪的 ${tracked} 个进程均已退出` : '所有执行都已退出'}${processes.length > 0 ? '，它启动的常驻进程也都不在运行了' : ''}。`
        : `「${titleForModel(this.deps.store, task)}」停止已请求，不会再续做；${[unverified > 0 ? `有 ${unverified} 个执行的退出状态待核实` : '', stuckText].filter(Boolean).join('，')}。`;
    return [head, ...items, ...processes, ...approvals];
  }

  private nameOf(subtask: SubtaskRecord): string {
    const role = roleName(this.deps.store, subtask.role);
    return subtask.planId ? `${role}「${nodeTitle(this.deps.store, subtask)}」` : role;
  }

  private pendingApprovals(taskId: string): { id: string; summary: string }[] {
    const { store } = this.deps;
    const task = store.tasks.getTask(taskId);
    if (!task) return [];
    return store.runs
      .pendingApprovalsOfWorkspace(task.workspaceId)
      .filter((a) => {
        const run = store.runs.getRun(a.runId);
        return run && store.tasks.getSubtask(run.subtaskId)?.taskId === taskId;
      })
      .map((a) => ({ id: a.id, summary: a.summary }));
  }

  /**
   * 能结束的任务：话里写了编号就按编号；否则是这个对话提出的、还没结束的任务，正在跑或在等的优先；
   * 对话没提出过任务时，退到这个项目里所有没结束的任务（对话任务除外）；外部客户端（ownOnly）不退。
   */
  /** 正在跑的这一轮是他说完以后才开始的。 */
  private roundSince(sessionId: string, said: Date | undefined): boolean {
    const wake = said && this.deps.store.coordinator.runningWake(sessionId);
    return !!wake && Date.parse(wake.createdAt) > said.getTime();
  }

  private candidates(sessionId: string, text: string, ownOnly: boolean): TaskRecord[] {
    const { store } = this.deps;
    const session = store.coordinator.getMainSession(sessionId);
    if (!session) return [];
    const mine = (t: TaskRecord) => !ownOnly || this.deps.sessionOfTask(t.id) === sessionId;
    const refs = [...text.matchAll(REF)]
      .map((m) => taskInProject(store, m[1]!, session.workspaceId))
      .filter((t): t is TaskRecord => !!t && !taskMachine.isTerminal(t.status) && mine(t));
    if (refs.length > 0) return refs;
    const open = store.tasks
      .listTasksOfWorkspace(session.workspaceId, 50)
      .map((s) => s.task)
      .filter((t) => t.kind !== 'conversation' && !taskMachine.isTerminal(t.status));
    const own = open.filter((t) => this.deps.sessionOfTask(t.id) === sessionId);
    const pool = own.length > 0 || ownOnly ? own : open;
    const busy = pool.filter((t) => t.status === 'draft' || store.tasks.listSubtasks(t.id).some((s) => this.deps.supervisor.isActive(s.id)));
    return busy.length > 0 ? busy : pool;
  }

  private pick(taskIds: string[], text: string): string[] | 'nevermind' | undefined {
    if (NEVERMIND.test(text)) return 'nevermind';
    if (ALL.test(text)) return taskIds;
    const numbers = text.match(/^\s*(\d+(?:\s*[,，、 和]\s*\d+)*)\s*$/);
    if (!numbers) return undefined;
    const picked = numbers[1]!.split(/[^\d]+/).map((n) => taskIds[Number(n) - 1]);
    return picked.every((id) => id !== undefined) ? (picked as string[]) : undefined;
  }

  /** taskId：在任务群里说的，回执也记到那个任务上。 */
  private say(sessionId: string, text: string, taskId: string | null = null): void {
    this.deps.publish(this.deps.store.messages.append(sessionId, 'system', text, null, null, HOST_SOURCE, undefined, taskId).events);
  }
}
