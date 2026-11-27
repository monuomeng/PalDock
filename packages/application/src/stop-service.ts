import { CodedError, type PersistentEvent, type StorePort, type TaskRecord } from '@paldock/contracts';
import { taskIdPrefix, taskMachine, taskRef } from '@paldock/domain';
import { isSolo } from './project-policy.js';

/** 停止是最高优先级的控制操作（P4-12，2026-11-27 已定）：宿主先识别，不排在协调助手后面。 */
export interface StopDeps {
  store: StorePort;
  /** TaskService.cancelTask：先拦新派单和审批、撤销待批、再中断 Run。 */
  cancelTask(taskId: string): void;
  supervisor: { cancel(subtaskId: string): boolean; isActive(subtaskId: string): boolean };
  /** 任务是哪个主会话提出的（CoordinatorService.sessionOfTask）。 */
  sessionOfTask(taskId: string): string | undefined;
  publish(events: PersistentEvent[]): void;
  log(message: string): void;
  now?: () => number;
}

/** 宿主写进对话的消息的来源标记：桌面显示为 PalDock，外部渠道照常转发。 */
export const HOST_SOURCE = 'paldock';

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

type Handled = { handled: false } | { handled: true; note: string };

/**
 * 对话里叫停任务：
 * - 原对话里只有一个可能的任务就直接取消；有多个时只问一句「结束哪个」，下一句回编号（或「全部」）即可；
 * - 取消由宿主执行，顺序是拦住新派单和审批 → 撤销待批 → 中断活动 Run（见 RunSupervisor.cancel）；
 * - 进程还没退出时说「正在停止」，确认后再说「已停止」；晚到的批准或协调回复不会让任务复活（审批已作废、任务已终态）。
 * 协调助手另有 cancel_task 工具，落到同一个操作。
 */
export class StopService {
  private readonly choices = new Map<string, { taskIds: string[]; at: number }>();
  /** 正在停止、要在结束后补一句「已停止」的任务 → 对话。 */
  private readonly stopping = new Map<string, string>();
  private readonly now: () => number;

