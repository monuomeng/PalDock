import type { StorePort, TodoBoardItem, TodoBoardMissed, TodoBoardTask, TodoMissed, TodoRecord, TodoTriggerRecord, WorkspaceRecord } from '@paldock/contracts';
import { OPEN_TODO_STATUSES } from '@paldock/contracts';
import { dayText, localDate, recurrenceText, whenText } from '@paldock/domain';

/** 待办状态给你看的写法（和工具回执同一套）。 */
export const TODO_STATUS_TEXT: Record<string, string> = { todo: '待办', doing: '进行中', waiting_others: '等别人', waiting_confirm: '等你确认', postponed: '延期', done: '完成', cancelled: '取消' };

/** 交办出去的任务：失败、卡住、叫停的要你看一眼（plan.md「状态怎么走」：不改待办的状态，标出结局等你定）。 */
const TASK_TEXT: Record<string, { text: string; attention: boolean }> = {
  waiting_approval: { text: '等你批准', attention: false },
  blocked: { text: '卡住了，等你定', attention: true },
  succeeded: { text: '做成了', attention: false },
  failed: { text: '失败了，等你定', attention: true },
  cancelled: { text: '叫停了', attention: true },
};

/**
 * 待办页的一条一条：时刻、周期、项目、交办的任务都由宿主写成话（和对话里的回执同一种写法），页面只管摆。
 * 一次画页面用一个（项目名按需取一次）。
 */
export class BoardView {
  private readonly workspaces = new Map<string, WorkspaceRecord | undefined>();

  constructor(
    private readonly store: StorePort,
    private readonly now: Date,
    private readonly nextRemind: (todoId: string) => Date | null,
    private readonly liveRecurring: (todoId: string) => TodoTriggerRecord | undefined,
    private readonly held: (todo: TodoRecord) => Pick<TodoBoardItem, 'heldText' | 'ringing'>,
  ) {}

  /** 「记成待办」来的才带 origin（别的条目不多这个键）。 */
  private origin(todoId: string): Pick<TodoBoardItem, 'origin'> {
    const o = this.store.inspection.todoOrigin(todoId);
    return o ? { origin: { title: o.title, url: o.url } } : {};
  }

  item(t: TodoRecord, reasons: string[] = []): TodoBoardItem {
    const open = OPEN_TODO_STATUSES.includes(t.status);
    const remind = open ? this.nextRemind(t.id) : null;
    const recurring = open ? this.liveRecurring(t.id) : undefined;
    const rule = recurring?.rule;
    const due = t.dueAt ? new Date(t.dueAt) : null;
    return {
      id: t.id,
      version: t.version,
      title: t.title,
      note: t.note,
      status: t.status,
      statusText: TODO_STATUS_TEXT[t.status] ?? t.status,
      importance: t.importance,
      project: this.projectName(t.workspaceId),
      projectId: this.projectName(t.workspaceId) === null ? null : t.workspaceId,
      plannedText: t.plannedOn ? dayText(t.plannedOn, this.now) : null,
      dueText: due ? whenText(due, this.now) : null,
      overdue: open && due !== null && due < this.now,
      remindText: remind ? whenText(remind, this.now) : null,
      repeatText: rule ? recurrenceText(rule) : null,
      occurrenceToday: recurring?.nextFireAt ? localDate(new Date(recurring.nextFireAt)) === localDate(this.now) : false,
      pinned: t.pinnedRank !== null,
      needsConfirm: t.needsConfirm,
      waitingOn: t.waitingOn,
      nextStep: t.nextStep,
      reasons,
      task: t.linkedTaskId ? this.task(t.linkedTaskId) : null,
      closedText: t.doneAt && !open ? `${whenText(new Date(t.doneAt), this.now)} ${t.status === 'done' ? '完成' : '取消'}` : null,
      ...(remind ? this.held(t) : {}),
      ...this.origin(t.id),
    };
  }

  /** 错过的提醒按待办合并；删掉了的待办不列。 */
  missed(rows: TodoMissed[]): TodoBoardMissed[] {
    return rows.flatMap((r) => {
      const t = this.store.todos.get(r.todoId);
      if (!t) return [];
      const last = whenText(new Date(r.lastAt), this.now);
      return [{ todoId: t.id, title: t.title, text: r.count > 1 ? `错过 ${r.count} 次，最近 ${last}` : `错过 ${last}`, important: t.importance === 3, open: OPEN_TODO_STATUSES.includes(t.status) }];
    });
  }

  private projectName(workspaceId: string): string | null {
    if (!this.workspaces.has(workspaceId)) this.workspaces.set(workspaceId, this.store.tasks.getWorkspace(workspaceId));
    const w = this.workspaces.get(workspaceId);
    return w && w.kind !== 'personal' ? w.name : null;
  }

  private task(id: string): TodoBoardTask | null {
    const task = this.store.tasks.getTask(id);
    if (!task) return null;
    const shown = TASK_TEXT[task.status] ?? { text: '进行中', attention: false };
    return { id, title: task.title, status: task.status, ...shown };
  }
}
