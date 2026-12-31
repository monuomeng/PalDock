import type { RestoreRecord } from './restore.js';
import type { PreferenceRecord } from './preferences.js';
import type { BriefExport, DayEndExport } from './briefs.js';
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

/** 导出的待办部分（P5-00）：全部待办、全部提醒、全部今日次序；不含到点记录（投递队列）。 */
export interface TodoExport {
  todos: TodoRecord[];
  triggers: TodoTriggerRecord[];
  dayPlans: { date: string; todoId: string; rank: number }[];
}

/** 个人数据导出（P5-00）：一个 JSON，全部行；不含到点记录。 */
export interface PersonalDataExport {
  version: 1;
  exportedAt: string;
  todos: TodoRecord[];
  todoTriggers: TodoTriggerRecord[];
  dayPlans: TodoExport['dayPlans'];
  preferences: PreferenceRecord[];
  /** 简报和离开记录（P5 第四片，只有编号和计数，只留 14 天）。 */
  briefs: BriefExport['briefs'];
  awayPeriods: BriefExport['awayPeriods'];
  /** 「今天先到这」（P5-10，只有编号，只留 14 天）。 */
  dayEnds: DayEndExport;
  /** 从备份恢复过几次、每次作废了多少（P6-02，只有编号和计数）。 */
  restores: RestoreRecord[];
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
  /** 到 at 再提醒一次：只动一次性的提醒（还会响的那条，没有就第一条），一条一次性的都没有就加一条；周期的照旧。发 todo.changed。 */
  remindAgain(todoId: string, at: string): Change<TodoTriggerRecord>;
  /**
   * 一次性的提醒都停掉（没响过的删掉，重新打开也接不回来）；给了 repeat 就把周期那条换成它（没有就加一条，不会多出一条）。
   * 已经到点、交出去的不动。发 todo.changed。
   */
  resetReminders(todoId: string, repeat: { rule: TodoRecurrence; nextFireAt: string } | null): Change<TodoRecord>;
  /**
   * 改一条提醒的下一次时刻（空 = 不再响），不记到点；发 todo.changed。
   * 用在：跳过周期提醒的今天这次（「吃药做完了」），重新打开时把还没到点的提醒接回去。
   */
  reschedule(triggerId: string, next: string | null): Change<TodoTriggerRecord>;
  /** next_fire_at 不晚于 at 的提醒。 */
  dueTriggers(at: string): TodoTriggerRecord[];
  /** 推进提醒和写这一次的到点记录，同一个事务；同一次只有一行（重复推进不重复记）。 */
  advance(step: TodoFireAdvance): void;
  /** 等投的到点记录，旧的在前。 */
  pendingFires(): TodoFireRecord[];
  /** 错过、还没进汇总的到点记录。 */
  missedFires(): TodoFireRecord[];
  fire(triggerId: string, fireAt: string): TodoFireRecord | undefined;
  /** 交给手机的这次一直没发出去：改记成错过。返回改没改。 */
  missFire(triggerId: string, fireAt: string): boolean;
  markFires(fires: Pick<TodoFireRecord, 'triggerId' | 'fireAt'>[], status: 'delivered' | 'summarized'): PersistentEvent[];
  /** 导出用：全部行，不含到点记录。 */
  exportRows(): TodoExport;
  /** 清掉这个工作区的全部待办（提醒、到点记录、今日次序跟着删），每条发删除事件。 */
  removeAllOf(workspaceId: string): { count: number; events: PersistentEvent[] };
  /** 每个工作区有几条待办（全部状态）。 */
  countByWorkspace(): Map<string, number>;
  /** 今天的手动次序（只存你调过的）：todoId → rank。 */
  dayPlan(date: string): Map<string, number>;
  /** 整天的次序换成这一份（「今天先做 B」）；次序里还在的每条发一个 todo.changed（页面跟着重取）。 */
  setDayPlan(date: string, order: string[]): PersistentEvent[];
  /** 清掉 before 以前已投完、已进汇总的到点记录（保留期 30 天），返回删了几行。 */
  pruneFires(before: string): number;
  /** since 以后完成、取消的（按了结时刻，新的在前），最多 limit 条（待办页「已完成」一栏）。 */
  closedSince(since: string, limit: number): TodoRecord[];
  /** since 到 until（含，不给就不设上界）之间错过的到点（错过、进过汇总的），按待办合并：错过几次、最近一次（待办页「错过的提醒」；简报卡片只数到那一份的时刻）。 */
  missedSince(since: string, until?: string): TodoMissed[];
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
  /** 项目的写项目名、编号（交办时默认选它）；个人空间的为 null。 */
  project: string | null;
  projectId: string | null;
  plannedText: string | null;
  dueText: string | null;
  /** 截止已过（还没了结的）。 */
  overdue: boolean;
  remindText: string | null;
  /** 下次提醒到点时在免打扰里：会压到什么时候（宿主写好的话）；不会压住的没有这个键。 */
  heldText?: string;
  /** 他说过这条到点照响（免打扰里也响）。 */
  ringing?: true;
  /** 周期提醒：「每天 08:00」；有还会响的周期提醒时没有「完成」，只有「停掉」（在「更多」里）。 */
  repeatText: string | null;
  /** 周期提醒今天还有一次要响：主按钮是「这次做了」（和对话里「X 做完了」一样，跳过今天这次）。 */
  occurrenceToday: boolean;
  pinned: boolean;
  needsConfirm: boolean;
  waitingOn: string | null;
  nextStep: string | null;
  /** 今天那一栏：为什么排这儿。 */
  reasons: string[];
  task: TodoBoardTask | null;
  /** 已完成那一栏：「12 月 18 日（周五）14:30 完成」。 */
  closedText: string | null;
  /**
   * 「记成待办」来的（P5 第三片）：外部标题（来自 GitHub，清过、截到 120 字）和核对过的网址。
   * 只给人看；title 是宿主写的（只含类别和编号），给模型的地方只有 title。
   */
  origin?: { title: string; url: string | null };
}

