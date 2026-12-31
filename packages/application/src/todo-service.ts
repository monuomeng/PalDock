import type { Card, PersistentEvent, QuietRule, StorePort, TodoAction, TodoAddArgs, TodoBoard, TodoBoardItem, TodoFireRecord, TodoOfProject, TodoOfTask, TodoPatch, TodoRecord, TodoSource, TodoTriggerRecord, TodoUpdateArgs, WorkspaceRecord } from '@paldock/contracts';
import { CodedError, OPEN_TODO_STATUSES } from '@paldock/contracts';
import {
  advancePassed,
  captureReceipt,
  captureTodo,
  dayText,
  dueFire,
  forToday,
  groupPersonalReceipt,
  localDate,
  localMinute,
  nextFire,
  nowText,
  orderTodos,
  parseLocalMinute,
  parseTodoCommand,
  passedText,
  recurrenceProblem,
  recurrenceText,
  rezoned,
  saysPastTime,
  whenText,
  withLate,
  LATE_MS,
  momentText,
  movedReminder,
  reminderHeldAt,
  quietRuleTextIn,
  type Capture,
  type Ordered,
  type Recurrence,
  type ReminderHold,
  type TodoCommand,
  attentionWaits,
  projectWaits,
  taskRef,
} from '@paldock/domain';
import type { DeliveryService } from './delivery.js';
import { personalSpaceOf } from './personal-space.js';
import { HOST_SOURCE, taskInProject } from './stop-service.js';
import { BoardView, TODO_STATUS_TEXT } from './todo-board.js';

/**
 * 个人待办和提醒（P5 第一片，契约见 docs/phases/p5-personal-assistant/plan.md「P5-00 数据契约」）。
 * - 宿主先认（零模型）：对话里整句是「提醒我…」「记一下…」，或对已有待办的完成、稍后提醒、延期、「今天先做什么」，
 *   宿主直接存、直接回执；认不出、时间说不准、对不上哪一条的照常交给协调助手。
 * - 到点：推进提醒和记这一次同一事务，再从等投的记录交给投递（免打扰先管、只打扰一端）；错过超过 12 小时的合成一条汇总。
 * - 交办出去的任务成功了：要你验收的进「等你确认」，不要的跟着完成。
 */
export interface TodoDeps {
  store: StorePort;
  publish(events: PersistentEvent[]): void;
  log(message: string): void;
  delivery(): Pick<DeliveryService, 'remind'> | undefined;
  /** 群提醒：发到那个群；群不在了返回 false。 */
  toConversation(conversationId: string, card: Card, subject: string): boolean;
  now?: () => Date;
  /** 查到点的间隔（缺省 30 秒）。 */
  tickMs?: number;
}

/** 没改、要他本人确认时给协调助手的说明。 */
export const ASK_OWNER = '这件要他本人确认：把 ask 原样问他，等他答；他答了在那一轮再改。';
type Handled = { handled: false } | { handled: true; note: string };
const NOT_HANDLED: Handled = { handled: false };
/** 「这条到点照响」的记号（投递记录里一行，键 = 这个 + 提醒编号）：问过他还没答的没有 acknowledgedAt，答了照响的有。 */
export const RING_KEY = 'todo-ring:';
/** 回「照响」：前面可以带是哪一条（「关煤气照响」）。 */
const RING = /^(?:(?:要|好|对|行|那就?)[，,\s]*)?(.*?)(?:那条|那个|这条)?(?:要|就)?(?:到点)?照(?:常|样)?响(?:吧|一下)?[。！!]?$/;
/** 刚问完「要不要照响」时的短答。 */
const RING_YES = /^(?:要|要的|好|好的|行|可以|响)[。！!]?$/;
const RING_NO = /^(?:不用了|先不响|(?:不|不要|不用|别)(?:到点)?(?:照?响)?)[。！!]?$/;
/** 问过多久以内回「照响」还算数。 */
const RING_ASK_MS = 24 * 3_600_000;
const PASSED: Handled = { handled: true, note: '宿主没照做：说的时间已经过了' };

/** 要记的这件事，说的时刻已经过去了：返回那个时刻的说法。 */
function goneBy(c: Capture, now: Date): string | null {
  const at = c.kind === 'remind' ? c.at : c.dueAt;
  if (at) return at <= now ? whenText(at, now) : null;
  return c.plannedOn && c.plannedOn < localDate(now) ? dayText(c.plannedOn, now) : null;
}

/** 到点记录、汇总记录留多久（监督 12-18 定）。 */
const FIRE_KEEP_MS = 30 * 86_400_000;
/** 说的词对上标题里连续的一段时，至少这么长才算（监督 12-18 定）。 */
const MIN_MATCH = 2;
/** 「今天先做什么」在对话里最多列几条，后面的在待办页看（监督 12-18 定）。 */
const TODAY_LIMIT = 7;
/** 待办页「已完成」一栏：最近几天、最多几条。 */
const CLOSED_DAYS = 14;
const CLOSED_LIMIT = 50;
/** 比任何提醒都晚：取全部还会响的。 */
const FAR = '9999-12-31T23:59:59.999Z';
/** 待办页快速输入：以这些开头的是在记新的，认不出就说认不出，不当成一件事整句记。 */
const CAPTURE_HEAD = /^\s*(?:帮我)?(?:提醒我|记一下|记下|记个待办)/;
/** 任务结束了（可以重新交办）。 */
const TASK_ENDED = new Set(['succeeded', 'failed', 'cancelled']);

export class TodoService {
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | undefined;
  /** 周期提醒现在按哪个时区排的；启动后头一次没有。 */
  private zone: string | undefined;
  /** 同名的提醒问过要哪一条：对话和标题 → 问的那一轮（只在内存里）。 */
  private readonly askedWhich = new Map<string, string | null>();

