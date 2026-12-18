/**
 * P5 第一片（离线）：宿主先认的待办、改待办、今天的次序、到点提醒和错过事项汇总、交办任务成功后等你确认。
 * 真实存储 + DeliveryService + TodoService；时间、桌面在线状态、渠道出口由测试控制。
 */
import { DeliveryService, TodoService, matchOne } from '@paldock/application';
import type { Card, EphemeralEvent, PersistentEvent, TodoRecord } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const savedTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'Asia/Shanghai';
});
afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

let store: Store | undefined;
const db = () => store!;
afterEach(() => {
  store?.close();
  store = undefined;
});

/** 2026-12-17 周四 15:00（上海）。 */
async function setup() {
  let nowMs = new Date(2026, 11, 17, 15, 0).getTime();
  const now = () => new Date(nowMs);
  store = await openStore(':memory:', now);
  const interrupts: Extract<EphemeralEvent, { type: 'delivery.interrupt' }>[] = [];
  const phone: Card[] = [];
  const groups: { conversationId: string; card: Card }[] = [];
  const presence = { uiRunning: true, locked: false, idle: false };
  const publish = (events: PersistentEvent[]) => {
    delivery.onEvents(events);
    todos.onEvents(events);
  };
  const delivery = new DeliveryService({
    store,
    publish,
    publishEphemeral: (e) => {
      if (e.type === 'delivery.interrupt') interrupts.push(e);
    },
    log: () => {},
    presence: () => presence,
    sessionOfTask: () => undefined,
    toPhone: (card) => (phone.push(card), true),
    now,
  });
  const todos = new TodoService({
    store,
    publish,
    log: () => {},
    delivery: () => delivery,
    toConversation: (conversationId, card) => (groups.push({ conversationId, card }), true),
    now,
  });
  const personal = db().tasks.ensurePersonalSpace('D:/data/personal');
  const project = db().tasks.ensureWorkspace('R', 'D:/r');
  const personalSession = db().coordinator.createMainSession(personal.id, '个人').record.sessionId;
  const projectSession = db().coordinator.createMainSession(project.id, '项目').record.sessionId;
  const groupConv = db().channels.upsertConversation({ provider: 'feishu', account: 'app', tenant: '', chatId: 'g1', threadKey: '', kind: 'group' }, null, '项目群');
  db().channels.setMainSession(groupConv.id, projectSession);
  let seq = 0;
  /** 你说一句（先存成消息，再给宿主看）。 */
  const say = (sessionId: string, text: string, by = 'desktop') => {
    const id = db().messages.append(sessionId, 'user', text, null, by === 'desktop' ? null : (by as 'feishu')).record.id;
    seq++;
    return todos.intercept(sessionId, text, null, by, null, id);
  };
  const lastSystem = (sessionId: string) => db().db.get<{ body: string }>(`SELECT body FROM messages WHERE session_id = ? AND role = 'system' ORDER BY id DESC LIMIT 1`, sessionId)?.body;
  const allTodos = () => db().todos.allOpen();
  return { todos, delivery, interrupts, phone, groups, presence, personal, project, personalSession, projectSession, groupConv, say, lastSystem, allTodos, advance: (ms: number) => (nowMs += ms), setNow: (d: Date) => (nowMs = d.getTime()) };
}

