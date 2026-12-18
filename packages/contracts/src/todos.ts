import type { PersistentEvent } from './events.js';
import type { Change } from './storage.js';

/**
 * 个人待办和提醒（P5 第一片，契约见 docs/phases/p5-personal-assistant/plan.md「P5-00 数据契约」，迁移 067）。
 * status：todo 未开始、doing 进行中、waiting_others 等别人、waiting_confirm 等你确认、postponed 延期、done 完成、cancelled 取消。
 * waiting_confirm 改 done、needs_confirm 改成 false 都只认你本人（宿主判，见 TodoService）。
 */
export const TODO_STATUSES = ['todo', 'doing', 'waiting_others', 'waiting_confirm', 'postponed', 'done', 'cancelled'] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];
/** 还没了结的：完成、取消以外。 */
export const OPEN_TODO_STATUSES: readonly TodoStatus[] = ['todo', 'doing', 'waiting_others', 'waiting_confirm', 'postponed'];
export const TODO_SOURCES = ['desk', 'feishu', 'telegram', 'assistant'] as const;
export type TodoSource = (typeof TODO_SOURCES)[number];
export type TodoNotify = 'me' | 'group';
export type TodoImportance = 1 | 2 | 3;

export interface TodoRecord {
  id: string;
  workspaceId: string;
  title: string;
  note: string | null;
  /** 计划哪天做（本机日期 YYYY-MM-DD）。 */
  plannedOn: string | null;
  /** 硬截止（ISO）。 */
  dueAt: string | null;
  importance: TodoImportance;
  /** 手动置顶的次序，小的在前；重算不动它。 */
  pinnedRank: number | null;
  status: TodoStatus;
  needsConfirm: boolean;
  notify: TodoNotify;
  nextStep: string | null;
  waitingOn: string | null;
  linkedTaskId: string | null;
  source: TodoSource;
  sourceMessageId: number | null;
  originConversationId: string | null;
  postponedFrom: string | null;
  createdAt: string;
  updatedAt: string;
  doneAt: string | null;
  version: number;
}

export type NewTodo = Pick<TodoRecord, 'workspaceId' | 'title' | 'source'> &
  Partial<Pick<TodoRecord, 'note' | 'plannedOn' | 'dueAt' | 'importance' | 'notify' | 'needsConfirm' | 'nextStep' | 'waitingOn' | 'linkedTaskId' | 'sourceMessageId' | 'originConversationId'>>;

/** 能改的字段；status 改成 done / cancelled 时提醒一并停掉（仓库里同一个事务）。 */
export type TodoPatch = Partial<
  Pick<TodoRecord, 'title' | 'note' | 'plannedOn' | 'dueAt' | 'importance' | 'pinnedRank' | 'status' | 'needsConfirm' | 'notify' | 'nextStep' | 'waitingOn' | 'linkedTaskId' | 'postponedFrom' | 'workspaceId'>
>;

/** 周期规则（只认四种）；weekday 1 周一 … 7 周日。 */
export interface TodoRecurrence {
  every: 'day' | 'workday' | 'week' | 'month';
  at: string;
  weekday?: number;
  monthday?: number;
}

