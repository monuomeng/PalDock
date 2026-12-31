import type { EphemeralEvent, PersistentEvent } from '@paldock/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { DeliveryService, TodoService, clearPersonalData } from '../../packages/application/src/index.js';
import { openStore, type Store } from '../../packages/storage-sqlite/src/index.js';

/**
 * 真实使用体验验证里的两处（0.6.0-p6.2）：
 * B1 改期以后提醒跟着走（旧日子不响，新日子按原钟点响，周期的不动）；
 * A3 设的提醒到点时在免打扰里：设的时候说压到几点、问要不要照响，标重要的也一样；免打扰的规则不动。
 */
let store: Store | undefined;
const db = () => store!;
afterEach(() => {
  store?.close();
  store = undefined;
});

type Interrupt = Extract<EphemeralEvent, { type: 'delivery.interrupt' }>;
const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m);

/** 2026-12-17 周四 08:50。 */
async function setup() {
  let nowMs = at(17, 8, 50).getTime();
  const now = () => new Date(nowMs);
  store = await openStore(':memory:', now);
  const interrupts: Interrupt[] = [];
  const publish = (events: PersistentEvent[]) => (delivery.onEvents(events), todos.onEvents(events));
  const delivery: DeliveryService = new DeliveryService({
    store,
    publish,
    publishEphemeral: (e) => void (e.type === 'delivery.interrupt' && interrupts.push(e)),
    log: () => {},
    presence: () => ({ uiRunning: true, idle: false, locked: false }) as never,
    sessionOfTask: () => undefined,
    toPhone: () => false,
    now,
  });
  const todos: TodoService = new TodoService({ store, publish, log: () => {}, delivery: () => delivery, toConversation: () => true, now });
  const personal = db().tasks.ensurePersonalSpace('D:/data/personal');
  const project = db().tasks.ensureWorkspace('R', 'D:/r');
  const session = db().coordinator.createMainSession(personal.id, '个人').record.sessionId;
  const say = (text: string, sessionId = session, by = 'desktop') => {
    const id = db().messages.append(sessionId, 'user', text, null, by === 'desktop' ? null : (by as 'feishu')).record.id;
    const handled = todos.intercept(sessionId, text, null, by, null, id).handled;
    return handled ? db().coordinator.recentMessages(sessionId, 1)[0]!.body : null;
  };
  /** 走到某个时刻，返回这期间到点弹出来的。 */
  const go = (d: Date) => {
    const from = interrupts.length;
    for (; nowMs < d.getTime(); nowMs = Math.min(nowMs + 30 * 60_000, d.getTime())) todos.tick(), delivery.tick();
    todos.tick();
    delivery.tick();
    return interrupts.slice(from).map((i) => `${i.title}|${i.body}`);
  };
  const quiet = (from = '22:00', to = '07:00') =>
    db().preferences.create({ scope: 'long', kind: 'notify', status: 'active', source: 'own_words', topic: 'notify.quiet', rule: { v: 1, from, to, days: 'every', tier: 'quiet' }, text: '晚上十点以后别打扰我' }).record;
  const find = (title: string) => db().todos.allOpen().find((t) => t.title === title)!;
  const nextOf = (title: string) => db().todos.triggersOf(find(title).id).map((t) => t.nextFireAt);
  return { todos, delivery, personal, project, session, say, go, quiet, find, nextOf };
}

it('回执里的日子：今年的不写年份，跨了年的写上（时钟钉在 2026-12-17，不随哪天跑变）', async () => {
  const { say } = await setup();
  expect(say('12月31日上午十点提醒我交房租')).toContain('交房租，12 月 31 日（周四）10:00 提醒你');
  expect(say('1月4日上午十点提醒我交房租')).toContain('交房租，2027 年 1 月 4 日（周一）10:00 提醒你');
});