describe('宿主先认（零模型）', () => {
  it('桌面说「提醒我…」：记成个人待办和一次提醒，回执写绝对时间', async () => {
    const { say, personalSession, lastSystem, allTodos, personal } = await setup();
    expect(say(personalSession, '提醒我明天下午三点开会')).toEqual({ handled: true, note: '宿主记下了待办' });
    const [todo] = allTodos();
    expect(todo).toMatchObject({ title: '开会', workspaceId: personal.id, source: 'desk', notify: 'me' });
    expect(todo!.sourceMessageId).not.toBeNull();
    expect(db().todos.triggersOf(todo!.id)).toMatchObject([{ kind: 'once', nextFireAt: new Date(2026, 11, 18, 15, 0).toISOString() }]);
    expect(lastSystem(personalSession)).toBe('记下了：开会，12 月 18 日（周五）15:00 提醒你（记在个人待办）。不对就直接说。');
  });

  it('记一下带钟点的：那件事的时刻存成截止，回执写出来，计划日是那天；期限说法交协调助手', async () => {
    const { say, personalSession, lastSystem, allTodos } = await setup();
    expect(say(personalSession, '帮我记一下明天下午三点和客户开会')).toEqual({ handled: true, note: '宿主记下了待办' });
    expect(allTodos()).toMatchObject([{ title: '和客户开会', plannedOn: '2026-12-18', dueAt: new Date(2026, 11, 18, 15, 0).toISOString() }]);
    expect(lastSystem(personalSession)).toBe('记下了：和客户开会，12 月 18 日（周五）15:00 的事（记在个人待办）。不对就直接说。');
    expect(say(personalSession, '提醒我周五下午三点前交报告')).toEqual({ handled: false });
    expect(allTodos()).toHaveLength(1);
  });

  it('项目对话里说「提醒我」也记成个人待办；认不出、说不准的交给协调助手', async () => {
    const { say, projectSession, allTodos, personal } = await setup();
    say(projectSession, '记一下周五交报告');
    expect(allTodos()).toMatchObject([{ title: '交报告', workspaceId: personal.id, plannedOn: '2026-12-18' }]);
    expect(say(projectSession, '提醒我8点吃药')).toEqual({ handled: false });
    expect(say(projectSession, '你上次提醒我明天要交报告，这个报告现在谁在写？')).toEqual({ handled: false });
    expect(allTodos()).toHaveLength(1);
  });

  it('群里说「提醒我」：记成个人提醒，群里只回不带事的一句；明说通知大家才记成群提醒', async () => {
    const { say, projectSession, allTodos, personal, project, groupConv, lastSystem } = await setup();
    say(projectSession, '提醒我明天去医院复诊', 'feishu');
    expect(allTodos()).toMatchObject([{ title: '去医院复诊', workspaceId: personal.id, notify: 'me', source: 'feishu', originConversationId: null }]);
    expect(lastSystem(projectSession)).toBe('记下了，记在你的个人待办里，到时在单聊或桌面提醒你。不对就直接说。');
    say(projectSession, '周五下午三点开会，到时在群里提醒大家', 'feishu');
    expect(allTodos()[1]).toMatchObject({ title: '开会', workspaceId: project.id, notify: 'group', originConversationId: groupConv.id });
    // 群里说的完成之类不认（可能在跟同事说话）
    expect(say(projectSession, '去医院复诊做完了', 'feishu')).toEqual({ handled: false });
  });

  it('外部客户端说的、任务群里说的不认', async () => {
    const { todos, personalSession } = await setup();
    expect(todos.intercept(personalSession, '提醒我明天开会', 'Claude Desktop', 'Claude Desktop', null, 1)).toEqual({ handled: false });
    expect(todos.intercept(personalSession, '提醒我明天开会', null, 'desktop', 'task_x', 1)).toEqual({ handled: false });
  });
});

