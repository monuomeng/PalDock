/**
 * P5 第一片（离线）：宿主先认的待办、改待办、今天的次序、到点提醒和错过事项汇总、交办任务成功后等你确认。
 * 真实存储 + DeliveryService + TodoService；时间、桌面在线状态、渠道出口由测试控制。
 */
import { ChannelNotifier, DeliveryService, TodoService, matchOne, pickPhone } from '@paldock/application';
import type { Card, ConversationRecord, EphemeralEvent, PersistentEvent, TodoRecord } from '@paldock/contracts';
import { P2_DEFAULTS } from '@paldock/domain';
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
  /** 到点提醒交给「只发一个单聊」时带的来源聊天。 */
  const origins: (string | null)[] = [];
  const groups: { conversationId: string; card: Card }[] = [];
  const presence = { uiRunning: true, locked: false, idle: false };
  /** 真的渠道转发：对话里的消息哪些转到外部聊天（监督审 f35801d E1）。 */
  const forwarded: { conversation: ConversationRecord; card: string }[] = [];
  const publish = (events: PersistentEvent[]) => {
    delivery.onEvents(events);
    todos.onEvents(events);
    notifier.onEvents(events);
  };
  const notifier = new ChannelNotifier({
    store,
    publish: () => {},
    send: (conversation, card) => forwarded.push({ conversation, card: JSON.stringify(card) }),
    presence: () => presence,
    attached: () => true,
    now,
    limits: P2_DEFAULTS,
  });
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
    toOnePhone: (card, _subject, origin) => (phone.push(card), origins.push(origin), true),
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
  return { todos, delivery, interrupts, phone, origins, groups, forwarded, presence, personal, project, personalSession, projectSession, groupConv, say, lastSystem, allTodos, advance: (ms: number) => (nowMs += ms), setNow: (d: Date) => (nowMs = d.getTime()) };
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
    expect(lastSystem(personalSession)).toBe('记下了：和客户开会，12 月 18 日（周五）15:00 的事，没设提醒（记在个人待办）。不对就直接说。');
    expect(say(personalSession, '提醒我周五下午三点前交报告')).toEqual({ handled: false });
    expect(allTodos()).toHaveLength(1);
  });

  it('项目对话里记的归那个项目（监督 12-18 复审第 2 条）；认不出、说不准的交给协调助手', async () => {
    const { say, projectSession, allTodos, project, lastSystem } = await setup();
    say(projectSession, '记一下周五交报告');
    expect(allTodos()).toMatchObject([{ title: '交报告', workspaceId: project.id, plannedOn: '2026-12-18' }]);
    expect(lastSystem(projectSession)).toBe('记下了：交报告，12 月 18 日（周五）做，没设提醒（记在项目「R」的待办里）。不对就直接说。');
    expect(say(projectSession, '提醒我8点吃药')).toEqual({ handled: false });
    expect(say(projectSession, '你上次提醒我明天要交报告，这个报告现在谁在写？')).toEqual({ handled: false });
    expect(allTodos()).toHaveLength(1);
  });

  it('群里说「提醒我」：记成个人提醒，群里只回时间不回事；明说到时通知大家才记成群提醒', async () => {
    const { say, projectSession, allTodos, personal, project, groupConv, lastSystem } = await setup();
    say(projectSession, '提醒我明天去医院复诊', 'feishu');
    // 渠道里记的都记下来源聊天（到点只发同渠道的一个单聊）；群里只回时间不回事（监督 12-18 复审第 1、10 条）
    expect(allTodos()).toMatchObject([{ title: '去医院复诊', workspaceId: personal.id, notify: 'me', source: 'feishu', originConversationId: groupConv.id }]);
    expect(lastSystem(projectSession)).toBe('记下了，12 月 18 日（周五）09:00 在单聊或桌面提醒你，记在你的个人待办里。不对就直接说。');
    say(projectSession, '周五下午三点开会，到时在群里提醒大家', 'feishu');
    expect(allTodos()[1]).toMatchObject({ title: '开会', workspaceId: project.id, notify: 'group', originConversationId: groupConv.id });
    // 群里说的完成之类不认（可能在跟同事说话）
    expect(say(projectSession, '去医院复诊做完了', 'feishu')).toEqual({ handled: false });
  });

  it('对话接着群：你在桌面上说的那句，回执只留在桌面，不发到群；群里说的照旧回到群；接着单聊的桌面回执照旧转到单聊（监督审 f35801d E1）', async () => {
    const { say, projectSession, personalSession, groupConv, forwarded, lastSystem } = await setup();
    const fresh = db().channels.getConversation(groupConv.id)!;
    db().channels.setConversation(fresh.id, fresh.version, { groupAllowed: true, defaultWorkspaceId: fresh.defaultWorkspaceId });
    const desk = (text: string) => {
      forwarded.length = 0;
      expect(say(projectSession, text).handled).toBe(true);
      return forwarded.filter((f) => f.conversation.kind === 'group');
    };
    expect(desk('提醒我明天下午三点去医院复诊')).toEqual([]);
    expect(lastSystem(projectSession)).toContain('去医院复诊');
    // 改待办、对上多条这几种回执也一样
    expect(desk('记一下发版说明')).toEqual([]);
    expect(db().todos.allOpen().map((t) => t.title)).toContain('发版说明');
    expect(desk('发版说明做完了')).toEqual([]);
    expect(lastSystem(projectSession)).toContain('标成完成了');
    expect(desk('记一下改接口文档')).toEqual([]);
    expect(desk('记一下改部署文档')).toEqual([]);
    expect(desk('文档做完了')).toEqual([]);
    expect(lastSystem(projectSession)).toContain('对上了 2 条');
    // 桌面上的那条照样署名 PalDock（speaker），只是不带转发的来源
    const row = db().db.get<{ source: string | null; speaker: string | null }>(`SELECT source, speaker FROM messages WHERE session_id = ? AND role = 'system' ORDER BY id DESC LIMIT 1`, projectSession);
    expect(row).toEqual({ source: null, speaker: 'paldock' });

    forwarded.length = 0;
    expect(say(projectSession, '提醒我明天下午四点开会', 'feishu').handled).toBe(true);
    expect(forwarded.map((f) => f.conversation.id)).toEqual([groupConv.id]);

    const ref = { provider: 'telegram' as const, account: 'bot', tenant: '', chatId: 'c1', threadKey: '', kind: 'dm' as const };
    const account = db().channels.upsertAccount(ref, 'u1', '我');
    if (account.status !== 'active') db().channels.setAccountStatus(account.id, account.version, 'active');
    const dm = db().channels.upsertConversation(ref, account.id, '我');
    db().channels.setMainSession(dm.id, personalSession);
    forwarded.length = 0;
    expect(say(personalSession, '提醒我明天下午五点取快递').handled).toBe(true);
    expect(forwarded.map((f) => [f.conversation.id, f.card.includes('取快递')])).toEqual([[dm.id, true]]);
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

  it('今天先做什么：有审批、卡住的步骤在等你时末尾说一句在简报里；个人空间算全部项目，项目里只算这个项目（P5 收尾第 2 项）', async () => {
    const { say, personalSession, projectSession, personal, project, lastSystem } = await setup();
    mk(personal.id, '交周报', { importance: 3 });
    mk(project.id, '部署结果');
    const make = (workspaceId: string, title: string) => {
      const record = db().tasks.createTask({ workspaceId, title, goal: title, role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: title }).record;
      const run = db().runs.createRun({ subtaskId: record.subtask.id, sessionId: record.session.id, runtime: 'claude' }).record.id;
      return { subtask: record.subtask.id, run };
    };
    expect(say(personalSession, '今天先做什么').handled).toBe(true);
    expect(lastSystem(personalSession)).toBe('今天的次序：\n1. 交周报（标了重要）\n2. 部署结果');
    const other = db().tasks.ensureWorkspace('另一个项目', 'D:/另一个项目');
    const ask = make(project.id, '装依赖');
    db().runs.requestApproval({ runId: ask.run, kind: 'command', riskLevel: 'medium', summary: 'pnpm install', detail: null, cwd: null, nativeRequestId: 'r1', ttlMs: 86_400_000 });
    db().db.run(`UPDATE subtasks SET status = 'blocked' WHERE id = ?`, make(other.id, '迁移数据').subtask);
    expect(say(personalSession, '今天先做什么').handled).toBe(true);
    expect(lastSystem(personalSession)).toBe('今天的次序：\n1. 交周报（标了重要）\n2. 部署结果\n另有 2 件等你决定，在简报里');
    expect(say(projectSession, '今天先做什么').handled).toBe(true);
    expect(lastSystem(projectSession)).toBe('今天的次序：\n1. 部署结果\n另有 1 件等你决定，在简报里\n只列了这个项目的，全部在个人空间看。');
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
    expect(interrupts.map((i) => i.body)).toEqual(['吃药（原定 12 月 20 日（周日）21:00）']);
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
    // 说出去了、还没记账就被结束：下次启动不再说一遍，账补上
    db().db.run(`UPDATE todo_fires SET status = 'missed'`);
    setNow(new Date(2026, 11, 21, 10, 5));
    todos.tick();
    expect(interrupts).toHaveLength(1);
    expect(db().todos.missedFires()).toEqual([]);
  });
});