describe('B1 改期带着提醒走', () => {
  it('「开周会改到后天」：旧日子不响，新日子按原来的钟点响，回执写新的提醒时刻', async () => {
    const { say, go, nextOf } = await setup();
    say('明天上午十点提醒我开周会');
    expect(say('开周会改到后天')).toBe('好，「开周会」推到 12 月 19 日（周六），截止没变。提醒跟着改到 12 月 19 日（周六）10:00。');
    expect(nextOf('开周会')).toEqual([at(19, 10).toISOString()]);
    expect(go(at(19, 9, 30))).toEqual([]);
    expect(go(at(19, 10, 5))).toEqual([expect.stringContaining('开周会')]);
  });

  it('已经响过再说改到哪天：到那天按原来的钟点再响；响完又稍后提醒过的，钟点还是当初设的', async () => {
    const { say, go, nextOf } = await setup();
    say('今天上午十点提醒我开周会');
    go(at(17, 10, 5));
    say('开周会一小时后再提醒我');
    expect(nextOf('开周会')).toEqual([at(17, 11, 5).toISOString()]);
    expect(say('开周会改到后天')).toContain('提醒跟着改到 12 月 19 日（周六）10:00');
    expect(go(at(19, 9, 30))).toEqual([]);
    expect(go(at(19, 10, 5))).toHaveLength(1);
  });

  it('提前一天提醒的照样提前一天；提前到已经过去的放在新的那天', async () => {
    const { say, nextOf } = await setup();
    say('提醒我下周一复诊，提前一天');
    expect(nextOf('复诊')).toEqual([at(20, 9).toISOString()]);
    say('复诊推到下周三');
    expect(nextOf('复诊')).toEqual([at(22, 9).toISOString()]);
    // 现在 08:50，提前一天是昨天，放在 17 号当天 09:00
    expect(say('复诊改到今天')).toContain('提醒跟着改到 12 月 17 日（周四）09:00');
  });

  it('推到今天、原来的钟点今天已经过了：旧的不再响，说清楚', async () => {
    const { say, go, nextOf } = await setup();
    say('明天上午八点提醒我交水费');
    expect(say('交水费改到今天')).toBe('好，「交水费」推到 12 月 17 日（周四），截止没变。原来的提醒 08:00 已经过了，不再响；还要提醒就说个时间。');
    expect(nextOf('交水费')).toEqual([null]);
    expect(go(at(18, 9))).toEqual([]);
  });

  it('周期提醒不动，回执说照旧；没有提醒的回执不提提醒；暂缓的提醒照旧留着', async () => {
    const { say, nextOf } = await setup();
    say('每天晚上八点提醒我吃药');
    expect(say('吃药改到后天')).toBe('好，「吃药」推到 12 月 19 日（周六），截止没变。每天 20:00 的周期提醒照旧。');
    expect(nextOf('吃药')).toEqual([at(17, 20).toISOString()]);
    say('记一下写周报');
    expect(say('写周报推到明天')).toBe('好，「写周报」推到 12 月 18 日（周五），截止没变。');
    say('明天上午十点提醒我开周会');
    expect(say('开周会先暂缓')).toContain('提醒还在：12 月 18 日（周五）10:00');
  });

  it('改期以后标完成再重新打开，接回的是新日子', async () => {
    const { say, todos, find, nextOf, personal } = await setup();
    say('明天上午十点提醒我开周会');
    say('开周会改到后天');
    say('开周会做完了');
    const closed = db().todos.closedSince(at(1, 0).toISOString(), 5).find((t) => t.workspaceId === personal.id)!;
    todos.act({ todoId: closed.id, expectedVersion: closed.version, action: 'reopen' });
    expect(find('开周会').status).toBe('todo');
    expect(nextOf('开周会')).toEqual([at(19, 10).toISOString()]);
  });

  it('待办页「推到这天」和协调助手改计划日一样带着走；协调助手另给了提醒时间的按它给的', async () => {
    const { say, todos, find, nextOf, session } = await setup();
    say('明天上午十点提醒我开周会');
    let t = find('开周会');
    todos.act({ todoId: t.id, expectedVersion: t.version, action: 'postpone', to: '2026-12-20' });
    expect(nextOf('开周会')).toEqual([at(20, 10).toISOString()]);
    t = find('开周会');
    const moved = todos.toolUpdate({ id: t.id, version: t.version, plannedOn: '2026-12-21' }, { mayEdit: true, mayConfirm: true }, session);
    expect(moved).toMatchObject({ applied: true, receipt: expect.stringContaining('下次 12 月 21 日（周一）10:00 提醒') });
    t = find('开周会');
    todos.toolUpdate({ id: t.id, version: t.version, plannedOn: '2026-12-22', remindAt: '2026-12-22 15:00' }, { mayEdit: true, mayConfirm: true }, session);
    expect(nextOf('开周会')).toEqual([at(22, 15).toISOString()]);
    // 只改别的字段不动提醒
    t = find('开周会');
    todos.toolUpdate({ id: t.id, version: t.version, importance: 3 }, { mayEdit: true, mayConfirm: true }, session);
    expect(nextOf('开周会')).toEqual([at(22, 15).toISOString()]);
  });
});