export interface TodoTriggerRecord {
  id: string;
  todoId: string;
  kind: 'once' | 'recurring';
  fireAt: string | null;
  rule: TodoRecurrence | null;
  activeFrom: string | null;
  activeTo: string | null;
  /** 下一次要响的时刻（稍后提醒已经算进来）；null = 不再响。 */
  nextFireAt: string | null;
  lastFiredAt: string | null;
  snoozedUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

export type NewTodoTrigger = Pick<TodoTriggerRecord, 'kind' | 'fireAt' | 'rule' | 'nextFireAt'> & Partial<Pick<TodoTriggerRecord, 'activeFrom' | 'activeTo'>>;

export const TODO_FIRE_STATUSES = ['pending', 'delivered', 'missed', 'summarized'] as const;
export type TodoFireStatus = (typeof TODO_FIRE_STATUSES)[number];

export interface TodoFireRecord {
  triggerId: string;
  fireAt: string;
  todoId: string;
  status: TodoFireStatus;
  createdAt: string;
  deliveredAt: string | null;
}

/** 到点时推进一条提醒：这一次记成 pending（按时）或 missed（超过 12 小时），下一次的时刻一起写。 */
export interface TodoFireAdvance {
  triggerId: string;
  /** 这一次本该响的时刻；补触发时是最近那次。没有要记的为 null（例如生效时段外）。 */
  fireAt: string | null;
  status: 'pending' | 'missed';
  nextFireAt: string | null;
}

export interface TodoStorePort {
  create(input: NewTodo, trigger: NewTodoTrigger | null): Change<TodoRecord>;
  get(id: string): TodoRecord | undefined;
  /** 这个工作区还没了结的待办（完成、取消以外）。 */
  openOf(workspaceId: string): TodoRecord[];
  /** 所有工作区还没了结的待办（个人空间看全部用）。 */
  allOpen(): TodoRecord[];
  /** 关联了这个任务的待办。 */
  ofTask(taskId: string): TodoRecord[];
  /** 带版本改（先到者为准）；改成 done / cancelled 时清掉提醒的 next_fire_at。 */
  update(id: string, expectedVersion: number, patch: TodoPatch): Change<TodoRecord>;
  /** 真删：提醒、到点记录、今日次序跟着删。 */
  remove(id: string): Change<TodoRecord>;
  triggersOf(todoId: string): TodoTriggerRecord[];
  addTrigger(todoId: string, input: NewTodoTrigger): TodoTriggerRecord;
  /** 稍后提醒：只改下一次的时刻，不改截止。 */
  snooze(triggerId: string, until: string): TodoTriggerRecord;
  /** 到 at 再提醒一次：有还会响的提醒就改它下一次的时刻（没有就改第一条），一条都没有就加一条一次性的；发 todo.changed。 */
  remindAgain(todoId: string, at: string): Change<TodoTriggerRecord>;
  /** 跳过一条周期提醒的下一次（「吃药做完了」说的是今天这次）：下一次改成 next（空 = 不再响），不记到点；发 todo.changed。 */
  skipTo(triggerId: string, next: string | null): Change<TodoTriggerRecord>;
  /** next_fire_at 不晚于 at 的提醒。 */
  dueTriggers(at: string): TodoTriggerRecord[];
  /** 推进提醒和写这一次的到点记录，同一个事务；同一次只有一行（重复推进不重复记）。 */
  advance(step: TodoFireAdvance): void;
  /** 等投的到点记录，旧的在前。 */
  pendingFires(): TodoFireRecord[];
  /** 错过、还没进汇总的到点记录。 */
  missedFires(): TodoFireRecord[];
  markFires(fires: Pick<TodoFireRecord, 'triggerId' | 'fireAt'>[], status: 'delivered' | 'summarized'): PersistentEvent[];
  /** 今天的手动次序（只存你调过的）：todoId → rank。 */
  dayPlan(date: string): Map<string, number>;
  /** 整天的次序换成这一份（「今天先做 B」）。 */
  setDayPlan(date: string, order: string[]): void;
  /** 清掉 before 以前已投完、已进汇总的到点记录（保留期 30 天），返回删了几行。 */
  pruneFires(before: string): number;
  /** since 以后完成、取消的（按了结时刻，新的在前），最多 limit 条（待办页「已完成」一栏）。 */
  closedSince(since: string, limit: number): TodoRecord[];
  /** since 以后错过的到点（错过、进过汇总的），按待办合并：错过几次、最近一次（待办页「错过的提醒」）。 */
  missedSince(since: string): TodoMissed[];
}

export interface TodoMissed {
  todoId: string;
  count: number;
  lastAt: string;
}

/** 待办页交办出去的任务现在怎样（失败、卡住的在待办上标出来，等你定）。 */
export interface TodoBoardTask {
  id: string;
  title: string;
  status: string;
  /** 给你看的一句：「进行中」「做成了」「失败了，等你定」…… */
  text: string;
  /** 失败、卡住、叫停：要你看一眼。 */
  attention: boolean;
}

/** 待办页的一条：时刻都是宿主写好的话（和回执同一种写法），页面不自己算。 */
export interface TodoBoardItem {
  id: string;
  version: number;
  title: string;
  note: string | null;
  status: TodoStatus;
  /** 「待办」「进行中」…… */
  statusText: string;
  importance: TodoImportance;
  /** 项目的写项目名；个人空间的为 null。 */
  project: string | null;
  plannedText: string | null;
  dueText: string | null;
  /** 截止已过（还没了结的）。 */
  overdue: boolean;
  remindText: string | null;
  /** 周期提醒：「每天 08:00」；有还会响的周期提醒时只有「停掉」没有「完成」。 */
  repeatText: string | null;
  pinned: boolean;
  needsConfirm: boolean;
  waitingOn: string | null;
  nextStep: string | null;
  /** 今天那一栏：为什么排这儿。 */
  reasons: string[];
  task: TodoBoardTask | null;
  /** 已完成那一栏：「12 月 18 日（周五）14:30 完成」。 */
  closedText: string | null;
}

export interface TodoBoardMissed {
  todoId: string;
  title: string;
  /** 「错过 3 次，最近 12 月 17 日（周四）08:00」。 */
  text: string;
  important: boolean;
  /** 这条还没了结。 */
  open: boolean;
}

/** 待办页（个人空间看全部）：今天（宿主排好的次序和依据）、等你确认、接下来、没定日期、已完成，加错过的提醒。 */
export interface TodoBoard {
  /** 「2026-12-18（周五）14:30，本机时间」。 */
  now: string;
  today: TodoBoardItem[];
  confirm: TodoBoardItem[];
  upcoming: TodoBoardItem[];
  undated: TodoBoardItem[];
  closed: TodoBoardItem[];
  missed: TodoBoardMissed[];
}

/** 待办页上的操作；周期提醒没有 done，用 cancel（停掉）。 */
export const TODO_ACTIONS = ['done', 'reopen', 'snooze', 'postpone', 'pause', 'pin', 'unpin', 'cancel'] as const;
export type TodoAction = (typeof TODO_ACTIONS)[number];
