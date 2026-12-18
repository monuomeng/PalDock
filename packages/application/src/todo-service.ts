import type { Card, PersistentEvent, PersonalToolArgs, StorePort, TodoFireRecord, TodoPatch, TodoRecord, TodoSource, TodoTriggerRecord, WorkspaceRecord } from '@paldock/contracts';
import { CodedError, OPEN_TODO_STATUSES } from '@paldock/contracts';
import {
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
  recurrenceProblem,
  recurrenceText,
  whenText,
  type Capture,
  type Ordered,
  type Recurrence,
  type TodoCommand,
} from '@paldock/domain';
import type { DeliveryService } from './delivery.js';
import { personalSpaceOf } from './personal-space.js';
import { HOST_SOURCE } from './stop-service.js';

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

type Handled = { handled: false } | { handled: true; note: string };
const NOT_HANDLED: Handled = { handled: false };

/** 到点记录、汇总记录留多久（监督 12-18 定）。 */
const FIRE_KEEP_MS = 30 * 86_400_000;
/** 说的词对上标题里连续的一段时，至少这么长才算（监督 12-18 定）。 */
const MIN_MATCH = 2;
/** 「今天先做什么」在对话里最多列几条，后面的在待办页看（监督 12-18 定）。 */
const TODAY_LIMIT = 7;

export class TodoService {
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: TodoDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private get store() {
    return this.deps.store;
  }