describe('A3 设的提醒到点时在免打扰里', () => {
  const HELD = '到点时在免打扰里（你说的「晚上十点以后别打扰我」），先不响，压到 12 月 18 日（周五）07:00 再告诉你。要到点照响吗？要就回「照响」。';

  it('安静时段：设的时候说压到几点、问要不要照响，标重要的也一样；不答就照旧压到时段结束', async () => {
    const { say, go, quiet } = await setup();
    quiet();
    expect(say('今天晚上十一点提醒我关煤气')).toBe(`记下了：关煤气，12 月 17 日（周四）23:00 提醒你（记在个人待办）。不对就直接说。\n${HELD}`);
    expect(say('今天晚上十一点半提醒我锁门，很重要')).toContain(HELD);
    // 不在时段里的不说
    expect(say('今天晚上八点提醒我浇花')).not.toContain('免打扰');
    expect(go(at(18, 6, 30)).filter((x) => x.includes('关煤气'))).toEqual([]);
    expect(go(at(18, 7, 5)).join()).toMatch(/关煤气（原定 23:00）；锁门（原定 23:30）/);
  });

  it('回「照响」：只有这一条到点响，免打扰本身没变、别的照旧压着', async () => {
    const { say, go, quiet, delivery } = await setup();
    const rule = quiet();
    say('今天晚上十一点提醒我锁门');
    say('今天晚上十一点提醒我关煤气');
    expect(say('照响')).toBe('好，「关煤气」12 月 17 日（周四）23:00 照响，免打扰里也响。免打扰本身没改。');
    expect(go(at(17, 23, 5)).filter((x) => x.startsWith('到点提醒'))).toEqual([expect.stringContaining('关煤气')]);
    expect(delivery.view().active).toBe(true);
    expect(db().preferences.get(rule.id)).toMatchObject({ status: 'active', skipUntil: null });
    expect(go(at(18, 7, 5)).join()).toContain('锁门');
  });

  it('手动免打扰、「先别催」里一样说；说了哪一条的按那一条；周期的以后每次都照响，能改回', async () => {
    const { say, go, delivery, todos, find, quiet } = await setup();
    delivery.set({ minutes: 60, mode: 'exceptions', exceptions: [{ kind: 'all', id: '' }] });
    expect(say('半小时后提醒我吃饭')).toContain('到点时在免打扰里，先不响，压到 12 月 17 日（周四）09:50 再告诉你');
    say('9:30 提醒我接孩子，很重要');
    expect(say('吃饭照响')).toContain('「吃饭」');
    expect(go(at(17, 9, 35))).toEqual([expect.stringContaining('吃饭')]);
    go(at(17, 10));
    quiet();
    say('每天晚上十点半提醒我吃药');
    expect(say('要')).toContain('以后每次都这样');
    expect(go(at(17, 22, 35)).join()).toContain('吃药');
    const t = find('吃药');
    expect(todos.act({ todoId: t.id, expectedVersion: t.version, action: 'no_ring' }).receipt).toContain('先不响，压到 12 月 19 日（周六）07:00');
    expect(go(at(18, 22, 40)).join()).not.toContain('吃药');
  });

  it('短答只认刚问完那句：中间隔了别的话，「要」「不用」交给协调助手；没问过的「照响」也不认', async () => {
    const { say, quiet, session } = await setup();
    expect(say('照响')).toBeNull();
    quiet();
    say('今天晚上十一点提醒我关煤气');
    expect(say('不用')).toContain('压到 12 月 18 日（周五）07:00');
    say('今天晚上十一点提醒我锁门');
    db().messages.append(session, 'assistant', '要我现在就去改吗？');
    expect(say('要')).toBeNull();
    expect(say('照响')).toContain('「锁门」');
  });

  it('改期、稍后提醒落进安静时段也说；待办页显示压到几点，能点「到点照响」；清除个人数据时记号一起删', async () => {
    const { say, todos, quiet, find } = await setup();
    quiet();
    say('明天上午十点提醒我开周会');
    let t = find('开周会');
    const { receipt } = todos.act({ todoId: t.id, expectedVersion: t.version, action: 'snooze', at: '2026-12-18 23:00' });
    expect(receipt).toContain('压到 12 月 19 日（周六）07:00 再告诉你。要到点照响，在待办页');
    expect(say('开周会改到后天')).toContain('压到 12 月 20 日（周日）07:00');
    const item = () => [...todos.board().today, ...todos.board().upcoming].find((x) => x.title === '开周会')!;
    expect(item().heldText).toContain('压到 12 月 20 日（周日）07:00');
    t = find('开周会');
    todos.act({ todoId: t.id, expectedVersion: t.version, action: 'ring' });
    expect(item()).toMatchObject({ ringing: true });
    expect(item().heldText).toBeUndefined();
    const marks = () => db().focus.touchedSince(at(1, 0).toISOString()).filter((d) => d.matterKey.startsWith('todo-ring:'));
    expect(marks()).toHaveLength(1);
    clearPersonalData(db(), () => {});
    expect(marks()).toHaveLength(0);
  });
});