/** 任务页反查到的待办：只有标题和状态，点了去待办页。 */
export interface TodoOfTask {
  id: string;
  title: string;
  statusText: string;
}

/** 项目页「这个项目的待办」：只读。today 按宿主排的次序（带依据），rest 按最早的日子。 */
export interface TodoOfProject {
  today: TodoBoardItem[];
  rest: TodoBoardItem[];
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

/**
 * 待办页（个人空间看全部）：今天（宿主排好的次序和依据）、等你确认、接下来、先放着、已完成，加错过的提醒。
 * 每条没了结的待办恰好在 today / confirm / upcoming / parked 里的一处。
 */
export interface TodoBoard {
  /** 页头的「今天」：「12 月 18 日（周五）」（不写钟点，免得放旧）。 */
  dateText: string;
  today: TodoBoardItem[];
  confirm: TodoBoardItem[];
  upcoming: TodoBoardItem[];
  /** 先放着：等别人的、暂缓的（延期没有计划日）。 */
  parked: TodoBoardItem[];
  closed: TodoBoardItem[];
  missed: TodoBoardMissed[];
}

/**
 * 待办页上的操作。周期提醒没有 done：done_once = 今天这次做了，cancel = 停掉。
 * not_yet = 等你确认的「还没好」，放回今天（关联的任务留着）。
 * ring = 这条到点照响，免打扰里也响；no_ring = 改回免打扰里先压住。
 */
export const TODO_ACTIONS = ['done', 'done_once', 'not_yet', 'reopen', 'snooze', 'postpone', 'pause', 'pin', 'unpin', 'ring', 'no_ring', 'cancel'] as const;
export type TodoAction = (typeof TODO_ACTIONS)[number];