  constructor(private readonly deps: TodoDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private get store() {
    return this.deps.store;
  }

  /** 先清过了保留期的到点记录，再补投、补算重启前的。 */
  start(): void {
    this.store.todos.pruneFires(new Date(this.now().getTime() - FIRE_KEEP_MS).toISOString());
    this.catchUp();
    this.tick();
    this.timer = setInterval(() => this.tick(), this.deps.tickMs ?? 30_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  // ---- 宿主先认 ----

  /**
   * 你在对话里说的一句话（已存成消息）。外部 MCP 客户端的话（source）、任务群里的话（taskId）不认。
   * by：desktop / feishu / telegram。记在说话的对话所在的地方（个人空间或项目）；群里的「提醒我」记成个人提醒，
   * 明说到时通知大家的记成群所属项目的群提醒。群里不认改已有待办的说法。
   */
  intercept(sessionId: string, text: string, source: string | null, by: string, taskId: string | null, messageId: number, said?: Date): Handled {
    if (source !== null || taskId !== null) return NOT_HANDLED;
    const session = this.store.coordinator.getMainSession(sessionId);
    const personal = personalSpaceOf(this.store);
    const here = session && this.store.tasks.getWorkspace(session.workspaceId);
    if (!here || !personal) return NOT_HANDLED;
    const conversation = by === 'desktop' ? undefined : this.store.channels.conversationOfMainSession(sessionId);
    const group = conversation?.kind === 'group';
    // 对话接着群、这句是你在桌面上说的：群里没看到这句，回执只留在桌面（监督审 f35801d E1）；接着单聊的照旧转过去
    const deskOnly = by === 'desktop' && this.store.channels.conversationOfMainSession(sessionId)?.kind === 'group';
    const now = this.now();
    const say = (text: string) => this.reply(sessionId, withLate(text, said, now), deskOnly);
    if (!group) {
      const ring = this.answerRing(sessionId, text, now);
      if (ring) {
        say(ring);
        return { handled: true, note: '宿主记下了这条提醒在免打扰里响不响' };
      }
    }
    // 过后才收到的话：「今天」「10 分钟后」按他发的时候算；算出来已经过去的不建，说清楚
    const asOf = said ?? now;
    const passed = (at: string) => this.reply(sessionId, passedText(text, asOf, at, now), deskOnly);
    if (!group) {
      const command = parseTodoCommand(text, asOf);
      if (command === 'ambiguous') return NOT_HANDLED;
      // 改已有待办的说法要对得上至少一条（或是「今天先做什么」）；对不上的照新待办认（「提醒我明天把报告做完」）
      const handled = command ? this.command(say, passed, sessionId, here.id === personal.id ? null : here, text, command, now, asOf) : NOT_HANDLED;
      if (handled.handled) return handled;
    }
    const capture = captureTodo(text, asOf, { group });
    if (capture === null || capture === 'ambiguous') return NOT_HANDLED;
    const gone = said && goneBy(capture, now);
    if (gone) {
      passed(gone);
      return PASSED;
    }
    const personalInGroup = group && !(capture.kind === 'remind' && capture.notify === 'group');
    const workspace = personalInGroup ? personal : here;
    const from: TodoSource = by === 'feishu' || by === 'telegram' ? by : 'desk';
    // 渠道里记的都记下来源聊天：到点只发那一个单聊（群来的发同渠道的单聊），群提醒发回那个群
    const todo = this.create(capture, workspace.id, from, messageId, conversation?.id ?? null);
    // 群里记的个人提醒：群里只回时间不回事
    const receipt = !personalInGroup
      ? captureReceipt(capture, placeOf(workspace), now)
      : capture.kind === 'remind'
        ? groupPersonalReceipt(capture, now)
        : '记下了，记在你的个人待办里。不对就直接说。';
    // 群里答不了「照响」，请他到待办页改
    say(receipt + this.heldNote(todo, now, group ? 'page' : 'reply', group ? null : sessionId, sessionId));
    this.store.audit.append('host', 'todo.add', todo.id, 'ok');
    return { handled: true, note: '宿主记下了待办' };
  }

  private create(c: Capture, workspaceId: string, source: TodoSource, messageId: number | null, conversationId: string | null, note: string | null = null, linkedTaskId: string | null = null): TodoRecord {
    const trigger =
      c.kind === 'note'
        ? null
        : c.rule
          ? { kind: 'recurring' as const, fireAt: null, rule: c.rule, nextFireAt: nextFire(c.rule, this.now())?.toISOString() ?? null }
          : { kind: 'once' as const, fireAt: c.at!.toISOString(), rule: null, nextFireAt: c.at!.toISOString() };
    const change = this.store.todos.create(
      {
        workspaceId,
        title: c.title,
        note,
        plannedOn: c.plannedOn,
        dueAt: c.dueAt?.toISOString() ?? null,
        importance: c.importance,
        notify: c.kind === 'remind' ? c.notify : 'me',
        source,
        sourceMessageId: messageId,
        originConversationId: conversationId,
        linkedTaskId,
      },
      trigger,
    );
    this.deps.publish(change.events);
    return change.record;
  }

  /**
   * 对已有待办的固定说法。project：项目对话里只对这个项目的；个人空间里对全部（null）。
   * 说的词对不上返回没处理（调用方再看是不是一条新的）；对上多条宿主列出来，不改。
   */
  private command(say: (text: string) => void, passed: (at: string) => void, sessionId: string, project: WorkspaceRecord | null, text: string, command: TodoCommand, now: Date, asOf: Date): Handled {
    const open = project === null ? this.store.todos.allOpen() : this.store.todos.openOf(project.id);
    if (command.op === 'today') {
      // 项目里今天这一份是空的：「今天先做什么」多半是问项目的活，交项目的协调助手
      if (project && this.todayOrder(open, now).length === 0) return NOT_HANDLED;
      const waits = this.waitingYou(project);
      const list = [this.todayText(open, now, TODAY_LIMIT), waits ? `另有 ${waits} 件等你决定，在简报里` : ''].filter(Boolean).join('\n');
      say(project ? `${list}\n只列了这个项目的，全部在个人空间看。` : list);
      return { handled: true, note: '宿主列出了今天的次序' };
    }
    // 「今天先做文档」只在个人空间和单聊认；项目对话、群里多半是指挥团队（监督复审 53f9df3 第 2 条）
    if (command.op === 'first') {
      if (project || matchFirst(open, command.query).length === 0) return NOT_HANDLED;
      if (localDate(asOf) === localDate(now)) return this.first(say, open, command.query, now);
      passed(dayText(localDate(asOf), now));
      return PASSED;
    }
    // 项目对话里「完成周报」可能是让团队去做：只认说了已经做完的（带「了」或「已」）
    if (project && command.op === 'done' && !/[了已]/.test(text)) return NOT_HANDLED;
    const found = matchAll(open, command.query);
    if (found.length === 0) return NOT_HANDLED;
    if (found.length > 1) {
      say(`对上了 ${found.length} 条：${found.map((t) => t.title).join('、')}。说全一点我再改。`);
      return { handled: true, note: '宿主列出了对上的几条，没改' };
    }
    const todo = found[0]!;
    const gone = command.op === 'snooze' && command.at <= now ? whenText(command.at, now) : command.op === 'postpone' && command.to !== null && command.to < localDate(now) ? dayText(command.to, now) : null;
    if (gone) {
      passed(gone);
      return PASSED;
    }
    // 带周期提醒的「做完了」多半说的是今天这一次：不标完成、不停提醒（监督复审 3d3b85e 第 A 条）
    const recurring = command.op === 'done' ? this.liveRecurring(todo.id) : undefined;
    if (recurring) {
      // 在等你确认的：你说做完了就是这次确认了，回到待办（和待办页的「确认完成」一样，监督复审 0bddd95 第 2 条）
      const confirmed = todo.status === 'waiting_confirm';
      if (confirmed) this.update(todo, { status: 'todo' });
      say(this.doneToday(todo, recurring, now, confirmed, asOf));
      this.store.audit.append('host', 'todo.done_occurrence', todo.id, 'ok');
      return { handled: true, note: '宿主按周期提醒的这一次处理了，没标完成' };
    }
    say(this.apply(todo, command, now) + (command.op === 'done' || (command.op === 'postpone' && command.to === null) ? '' : this.heldNote(todo, now, 'reply', sessionId)));
    this.store.audit.append('host', `todo.${command.op}`, todo.id, 'ok');
    return { handled: true, note: '宿主改了待办' };
  }

  private apply(todo: TodoRecord, command: Exclude<TodoCommand, { op: 'today' } | { op: 'first' }>, now: Date): string {
    const due = todo.dueAt ? `，截止还是 ${whenText(new Date(todo.dueAt), now)}` : '，截止没变';
    switch (command.op) {
      case 'done':
        // 你本人说的：等你确认的也可以直接完成
        this.update(todo, { status: 'done' });
        return `好，「${todo.title}」标成完成了；提醒也停了。说错了在待办页点重新打开。`;
      case 'snooze': {
        // 还没响的一次性提醒会被挪走（不是另加一次）：回执说从哪改到哪（监督复审 53f9df3 第 3 条）
        const pending = this.store.todos.triggersOf(todo.id).find((t) => t.kind === 'once' && t.nextFireAt !== null);
        this.deps.publish(this.store.todos.remindAgain(todo.id, command.at.toISOString()).events);
        // 稍后提醒另记一次，周期那条照旧
        const rule = this.liveRecurring(todo.id)?.rule;
        const head =
          pending && pending.nextFireAt !== command.at.toISOString()
            ? `好，「${todo.title}」的提醒从 ${whenText(new Date(pending.nextFireAt!), now)} 改到 ${whenText(command.at, now)}`
            : `好，「${todo.title}」${whenText(command.at, now)} 再提醒你`;
        return `${head}${due}。${rule ? `${recurrenceText(rule)} 的周期提醒照旧。` : ''}`;
      }
      case 'postpone': {
        if (command.to === null) {
          // 暂缓 = 延期加计划日清空（不然计划日是今天的照样列在今天）；原来的计划日记下，计划日已空就留着之前记的
          this.update(todo, { status: 'postponed', plannedOn: null, postponedFrom: todo.plannedOn ?? todo.postponedFrom });
          const next = this.nextRemind(todo.id);
          return `好，「${todo.title}」先暂缓${due}。${next ? `提醒还在：${whenText(next, now)}。` : ''}`;
        }
        this.update(todo, { status: 'postponed', plannedOn: command.to, postponedFrom: todo.plannedOn ?? todo.postponedFrom });
        const from = todo.plannedOn ? `从 ${dayText(todo.plannedOn, now)}` : '';
        return `好，「${todo.title}」${from}推到 ${dayText(command.to, now)}${due}。${this.moveReminder(todo, command.to, now)}`;
      }
    }
  }

  /**
   * 改期带着一次性的提醒走（todo 是改之前的）：旧日子不响，新日子按原来的钟点响；提前提醒的照样提前那么多天。
   * 已经响过一次的也跟到新日子（响完再说改到后天，指的就是到后天再提醒）。周期的不动。返回回执里说提醒的那一句，没有提醒为空。
   */
  private moveReminder(todo: TodoRecord, to: string, now: Date): string {
    const triggers = this.store.todos.triggersOf(todo.id);
    const once = triggers.filter((t) => t.kind === 'once');
    const pending = once.find((t) => t.nextFireAt !== null);
    const trigger = pending ?? once[0];
    const rule = this.liveRecurring(todo.id)?.rule;
    const same = rule ? `${recurrenceText(rule)} 的周期提醒照旧。` : '';
    if (!trigger?.fireAt) return same;
    // 响过又稍后提醒的，钟点按当初设的；还没响就改过时刻的，按改过的
    const base = new Date(pending && pending.lastFiredAt === null ? pending.nextFireAt! : trigger.fireAt);
    const next = movedReminder(base, pending && pending.lastFiredAt === null ? todo.plannedOn : null, to, now);
    if (next <= now) {
      if (!pending) return same;
      this.deps.publish(this.store.todos.reschedule(pending.id, null).events);
      return `原来的提醒 ${momentText(next, now)} 已经过了，不再响；还要提醒就说个时间。${same}`;
    }
    this.deps.publish(this.store.todos.remindAgain(todo.id, next.toISOString()).events);
    return `提醒跟着改到 ${whenText(next, now)}。${same}`;
  }

  // ---- 到点时在免打扰里 ----

  /** 下次要响的那条提醒，到点时会被压到什么时候；不会压住、他说过照响、群提醒（照样发到群里）为 null。 */
  /** inChat：这句写进哪段对话。写进项目对话的，规则里点名的别的项目不写叫什么；个人空间和待办页（null）照原样写。 */
  private heldNext(todo: TodoRecord, now: Date, inChat: string | null): { trigger: TodoTriggerRecord; at: Date; hold: ReminderHold } | null {
    const trigger = this.nextTrigger(todo.id);
    if (!trigger || todo.notify === 'group' || this.rings(trigger.id)) return null;
    // 已经到点、正要投的按此刻算
    const at = new Date(Math.max(Date.parse(trigger.nextFireAt!), now.getTime()));
    const workspaceId = inChat === null ? undefined : this.store.coordinator.getMainSession(inChat)?.workspaceId;
    const project = workspaceId !== undefined && workspaceId !== personalSpaceOf(this.store)?.id ? workspaceId : null;
    const active = this.store.preferences.active();
    const rules = project ? active.map((p) => ({ ...p, text: (p.topic === 'notify.quiet' && quietRuleTextIn(p.rule as QuietRule, project)) || p.text })) : active;
    const hold = reminderHeldAt(at, this.store.focus.current(), rules, todo.workspaceId);
    return hold && { trigger, at, hold };
  }

  /** 他说过这条到点照响。 */
  private rings(triggerId: string): boolean {
    const mark = this.store.focus.delivery(`${RING_KEY}${triggerId}`);
    return mark !== undefined && mark.acknowledgedAt !== null && mark.resolvedAt === null;
  }

  private heldText(hold: ReminderHold, now: Date): string {
    const until = hold.until === null ? '等它结束' : `压到 ${whenText(hold.until, now)} `;
    return `到点时在免打扰里${hold.by ? `（你说的「${hold.by}」）` : ''}，先不响，${until}再告诉你`;
  }

  /**
   * 设好、改好提醒以后的一句：到点时会被免打扰压住就说压到几点，问要不要照响；标了重要的也一样。
   * how：reply 在对话里答（记下在哪个对话问的），page 到待办页改。
   */
  private heldNote(todo: TodoRecord, now: Date, how: 'reply' | 'page', sessionId: string | null, inChat = sessionId): string {
    const next = this.heldNext(todo, now, inChat);
    if (!next) return '';
    if (how === 'reply' && sessionId) this.store.focus.track({ matterKey: `${RING_KEY}${next.trigger.id}`, class: 'result', workspaceId: todo.workspaceId, taskId: null, sessionId, title: '到点照响' });
    const ask = how === 'reply' ? '要到点照响吗？要就回「照响」。' : '要到点照响，在待办页这一条的「更多」里点「到点照响」。';
    return `\n${this.heldText(next.hold, now)}。${ask}`;
  }

  private heldOnBoard(todo: TodoRecord, now: Date): Pick<TodoBoardItem, 'heldText' | 'ringing'> {
    const trigger = this.nextTrigger(todo.id);
    if (trigger && this.rings(trigger.id)) return { ringing: true };
    const next = this.heldNext(todo, now, null);
    return next ? { heldText: this.heldText(next.hold, now) } : {};
  }

  /** 这条提醒到点照响（ring）或改回免打扰里先压住；免打扰的规则不动。 */
  private setRing(todo: TodoRecord, trigger: TodoTriggerRecord, ring: boolean, now: Date, inChat: string | null): string {
    const key = `${RING_KEY}${trigger.id}`;
    const { focus } = this.store;
    if (ring) focus.track({ matterKey: key, class: 'result', workspaceId: todo.workspaceId, taskId: null, sessionId: null, title: '到点照响' }), focus.acknowledge(key);
    else focus.resolve(key);
    const at = whenText(new Date(trigger.nextFireAt!), now);
    const every = trigger.kind === 'recurring' ? '，以后每次都这样' : '';
    if (ring) return `好，「${todo.title}」${at} 照响，免打扰里也响${every}。免打扰本身没改。`;
    const next = this.heldNext(todo, now, inChat);
    return `好，「${todo.title}」${next ? this.heldText(next.hold, now) : `${at} 提醒；那时要是在免打扰里就先压住`}。`;
  }

  /** 「照响」「关煤气照响」，和刚问完时的「要」「不用」；没问过、对不上哪一条的返回 null，照常往下走。 */
  private answerRing(sessionId: string, text: string, now: Date): string | null {
    const said = text.trim();
    const named = RING.exec(said);
    const no = RING_NO.test(said);
    if (!named && !no && !RING_YES.test(said)) return null;
    const personal = this.store.coordinator.getMainSession(sessionId)?.workspaceId === personalSpaceOf(this.store)?.id;
    const title = no ? undefined : named?.[1]?.trim();
    let todo: TodoRecord | undefined;
    if (title) todo = personal ? matchOne(this.store.todos.allOpen(), title) : undefined;
    else {
      const since = new Date(now.getTime() - RING_ASK_MS).toISOString();
      const asked = this.store.focus
        .touchedSince(since)
        .filter((d) => d.matterKey.startsWith(RING_KEY) && d.sessionId === sessionId && !d.resolvedAt && !d.acknowledgedAt)
        // 最近问的那一条（同一时刻的，后记的在前）
        .reverse()
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((d) => d.matterKey.slice(RING_KEY.length));
      todo = this.store.todos.allOpen().find((t) => this.nextTrigger(t.id)?.id === asked[0]);
      // 短答只认刚问完的那一句：上一句不是在问照响，这句「要」「不用」就是在答别的
      const before = this.store.coordinator.recentMessages(sessionId, 10).filter((m) => m.role !== 'user').at(-1);
      if (!named && !before?.body.includes('照响')) return null;
    }
    const trigger = todo && this.nextTrigger(todo.id);
    if (!todo || !trigger) return null;
    this.store.audit.append('host', no ? 'todo.no_ring' : 'todo.ring', todo.id, 'ok');
    return this.setRing(todo, trigger, !no, now, sessionId);
  }

  /** 「今天先做 X」：对上恰好一条待办或进行中的，排到今天的次序第一（原来手动排过的顺延），截止和重要不动。 */
  private first(say: (text: string) => void, open: TodoRecord[], query: string, now: Date): Handled {
    const found = matchFirst(open, query);
    if (found.length > 1) {
      say(`对上了 ${found.length} 条：${found.map((t) => t.title).join('、')}。说全一点我再改。`);
      return { handled: true, note: '宿主列出了对上的几条，没改' };
    }
    const todo = found[0];
    if (!todo || (todo.status !== 'todo' && todo.status !== 'doing')) return NOT_HANDLED;
    const today = localDate(now);
    const before = [...this.store.todos.dayPlan(today)].sort((a, b) => a[1] - b[1]).map(([id]) => id);
    this.deps.publish(this.store.todos.setDayPlan(today, [todo.id, ...before.filter((id) => id !== todo.id)]));
    // 置顶的还排在它前面
    const ahead = this.todayOrder(open, now).findIndex((o) => o.id === todo.id);
    const where = ahead > 0 ? `排在置顶的 ${ahead} 条后面` : '排到今天最前了';
    say(`好，今天先做「${todo.title}」，${where}。只改了今天的次序，截止和重要都没变。`);
    this.store.audit.append('host', 'todo.first', todo.id, 'ok');
    return { handled: true, note: '宿主改了今天的次序' };
  }

  private update(todo: TodoRecord, patch: TodoPatch): TodoRecord {
    const change = this.store.todos.update(todo.id, todo.version, patch);
    // 了结了：它还压着的提醒标成已解决，不再进摘要（监督审 1cbaa19 L3）
    if (!OPEN_TODO_STATUSES.includes(change.record.status)) this.store.focus.resolveMatching(this.store.todos.triggersOf(todo.id).map((t) => `todo:${t.id}:`));
    this.deps.publish(change.events);
    return change.record;
  }

  /**
   * 了结的待办改回没了结（待办页「重新打开」、工具改状态）：了结时停掉的提醒，还没到点的接回去——
   * 一次性的没响过、时刻在以后的照原时刻；周期的从下一次接着算；响过的、时刻已过的不接。返回回执里说提醒的那一句。
   */
  private reopen(todo: TodoRecord, patch: TodoPatch, now: Date): string {
    this.update(todo, patch);
    const triggers = this.store.todos.triggersOf(todo.id);
    for (const t of triggers) {
      if (t.nextFireAt !== null) continue;
      const next = t.kind === 'recurring' && t.rule ? nextFire(t.rule, now, t.activeFrom, t.activeTo) : this.onceAgain(t, now);
      if (next) this.deps.publish(this.store.todos.reschedule(t.id, next.toISOString()).events);
    }
    const back = this.nextRemind(todo.id);
    if (back) return `提醒接着：下次 ${whenText(back, now)}。`;
    return triggers.length ? '原来的提醒时间已经过了，没有接回。' : '';
  }

  /** 一次性提醒接回到哪：稍后提醒改过的按改过的时刻，没改过且没响过的按原时刻；在以后才接。 */
  private onceAgain(t: TodoTriggerRecord, now: Date): Date | null {
    const at = t.snoozedUntil ?? (t.lastFiredAt === null ? t.fireAt : null);
    return at && new Date(at) > now ? new Date(at) : null;
  }

  /**
   * 今天先做什么：宿主算好哪些进今天这一份、次序和依据，原样列出（「说成话」才交协调助手）；等你确认的另列。
   * limit：对话里最多列几条，后面的说一句在待办页看。
   */
  todayText(open: TodoRecord[], now: Date, limit = Number.POSITIVE_INFINITY): string {
    const ordered = this.todayOrder(open, now);
    const title = new Map(open.map((t) => [t.id, t.title]));
    const lines = ordered.slice(0, limit).map((o, i) => `${i + 1}. ${title.get(o.id)}${o.reasons.length ? `（${o.reasons.join('，')}）` : ''}`);
    if (ordered.length > limit) lines.push(`另有 ${ordered.length - limit} 条排在后面，在待办页看`);
    const confirm = open.filter((t) => t.status === 'waiting_confirm').map((t) => t.title);
    if (confirm.length) lines.push(`等你确认：${confirm.join('；')}`);
    return lines.length ? `今天的次序：\n${lines.join('\n')}` : '今天没有要做的待办。';
  }

  /** 审批、卡住的步骤这些等你决定的有几件（和简报「等你的」同一套）：项目里只算这个项目，个人空间算全部代码项目。 */
  private waitingYou(project: WorkspaceRecord | null): number {
    const projects = new Set(this.store.tasks.listWorkspaces().filter((w) => w.kind === 'project' && (!project || w.id === project.id)).map((w) => w.id));
    return projectWaits(attentionWaits(this.store.attention.list().filter((a) => projects.has(a.workspaceId))));
  }

  /** 今天的次序（全部待办，个人空间看的那一份）：简报的「今天先做」用（P5 第四片）。 */
  todayIds(now: Date): string[] {
    return this.todayOrder(this.store.todos.allOpen(), now).map((o) => o.id);
  }

  /** 今天这一份（哪些进、次序和依据都由领域层的规则算）。 */
  private todayOrder(open: TodoRecord[], now: Date): Ordered[] {
    const today = localDate(now);
    const plan = this.store.todos.dayPlan(today);
    const items = open
      .map((t) => ({ t, dueAt: t.dueAt ? new Date(t.dueAt) : null, dayRank: plan.get(t.id) ?? null, nextRemind: this.nextRemind(t.id) }))
      .filter(({ t, dueAt, dayRank, nextRemind }) => forToday({ status: t.status, plannedOn: t.plannedOn, dueAt, pinnedRank: t.pinnedRank, dayRank, nextRemind }, today));
    return orderTodos(
      items.map(({ t, dueAt, dayRank, nextRemind }) => ({
        id: t.id,
        dueAt,
        plannedOn: t.plannedOn,
        importance: t.importance,
        pinnedRank: t.pinnedRank,
        dayRank,
        createdAt: new Date(t.createdAt),
        postponedFrom: t.postponedFrom,
        nextRemind,
      })),
      today,
    );
  }

  /** 下次提醒的时刻（还会响的那条，最早的）。 */
  private nextRemind(todoId: string): Date | null {
    const next = this.nextTrigger(todoId);
    return next ? new Date(next.nextFireAt!) : null;
  }

  private nextTrigger(todoId: string): TodoTriggerRecord | undefined {
    return this.store.todos
      .triggersOf(todoId)
      .filter((t) => t.nextFireAt !== null)
      .sort((a, b) => a.nextFireAt!.localeCompare(b.nextFireAt!))[0];
  }

  /** 还会响的周期提醒。 */
  private liveRecurring(todoId: string): TodoTriggerRecord | undefined {
    return this.store.todos.triggersOf(todoId).find((t) => t.kind === 'recurring' && t.nextFireAt !== null && t.rule !== null);
  }

  /** 周期提醒写成一句（「每天 21:00」）；没有为 null。 */
  private repeatText(todoId: string): string | null {
    const rule = this.liveRecurring(todoId)?.rule;
    return rule ? recurrenceText(rule) : null;
  }

  /** 周期提醒的「做完了」：今天这次还没响就跳过今天这次；回执说下次几点照常提醒。 */
  private doneToday(todo: TodoRecord, trigger: TodoTriggerRecord, now: Date, confirmed = false, asOf = now): string {
    const next = new Date(trigger.nextFireAt!);
    const tail = '要整个停掉就说一声。';
    const head = confirmed ? `好，「${todo.title}」这次确认了，回到待办；` : `好，「${todo.title}」`;
    // 昨晚说的「做完了」今早才收到：说的是昨天那次，今天的照常响
    if (localDate(next) !== localDate(asOf)) {
      return confirmed ? `${head}下次 ${whenText(next, now)} 照常提醒。${tail}` : `「${todo.title}」是${recurrenceText(trigger.rule!)} 的周期提醒，下次 ${whenText(next, now)} 照常提醒。${tail}`;
    }
    const after = nextFire(trigger.rule!, next, trigger.activeFrom, trigger.activeTo);
    const change = this.store.todos.reschedule(trigger.id, after?.toISOString() ?? null);
    this.deps.publish(change.events);
    return after ? `${head}今天这次不提醒了，下次 ${whenText(after, now)} 照常提醒。${tail}` : `${head}今天这次不提醒了，之后没有要响的了。`;
  }

  /** deskOnly：只留在桌面，外部聊天不转（source 为空、署名 PalDock，和审批对话里宿主的结果一样）。 */
  private reply(sessionId: string, text: string, deskOnly = false): void {
    const change = deskOnly ? this.store.messages.append(sessionId, 'system', text, null, null, null, 'paldock') : this.store.messages.append(sessionId, 'system', text, null, null, HOST_SOURCE);
    this.deps.publish(change.events);
  }

  // ---- 到点 ----

  /** 先投重启前等投的，再看换没换时区，再推进到点的提醒，再投新的，最后把错过的合成汇总。每一步出错只记日志，下次再试。 */
  tick(): void {
    for (const step of [() => this.dispatch(), () => this.rezone(), () => this.advanceDue(this.now()), () => this.dispatch(), () => this.summarizeMissed(this.now())]) {
      try {
        step();
      } catch (error) {
        this.deps.log(`todo tick failed: ${(error as Error).message}`);
      }
    }
  }

  /**
   * 换过时区的话（启动时也看一次），周期提醒的下一次改到新时区的当地钟点（plan.md「时区和夏令时」）；一次性的是绝对时刻，不动。
   */
  private rezone(): void {
    // 名字和差几小时都要看：有的进程里名字先变、钟点还是旧的
    const zone = `${Intl.DateTimeFormat().resolvedOptions().timeZone} ${this.now().getTimezoneOffset()}`;
    if (zone === this.zone) return;
    for (const t of this.store.todos.dueTriggers(FAR)) {
      if (t.kind !== 'recurring' || !t.rule) continue;
      const next = rezoned(t.rule, new Date(t.nextFireAt!), t.activeFrom, t.activeTo).toISOString();
      if (next !== t.nextFireAt) this.deps.publish(this.store.todos.reschedule(t.id, next).events);
    }
    this.zone = zone;
  }

  /** 交给手机的这次提醒等了 12 小时都没发出去（P6-05）：改记成错过，和睡过头的一起合成汇总、列在「错过的提醒」。 */
  undelivered(subject: string): void {
    const [, triggerId, fireAt] = /^delivery:todo:([^:]+):(.+)$/.exec(subject) ?? [];
    if (triggerId && fireAt) this.store.todos.missFire(triggerId, fireAt);
  }

  private advanceDue(now: Date): void {
    for (const t of this.store.todos.dueTriggers(now.toISOString())) {
      const todo = this.store.todos.get(t.todoId);
      if (!todo || !OPEN_TODO_STATUSES.includes(todo.status)) {
        this.store.todos.advance({ triggerId: t.id, fireAt: null, status: 'pending', nextFireAt: null });
        continue;
      }
      const r = dueFire({ kind: t.kind, rule: t.rule, activeFrom: t.activeFrom, activeTo: t.activeTo, nextFireAt: new Date(t.nextFireAt!) }, now);
      this.store.todos.advance({ triggerId: t.id, fireAt: r.latest?.toISOString() ?? null, status: r.missed ? 'missed' : 'pending', nextFireAt: r.next?.toISOString() ?? null });
    }
  }

  /** 等投的一条条交给投递：一条出错记日志、下次再试，不挡后面的；投递还没起来就留着下次投。 */
  private dispatch(): void {
    const delivery = this.deps.delivery();
    if (!delivery) return;
    for (const fire of this.store.todos.pendingFires()) {
      try {
        this.deliver(fire, delivery);
      } catch (error) {
        this.deps.log(`todo reminder ${fire.triggerId}@${fire.fireAt} failed: ${(error as Error).message}`);
      }
    }
  }

  private deliver(fire: TodoFireRecord, delivery: Pick<DeliveryService, 'remind'>): void {
    const todo = this.store.todos.get(fire.todoId);
    // 等投期间已经了结（或删了）的：标掉，不投
    if (!todo || !OPEN_TODO_STATUSES.includes(todo.status)) return void this.deps.publish(this.store.todos.markFires([fire], 'delivered'));
    const key = `todo:${fire.triggerId}:${fire.fireAt}`;
    const body = reminderBody(todo, new Date(fire.fireAt), this.now());
    delivery.remind({ key, workspaceId: todo.workspaceId, sessionId: null, title: '到点提醒', body }, false, todo.originConversationId, this.rings(fire.triggerId));
    this.deps.publish(this.store.todos.markFires([fire], 'delivered'));
    // 群提醒在标完之后发：发群出错也不会让这一次重投、群里收到两遍
    if (todo.notify === 'group' && todo.originConversationId) {
      try {
        this.deps.toConversation(todo.originConversationId, { title: '到点提醒', tone: 'info', lines: [body], buttons: [] }, key);
      } catch (error) {
        this.deps.log(`todo group reminder ${key} failed: ${(error as Error).message}`);
      }
    }
  }

  /** 错过超过 12 小时的合成一条：一条待办只出现一次；里面有标了重要的才打扰你，重要且已过截止的排最前。不打扰的在待办页「错过的提醒」看。 */
  private summarizeMissed(now: Date): void {
    const fires = this.store.todos.missedFires();
    if (!fires.length) return;
    const delivery = this.deps.delivery();
    if (!delivery) return;
    const counts = new Map<string, number>();
    for (const f of fires) counts.set(f.todoId, (counts.get(f.todoId) ?? 0) + 1);
    const todos = [...counts.keys()].map((id) => this.store.todos.get(id)).filter((t): t is TodoRecord => t !== undefined);
    const overdue = (t: TodoRecord) => t.importance === 3 && t.dueAt !== null && new Date(t.dueAt) < now;
    const important = (t: TodoRecord) => t.importance === 3;
    const rank = (t: TodoRecord) => (overdue(t) ? 0 : important(t) ? 1 : 2);
    const sorted = [...todos].sort((a, b) => rank(a) - rank(b));
    const mark = (t: TodoRecord) => (overdue(t) ? '【重要，已过截止】' : important(t) ? '【重要】' : '');
    const lines = sorted.map((t) => `${mark(t)}${t.title}${counts.get(t.id)! > 1 ? `（错过 ${counts.get(t.id)} 次）` : ''}`);
    const personal = personalSpaceOf(this.store);
    // 键跟着最近错过的那一次走：发出去了、还没记账就被结束的，重开后是同一个键，不再说一遍
    const last = fires.at(-1)!;
    delivery.remind({ key: `todo-missed:${last.triggerId}:${last.fireAt}`, workspaceId: personal?.id ?? sorted[0]?.workspaceId ?? '', sessionId: null, title: '错过的提醒', body: lines.join('\n') }, !sorted.some(important));
    this.deps.publish(this.store.todos.markFires(fires, 'summarized'));
  }

  // ---- 协调助手的待办工具：个人空间那一轮（project 为 null）管全部，项目主对话那一轮只管那个项目的 ----

  /** todo_add：记在个人空间（或这个项目名下），来源记成协调助手；结果带宿主写好的回执。 */
  toolAdd(args: TodoAddArgs, mayAdd: boolean, sessionId: string | null = null, project: string | null = null): { id: string; version: number; receipt: string } | { applied: false; ask: string; note: string } {
    if (!mayAdd) return { applied: false, ask: `要记一条待办「${args.title}」吗？`, note: ASK_OWNER };
    const home = project ? this.store.tasks.getWorkspace(project) : personalSpaceOf(this.store);
    if (!home) throw new CodedError('unavailable', project ? '这个项目已经不在了' : '个人空间还没建好');
    const task = project && args.taskId ? this.linkable(args.taskId, project) : null;
    const now = this.now();
    if (args.remindAt && args.repeat) throw new CodedError('bad_request', 'remindAt 和 repeat 只给一个');
    const rule = args.repeat ? ruleOf(args.repeat) : null;
    const problem = rule && recurrenceProblem(rule);
    if (problem) throw new CodedError('bad_request', `repeat 不对：${problem}`);
    const at = args.remindAt ? this.futureMinute(args.remindAt, now) : null;
    const dueAt = args.dueAt ? this.minute(args.dueAt) : null;
    const base = { title: args.title, plannedOn: args.plannedOn ?? null, dueAt, importance: (args.importance ?? 2) as 2 | 3 };
    const capture: Capture = at || rule ? { kind: 'remind', ...base, at, rule, notify: 'me' } : { kind: 'note', ...base };
    const todo = this.create(capture, home.id, 'assistant', null, null, args.note ?? null, task);
    const tail = project ? `${task ? linkedText(todo) : ''}要记成个人的，说一声。` : undefined;
    return { id: todo.id, version: todo.version, receipt: captureReceipt(capture, placeOf(home), now, tail) + this.heldNote(todo, now, 'reply', sessionId) };
  }

  /** 能挂待办的任务：在这个项目里、还没结束。别的项目的和不存在的回同一句。 */
  private linkable(ref: string, project: string): string {
    const task = taskInProject(this.store, ref, project);
    if (!task || task.kind === 'conversation') throw new CodedError('not_found', `这个项目里没有任务 ${ref}`);
    if (TASK_ENDED.has(task.status)) throw new CodedError('bad_request', `任务 #${taskRef(task.id)} 已经结束了，挂不上去`);
    return task.id;
  }

  /**
   * todo_update。mayEdit：这一轮是他本人的话或任务事件开的（宿主判），不是就什么都不改、问他。mayConfirm：这一轮是你本人直接说的、到这时只用过待办工具（宿主判）。
   * 完成、取消、要你验收改成不要都会了结或放过验收：不是你本人那一轮就不改，返回给你看的一句问话；改成了宿主在对话里点名说一句。
   */
  toolUpdate(args: TodoUpdateArgs, { mayEdit, mayConfirm }: { mayEdit: boolean; mayConfirm: boolean }, sessionId: string | null, runId: string | null = null, project: string | null = null): ToolUpdateResult {
    const todo = this.store.todos.get(args.id);
    if (!todo || !this.visibleFrom(todo, project)) throw new CodedError('not_found', '没有这条待办');
    if (args.repeat || args.stopRemind) return this.toolReminder(todo, args, mayConfirm, sessionId, runId, project);
    const settling = settlingOf(args, todo);
    // 带周期提醒的改完成：说不清是今天这次还是以后都不用（监督复审 3d3b85e 第 A 条），不改、问他
    const recurring = settling === 'done' ? this.liveRecurring(todo.id) : undefined;
    if (recurring) {
      return {
        applied: false,
        ask: `「${todo.title}」是${recurrenceText(recurring.rule!)} 的周期提醒。是今天这次做完了，还是以后都不用提醒了？`,
        note: '把 ask 原样问他。今天这次做完了就不用改；以后都不用提醒了用 stopRemind（同样要他这一轮亲口说）。',
      };
    }
    if (settling && !mayConfirm) return { applied: false, ask: SETTLE_ASK[settling](todo.title), note: ASK_OWNER };
    if (!mayEdit) return { applied: false, ask: `要改待办「${todo.title}」吗？`, note: ASK_OWNER };
    if (todo.version !== args.version) return this.stale(todo, args, project);
    const now = this.now();
    const { id, version: _version, remindAt, todayOrder, pinned, dueAt, taskId, ...fields } = args;
    const patch: TodoPatch = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    if (dueAt !== undefined) patch.dueAt = dueAt === null ? null : this.minute(dueAt).toISOString();
    const task = project && taskId ? this.linkable(taskId, project) : null;
    if (task) patch.linkedTaskId = task;
    if (pinned !== undefined) patch.pinnedRank = pinned ? (todo.pinnedRank ?? this.nextPin()) : null;
    // 工具延期也记下原来的计划日
    if (args.status === 'postponed' && args.plannedOn !== undefined && args.plannedOn !== todo.plannedOn) patch.postponedFrom = todo.plannedOn ?? todo.postponedFrom;
    const again = remindAt ? this.futureMinute(remindAt, now) : null;
    let record = todo;
    let reminder = '';
    const reopening = !OPEN_TODO_STATUSES.includes(todo.status) && args.status !== undefined && OPEN_TODO_STATUSES.includes(args.status);
    // 重新打开和了结一样只认他本人那一轮（settlingOf 里的 reopen，不是就在上面问他）
    if (reopening) {
      reminder = this.reopen(todo, patch, now);
      record = this.store.todos.get(todo.id)!;
    } else if (Object.keys(patch).length) record = this.update(todo, patch);
    if (again) this.deps.publish(this.store.todos.remindAgain(id, again.toISOString()).events);
    // 改了计划日、没另给提醒时间：提醒跟着走（和「推到后天」一样）
    const moved = !again && !settling && record.plannedOn && record.plannedOn !== todo.plannedOn && (args.status === 'postponed' || todo.plannedOn !== null);
    if (moved) this.moveReminder(todo, record.plannedOn!, now);
    const held = again || moved ? this.heldNote(record, now, 'reply', sessionId) : '';
    if (todayOrder) this.deps.publish(this.store.todos.setDayPlan(localDate(now), todayOrder));
    if (settling) {
      this.store.audit.append('assistant', 'todo.confirmed_by_user_round', id, settling);
      // 了结只认你本人那一轮（群里的话不算）：对话接着群时这一轮是你在桌面上说的，回执同样只留桌面
      if (sessionId) this.reply(sessionId, SETTLE_DONE[settling](todo.title, reminder), this.store.channels.conversationOfMainSession(sessionId)?.kind === 'group');
    }
    return { applied: true, id, version: record.version, receipt: this.stateText(record, now) + (task ? linkedText(record) : '') + held };
  }

  /**
   * todo_update 的 repeat（换掉周期提醒的时间）和 stopRemind（不用再提醒了）：只认你本人那一轮，改成了宿主在对话里点名说一句。
   * 停提醒：周期的整条取消（待办页能重新打开），一次性的只停提醒、待办留着。
   */
  private toolReminder(todo: TodoRecord, { id: _id, version, repeat, stopRemind, ...rest }: TodoUpdateArgs, mayConfirm: boolean, sessionId: string | null, runId: string | null, project: string | null): ToolUpdateResult {
    if (Object.values(rest).some((v) => v !== undefined) || (repeat && stopRemind)) throw new CodedError('bad_request', 'repeat、stopRemind 一次只给一个，也不和别的改动一起给');
    if (!OPEN_TODO_STATUSES.includes(todo.status)) throw new CodedError('conflict', `「${todo.title}」已经了结了，要改提醒先重新打开`);
    const rule = repeat ? ruleOf(repeat) : null;
    const problem = rule && recurrenceProblem(rule);
    if (problem) throw new CodedError('bad_request', `repeat 不对：${problem}`);
    const now = this.now();
    const ask = (text: string, note: string): ToolUpdateResult => ({ applied: false, ask: text, note });
    if (!mayConfirm) return ask(rule ? `要把「${todo.title}」改成${recurrenceText(rule)} 提醒吗？` : `「${todo.title}」以后都不用提醒了，对吗？`, ASK_OWNER);
    const recurring = this.liveRecurring(todo.id);
    const once = this.store.todos.triggersOf(todo.id).find((t) => t.kind === 'once' && t.nextFireAt !== null);
    if (stopRemind && !recurring && !once) return ask(`「${todo.title}」现在没有要响的提醒，什么都没改。是要把这条待办取消吗？`, ASK_OWNER);
    const same = this.sameTitle(todo, sessionId, runId, now, project);
    if (same) return ask(same, '说的是哪一条要他挑：把 ask 原样问他，不要自己选；他挑了，在那一轮再改。');
    if (todo.version !== version) return this.stale(todo, { version }, project);
    const held = this.heldFires(todo.id);
    let text: string;
    if (rule) {
      const next = nextFire(rule, now, recurring?.activeFrom, recurring?.activeTo);
      if (!next) throw new CodedError('bad_request', '这样改以后没有要响的了');
      this.deps.publish(this.store.todos.resetReminders(todo.id, { rule, nextFireAt: next.toISOString() }).events);
      const from = recurring ? `从${recurrenceText(recurring.rule!)} 改成${recurrenceText(rule)}` : `改成${recurrenceText(rule)}`;
      const dropped = once ? `原来 ${whenText(new Date(once.nextFireAt!), now)} 那一次不再响。` : '';
      const late = held.length ? `${held.map((d) => whenText(d, now)).join('、')} 那一次正压在免打扰里，结束时还会补响。` : '';
      text = `按你说的，「${todo.title}」的提醒${from}，下次 ${whenText(next, now)}。${dropped}${late}不对就直接说。${this.heldNote(todo, now, 'reply', sessionId)}`;
    } else if (recurring) {
      this.update(todo, { status: 'cancelled' });
      text = `按你说的，「${todo.title}」不再提醒了：${recurrenceText(recurring.rule!)} 的周期提醒停掉，这条待办也取消了。要恢复，在待办页这一条点「重新打开」，或者直接说。`;
    } else {
      this.deps.publish(this.store.todos.resetReminders(todo.id, null).events);
      this.store.focus.resolveMatching(this.store.todos.triggersOf(todo.id).map((t) => `todo:${t.id}:`));
      text = `按你说的，「${todo.title}」${whenText(new Date(once!.nextFireAt!), now)} 不提醒了；待办还留着${todo.dueAt ? `，截止还是 ${whenText(new Date(todo.dueAt), now)}` : ''}。不对就直接说。`;
    }
    this.store.audit.append('assistant', rule ? 'todo.repeat_by_user_round' : 'todo.stop_remind_by_user_round', todo.id, 'ok');
    if (sessionId) this.reply(sessionId, text, this.store.channels.conversationOfMainSession(sessionId)?.kind === 'group');
    return { applied: true, id: todo.id, version: this.store.todos.get(todo.id)!.version, receipt: text };
  }

  /**
   * 标题一模一样、都在提醒的不止一条：助手可能挑错，先问他要哪一条。问过一次，他答了的那一轮（不是同一轮）就照挑的办。
   * 没有别的同名的返回 null。项目对话里只看这个项目的：别处有同名的也不说出来。
   */
  private sameTitle(todo: TodoRecord, sessionId: string | null, runId: string | null, now: Date, project: string | null): string | null {
    const same = this.openFrom(project).filter((t) => t.title === todo.title && this.nextTrigger(t.id) && this.visibleFrom(t, project));
    if (same.length < 2) return null;
    const key = `${sessionId}:${todo.title}`;
    const asked = this.askedWhich.get(key);
    if (asked !== undefined && asked !== runId) return this.askedWhich.delete(key), null;
    this.askedWhich.set(key, runId);
    const when = same.map((t) => this.repeatText(t.id) ?? whenText(this.nextRemind(t.id)!, now));
    return `叫「${todo.title}」的提醒有 ${same.length} 条：${when.join('；')}。说的是哪一条？`;
  }

  /** 已经到点、正被免打扰压着的那几次的时刻。 */
  private heldFires(todoId: string): Date[] {
    const keys = this.store.todos.triggersOf(todoId).map((t) => `todo:${t.id}:`);
    return this.store.focus.held().flatMap((d) => {
      const key = d.resolvedAt === null ? keys.find((k) => d.matterKey.startsWith(k)) : undefined;
      return key ? [new Date(d.matterKey.slice(key.length))] : [];
    });
  }

  /** todo_list：没了结的待办（个人空间看全部，项目里只看这个项目的，时刻是本机时间）和宿主按这些排好的今天的次序（全的）。 */
  toolList(project: string | null = null): { today: string; todos: ToolTodo[] } {
    const open = this.openFrom(project);
    return { today: this.todayText(open, this.now()), todos: open.map((t) => this.toolTodo(t, project)) };
  }

  /** 版本对不上（列出来以后别处改过）：不改，把现在的版本和内容给回去，助手不用再列一遍。他这次要改备注、下一步的，现在写着什么也带上，免得盖掉。 */
  private stale(todo: TodoRecord, args: Pick<TodoUpdateArgs, 'version' | 'note' | 'nextStep'>, project: string | null): ToolUpdateResult {
    this.store.audit.append('assistant', 'todo.version_conflict', todo.id, `sent:${args.version} now:${todo.version}`);
    const current = { ...this.toolTodo(todo, project), ...(args.note !== undefined ? { note: todo.note } : {}), ...(args.nextStep !== undefined ? { nextStep: todo.nextStep } : {}) };
    return { applied: false, reason: '没改：这条待办列出来以后在别处改过，current 是它现在的样子。', current, note: '对着 current 看他要的改动还合不合适：合适就用 current.version 再改一次，不用重新列；拿不准就告诉他现在是什么样，问他。' };
  }

  private toolTodo({ id, version, title, status, plannedOn, dueAt, importance, needsConfirm, waitingOn, pinnedRank, linkedTaskId }: TodoRecord, project: string | null): ToolTodo {
    const local = (iso: string | null) => (iso ? localMinute(new Date(iso)) : null);
    return {
      id,
      version,
      title,
      status,
      plannedOn,
      dueAt: local(dueAt),
      importance,
      needsConfirm,
      waitingOn,
      pinned: pinnedRank !== null,
      nextRemind: local(this.nextRemind(id)?.toISOString() ?? null),
      repeat: this.repeatText(id),
      ...(project && linkedTaskId ? { taskId: linkedTaskId } : {}),
    };
  }

  /** 本机时间写法 → 时刻；写法对但没有这一天的报错。 */
  private minute(text: string): Date {
    const at = parseLocalMinute(text);
    if (!at) throw new CodedError('bad_request', `没有这个时刻：${text}（写成本机时间 YYYY-MM-DD HH:MM）`);
    return at;
  }

  /** 提醒的时刻要晚于现在：过去的会直接进错过汇总或马上响，等于吞掉或打错。 */
  private futureMinute(text: string, now: Date): Date {
    const at = this.minute(text);
    if (at <= now) throw new CodedError('bad_request', `提醒时间 ${text} 已经过了，现在是 ${nowText(now)}`);
    return at;
  }

  private nextPin(): number {
    return Math.max(0, ...this.store.todos.allOpen().map((t) => t.pinnedRank ?? 0)) + 1;
  }

  /** 改完以后这条是什么样（给协调助手照着回）。 */
  private stateText(todo: TodoRecord, now: Date): string {
    const parts = [TODO_STATUS_TEXT[todo.status] ?? todo.status];
    // 了结了的只写到状态
    if (!OPEN_TODO_STATUSES.includes(todo.status)) return `改好了：「${todo.title}」，${parts[0]}。`;
    if (todo.pinnedRank !== null) parts.push('置顶');
    if (todo.plannedOn) parts.push(`${dayText(todo.plannedOn, now)}做`);
    if (todo.dueAt) parts.push(`截止 ${whenText(new Date(todo.dueAt), now)}`);
    const next = this.nextRemind(todo.id);
    parts.push(next ? `下次 ${whenText(next, now)} 提醒` : '没设提醒');
    return `改好了：「${todo.title}」，${parts.join('，')}。`;
  }

  /** 个人空间看得到全部待办，项目对话里只看得到那个项目名下的。 */
  private visibleFrom(todo: TodoRecord, project: string | null): boolean {
    return project ? todo.workspaceId === project : this.store.tasks.getWorkspace(todo.workspaceId) !== undefined;
  }

  private openFrom(project: string | null): TodoRecord[] {
    return project ? this.store.todos.openOf(project) : this.store.todos.allOpen();
  }

  // ---- 待办页（你本人在桌面点的） ----

  /**
   * 待办页：每条没了结的恰好落在一栏。等你确认的单列（页面放在今天顶上）；今天这一份按领域层的规则；
   * 等别人的、暂缓的（延期没有计划日）是「先放着」；其余都是以后哪天的，进「接下来」，按最早的日子排。
   * 另给最近 14 天了结的，和最近 30 天错过的提醒。
   */
  board(): TodoBoard {
    const now = this.now();
    const open = this.store.todos.allOpen();
    const view = new BoardView(this.store, now, (id) => this.nextRemind(id), (id) => this.liveRecurring(id), (t) => this.heldOnBoard(t, now));
    const ordered = this.todayOrder(open, now);
    const inToday = new Set(ordered.map((o) => o.id));
    const byId = new Map(open.map((t) => [t.id, t]));
    const rest = open.filter((t) => !inToday.has(t.id) && t.status !== 'waiting_confirm');
    const parked = (t: TodoRecord) => t.status === 'waiting_others' || (t.status === 'postponed' && t.plannedOn === null);
    const ago = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
    return {
      dateText: dayText(localDate(now), now),
      today: ordered.map((o) => view.item(byId.get(o.id)!, o.reasons)),
      confirm: open.filter((t) => t.status === 'waiting_confirm').map((t) => view.item(t)),
      upcoming: rest
        .filter((t) => !parked(t))
        .map((t) => ({ t, at: this.firstDate(t) }))
        .sort((a, b) => a.at - b.at)
        .map((r) => view.item(r.t)),
      parked: rest
        .filter(parked)
        .sort((a, b) => b.importance - a.importance || a.createdAt.localeCompare(b.createdAt))
        .map((t) => view.item(t)),
      closed: this.store.todos.closedSince(ago(CLOSED_DAYS), CLOSED_LIMIT).map((t) => view.item(t)),
      missed: view.missed(this.store.todos.missedSince(ago(30))),
    };
  }

  /** 项目页「这个项目的待办」（只读）：今天这一份在前（宿主的次序和依据），其余没了结的按最早的日子排。 */
  ofProject(workspaceId: string): TodoOfProject {
    const now = this.now();
    const open = this.store.todos.openOf(workspaceId);
    const view = new BoardView(this.store, now, (id) => this.nextRemind(id), (id) => this.liveRecurring(id), (t) => this.heldOnBoard(t, now));
    const ordered = this.todayOrder(open, now);
    const inToday = new Set(ordered.map((o) => o.id));
    const byId = new Map(open.map((t) => [t.id, t]));
    const rest = open
      .filter((t) => !inToday.has(t.id))
      .map((t) => ({ t, at: this.firstDate(t) }))
      .sort((a, b) => a.at - b.at || a.t.createdAt.localeCompare(b.t.createdAt));
    return { today: ordered.map((o) => view.item(byId.get(o.id)!, o.reasons)), rest: rest.map((r) => view.item(r.t)) };
  }

  /** 接下来那一栏按最早的日子排：计划日、截止、下次提醒里最早的（进这一栏的都有以后的计划日或提醒）。 */
  private firstDate(t: TodoRecord): number {
    const [y, m, d] = (t.plannedOn ?? '').split('-').map(Number);
    const days = [t.plannedOn ? new Date(y!, m! - 1, d!).getTime() : null, t.dueAt ? Date.parse(t.dueAt) : null, this.nextRemind(t.id)?.getTime() ?? null].filter((x): x is number => x !== null);
    return days.length ? Math.min(...days) : Number.POSITIVE_INFINITY;
  }

  /** 快速输入（零模型）：「提醒我…」「记一下…」照对话里的认法；只写了一件事的按「记一下」记。时间认不准的不记，不猜。 */
  add(text: string): { added: boolean; receipt: string } {
    const personal = personalSpaceOf(this.store);
    if (!personal) throw new CodedError('unavailable', '个人空间还没建好');
    const now = this.now();
    // 只管记新的：对得上已有待办的改法（做完了、推到明天、暂缓）和「今天先做什么」不记
    const command = parseTodoCommand(text, now);
    const existing = command !== null && command !== 'ambiguous' && (command.op === 'today' || (command.op === 'first' ? matchFirst : matchAll)(this.store.todos.allOpen(), command.query).length > 0);
    if (existing) return { added: false, receipt: '这里只记新的。要改已有的，点那条上的按钮，或在对话里说。' };
    const first = captureTodo(text, now);
    // 没认出来的：说了「提醒我 / 记一下」的不再兜底（不然「记一下」三个字会记成一条）；光一句像改已有的、又对不上的，不猜
    if (first === null && CAPTURE_HEAD.test(text)) return { added: false, receipt: '没认出来，没记。写成「提醒我 + 时间 + 事」或「记一下 + 事」。' };
    if (first === null && command !== null) return { added: false, receipt: '没找到这条待办。要记成新的，前面加「记一下」。' };
    const capture = first === null ? captureTodo(`记一下${text}`, now) : first;
    if (capture === 'ambiguous' && advancePassed(text, now)) return { added: false, receipt: '提前以后的时间已经过去了，没记。要提醒就说以后的时间，或者少提前一点。' };
    if (capture === 'ambiguous' && saysPastTime(text, now)) return { added: false, receipt: '这个时间已经过去了，没记。要提醒就说以后的时间（例如「明天下午三点提醒我交报告」）。' };
    if (capture === 'ambiguous') return { added: false, receipt: '时间说得不够准，没记。换个说法（例如「明天下午三点提醒我交报告」），或在个人空间的对话里说。' };
    if (capture === null) return { added: false, receipt: '没认出来，没记。写成「提醒我 + 时间 + 事」或「记一下 + 事」。' };
    const todo = this.create(capture, personal.id, 'desk', null, null);
    this.store.audit.append('desktop', 'todo.add', todo.id, 'ok');
    return { added: true, receipt: captureReceipt(capture, placeOf(personal), now, '') + this.heldNote(todo, now, 'page', null) };
  }

  /**
   * 待办页上的一个操作（你本人点的，了结不用再问；点错了重新打开，还没到点的提醒会接回去）。
   * 周期提醒没有「完成」：今天这次做了点「这次做了」，不用再提醒点「停掉」（= 取消）。等你确认的「还没好」放回今天。
   */
  act({ todoId, expectedVersion, action, at, to }: { todoId: string; expectedVersion: number; action: TodoAction; at?: string | undefined; to?: string | undefined }): { receipt: string } {
    const todo = this.store.todos.get(todoId);
    if (!todo) throw new CodedError('not_found', '没有这条待办');
    if (todo.version !== expectedVersion) throw new CodedError('conflict', '这条待办刚被改过，页面已经刷新，再看一眼');
    const open = OPEN_TODO_STATUSES.includes(todo.status);
    if (open === (action === 'reopen')) throw new CodedError('bad_request', open ? '这条还没了结' : '这条已经了结了，先重新打开');
    const now = this.now();
    const receipt = this.actOn(todo, action, now, at, to);
    this.store.audit.append('desktop', `todo.${action}`, todo.id, 'ok');
    return { receipt };
  }

  /** 「还没好」以后它落在哪（按今天这一份的规则说实话）。 */
  private placeAfter(todo: TodoRecord, now: Date): string {
    if (this.todayOrder([todo], now).length) return '放回今天的单子了';
    if (todo.plannedOn) return `放回去了，排在 ${dayText(todo.plannedOn, now)}`;
    const next = this.nextRemind(todo.id);
    return next ? `放回去了，${whenText(next, now)} 提醒` : '放回去了';
  }

  private actOn(todo: TodoRecord, action: TodoAction, now: Date, at: string | undefined, to: string | undefined): string {
    const recurring = this.liveRecurring(todo.id);
    switch (action) {
      case 'done':
        // 带周期提醒的等你确认：确认的是这一次，回到待办、提醒照旧（监督复审 718d013 第 4 条）
        if (recurring && todo.status === 'waiting_confirm') {
          this.update(todo, { status: 'todo' });
          return `好，「${todo.title}」这次确认了，回到待办；${recurrenceText(recurring.rule!)} 的提醒照旧，下次 ${whenText(new Date(recurring.nextFireAt!), now)}。`;
        }
        if (recurring) throw new CodedError('bad_request', `「${todo.title}」是${recurrenceText(recurring.rule!)} 的周期提醒，没有完成；不用再提醒就点「停掉」`);
        this.update(todo, { status: 'done' });
        return `好，「${todo.title}」标成完成了；提醒也停了。`;
      case 'cancel':
        this.update(todo, { status: 'cancelled' });
        return recurring ? `好，「${todo.title}」停掉了，以后不再提醒。` : `好，「${todo.title}」取消了；提醒也停了。`;
      case 'reopen':
        return `好，「${todo.title}」重新打开了。${this.reopen(todo, { status: 'todo' }, now)}`;
      case 'done_once':
        if (!recurring) throw new CodedError('bad_request', `「${todo.title}」没有周期提醒`);
        return this.doneToday(todo, recurring, now);
      case 'not_yet':
        if (todo.status !== 'waiting_confirm') throw new CodedError('bad_request', `「${todo.title}」不在等你确认`);
        return `好，「${todo.title}」${this.placeAfter(this.update(todo, { status: 'todo' }), now)}。要再交办，在「更多」里。`;
      case 'snooze':
        return this.apply(todo, { op: 'snooze', query: todo.title, at: this.futureMinute(at!, now) }, now) + this.heldNote(todo, now, 'page', null);
      case 'postpone':
        if (to! < localDate(now)) throw new CodedError('bad_request', `${dayText(to!, now)}已经过了`);
        return this.apply(todo, { op: 'postpone', query: todo.title, to: to! }, now) + this.heldNote(todo, now, 'page', null);
      case 'pause':
        return this.apply(todo, { op: 'postpone', query: todo.title, to: null }, now);
      case 'ring':
      case 'no_ring': {
        const trigger = this.nextTrigger(todo.id);
        if (!trigger) throw new CodedError('bad_request', `「${todo.title}」没有还会响的提醒`);
        return this.setRing(todo, trigger, action === 'ring', now, null);
      }
      case 'pin': {
        const pinned = this.update(todo, { pinnedRank: todo.pinnedRank ?? this.nextPin() });
        // 按实际效果说：进了今天的排最前；延期到以后的、等别人的到回到今天时才排最前
        if (this.todayOrder([pinned], now).length) return `好，「${todo.title}」置顶了，排到今天最前。`;
        if (pinned.status === 'postponed' && pinned.plannedOn) return `好，「${todo.title}」置顶了。它延期到 ${dayText(pinned.plannedOn, now)}，到那天排最前。`;
        return `好，「${todo.title}」置顶了，回到今天的单子时排最前。`;
      }
      case 'unpin':
        this.update(todo, { pinnedRank: null });
        return `好，「${todo.title}」不再置顶。`;
    }
  }

  /**
   * 交办：从一条待办在项目里起任务（startTask 就是新建任务那个入口，同一套校验），记下关联、改成进行中。
   * 关联的任务还在做的不再交办；做完、失败、叫停了的可以重新交办（关联换成新任务）。
   */
  async delegate(
    args: { todoId: string; expectedVersion: number; workspaceId: string; goal: string; idempotencyKey: string },
    startTask: (input: { rootPath: string; goal: string; idempotencyKey: string; checkConfirmed: boolean }) => Promise<{ task: { id: string; title: string } }>,
  ): Promise<{ receipt: string; taskId: string }> {
    const todo = this.store.todos.get(args.todoId);
    if (!todo) throw new CodedError('not_found', '没有这条待办');
    if (todo.version !== args.expectedVersion) throw new CodedError('conflict', '这条待办刚被改过，页面已经刷新，再看一眼');
    if (!OPEN_TODO_STATUSES.includes(todo.status)) throw new CodedError('bad_request', '这条已经了结了');
    const linked = todo.linkedTaskId ? this.store.tasks.getTask(todo.linkedTaskId) : undefined;
    if (linked && !TASK_ENDED.has(linked.status)) throw new CodedError('bad_request', `已经交办了：任务「${linked.title}」还在做`);
    const project = this.store.tasks.getWorkspace(args.workspaceId);
    if (!project || project.kind !== 'project') throw new CodedError('bad_request', '只能交办到项目');
    const { task } = await startTask({ rootPath: project.rootPath, goal: args.goal, idempotencyKey: args.idempotencyKey, checkConfirmed: false });
    // 建任务时 await 过：按现在的版本改（关联已经是这个任务的，是重复提交）
    const current = this.store.todos.get(todo.id);
    const closed = current !== undefined && !OPEN_TODO_STATUSES.includes(current.status);
    // 建任务的时候他把这条了结了：只记下关联，不改回进行中
    if (current && current.linkedTaskId !== task.id) this.update(current, closed ? { linkedTaskId: task.id } : { linkedTaskId: task.id, status: 'doing' });
    this.store.audit.append('desktop', 'todo.delegate', todo.id, task.id);
    if (!current || closed) {
      const how = !current ? '删了' : current.status === 'done' ? '标成完成了' : '取消了';
      return { taskId: task.id, receipt: `交给项目「${project.name}」了：任务「${task.title}」。交办的时候这条待办已经${how}，没有改回来；任务照常在做，不要的话到任务页停掉。` };
    }
    const after = todo.needsConfirm ? '做成了这条进「等你确认」，由你点完成。' : '做成了这条跟着完成。';
    return { taskId: task.id, receipt: `交给项目「${project.name}」了：任务「${task.title}」。${after}` };
  }

  // ---- 交办的任务 ----

  /** 任务页反查：从哪几条待办交办出来的（只给桌面任务页）。 */
  ofTask(taskId: string): TodoOfTask[] {
    return this.store.todos.ofTask(taskId).map((t) => ({ id: t.id, title: t.title, statusText: TODO_STATUS_TEXT[t.status] ?? t.status }));
  }

  onEvents(events: PersistentEvent[]): void {
    for (const event of events) if (event.type === 'task.status_changed' && event.payload.to === 'succeeded') this.taskDone(this.store.todos.ofTask(event.aggregateId));
  }

  /** 任务做成了、还没记到待办上就被结束的，启动时补上。做成以后他又动过的（比如重新打开）不算。 */
  private catchUp(): void {
    this.taskDone(
      this.store.todos.allOpen().filter((todo) => {
        const task = todo.linkedTaskId ? this.store.tasks.getTask(todo.linkedTaskId) : undefined;
        return task?.status === 'succeeded' && todo.updatedAt <= task.updatedAt;
      }),
    );
  }

  /** 交办的任务做成了，它的待办跟着走。 */
  private taskDone(todos: TodoRecord[]): void {
    try {
      for (const todo of todos) {
        if (!OPEN_TODO_STATUSES.includes(todo.status) || todo.status === 'waiting_confirm') continue;
        // 要你验收的不因为助手做成了就完成（Willem 12-18 第 1 条）；带周期提醒的永远不标完成，
        // 不用验收的回到待办、提醒照旧（监督复审 718d013 第 4 条）
        const recurring = this.liveRecurring(todo.id) !== undefined;
        this.update(todo, { status: todo.needsConfirm ? 'waiting_confirm' : recurring ? 'todo' : 'done' });
      }
    } catch (error) {
      this.deps.log(`todo task link failed: ${(error as Error).message}`);
    }
  }
}

/** 说的词对上的待办：标题相等的；没有相等的，就是标题里连续的一段且不少于 2 个字的（监督 12-18 定）。 */
export function matchAll(todos: TodoRecord[], query: string): TodoRecord[] {
  const exact = todos.filter((t) => t.title === query);
  if (exact.length || query.length < MIN_MATCH) return exact;
  return todos.filter((t) => t.title.includes(query));
}

/** 对上恰好一条才给（对不上、对上多条都返回 undefined）。 */
export function matchOne(todos: TodoRecord[], query: string): TodoRecord | undefined {
  const found = matchAll(todos, query);
  return found.length === 1 ? found[0] : undefined;
}

/** 挂到任务上以后回执里那一句（只写编号，任务标题可能是助手拟的）。 */
const linkedText = (todo: TodoRecord) => `挂在任务 #${taskRef(todo.linkedTaskId!)} 上，它做成后这条${todo.needsConfirm ? '变成「等你确认」' : '跟着完成'}。`;
const placeOf = (w: WorkspaceRecord) => (w.kind === 'personal' ? '个人待办' : `项目「${w.name}」的待办里`);

/** 工具交来的周期（可选字段带 undefined）→ 领域层的规则。 */
function ruleOf({ every, at, weekday, monthday }: NonNullable<TodoAddArgs['repeat']>): Recurrence {
  return { every, at, ...(weekday === undefined ? {} : { weekday }), ...(monthday === undefined ? {} : { monthday }) };
}

type Settling = 'done' | 'cancelled' | 'no_confirm' | 'reopen';

/** 会了结这条、或放过验收的改法（只认你本人那一轮）：完成、取消、要验收改成不要。 */
function settlingOf(args: TodoUpdateArgs, todo: TodoRecord): Settling | null {
  if (args.status === 'done' && todo.status !== 'done') return 'done';
  if (args.status === 'cancelled' && todo.status !== 'cancelled') return 'cancelled';
  if (args.needsConfirm === false && todo.needsConfirm) return 'no_confirm';
  // 了结的改回没了结：会把停掉的提醒接回去，和了结一样只认他本人（监督复审 0bddd95 第 1 条）
  if (!OPEN_TODO_STATUSES.includes(todo.status) && args.status !== undefined && OPEN_TODO_STATUSES.includes(args.status)) return 'reopen';
  return null;
}

/** 没改时给你看的问话（协调助手原样问）。 */
const SETTLE_ASK: Record<Settling, (title: string) => string> = {
  done: (t) => `要把「${t}」标成完成吗？`,
  cancelled: (t) => `要取消「${t}」吗？`,
  no_confirm: (t) => `「${t}」以后做成了就算完成、不用你验收了，对吗？`,
  reopen: (t) => `「${t}」已经了结了。要重新打开吗？`,
};

/** 工具改成了以后宿主在对话里点名说的一句。 */
const SETTLE_DONE: Record<Settling, (title: string, reminder: string) => string> = {
  done: (t) => `按你说的，把「${t}」标成完成了。不对就直接说，或在待办页改回。`,
  cancelled: (t) => `按你说的，把「${t}」取消了。不对就直接说，或在待办页改回。`,
  no_confirm: (t) => `按你说的，「${t}」以后做成了就算完成、不用你验收了。不对就直接说，或在待办页改回。`,
  // reminder：reopen() 按真实结果写的那一句（接回了 / 时刻已过没接 / 本来就没设提醒为空）
  reopen: (t, reminder) => `按你说的，把「${t}」重新打开了。${reminder || '这条本来就没设提醒。'}不对就直接说，或在待办页改回。`,
};

type ToolUpdateResult = { applied: true; id: string; version: number; receipt: string } | { applied: false; ask: string; note: string } | { applied: false; reason: string; current: ToolTodo & { note?: string | null; nextStep?: string | null }; note: string };

type ToolTodo = Pick<TodoRecord, 'id' | 'version' | 'title' | 'status' | 'plannedOn' | 'dueAt' | 'importance' | 'needsConfirm' | 'waitingOn'> & { pinned: boolean; nextRemind: string | null; repeat: string | null; taskId?: string };

/** 「今天先 X」对哪一条：X 原样对，对不上且以「做」开头就去掉「做」再对（「今天先做文档」对上「写文档」）。 */
function matchFirst(open: TodoRecord[], query: string): TodoRecord[] {
  const found = matchAll(open, query);
  return found.length || !query.startsWith('做') || query.length < 2 ? found : matchAll(open, query.slice(1));
}

function reminderBody(todo: TodoRecord, fireAt: Date, now: Date): string {
  const due = todo.dueAt ? `（截止 ${whenText(new Date(todo.dueAt), now)}）` : '';
  // 电脑睡着、关着时到点的，醒来补的这一次写明原定几点
  const late = now.getTime() - fireAt.getTime() < LATE_MS ? '' : `（原定 ${momentText(fireAt, now)}）`;
  return `${todo.title}${due}${late}`;
}