  /** 先清过了保留期的到点记录，再补投、补算重启前的。 */
  start(): void {
    this.store.todos.pruneFires(new Date(this.now().getTime() - FIRE_KEEP_MS).toISOString());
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
  intercept(sessionId: string, text: string, source: string | null, by: string, taskId: string | null, messageId: number): Handled {
    if (source !== null || taskId !== null) return NOT_HANDLED;
    const session = this.store.coordinator.getMainSession(sessionId);
    const personal = personalSpaceOf(this.store);
    const here = session && this.store.tasks.getWorkspace(session.workspaceId);
    if (!here || !personal) return NOT_HANDLED;
    const conversation = by === 'desktop' ? undefined : this.store.channels.conversationOfMainSession(sessionId);
    const group = conversation?.kind === 'group';
    const now = this.now();
    if (!group) {
      const command = parseTodoCommand(text, now);
      if (command === 'ambiguous') return NOT_HANDLED;
      if (command) return this.command(sessionId, here.id === personal.id ? null : here, text, command, now);
    }
    const capture = captureTodo(text, now, { group });
    if (capture === null || capture === 'ambiguous') return NOT_HANDLED;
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
    this.reply(sessionId, receipt);
    this.store.audit.append('host', 'todo.add', todo.id, 'ok');
    return { handled: true, note: '宿主记下了待办' };
  }

  private create(c: Capture, workspaceId: string, source: TodoSource, messageId: number | null, conversationId: string | null, note: string | null = null): TodoRecord {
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
      },
      trigger,
    );
    this.deps.publish(change.events);
    return change.record;
  }

  /**
   * 对已有待办的固定说法。project：项目对话里只对这个项目的；个人空间里对全部（null）。
   * 说的词对不上交给协调助手；对上多条宿主列出来，不改。
   */
  private command(sessionId: string, project: WorkspaceRecord | null, text: string, command: TodoCommand, now: Date): Handled {
    const open = project === null ? this.store.todos.allOpen() : this.store.todos.openOf(project.id);
    if (command.op === 'today') {
      // 项目里今天这一份是空的：「今天先做什么」多半是问项目的活，交项目的协调助手
      if (project && this.todayOrder(open, now).length === 0) return NOT_HANDLED;
      const list = this.todayText(open, now, TODAY_LIMIT);
      this.reply(sessionId, project ? `${list}\n只列了这个项目的，全部在个人空间看。` : list);
      return { handled: true, note: '宿主列出了今天的次序' };
    }
    // 项目对话里「完成周报」可能是让团队去做：只认说了已经做完的（带「了」或「已」）
    if (project && command.op === 'done' && !/[了已]/.test(text)) return NOT_HANDLED;
    const found = matchAll(open, command.query);
    if (found.length === 0) return NOT_HANDLED;
    if (found.length > 1) {
      this.reply(sessionId, `对上了 ${found.length} 条：${found.map((t) => t.title).join('、')}。说全一点我再改。`);
      return { handled: true, note: '宿主列出了对上的几条，没改' };
    }
    const todo = found[0]!;
    // 带周期提醒的「做完了」多半说的是今天这一次：不标完成、不停提醒（监督复审 3d3b85e 第 A 条）
    const recurring = command.op === 'done' ? this.liveRecurring(todo.id) : undefined;
    if (recurring) {
      this.reply(sessionId, this.doneToday(todo, recurring, now));
      this.store.audit.append('host', 'todo.done_occurrence', todo.id, 'ok');
      return { handled: true, note: '宿主按周期提醒的这一次处理了，没标完成' };
    }
    this.reply(sessionId, this.apply(todo, command, now));
    this.store.audit.append('host', `todo.${command.op}`, todo.id, 'ok');
    return { handled: true, note: '宿主改了待办' };
  }

  private apply(todo: TodoRecord, command: Exclude<TodoCommand, { op: 'today' }>, now: Date): string {
    const due = todo.dueAt ? `，截止还是 ${whenText(new Date(todo.dueAt), now)}` : '，截止没变';
    switch (command.op) {
      case 'done':
        // 你本人说的：等你确认的也可以直接完成
        this.update(todo, { status: 'done' });
        return `好，「${todo.title}」标成完成了；提醒也停了。说错了在待办页点重新打开。`;
      case 'snooze':
        this.deps.publish(this.store.todos.remindAgain(todo.id, command.at.toISOString()).events);
        return `好，「${todo.title}」${whenText(command.at, now)} 再提醒你${due}。`;
      case 'postpone': {
        if (command.to === null) {
          // 暂缓 = 延期加计划日清空（不然计划日是今天的照样列在今天）；原来的计划日记下，计划日已空就留着之前记的
          this.update(todo, { status: 'postponed', plannedOn: null, postponedFrom: todo.plannedOn ?? todo.postponedFrom });
          const next = this.nextRemind(todo.id);
          return `好，「${todo.title}」先暂缓${due}。${next ? `提醒还在：${whenText(next, now)}。` : ''}`;
        }
        this.update(todo, { status: 'postponed', plannedOn: command.to, postponedFrom: todo.plannedOn ?? todo.postponedFrom });
        const from = todo.plannedOn ? `从 ${dayText(todo.plannedOn, now)}` : '';
        return `好，「${todo.title}」${from}推到 ${dayText(command.to, now)}${due}。`;
      }
    }
  }

  private update(todo: TodoRecord, patch: TodoPatch): TodoRecord {
    const change = this.store.todos.update(todo.id, todo.version, patch);
    this.deps.publish(change.events);
    return change.record;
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
    const times = this.store.todos
      .triggersOf(todoId)
      .map((t) => t.nextFireAt)
      .filter((at): at is string => at !== null)
      .sort();
    return times.length ? new Date(times[0]!) : null;
  }

  /** 还会响的周期提醒。 */
  private liveRecurring(todoId: string): TodoTriggerRecord | undefined {
    return this.store.todos.triggersOf(todoId).find((t) => t.kind === 'recurring' && t.nextFireAt !== null && t.rule !== null);
  }

  /** 周期提醒的「做完了」：今天这次还没响就跳过今天这次；回执说下次几点照常提醒。 */
  private doneToday(todo: TodoRecord, trigger: TodoTriggerRecord, now: Date): string {
    const next = new Date(trigger.nextFireAt!);
    const tail = '要整个停掉就说一声。';
    if (localDate(next) !== localDate(now)) return `「${todo.title}」是${recurrenceText(trigger.rule!)} 的周期提醒，下次 ${whenText(next, now)} 照常提醒。${tail}`;
    const after = nextFire(trigger.rule!, next, trigger.activeFrom, trigger.activeTo);
    const change = this.store.todos.skipTo(trigger.id, after?.toISOString() ?? null);
    this.deps.publish(change.events);
    return after ? `好，「${todo.title}」今天这次不提醒了，下次 ${whenText(after, now)} 照常提醒。${tail}` : `好，「${todo.title}」今天这次不提醒了，之后没有要响的了。`;
  }

  private reply(sessionId: string, text: string): void {
    this.deps.publish(this.store.messages.append(sessionId, 'system', text, null, null, HOST_SOURCE).events);
  }

  // ---- 到点 ----

  /** 先投重启前等投的，再推进到点的提醒，再投新的，最后把错过的合成汇总。每一步出错只记日志，下次再试。 */
  tick(): void {
    for (const step of [() => this.dispatch(), () => this.advanceDue(this.now()), () => this.dispatch(), () => this.summarizeMissed(this.now())]) {
      try {
        step();
      } catch (error) {
        this.deps.log(`todo tick failed: ${(error as Error).message}`);
      }
    }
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
    const body = reminderBody(todo, this.now());
    delivery.remind({ key, workspaceId: todo.workspaceId, sessionId: null, title: '到点提醒', body }, false, todo.originConversationId);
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
    delivery.remind({ key: `todo-missed:${now.toISOString()}`, workspaceId: personal?.id ?? sorted[0]?.workspaceId ?? '', sessionId: null, title: '错过的提醒', body: lines.join('\n') }, !sorted.some(important));
    this.deps.publish(this.store.todos.markFires(fires, 'summarized'));
  }

  // ---- 个人空间那一轮协调助手的工具 ----

  /** todo_add：记在个人空间，来源记成协调助手；结果带宿主写好的回执。 */
  toolAdd(args: PersonalToolArgs<'todo_add'>): { id: string; version: number; receipt: string } {
    const personal = personalSpaceOf(this.store);
    if (!personal) throw new CodedError('unavailable', '个人空间还没建好');
    const now = this.now();
    if (args.remindAt && args.repeat) throw new CodedError('bad_request', 'remindAt 和 repeat 只给一个');
    const rule = args.repeat ? ruleOf(args.repeat) : null;
    const problem = rule && recurrenceProblem(rule);
    if (problem) throw new CodedError('bad_request', `repeat 不对：${problem}`);
    const at = args.remindAt ? this.futureMinute(args.remindAt, now) : null;
    const dueAt = args.dueAt ? this.minute(args.dueAt) : null;
    const base = { title: args.title, plannedOn: args.plannedOn ?? null, dueAt, importance: (args.importance ?? 2) as 2 | 3 };
    const capture: Capture = at || rule ? { kind: 'remind', ...base, at, rule, notify: 'me' } : { kind: 'note', ...base };
    const todo = this.create(capture, personal.id, 'assistant', null, null, args.note ?? null);
    return { id: todo.id, version: todo.version, receipt: captureReceipt(capture, placeOf(personal), now) };
  }

  /**
   * todo_update。mayConfirm：这一轮是你本人直接说的、到这时只用过待办工具（宿主判）。
   * 完成、取消、要你验收改成不要都会了结或放过验收：不是你本人那一轮就不改，返回给你看的一句问话；改成了宿主在对话里点名说一句。
   */
  toolUpdate(args: PersonalToolArgs<'todo_update'>, mayConfirm: boolean, sessionId: string | null): ToolUpdateResult {
    const todo = this.store.todos.get(args.id);
    if (!todo || !this.visibleToPersonal(todo)) throw new CodedError('not_found', '没有这条待办');
    const settling = settlingOf(args, todo);
    // 带周期提醒的改完成：说不清是今天这次还是以后都不用（监督复审 3d3b85e 第 A 条），不改、问他
    const recurring = settling === 'done' ? this.liveRecurring(todo.id) : undefined;
    if (recurring) {
      return {
        applied: false,
        ask: `「${todo.title}」是${recurrenceText(recurring.rule!)} 的周期提醒。是今天这次做完了，还是以后都不用提醒了？`,
        note: '把 ask 原样问他。今天这次做完了就不用改；以后都不用提醒了用 status cancelled（同样要他这一轮亲口说）。',
      };
    }
    if (settling && !mayConfirm) return { applied: false, ask: SETTLE_ASK[settling](todo.title), note: '这件要他本人确认：把 ask 原样问他，等他答；他答了在那一轮再改。' };
    const now = this.now();
    const { id, version, remindAt, todayOrder, pinned, dueAt, ...fields } = args;
    const patch: TodoPatch = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    if (dueAt !== undefined) patch.dueAt = dueAt === null ? null : this.minute(dueAt).toISOString();
    if (pinned !== undefined) patch.pinnedRank = pinned ? (todo.pinnedRank ?? this.nextPin()) : null;
    // 工具延期也记下原来的计划日
    if (args.status === 'postponed' && args.plannedOn !== undefined && args.plannedOn !== todo.plannedOn) patch.postponedFrom = todo.plannedOn ?? todo.postponedFrom;
    const again = remindAt ? this.futureMinute(remindAt, now) : null;
    let record = todo;
    if (Object.keys(patch).length) record = this.update(todo, patch);
    else if (todo.version !== version) throw new CodedError('conflict', '这条待办刚被改过，请刷新');
    if (again) this.deps.publish(this.store.todos.remindAgain(id, again.toISOString()).events);
    if (todayOrder) this.store.todos.setDayPlan(localDate(now), todayOrder);
    if (settling) {
      this.store.audit.append('assistant', 'todo.confirmed_by_user_round', id, settling);
      if (sessionId) this.reply(sessionId, SETTLE_DONE[settling](todo.title));
    }
    return { applied: true, id, version: record.version, receipt: this.stateText(record, now) };
  }

  /** todo_list：没了结的待办（个人空间看全部，时刻是本机时间）和宿主排好的今天的次序（全的）。 */
  toolList(): { today: string; todos: ToolTodo[] } {
    const open = this.store.todos.allOpen();
    const local = (iso: string | null) => (iso ? localMinute(new Date(iso)) : null);
    return {
      today: this.todayText(open, this.now()),
      todos: open.map(({ id, version, title, status, plannedOn, dueAt, importance, needsConfirm, waitingOn, pinnedRank }) => ({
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
      })),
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
    const parts = [STATUS_TEXT[todo.status] ?? todo.status];
    // 了结了的只写到状态
    if (!OPEN_TODO_STATUSES.includes(todo.status)) return `改好了：「${todo.title}」，${parts[0]}。`;
    if (todo.pinnedRank !== null) parts.push('置顶');
    if (todo.plannedOn) parts.push(`${dayText(todo.plannedOn, now)}做`);
    if (todo.dueAt) parts.push(`截止 ${whenText(new Date(todo.dueAt), now)}`);
    const next = this.nextRemind(todo.id);
    parts.push(next ? `下次 ${whenText(next, now)} 提醒` : '没设提醒');
    return `改好了：「${todo.title}」，${parts.join('，')}。`;
  }

  /** 个人空间看得到全部待办。 */
  private visibleToPersonal(todo: TodoRecord): boolean {
    return this.store.tasks.getWorkspace(todo.workspaceId) !== undefined;
  }

  // ---- 交办的任务 ----

  onEvents(events: PersistentEvent[]): void {
    for (const event of events) {
      if (event.type !== 'task.status_changed' || event.payload.to !== 'succeeded') continue;
      try {
        for (const todo of this.store.todos.ofTask(event.aggregateId)) {
          if (!OPEN_TODO_STATUSES.includes(todo.status) || todo.status === 'waiting_confirm') continue;
          // 要你验收的不因为助手做成了就完成（Willem 12-18 第 1 条）
          this.update(todo, { status: todo.needsConfirm ? 'waiting_confirm' : 'done' });
        }
      } catch (error) {
        this.deps.log(`todo task link failed: ${(error as Error).message}`);
      }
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

const placeOf = (w: WorkspaceRecord) => (w.kind === 'personal' ? '个人待办' : `项目「${w.name}」的待办里`);

/** 工具交来的周期（可选字段带 undefined）→ 领域层的规则。 */
function ruleOf({ every, at, weekday, monthday }: NonNullable<PersonalToolArgs<'todo_add'>['repeat']>): Recurrence {
  return { every, at, ...(weekday === undefined ? {} : { weekday }), ...(monthday === undefined ? {} : { monthday }) };
}

type Settling = 'done' | 'cancelled' | 'no_confirm';

/** 会了结这条、或放过验收的改法（只认你本人那一轮）：完成、取消、要验收改成不要。 */
function settlingOf(args: PersonalToolArgs<'todo_update'>, todo: TodoRecord): Settling | null {
  if (args.status === 'done' && todo.status !== 'done') return 'done';
  if (args.status === 'cancelled' && todo.status !== 'cancelled') return 'cancelled';
  if (args.needsConfirm === false && todo.needsConfirm) return 'no_confirm';
  return null;
}

/** 没改时给你看的问话（协调助手原样问）。 */
const SETTLE_ASK: Record<Settling, (title: string) => string> = {
  done: (t) => `要把「${t}」标成完成吗？`,
  cancelled: (t) => `要取消「${t}」吗？`,
  no_confirm: (t) => `「${t}」以后做成了就算完成、不用你验收了，对吗？`,
};

/** 工具改成了以后宿主在对话里点名说的一句。 */
const SETTLE_DONE: Record<Settling, (title: string) => string> = {
  done: (t) => `按你说的，把「${t}」标成完成了。不对就直接说，或在待办页改回。`,
  cancelled: (t) => `按你说的，把「${t}」取消了。不对就直接说，或在待办页改回。`,
  no_confirm: (t) => `按你说的，「${t}」以后做成了就算完成、不用你验收了。不对就直接说，或在待办页改回。`,
};

const STATUS_TEXT: Record<string, string> = { todo: '待办', doing: '进行中', waiting_others: '等别人', waiting_confirm: '等你确认', postponed: '延期', done: '完成', cancelled: '取消' };

type ToolUpdateResult = { applied: true; id: string; version: number; receipt: string } | { applied: false; ask: string; note: string };

type ToolTodo = Pick<TodoRecord, 'id' | 'version' | 'title' | 'status' | 'plannedOn' | 'dueAt' | 'importance' | 'needsConfirm' | 'waitingOn'> & { pinned: boolean; nextRemind: string | null };

function reminderBody(todo: TodoRecord, now: Date): string {
  return todo.dueAt ? `${todo.title}（截止 ${whenText(new Date(todo.dueAt), now)}）` : todo.title;
}
