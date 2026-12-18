import type { Card, PersistentEvent, StorePort, TodoRecord, TodoSource, WorkspaceRecord } from '@paldock/contracts';
import { OPEN_TODO_STATUSES } from '@paldock/contracts';
import { captureReceipt, captureTodo, dayText, dueFire, localDate, nextFire, orderTodos, parseTodoCommand, whenText, type Capture, type TodoCommand } from '@paldock/domain';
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
const ACTIVE: readonly string[] = ['todo', 'doing'];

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
   * by：desktop / feishu / telegram。群里说的只认「提醒我」这一类，记成个人提醒（明说通知大家的才记成群提醒）。
   */
  intercept(sessionId: string, text: string, source: string | null, by: string, taskId: string | null, messageId: number): Handled {
    if (source !== null || taskId !== null) return NOT_HANDLED;
    const session = this.store.coordinator.getMainSession(sessionId);
    const personal = personalSpaceOf(this.store);
    if (!session || !personal) return NOT_HANDLED;
    const conversation = by === 'desktop' ? undefined : this.store.channels.conversationOfMainSession(sessionId);
    const group = conversation?.kind === 'group';
    const now = this.now();
    if (!group) {
      const command = parseTodoCommand(text, now);
      if (command === 'ambiguous') return NOT_HANDLED;
      if (command) return this.command(sessionId, session.workspaceId === personal.id ? null : session.workspaceId, command, now);
    }
    const capture = captureTodo(text, now, { group });
    if (capture === null || capture === 'ambiguous') return NOT_HANDLED;
    // 群提醒记在群所属的项目；其余（群里的「提醒我」、单聊、桌面）都记成你的个人待办
    const groupNotice = capture.kind === 'remind' && capture.notify === 'group';
    const workspace = groupNotice ? this.store.tasks.getWorkspace(session.workspaceId) : personal;
    if (!workspace) return NOT_HANDLED;
    const from: TodoSource = by === 'feishu' || by === 'telegram' ? by : 'desk';
    const todo = this.create(capture, workspace.id, from, messageId, groupNotice ? (conversation?.id ?? null) : null);
    // 群里记的个人提醒：群里只回一句不带事的，事和时间在桌面待办页看
    const receipt = group && !groupNotice ? '记下了，记在你的个人待办里，到时在单聊或桌面提醒你。不对就直接说。' : captureReceipt(capture, placeOf(workspace), now);
    this.reply(sessionId, receipt);
    this.store.audit.append('host', 'todo.add', todo.id, 'ok');
    return { handled: true, note: '宿主记下了待办' };
  }

  private create(c: Capture, workspaceId: string, source: TodoSource, messageId: number, conversationId: string | null): TodoRecord {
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
        plannedOn: c.plannedOn,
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

  /** 对已有待办的固定说法。scope：项目对话里只对这个项目的；个人空间里对全部（null）。说的词对不上恰好一条就交给协调助手。 */
  private command(sessionId: string, scope: string | null, command: TodoCommand, now: Date): Handled {
    const open = scope === null ? this.store.todos.allOpen() : this.store.todos.openOf(scope);
    if (command.op === 'today') return this.reply(sessionId, this.todayText(open, now)), { handled: true, note: '宿主列出了今天的次序' };
    const todo = matchOne(open, command.query);
    if (!todo) return NOT_HANDLED;
    const receipt = this.apply(todo, command, now);
    if (!receipt) return NOT_HANDLED;
    this.reply(sessionId, receipt);
    this.store.audit.append('host', `todo.${command.op}`, todo.id, 'ok');
    return { handled: true, note: '宿主改了待办' };
  }

  private apply(todo: TodoRecord, command: Exclude<TodoCommand, { op: 'today' }>, now: Date): string | null {
    const due = todo.dueAt ? `，截止还是 ${whenText(new Date(todo.dueAt), now)}` : '，截止没变';
    switch (command.op) {
      case 'done':
        // 你本人说的：等你确认的也可以直接完成
        this.update(todo, { status: 'done' });
        return `好，「${todo.title}」标成完成了；提醒也停了。说错了在待办页点重新打开。`;
      case 'snooze': {
        const trigger = this.store.todos.triggersOf(todo.id).find((t) => t.nextFireAt !== null) ?? this.store.todos.triggersOf(todo.id)[0];
        const at = command.at.toISOString();
        if (trigger) this.store.todos.snooze(trigger.id, at);
        else this.store.todos.addTrigger(todo.id, { kind: 'once', fireAt: at, rule: null, nextFireAt: at });
        return `好，「${todo.title}」${whenText(command.at, now)} 再提醒你${due}。`;
      }
      case 'postpone': {
        if (command.to === null) {
          this.update(todo, { status: 'postponed' });
          return `好，「${todo.title}」先暂缓${due}。`;
        }
        this.update(todo, { status: 'postponed', plannedOn: command.to, postponedFrom: todo.plannedOn });
        const from = todo.plannedOn ? `从 ${dayText(todo.plannedOn, now)}` : '';
        return `好，「${todo.title}」${from}推到 ${dayText(command.to, now)}${due}。`;
      }
    }
  }

  private update(todo: TodoRecord, patch: Parameters<StorePort['todos']['update']>[2]): void {
    this.deps.publish(this.store.todos.update(todo.id, todo.version, patch).events);
  }

  /** 今天先做什么：宿主算好的次序和依据原样列出（「说成话」才交协调助手）；等你确认的另列。 */
  todayText(open: TodoRecord[], now: Date): string {
    const today = localDate(now);
    const active = open.filter((t) => ACTIVE.includes(t.status));
    const plan = this.store.todos.dayPlan(today);
    const ordered = orderTodos(
      active.map((t) => ({ id: t.id, dueAt: t.dueAt ? new Date(t.dueAt) : null, plannedOn: t.plannedOn, importance: t.importance, pinnedRank: t.pinnedRank, dayRank: plan.get(t.id) ?? null, createdAt: new Date(t.createdAt) })),
      today,
    );
    const title = new Map(open.map((t) => [t.id, t.title]));
    const lines = ordered.map((o, i) => `${i + 1}. ${title.get(o.id)}${o.reasons.length ? `（${o.reasons.join('，')}）` : ''}`);
    const confirm = open.filter((t) => t.status === 'waiting_confirm').map((t) => t.title);
    if (confirm.length) lines.push(`等你确认：${confirm.join('；')}`);
    return lines.length ? `今天的次序：\n${lines.join('\n')}` : '今天没有要做的待办。';
  }

  private reply(sessionId: string, text: string): void {
    this.deps.publish(this.store.messages.append(sessionId, 'system', text, null, null, HOST_SOURCE).events);
  }

  // ---- 到点 ----

  /** 先投重启前等投的，再推进到点的提醒，再投新的，最后把错过的合成汇总。 */
  tick(): void {
    try {
      this.dispatch();
      this.advanceDue(this.now());
      this.dispatch();
      this.summarizeMissed(this.now());
    } catch (error) {
      this.deps.log(`todo tick failed: ${(error as Error).message}`);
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

  /** 等投的一条条交给投递；投递还没起来就留着下次投。 */
  private dispatch(): void {
    const delivery = this.deps.delivery();
    if (!delivery) return;
    for (const fire of this.store.todos.pendingFires()) {
      const todo = this.store.todos.get(fire.todoId);
      if (todo) {
        const key = `todo:${fire.triggerId}:${fire.fireAt}`;
        const body = reminderBody(todo, this.now());
        if (todo.notify === 'group' && todo.originConversationId) this.deps.toConversation(todo.originConversationId, { title: '到点提醒', tone: 'info', lines: [body], buttons: [] }, key);
        delivery.remind({ key, workspaceId: todo.workspaceId, sessionId: null, title: '到点提醒', body });
      }
      this.store.todos.markFires([fire], 'delivered');
    }
  }

  /** 错过超过 12 小时的合成一条：一条待办只出现一次；有重要且已过截止的才打扰你，排在最前。 */
  private summarizeMissed(now: Date): void {
    const fires = this.store.todos.missedFires();
    if (!fires.length) return;
    const delivery = this.deps.delivery();
    if (!delivery) return;
    const counts = new Map<string, number>();
    for (const f of fires) counts.set(f.todoId, (counts.get(f.todoId) ?? 0) + 1);
    const todos = [...counts.keys()].map((id) => this.store.todos.get(id)).filter((t): t is TodoRecord => t !== undefined);
    const urgent = (t: TodoRecord) => t.importance === 3 && t.dueAt !== null && new Date(t.dueAt) < now;
    const sorted = [...todos.filter(urgent), ...todos.filter((t) => !urgent(t))];
    const lines = sorted.map((t) => `${urgent(t) ? '【重要，已过截止】' : ''}${t.title}${counts.get(t.id)! > 1 ? `（错过 ${counts.get(t.id)} 次）` : ''}`);
    const anyUrgent = sorted.some(urgent);
    const personal = personalSpaceOf(this.store);
    delivery.remind({ key: `todo-missed:${now.toISOString()}`, workspaceId: personal?.id ?? sorted[0]?.workspaceId ?? '', sessionId: null, title: '错过的提醒', body: lines.join('\n') }, !anyUrgent);
    this.store.todos.markFires(fires, 'summarized');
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

/** 说的词对上恰好一条：标题相等，或标题里连续的一段且不少于 2 个字；对不上、对上多条都返回 undefined（监督 12-18 定）。 */
export function matchOne(todos: TodoRecord[], query: string): TodoRecord | undefined {
  const exact = todos.filter((t) => t.title === query);
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  if (query.length < MIN_MATCH) return undefined;
  const part = todos.filter((t) => t.title.includes(query));
  return part.length === 1 ? part[0] : undefined;
}

const placeOf = (w: WorkspaceRecord) => (w.kind === 'personal' ? '个人待办' : `项目「${w.name}」`);

function reminderBody(todo: TodoRecord, now: Date): string {
  return todo.dueAt ? `${todo.title}（截止 ${whenText(new Date(todo.dueAt), now)}）` : todo.title;
}