  constructor(private readonly deps: StopDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * 你在主会话里说的一句话（消息已存）。宿主处理掉了就不再唤醒协调助手。
   * source 是外部 MCP 客户端的名称（桌面和飞书 / Telegram 为 null）：外部客户端只能停这个会话自己提出的任务，
   * 不退到整个项目（绑定单会话的令牌不能停止其他会话的任务）。
   */
  intercept(sessionId: string, text: string, source: string | null): Handled {
    const trimmed = text.trim();
    const choice = this.choices.get(sessionId);
    if (choice && this.now() - choice.at <= CHOICE_TTL_MS) {
      const picked = this.pick(choice.taskIds, trimmed);
      if (picked === 'nevermind') {
        this.choices.delete(sessionId);
        this.say(sessionId, '好，不结束了。');
        return { handled: true, note: '宿主：取消了「结束哪个」' };
      }
      if (picked) {
        this.choices.delete(sessionId);
        this.stop(sessionId, picked);
        return { handled: true, note: '宿主：按你的选择结束任务' };
      }
    }
    if (!isStopIntent(trimmed)) return { handled: false };
    const candidates = this.candidates(sessionId, trimmed, source !== null);
    if (candidates.length === 1) {
      this.stop(sessionId, [candidates[0]!.id]);
      return { handled: true, note: '宿主：结束任务' };
    }
    if (candidates.length > 1) {
      this.choices.set(sessionId, { taskIds: candidates.map((t) => t.id), at: this.now() });
      const lines = candidates.map((t, i) => `${i + 1}. ${t.title}（#${taskRef(t.id)}）`);
      this.say(sessionId, `你要结束哪个任务？回复编号，或回复「全部」：\n${lines.join('\n')}`);
      return { handled: true, note: '宿主：问结束哪个' };
    }
    // 单人模式：这个对话里正在干活的就是协调助手自己这一轮
    const session = this.deps.store.coordinator.getMainSession(sessionId);
    if (session && isSolo(this.deps.store, session.workspaceId) && this.deps.supervisor.isActive(session.subtaskId)) {
      this.deps.supervisor.cancel(session.subtaskId);
      this.say(sessionId, '正在停止这一轮：已撤销待批，正在中断执行。');
      return { handled: true, note: '宿主：中断单人模式这一轮' };
    }
    return { handled: false };
  }

  /**
   * 协调助手的 cancel_task：只能结束它所在项目里的任务。这一轮是外部 MCP 客户端的消息触发的（调用方身份随唤醒带来），
   * 只能结束这个会话自己提出的任务。
   */
  cancelFromTool(runId: string, ref: string): { status: 'stopped' | 'stopping'; taskId: string; next: string } {
    const { store } = this.deps;
    const run = store.runs.getRun(runId);
    const session = run?.sessionId ? store.coordinator.getMainSession(run.sessionId) : undefined;
    if (!session) throw new CodedError('bad_request', '只有主会话里的协调助手能结束任务');
    const task = this.resolve(ref, session.workspaceId);
    if (!task) throw new CodedError('not_found', `这个项目里没有任务 ${ref}`);
    const wake = store.coordinator.runningWake(session.sessionId);
    const trigger = wake?.messageId ? store.messages.get(wake.messageId) : undefined;
    if (trigger?.source && this.deps.sessionOfTask(task.id) !== session.sessionId) {
      throw new CodedError('bad_request', `这一轮是外部客户端「${trigger.source}」的消息触发的，只能结束这个对话自己提出的任务`);
    }
    if (taskMachine.isTerminal(task.status)) throw new CodedError('conflict', '任务已经结束');
    const stopped = this.stop(session.sessionId, [task.id]);
    return { status: stopped ? 'stopped' : 'stopping', taskId: task.id, next: stopped ? '任务已停止，已告诉用户' : '正在停止，执行器退出后 PalDock 会告诉用户「已停止」' };
  }

  /** 停止中的任务到了终态：补一句「已停止」。 */
  onEvents(events: readonly PersistentEvent[]): void {
    for (const event of events) {
      if (event.type !== 'task.status_changed' || !this.stopping.has(event.aggregateId) || !taskMachine.isTerminal(event.payload.to)) continue;
      const sessionId = this.stopping.get(event.aggregateId)!;
      this.stopping.delete(event.aggregateId);
      const task = this.deps.store.tasks.getTask(event.aggregateId);
      this.say(sessionId, `已停止「${task?.title ?? event.aggregateId}」：所有执行都已退出。`);
    }
  }

  /** 取消并在对话里如实说明；全部已停时返回 true。 */
  private stop(sessionId: string, taskIds: string[]): boolean {
    const lines: string[] = [];
    let allStopped = true;
    for (const taskId of taskIds) {
      const task = this.deps.store.tasks.getTask(taskId);
      if (!task || taskMachine.isTerminal(task.status)) continue;
      const revoked = this.pendingApprovals(taskId);
      try {
        this.deps.cancelTask(taskId);
      } catch (error) {
        lines.push(`「${task.title}」没能停止：${error instanceof Error ? error.message : String(error)}`);
        allStopped = false;
        continue;
      }
      const running = this.deps.store.tasks.listSubtasks(taskId).filter((s) => this.deps.supervisor.isActive(s.id)).length;
      const after = this.deps.store.tasks.getTask(taskId);
      const revokedText = revoked > 0 ? `撤销了 ${revoked} 条待批` : '没有待批项';
      if (after && !taskMachine.isTerminal(after.status) && running > 0) {
        allStopped = false;
        this.stopping.set(taskId, sessionId);
        lines.push(`正在停止「${task.title}」：已拦住新的派单和审批，${revokedText}，正在中断 ${running} 个执行，退出后告诉你。`);
      } else {
        lines.push(`已停止「${task.title}」：${revokedText}。`);
      }
    }
    if (lines.length > 0) this.say(sessionId, lines.join('\n'));
    return allStopped;
  }

  private pendingApprovals(taskId: string): number {
    const { store } = this.deps;
    const task = store.tasks.getTask(taskId);
    if (!task) return 0;
    return store.runs.pendingApprovalsOfWorkspace(task.workspaceId).filter((a) => {
      const run = store.runs.getRun(a.runId);
      return run && store.tasks.getSubtask(run.subtaskId)?.taskId === taskId;
    }).length;
  }

  /**
   * 能结束的任务：话里写了编号就按编号；否则是这个对话提出的、还没结束的任务，正在跑或在等的优先；
   * 对话没提出过任务时，退到这个项目里所有没结束的任务（对话任务除外）；外部客户端（ownOnly）不退。
   */
  private candidates(sessionId: string, text: string, ownOnly: boolean): TaskRecord[] {
    const { store } = this.deps;
    const session = store.coordinator.getMainSession(sessionId);
    if (!session) return [];
    const mine = (t: TaskRecord) => !ownOnly || this.deps.sessionOfTask(t.id) === sessionId;
    const refs = [...text.matchAll(REF)]
      .map((m) => this.resolve(m[1]!, session.workspaceId))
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

  private resolve(ref: string, workspaceId: string): TaskRecord | undefined {
    const { store } = this.deps;
    const key = ref.replace(/^#/, '').toLowerCase();
    const direct = store.tasks.getTask(ref);
    if (direct) return direct.workspaceId === workspaceId ? direct : undefined;
    const prefix = taskIdPrefix(key);
    const found = prefix ? store.tasks.findTasksByIdPrefix(prefix, 2).filter((t) => t.workspaceId === workspaceId) : [];
    return found.length === 1 ? found[0] : undefined;
  }

  private pick(taskIds: string[], text: string): string[] | 'nevermind' | undefined {
    if (NEVERMIND.test(text)) return 'nevermind';
    if (ALL.test(text)) return taskIds;
    const numbers = text.match(/^\s*(\d+(?:\s*[,，、 和]\s*\d+)*)\s*$/);
    if (!numbers) return undefined;
    const picked = numbers[1]!.split(/[^\d]+/).map((n) => taskIds[Number(n) - 1]);
    return picked.every((id) => id !== undefined) ? (picked as string[]) : undefined;
  }

  private say(sessionId: string, text: string): void {
    this.deps.publish(this.deps.store.messages.append(sessionId, 'system', text, null, null, HOST_SOURCE).events);
  }
}