describe('改待办：说的词对上恰好一条才改', () => {
  const mk = (ws: string, title: string, extra: Partial<TodoRecord> = {}) => db().todos.create({ workspaceId: ws, title, source: 'desk', ...extra }, null).record;

  it('matchOne：相等优先；连续两个字以上且只对上一条；对不上、多条都不改', () => {
    const t = (title: string) => ({ title }) as TodoRecord;
    const list = [t('写文档'), t('写周报'), t('复诊')];
    expect(matchOne(list, '复诊')?.title).toBe('复诊');
    expect(matchOne(list, '文档')?.title).toBe('写文档');
    expect(matchOne(list, '写')).toBeUndefined();
    expect(matchOne([t('写文档'), t('改文档')], '文档')).toBeUndefined();
    expect(matchOne(list, '你觉得什么时候能')).toBeUndefined();
    expect(matchOne(list, 'bug 我')).toBeUndefined();
  });

  it('完成、稍后提醒、延期、暂缓：回执写清楚，截止不变', async () => {
    const { say, personalSession, personal, lastSystem } = await setup();
    const doc = mk(personal.id, '写文档', { dueAt: new Date(2026, 11, 20, 18, 0).toISOString() });
    mk(personal.id, '复诊');
    mk(personal.id, '周报', { plannedOn: '2026-12-17' });
    say(personalSession, '文档那件做完了');
    expect(db().todos.get(doc.id)!.status).toBe('done');
    expect(lastSystem(personalSession)).toBe('好，「写文档」标成完成了；提醒也停了。说错了在待办页点重新打开。');
    say(personalSession, '复诊明早再提醒');
    expect(lastSystem(personalSession)).toBe('好，「复诊」12 月 18 日（周五）09:00 再提醒你，截止没变。');
    say(personalSession, '把周报推到下周一');
    expect(lastSystem(personalSession)).toBe('好，「周报」从 12 月 17 日（周四）推到 12 月 21 日（周一），截止没变。');
    expect(db().todos.allOpen().find((t) => t.title === '周报')).toMatchObject({ status: 'postponed', plannedOn: '2026-12-21', postponedFrom: '2026-12-17' });
  });

  it('对不上的交给协调助手：「你觉得什么时候能完成了」「这个 bug 我已经搞定了」不动任何待办', async () => {
    const { say, personalSession, personal } = await setup();
    mk(personal.id, '修登录 bug');
    expect(say(personalSession, '你觉得什么时候能完成了')).toEqual({ handled: false });
    expect(say(personalSession, '这个 bug 我已经搞定了')).toEqual({ handled: false });
    expect(db().todos.allOpen().map((t) => t.status)).toEqual(['todo']);
  });

  it('项目对话里只对这个项目的待办；个人空间里对全部', async () => {
    const { say, personalSession, projectSession, project } = await setup();
    const t = mk(project.id, '发版说明');
    expect(say(projectSession, '发版说明做完了').handled).toBe(true);
    db().todos.update(t.id, db().todos.get(t.id)!.version, { status: 'todo' });
    expect(say(personalSession, '发版说明做完了').handled).toBe(true);
  });

  it('今天先做什么：宿主排好次序和依据，等你确认的另列，零模型', async () => {
    const { say, personalSession, personal, lastSystem } = await setup();
    mk(personal.id, '交周报', { dueAt: new Date(2026, 11, 17, 18, 0).toISOString() });
    mk(personal.id, '整理发票', { importance: 3 });
    const confirm = mk(personal.id, '验收登录页');
    db().todos.update(confirm.id, 1, { status: 'waiting_confirm' });
    expect(say(personalSession, '我今天先做什么？').handled).toBe(true);
    expect(lastSystem(personalSession)).toBe('今天的次序：\n1. 交周报（今天截止）\n2. 整理发票（标了重要）\n等你确认：验收登录页');
  });
});