describe('监督复审 718d013 第 2 条：对不上已有待办的完整说法照新待办记（零模型）', () => {
  it('「提醒我明天下午三点把报告做完」「记一下把报告做完」宿主直接记；对得上已有的照旧是改', async () => {
    const { say, personalSession, lastSystem, allTodos } = await setup();
    expect(say(personalSession, '提醒我明天下午三点把报告做完')).toEqual({ handled: true, note: '宿主记下了待办' });
    expect(lastSystem(personalSession)).toBe('记下了：把报告做完，12 月 18 日（周五）15:00 提醒你（记在个人待办）。不对就直接说。');
    expect(say(personalSession, '记一下把报告做完')).toEqual({ handled: true, note: '宿主记下了待办' });
    expect(allTodos()).toHaveLength(2);
    // 光一句、对不上：照旧交协调助手，不记
    expect(say(personalSession, '季度总结做完了')).toEqual({ handled: false });
    expect(allTodos()).toHaveLength(2);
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

  it('做成的那一刻被强行结束：下次启动补上；做成以后他重新打开的不动', async () => {
    const { personal, project, todos, setNow } = await setup();
    const delegated = (title: string) => {
      const task = db().tasks.createTask({ workspaceId: project.id, title, goal: title, role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: title }).record.task;
      return { task, todo: db().todos.create({ workspaceId: personal.id, title, source: 'desk', linkedTaskId: task.id }, null).record };
    };
    const [lost, reopened, running] = [delegated('漏了的'), delegated('重新打开的'), delegated('还在做的')];
    const at = new Date(2026, 11, 17, 16, 0);
    for (const { task } of [lost, reopened]) db().db.run(`UPDATE tasks SET status = 'succeeded', updated_at = ? WHERE id = ?`, at.toISOString(), task.id);
    setNow(new Date(2026, 11, 17, 17, 0));
    db().todos.update(reopened.todo.id, reopened.todo.version, { status: 'doing' });
    todos.start();
    todos.stop();
    expect([lost, reopened, running].map(({ todo }) => db().todos.get(todo.id)!.status)).toEqual(['waiting_confirm', 'doing', 'todo']);
  });
});

describe('监督 12-18 复审 8189564', () => {
  const mk = (ws: string, title: string, extra: Partial<TodoRecord> = {}) => db().todos.create({ workspaceId: ws, title, source: 'desk', ...extra }, null).record;

  it('1 到点只交一个单聊，带上来源聊天：单聊里记的是那个单聊，群里记的个人提醒是那个群（同渠道的单聊由渠道挑），桌面记的为空', async () => {
    const { say, personalSession, projectSession, todos, origins, presence, setNow, groupConv } = await setup();
    const dm = db().channels.upsertConversation({ provider: 'telegram', account: 'bot', tenant: '', chatId: 'u1', threadKey: '', kind: 'dm' }, null, '单聊');
    db().channels.setMainSession(dm.id, personalSession);
    say(personalSession, '提醒我明天下午三点开会', 'telegram');
    say(projectSession, '提醒我明天下午三点交报告', 'feishu');
    const desk = db().coordinator.createMainSession(db().todos.allOpen()[0]!.workspaceId, '桌面').record.sessionId;
    say(desk, '提醒我明天下午三点喝水');
    presence.idle = true;
    setNow(new Date(2026, 11, 18, 15, 0));
    todos.tick();
    expect(origins.sort()).toEqual([dm.id, groupConv.id, null].sort());
  });

  it('1 只发一个：来源单聊优先；群来的发同渠道单聊；否则最近用过的；一个都没有返回空', () => {
    const c = (id: string, provider: 'feishu' | 'telegram', lastSeenAt: string) => ({ id, provider, lastSeenAt }) as never;
    const fs = c('fs', 'feishu', '2026-12-17T01:00:00Z');
    const tg = c('tg', 'telegram', '2026-12-17T05:00:00Z');
    expect(pickPhone([fs, tg], { id: 'fs', provider: 'feishu' })).toBe(fs);
    expect(pickPhone([fs, tg], { id: 'group', provider: 'feishu' })).toBe(fs);
    expect(pickPhone([fs, tg], undefined)).toBe(tg);
    expect(pickPhone([], undefined)).toBeUndefined();
  });

  it('2 项目对话里：完成只认带「了」或「已」的；今天先做什么只列这个项目的，项目里没有待办就交协调助手', async () => {
    const { say, projectSession, project, personal, lastSystem } = await setup();
    expect(say(projectSession, '今天先做什么')).toEqual({ handled: false });
    const t = mk(project.id, '部署结果');
    mk(personal.id, '买牛奶');
    for (const text of ['完成部署结果', '完成：部署结果', '部署结果完成', '部署结果搞定']) expect(say(projectSession, text)).toEqual({ handled: false });
    expect(say(projectSession, '今天先做什么').handled).toBe(true);
    expect(lastSystem(projectSession)).toBe('今天的次序：\n1. 部署结果\n只列了这个项目的，全部在个人空间看。');
    expect(say(projectSession, '部署结果已完成').handled).toBe(true);
    expect(db().todos.get(t.id)!.status).toBe('done');
  });

  it('3 延期的到了日子回到今天的次序；以后才做的不列；计划今天的排在远处截止前；对话里最多 7 条', async () => {
    const { say, personalSession, lastSystem, personal, setNow } = await setup();
    mk(personal.id, '写周报', { plannedOn: '2026-12-17' });
    say(personalSession, '把写周报推到明天');
    say(personalSession, '今天先做什么');
    expect(lastSystem(personalSession)).toBe('今天没有要做的待办。');
    setNow(new Date(2026, 11, 18, 9, 0));
    mk(personal.id, '十天后截止的事', { dueAt: new Date(2026, 11, 28, 18, 0).toISOString() });
    mk(personal.id, '下个月才做的事', { plannedOn: '2027-01-20' });
    mk(personal.id, '标了重要没日期', { importance: 3 });
    say(personalSession, '今天先做什么');
    expect(lastSystem(personalSession)).toBe('今天的次序：\n1. 写周报（计划今天做，从 12 月 17 日推过来的）\n2. 标了重要没日期（标了重要）\n3. 十天后截止的事（10 天后截止）');
    for (let i = 1; i <= 6; i++) mk(personal.id, `杂事${i}`);
    say(personalSession, '今天先做什么');
    const lines = lastSystem(personalSession)!.split('\n');
    expect(lines.filter((l) => /^\d+\. /.test(l))).toHaveLength(7);
    expect(lines.at(-1)).toBe('另有 2 条排在后面，在待办页看');
  });

  it('4 一条投递出错不挡后面的、下次再试；群提醒只发一遍；投之前已了结的标掉不投', async () => {
    const { say, personalSession, projectSession, todos, delivery, interrupts, groups, setNow } = await setup();
    say(projectSession, '周五下午三点开会，到时在群里提醒大家', 'feishu');
    say(personalSession, '提醒我明天下午三点交报告');
    say(personalSession, '提醒我明天下午三点喝水');
    say(personalSession, '喝水做完了');
    const remind = delivery.remind.bind(delivery);
    let failures = 3;
    delivery.remind = (m, quiet, origin) => {
      if (m.body === '开会' && failures-- > 0) throw new Error('投递坏了');
      return remind(m, quiet, origin);
    };
    setNow(new Date(2026, 11, 18, 15, 0));
    for (let i = 0; i < 5; i++) todos.tick();
    expect(interrupts.map((i) => i.body).sort()).toEqual(['交报告', '开会']);
    expect(groups).toHaveLength(1);
    expect(db().todos.pendingFires()).toEqual([]);
  });

  it('6 错过的里有标了重要的就打扰（不要求已过截止），已过截止的排最前', async () => {
    const { todos, interrupts, personal, setNow } = await setup();
    const at = new Date(2026, 11, 18, 9, 0).toISOString();
    const add = (title: string, extra: Partial<TodoRecord>) => db().todos.create({ workspaceId: personal.id, title, source: 'desk', ...extra }, { kind: 'once', fireAt: at, rule: null, nextFireAt: at });
    add('普通的', {});
    add('续签', { importance: 3, dueAt: new Date(2026, 11, 30, 18, 0).toISOString() });
    add('交税', { importance: 3, dueAt: new Date(2026, 11, 19, 18, 0).toISOString() });
    setNow(new Date(2026, 11, 21, 10, 0));
    todos.tick();
    expect(interrupts).toMatchObject([{ title: '错过的提醒', body: '【重要，已过截止】交税\n【重要】续签\n普通的' }]);
  });

  it('8 对上多条：宿主列出来，不改，不叫模型', async () => {
    const { say, personalSession, personal, lastSystem } = await setup();
    mk(personal.id, '周报初稿');
    mk(personal.id, '周报终稿');
    expect(say(personalSession, '周报做完了')).toEqual({ handled: true, note: '宿主列出了对上的几条，没改' });
    expect(lastSystem(personalSession)).toBe('对上了 2 条：周报初稿、周报终稿。说全一点我再改。');
    expect(db().todos.allOpen().map((t) => t.status)).toEqual(['todo', 'todo']);
    // 否定的说法带着否定字，对不上任何一条
    for (const text of ['周报没完成', '周报不用完成了']) expect(say(personalSession, text)).toEqual({ handled: false });
  });

  it('12 稍后提醒也发 todo.changed（待办页跟着刷新）', async () => {
    const { say, personalSession, personal } = await setup();
    mk(personal.id, '复诊');
    const before = db().db.get<{ n: number }>(`SELECT count(*) AS n FROM events WHERE type = 'todo.changed'`)!.n;
    say(personalSession, '复诊明早再提醒');
    expect(db().db.get<{ n: number }>(`SELECT count(*) AS n FROM events WHERE type = 'todo.changed'`)!.n).toBe(before + 1);
  });
});

describe('监督 12-18 复审 3d3b85e', () => {
  const mk = (ws: string, title: string, extra: Partial<TodoRecord> = {}) => db().todos.create({ workspaceId: ws, title, source: 'desk', ...extra }, null).record;

  it('A 周期提醒的「做完了」：不标完成、不停提醒；今天这次还没响就跳过今天这次；取消照旧停掉整个周期', async () => {
    const { say, personalSession, lastSystem, allTodos, todos, interrupts, setNow } = await setup();
    say(personalSession, '提醒我每天晚上九点吃药');
    const [todo] = allTodos();
    expect(say(personalSession, '吃药做完了')).toEqual({ handled: true, note: '宿主按周期提醒的这一次处理了，没标完成' });
    expect(lastSystem(personalSession)).toBe('好，「吃药」今天这次不提醒了，下次 12 月 18 日（周五）21:00 照常提醒。要整个停掉就说一声。');
    expect(db().todos.get(todo!.id)!.status).toBe('todo');
    setNow(new Date(2026, 11, 17, 21, 1));
    todos.tick();
    expect(interrupts).toEqual([]);
    // 今天这次已经跳过（下次在明天）：再说一次只说明，不再跳
    say(personalSession, '吃药做完了');
    expect(lastSystem(personalSession)).toBe('「吃药」是每天 21:00 的周期提醒，下次 12 月 18 日（周五）21:00 照常提醒。要整个停掉就说一声。');
    setNow(new Date(2026, 11, 18, 21, 0));
    todos.tick();
    expect(interrupts.map((i) => i.body)).toEqual(['吃药']);
  });

  it('B 暂缓清掉计划日（记进延期前），不再列在今天；还有会响的提醒回执里带一句', async () => {
    const { say, personalSession, personal, lastSystem } = await setup();
    const t = mk(personal.id, '周报', { plannedOn: '2026-12-17' });
    const at = new Date(2026, 11, 18, 9, 0).toISOString();
    db().todos.remindAgain(t.id, at);
    say(personalSession, '周报先暂缓');
    expect(lastSystem(personalSession)).toBe('好，「周报」先暂缓，截止没变。提醒还在：12 月 18 日（周五）09:00。');
    expect(db().todos.get(t.id)).toMatchObject({ status: 'postponed', plannedOn: null, postponedFrom: '2026-12-17' });
    say(personalSession, '今天先做什么');
    expect(lastSystem(personalSession)).toBe('今天没有要做的待办。');
    // 暂缓以后再推：计划日是空的，留着之前记的延期前
    say(personalSession, '把周报推到下周一');
    expect(db().todos.get(t.id)).toMatchObject({ status: 'postponed', plannedOn: '2026-12-21', postponedFrom: '2026-12-17' });
    say(personalSession, '周报先暂缓');
    expect(db().todos.get(t.id)).toMatchObject({ plannedOn: null, postponedFrom: '2026-12-21' });
  });

  it('C 没计划日的按下次提醒算：以后才提醒的不列，今天提醒的按计划今天排、写几点提醒；没提醒的照旧列', async () => {
    const { say, personalSession, lastSystem } = await setup();
    say(personalSession, '提醒我每月31号交房租');
    say(personalSession, '提醒我下周一交季度总结');
    say(personalSession, '提醒我晚上八点给老王打电话');
    say(personalSession, '记一下买牛奶');
    say(personalSession, '记个待办：整理发票，很重要');
    say(personalSession, '今天先做什么');
    expect(lastSystem(personalSession)).toBe('今天的次序：\n1. 给老王打电话（今天 20:00 提醒）\n2. 整理发票（标了重要）\n3. 买牛奶');
  });

  it('D 项目有待办但今天这一份是空的：「今天先做什么」交项目的协调助手', async () => {
    const { say, projectSession, project } = await setup();
    mk(project.id, '下个月的发版', { plannedOn: '2027-01-20' });
    expect(say(projectSession, '今天先做什么')).toEqual({ handled: false });
  });
});

describe('监督 12-18 复审 0bddd95', () => {
  it('2 对话「X 做完了」对上带周期提醒、等你确认的：回到待办，也跳过今天这次，一句回执说清（和页面上确认完成一致）', async () => {
    const { say, personalSession, personal, lastSystem, todos, interrupts, setNow } = await setup();
    const t = db().todos.create(
      { workspaceId: personal.id, title: '核对日报', source: 'desk', needsConfirm: true },
      { kind: 'recurring', fireAt: null, rule: { every: 'day', at: '21:00' }, nextFireAt: new Date(2026, 11, 17, 21, 0).toISOString() },
    ).record;
    db().todos.update(t.id, t.version, { status: 'waiting_confirm' });
    expect(say(personalSession, '核对日报做完了').handled).toBe(true);
    expect(lastSystem(personalSession)).toBe('好，「核对日报」这次确认了，回到待办；今天这次不提醒了，下次 12 月 18 日（周五）21:00 照常提醒。要整个停掉就说一声。');
    expect(db().todos.get(t.id)!.status).toBe('todo');
    setNow(new Date(2026, 11, 17, 21, 1));
    todos.tick();
    expect(interrupts).toEqual([]);
  });
});

describe('监督 12-18 复审 53f9df3', () => {
  const once = (ws: string, title: string, at: Date | null, extra: Partial<TodoRecord> = {}) =>
    db().todos.create({ workspaceId: ws, title, source: 'desk', ...extra }, at ? { kind: 'once', fireAt: at.toISOString(), rule: null, nextFireAt: at.toISOString() } : null).record;
  const changedCount = () => db().db.get<{ n: number }>(`SELECT count(*) AS n FROM events WHERE type = 'todo.changed'`)!.n;

  it('1 他本人那一轮重新打开：对话里那句按真实结果说（接回了 / 时刻已过没接 / 本来没设提醒）', async () => {
    const { todos, personal, personalSession, lastSystem, setNow } = await setup();
    const later = once(personal.id, '交报告', new Date(2026, 11, 18, 9, 0));
    const past = once(personal.id, '复诊', new Date(2026, 11, 17, 16, 0));
    const bare = once(personal.id, '买牛奶', null);
    for (const t of [later, past, bare]) todos.act({ todoId: t.id, expectedVersion: t.version, action: 'done' });
    setNow(new Date(2026, 11, 17, 17, 0));
    const reopen = (id: string) => todos.toolUpdate({ id, version: db().todos.get(id)!.version, status: 'todo' }, { mayEdit: true, mayConfirm: true }, personalSession);
    reopen(later.id);
    expect(lastSystem(personalSession)).toBe('按你说的，把「交报告」重新打开了。提醒接着：下次 12 月 18 日（周五）09:00。不对就直接说，或在待办页改回。');
    reopen(past.id);
    expect(lastSystem(personalSession)).toBe('按你说的，把「复诊」重新打开了。原来的提醒时间已经过了，没有接回。不对就直接说，或在待办页改回。');
    reopen(bare.id);
    expect(lastSystem(personalSession)).toBe('按你说的，把「买牛奶」重新打开了。这条本来就没设提醒。不对就直接说，或在待办页改回。');
  });

  it('2 「今天先做X」宿主认（个人空间和单聊）：只改今日次序、发事件；置顶的还在前面照实说；项目对话、对不上、别的状态不拦', async () => {
    const { todos, say, personal, project, personalSession, projectSession, lastSystem } = await setup();
    const report = once(personal.id, '交周报', null, { dueAt: new Date(2026, 11, 17, 18, 0).toISOString() });
    const doc = once(personal.id, '写文档', null, { plannedOn: '2026-12-17' });
    const waiting = once(personal.id, '等合同', null);
    db().todos.update(waiting.id, waiting.version, { status: 'waiting_others', waitingOn: '小王' });
    once(project.id, '发版说明', null, { plannedOn: '2026-12-17' });
    const before = changedCount();
    expect(say(personalSession, '今天先做文档')).toEqual({ handled: true, note: '宿主改了今天的次序' });
    expect(lastSystem(personalSession)).toBe('好，今天先做「写文档」，排到今天最前了。只改了今天的次序，截止和重要都没变。');
    expect(changedCount()).toBeGreaterThan(before);
    expect(todos.board().today.map((t) => t.title).slice(0, 2)).toEqual(['写文档', '交周报']);
    expect(db().todos.get(doc.id)).toMatchObject({ dueAt: null, importance: 2, pinnedRank: null });
    // 再说一个：原来排过的顺延
    say(personalSession, '今天先交周报吧');
    expect([...db().todos.dayPlan('2026-12-17')].sort((a, b) => a[1] - b[1]).map(([id]) => id)).toEqual([report.id, doc.id]);
    // 前面有置顶的
    const pinned = once(personal.id, '回电话', null);
    todos.act({ todoId: pinned.id, expectedVersion: pinned.version, action: 'pin' });
    say(personalSession, '今天先写文档');
    expect(lastSystem(personalSession)).toBe('好，今天先做「写文档」，排在置顶的 1 条后面。只改了今天的次序，截止和重要都没变。');
    // 不拦：项目对话里、对不上、等别人的
    expect(say(projectSession, '今天先做发版说明')).toEqual({ handled: false });
    expect(say(personalSession, '今天先休息')).toEqual({ handled: false });
    expect(say(personalSession, '今天先做等合同')).toEqual({ handled: false });
    // 对上多条：列出来不改
    once(personal.id, '写文档大纲', null);
    expect(say(personalSession, '今天先做文档')).toEqual({ handled: true, note: '宿主列出了对上的几条，没改' });
    expect(lastSystem(personalSession)).toBe('对上了 2 条：写文档、写文档大纲。说全一点我再改。');
  });

  it('2 工具改今日次序也发事件（页面跟着重取）', async () => {
    const { todos, personal } = await setup();
    const a = once(personal.id, '甲', null);
    const before = changedCount();
    todos.toolUpdate({ id: a.id, version: a.version, todayOrder: [a.id] }, { mayEdit: true, mayConfirm: false }, null);
    expect(changedCount()).toBeGreaterThan(before);
  });

  it('3 稍后提醒挪动还没响的一次性提醒：回执写从哪改到哪；响过的照旧说再提醒你', async () => {
    const { say, personal, personalSession, lastSystem, todos, setNow } = await setup();
    // 周一说「周四复诊提前一天提醒我」记的是周三 09:00；没响就说明早再提醒
    once(personal.id, '复诊', new Date(2026, 11, 19, 9, 0));
    say(personalSession, '复诊明早再提醒');
    expect(lastSystem(personalSession)).toBe('好，「复诊」的提醒从 12 月 19 日（周六）09:00 改到 12 月 18 日（周五）09:00，截止没变。');
    // 响过以后再说
    once(personal.id, '交报告', new Date(2026, 11, 17, 16, 0));
    setNow(new Date(2026, 11, 17, 16, 1));
    todos.tick();
    say(personalSession, '交报告明早再提醒');
    expect(lastSystem(personalSession)).toBe('好，「交报告」12 月 18 日（周五）09:00 再提醒你，截止没变。');
  });
});

describe('监督 12-18 复审 44832f8', () => {
  it('1 只说了「今天」：九点以后说「记一下今天 X」也记成今天，「推到今天」也认；「提醒我今天 X」到这时说不准；早上八点照常', async () => {
    const { say, todos, personal, personalSession, lastSystem, allTodos, setNow } = await setup();
    setNow(new Date(2026, 11, 17, 15, 0));
    expect(say(personalSession, '记一下今天交周报')).toEqual({ handled: true, note: '宿主记下了待办' });
    expect(lastSystem(personalSession)).toBe('记下了：交周报，12 月 17 日（周四）做，没设提醒（记在个人待办）。不对就直接说。');
    expect(todos.add('记一下今天去银行')).toEqual({ added: true, receipt: '记下了：去银行，12 月 17 日（周四）做，没设提醒（记在个人待办）。' });
    expect(allTodos().map((t) => [t.title, t.plannedOn])).toEqual([['交周报', '2026-12-17'], ['去银行', '2026-12-17']]);
    expect(say(personalSession, '提醒我今天去邮局')).toEqual({ handled: false });
    const later = db().todos.create({ workspaceId: personal.id, title: '体检', source: 'desk', plannedOn: '2026-12-21' }, null).record;
    say(personalSession, '把体检推到今天');
    expect(db().todos.get(later.id)).toMatchObject({ status: 'postponed', plannedOn: '2026-12-17' });
    expect(say(personalSession, '体检今天再提醒')).toEqual({ handled: false });
    setNow(new Date(2026, 11, 18, 8, 0));
    say(personalSession, '记一下今天交月报');
    expect(allTodos().find((t) => t.title === '交月报')).toMatchObject({ plannedOn: '2026-12-18' });
  });
});

describe('独立审查 6add282 第 5 条：换时区后周期提醒按当地钟点', () => {
  const at = (iso: string) => new Date(iso);

  it('还没响的那次：到新时区的当地 09:00 才响，原来的时刻不响；到点前一分钟不响', async () => {
    const { say, personalSession, todos, interrupts, setNow } = await setup();
    say(personalSession, '每天早上九点提醒我喝水'); // 上海 12-17 15:00 说的，下一次 12-18 09:00
    process.env.TZ = 'America/Los_Angeles';
    setNow(at('2026-12-18T01:00:00Z')); // 上海 12-18 09:00，洛杉矶 12-17 17:00
    todos.tick();
    expect(interrupts).toEqual([]);
    setNow(new Date(2026, 11, 18, 8, 59));
    todos.tick();
    expect(interrupts).toEqual([]);
    setNow(new Date(2026, 11, 18, 9, 0));
    todos.tick();
    todos.tick();
    expect(interrupts).toMatchObject([{ body: '喝水' }]);
    setNow(new Date(2026, 11, 19, 9, 0));
    todos.tick();
    expect(interrupts).toHaveLength(2);
  });

  it('当天已经响过：换过去以后同一天不再响，第二天当地 09:00 响', async () => {
    const { say, personalSession, todos, interrupts, setNow } = await setup();
    say(personalSession, '每天早上九点提醒我喝水');
    setNow(new Date(2026, 11, 18, 9, 0));
    todos.tick();
    expect(interrupts).toHaveLength(1);
    process.env.TZ = 'America/Los_Angeles';
    setNow(new Date(2026, 11, 18, 9, 0)); // 洛杉矶的 12-18 09:00：这一天在上海响过了
    todos.tick();
    expect(interrupts).toHaveLength(1);
    setNow(new Date(2026, 11, 19, 9, 0));
    todos.tick();
    expect(interrupts).toHaveLength(2);
  });

  it('往东换、当地钟点已经过了：当到点没响的补一次；一次性的是绝对时刻，不跟着变', async () => {
    process.env.TZ = 'America/Los_Angeles';
    const { say, personalSession, todos, interrupts, setNow } = await setup();
    setNow(new Date(2026, 11, 17, 15, 0));
    say(personalSession, '每天早上九点提醒我喝水'); // 洛杉矶 12-18 09:00
    say(personalSession, '提醒我明天下午三点开会'); // 洛杉矶 12-18 15:00 = 上海 12-19 07:00
    process.env.TZ = 'Asia/Shanghai';
    setNow(new Date(2026, 11, 18, 10, 0));
    todos.tick();
    expect(interrupts.map((i) => i.body)).toEqual(['喝水（原定 09:00）']);
    setNow(new Date(2026, 11, 19, 6, 59));
    todos.tick();
    expect(interrupts).toHaveLength(1);
    setNow(new Date(2026, 11, 19, 7, 0));
    todos.tick();
    expect(interrupts.map((i) => i.body)).toEqual(['喝水（原定 09:00）', '开会']);
  });
});

describe('独立审查 6add282 第 8 条：交办的时候待办了结了', () => {
  it.each([
    ['done', '标成完成了'],
    ['cancelled', '取消了'],
  ] as const)('建任务的时候改成 %s：只记关联，不改回进行中，提醒不接回，回执照实说', async (status, said) => {
    const { say, personalSession, project, todos, allTodos } = await setup();
    say(personalSession, '提醒我明天下午三点开会');
    const t = allTodos()[0]!;
    const task = db().tasks.createTask({ workspaceId: project.id, title: '开会材料', goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'k' }).record.task;
    const r = await todos.delegate({ todoId: t.id, expectedVersion: t.version, workspaceId: project.id, goal: 'g', idempotencyKey: 'k' }, async () => {
      db().todos.update(t.id, t.version, { status });
      return { task };
    });
    expect(r.receipt).toBe(`交给项目「R」了：任务「开会材料」。交办的时候这条待办已经${said}，没有改回来；任务照常在做，不要的话到任务页停掉。`);
    expect(db().todos.get(t.id)).toMatchObject({ status, linkedTaskId: task.id });
    expect(db().todos.triggersOf(t.id)[0]!.nextFireAt).toBeNull();
  });
});

describe.each(['Asia/Shanghai', 'America/Los_Angeles'])('快速输入：时间已经过去的直说，带空格的钟点照记 · %s', (tz) => {
  it('昨天的、今天已过的说已经过去；说不清的照旧请他换说法', async () => {
    process.env.TZ = tz;
    const { todos, setNow, allTodos } = await setup();
    setNow(new Date(2026, 11, 23, 10, 0));
    const past = '这个时间已经过去了，没记。要提醒就说以后的时间（例如「明天下午三点提醒我交报告」）。';
    for (const text of ['昨天下午三点开会', '提醒我今天上午九点开会']) expect(todos.add(text)).toEqual({ added: false, receipt: past });
    expect(todos.add('提醒我四点开会').receipt).toMatch(/^时间说得不够准，没记。/);
    expect(todos.add('提醒我明天下午 ４点开会').receipt).toMatch(/^时间说得不够准，没记。/);
    expect(allTodos()).toEqual([]);
    expect(todos.add('提醒我明天下午 4 点开会')).toEqual({ added: true, receipt: '记下了：开会，12 月 24 日（周四）16:00 提醒你（记在个人待办）。' });
  });

  it('提前以后已经过去的直说是这个原因（审 9cca468）；「提前…」后面还有事的照原样记', async () => {
    process.env.TZ = tz;
    const { todos, setNow, allTodos } = await setup();
    setNow(new Date(2026, 11, 23, 10, 0));
    expect(todos.add('提醒我周四复诊，提前一天')).toEqual({ added: false, receipt: '提前以后的时间已经过去了，没记。要提醒就说以后的时间，或者少提前一点。' });
    expect(allTodos()).toEqual([]);
    expect(todos.add('提醒我明天告诉小王提前三天订票')).toEqual({ added: true, receipt: '记下了：告诉小王提前三天订票，12 月 24 日（周四）09:00 提醒你（记在个人待办）。' });
  });
});