describe('到点提醒（P5-03）', () => {
  it('到点：桌面在用时打扰桌面一次，不发单聊；记录投过；同一次不重投', async () => {
    const { say, personalSession, todos, interrupts, phone, setNow } = await setup();
    say(personalSession, '提醒我明天下午三点开会');
    setNow(new Date(2026, 11, 18, 15, 0));
    todos.tick();
    todos.tick();
    expect(interrupts).toMatchObject([{ title: '到点提醒', body: '开会' }]);
    expect(phone).toEqual([]);
    expect(db().todos.pendingFires()).toEqual([]);
  });

  it('桌面不在用：只发单聊', async () => {
    const { say, personalSession, todos, interrupts, phone, presence, setNow } = await setup();
    say(personalSession, '提醒我明天下午三点开会');
    presence.idle = true;
    setNow(new Date(2026, 11, 18, 15, 1));
    todos.tick();
    expect(interrupts).toEqual([]);
    expect(phone.map((c) => c.lines)).toEqual([['开会']]);
  });

  it('免打扰里静默，结束摘要里列出到点的提醒', async () => {
    const { say, personalSession, todos, delivery, interrupts, setNow } = await setup();
    say(personalSession, '提醒我半小时后喝水');
    delivery.set({ minutes: 120, mode: 'silent', exceptions: [] });
    setNow(new Date(2026, 11, 17, 15, 31));
    todos.tick();
    expect(interrupts).toEqual([]);
    setNow(new Date(2026, 11, 17, 17, 1));
    delivery.tick();
    expect(interrupts.at(-1)!.body).toContain('到点的提醒 1 条：喝水');
  });

  it('写库以后、投递以前停了：重启后先补投那一次，只投一次', async () => {
    const { say, personalSession, todos, interrupts, setNow } = await setup();
    say(personalSession, '提醒我明天下午三点开会');
    setNow(new Date(2026, 11, 18, 15, 0));
    const [trigger] = db().todos.dueTriggers(new Date(2026, 11, 18, 15, 0).toISOString());
    // 模拟：推进和记这一次已经写进库，投递之前进程没了
    db().todos.advance({ triggerId: trigger!.id, fireAt: trigger!.nextFireAt, status: 'pending', nextFireAt: null });
    todos.tick();
    todos.tick();
    expect(interrupts).toHaveLength(1);
  });

  it('群提醒：发到那个群，你这边照常只打扰一端', async () => {
    const { say, projectSession, todos, interrupts, groups, groupConv, setNow } = await setup();
    say(projectSession, '周五下午三点开会，到时在群里提醒大家', 'feishu');
    setNow(new Date(2026, 11, 18, 15, 0));
    todos.tick();
    expect(groups).toMatchObject([{ conversationId: groupConv.id, card: { lines: ['开会'] } }]);
    expect(interrupts).toHaveLength(1);
  });

  it('完成了的待办到点不再响', async () => {
    const { say, personalSession, todos, interrupts, setNow } = await setup();
    say(personalSession, '提醒我明天下午三点开会');
    say(personalSession, '开会做完了');
    setNow(new Date(2026, 11, 18, 15, 0));
    todos.tick();
    expect(interrupts).toEqual([]);
  });

  it('关机三天：每天的提醒只补最近一次；超过 12 小时的合成一条汇总、按待办合并；没有重要逾期就不打扰', async () => {
    const { say, personalSession, todos, interrupts, setNow } = await setup();
    say(personalSession, '每天晚上九点提醒我吃药');
    say(personalSession, '提醒我明天下午三点开会');
    // 21 日 08:00 开机：吃药 20 日 21:00 在 12 小时内补一次；开会 18 日 15:00 错过
    setNow(new Date(2026, 11, 21, 8, 0));
    todos.tick();
    expect(interrupts.map((i) => i.body)).toEqual(['吃药']);
    expect(db().todos.missedFires()).toEqual([]);
    const summary = db().db.get<{ title: string; interrupts: number }>(`SELECT title, interrupts FROM deliveries WHERE matter_key LIKE 'todo-missed:%'`);
    expect(summary).toEqual({ title: '开会', interrupts: 0 });
  });

  it('错过的里有重要且已过截止的：汇总打扰一次，排在最前并标出来', async () => {
    const { todos, interrupts, personal, setNow } = await setup();
    const at = new Date(2026, 11, 18, 9, 0).toISOString();
    db().todos.create({ workspaceId: personal.id, title: '普通的', source: 'desk' }, { kind: 'once', fireAt: at, rule: null, nextFireAt: at });
    db().todos.create({ workspaceId: personal.id, title: '交税', source: 'desk', importance: 3, dueAt: new Date(2026, 11, 19, 18, 0).toISOString() }, { kind: 'once', fireAt: at, rule: null, nextFireAt: at });
    setNow(new Date(2026, 11, 21, 10, 0));
    todos.tick();
    expect(interrupts).toMatchObject([{ title: '错过的提醒', body: '【重要，已过截止】交税\n普通的' }]);
  });
});

describe('交办的任务成功了', () => {
  it('要你验收的进等你确认；说了不用验收的跟着完成', async () => {
    const { personal, project, todos } = await setup();
    const task = (title: string) => db().tasks.createTask({ workspaceId: project.id, title, goal: title, role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: title }).record.task;
    const t1 = task('改登录');
    const t2 = task('改注册');
    const a = db().todos.create({ workspaceId: personal.id, title: '登录', source: 'desk', linkedTaskId: t1.id }, null).record;
    const b = db().todos.create({ workspaceId: personal.id, title: '注册', source: 'desk', linkedTaskId: t2.id, needsConfirm: false }, null).record;
    const succeeded = (taskId: string): PersistentEvent => ({ seq: 1, aggregateId: taskId, type: 'task.status_changed', payload: { from: 'running', to: 'succeeded' }, schemaVersion: 1, occurredAt: '' }) as unknown as PersistentEvent;
    todos.onEvents([succeeded(t1.id), succeeded(t2.id)]);
    expect(db().todos.get(a.id)!.status).toBe('waiting_confirm');
    expect(db().todos.get(b.id)!.status).toBe('done');
  });
});
