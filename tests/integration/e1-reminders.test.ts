/**
 * 「需要你做」卡片主动告诉你（research-task-analysis.md 3.3.1 第 2 条，Willem 2026-12-04「需要我做时候告诉我这个做了吗」）：
 * 和问题、审批同一套提醒。桌面对话的卡片：系统通知和桌宠气泡打断一次，免打扰照旧；你不在电脑前时发一条到已绑定的单聊，
 * 同一张卡片只发一次（发送失败也不重发）。连着飞书 / Telegram 的对话：卡片当场发到那个聊天，桌面不另弹。
 * 渠道卡片写标题、步骤、发回什么；内容长的只写文件名和大小、写明全文在桌面上看。卡片关了更新那一条。
 */
import { ChannelNotifier, DeliveryService } from '@paldock/application';
import type { Card, ConversationRecord, EphemeralEvent, MainSessionRecord, PersistentEvent, UserActionRecord } from '@paldock/contracts';
import { P2_DEFAULTS } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let store: Store;
let main: MainSessionRecord;
let runId: string;
let nowMs: number;
const presence = { uiRunning: true, locked: false, idle: false };
let interrupts: Extract<EphemeralEvent, { type: 'delivery.interrupt' }>[];
let sent: { to: string; card: Card; subject: string | undefined }[];
let delivery: DeliveryService;
let notifier: ChannelNotifier;
let dm: ConversationRecord;

beforeEach(async () => {
  nowMs = Date.parse('2026-12-04T08:00:00Z');
  Object.assign(presence, { uiRunning: true, locked: false, idle: false });
  store = await openStore(':memory:', () => new Date(nowMs));
  const ws = store.tasks.ensureWorkspace('demo', 'D:/demo');
  main = store.coordinator.createMainSession(ws.id, '会话 1').record;
  runId = store.runs.createRun({ subtaskId: main.subtaskId, sessionId: main.sessionId, runtime: 'claude' }).record.id;
  interrupts = [];
  sent = [];
  delivery = new DeliveryService({
    store,
    publish: () => {},
    publishEphemeral: (e) => e.type === 'delivery.interrupt' && interrupts.push(e),
    log: () => {},
    presence: () => presence,
    sessionOfTask: () => undefined,
    toPhone: () => false,
    now: () => new Date(nowMs),
  });
  notifier = new ChannelNotifier({
    store,
    publish: () => {},
    // 和服务里一样写 outbox：同一张卡片只发一次靠它
    send: (c, card, subject) => {
      sent.push({ to: c.id, card, subject });
      store.outbox.enqueue(c.provider, c.id, card, subject ?? null);
    },
    presence: () => presence,
    attached: () => true,
    now: () => new Date(nowMs),
    limits: P2_DEFAULTS,
    quiet: (workspaceId) => delivery.quiet(workspaceId),
  });
  // 一个已绑定的单聊（提醒目标）
  const ref = { provider: 'telegram' as const, account: 'bot', tenant: '', chatId: 'c1', threadKey: '', kind: 'dm' as const };
  const account = store.channels.upsertAccount(ref, 'u1', '我');
  if (account.status !== 'active') store.channels.setAccountStatus(account.id, account.version, 'active');
  dm = store.channels.upsertConversation(ref, account.id, '我');
});

afterEach(() => store.close());

/** 出一张卡片，事件交给提醒和渠道（服务里两者都订阅事件）。 */
function card(input: Partial<UserActionRecord> = {}): UserActionRecord {
  const change = store.userActions.create({
    workspaceId: main.workspaceId,
    taskId: main.taskId,
    sessionId: main.sessionId,
    runId,
    subtaskId: null,
    source: 'coordinator',
    title: '在你那边跑一段查询',
    steps: ['连上演示库', '运行下面的查询'],
    content: 'SELECT count(*) FROM demo_orders;',
    contentPath: null,
    contentBytes: 33,
    sendBack: '把结果表粘贴回来',
    ...input,
  });
  publish(change.events);
  return change.record;
}
const publish = (events: readonly PersistentEvent[]) => {
  delivery.onEvents([...events]);
  notifier.onEvents([...events]);
};
const close = (a: UserActionRecord, status: 'answered' | 'declined' | 'void' = 'answered') => publish(store.userActions.close(a.id, store.userActions.get(a.id)!.version, status, '好了', null).events);
const away = () => Object.assign(presence, { uiRunning: false });
const text = (c: Card) => [c.title, ...c.lines].join('\n');

describe('「需要你做」卡片的提醒：桌面对话', () => {
  it('桌面通知和桌宠气泡打断一次（点开定位到卡片）；同一张卡片不再打断；关了这一条就解决了', () => {
    const a = card();
    expect(interrupts).toEqual([expect.objectContaining({ matterKey: `action:${a.id}`, title: '需要你做', body: '在你那边跑一段查询', sessionId: main.sessionId, why: null })]);
    // 同一个事件再来一次（重放）不再打断
    delivery.onEvents(store.events.since(0, 1000).filter((e) => e.type === 'user_action.changed'));
    expect(interrupts).toHaveLength(1);
    close(a);
    expect(store.focus.touchedSince('2000-01-01T00:00:00Z').find((d) => d.matterKey === `action:${a.id}`)?.resolvedAt).not.toBeNull();
  });

  it('免打扰：不打断、不发单聊，留到结束摘要里「在等你」', () => {
    delivery.set({ minutes: 60, mode: 'silent', exceptions: [] });
    away();
    card();
    nowMs += 10 * 60_000;
    notifier.escalate();
    expect(interrupts).toHaveLength(0);
    expect(sent).toHaveLength(0);
    delivery.end();
    expect(interrupts.at(-1)!.body).toContain('在等你 1 件：在你那边跑一段查询');
  });

  it('项目的通知时段只压那个项目的事（P5-04 K3）：时段里这个项目的卡片不升级到单聊，别的项目照常；时段结束后按等待时间照常升级', () => {
    const now = new Date(nowMs);
    const hm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    store.preferences.create({ scope: 'project', workspaceId: main.workspaceId, kind: 'notify', status: 'active', source: 'own_words', topic: 'notify.quiet', rule: { v: 1, from: hm(new Date(nowMs - 30 * 60_000)), to: hm(new Date(nowMs + 30 * 60_000)), days: 'every', tier: 'quiet' }, text: '这个项目这一小时按安静工作处理' });
    expect(delivery.quiet(main.workspaceId)).toBe(true);
    expect(delivery.quiet(null)).toBe(false);
    const other = store.tasks.ensureWorkspace('other', 'D:/other');
    const otherMain = store.coordinator.createMainSession(other.id, '会话 2').record;
    away();
    const mine = card();
    const theirs = card({ workspaceId: other.id, taskId: otherMain.taskId, sessionId: otherMain.sessionId, title: '别的项目的卡片' });
    nowMs += 10 * 60_000;
    notifier.escalate();
    expect(sent.map((s) => s.subject)).toEqual([`action:${theirs.id}`]);
    nowMs = now.getTime() + 31 * 60_000;
    notifier.escalate();
    expect(sent.map((s) => s.subject)).toEqual([`action:${theirs.id}`, `action:${mine.id}`]);
  });

  it('你不在电脑前：发一条到已绑定的单聊（标题、步骤、内容、发回什么，回复要到电脑上）；同一张卡片只发一次，发送失败也不重发', () => {
    const a = card();
    notifier.escalate();
    expect(sent).toHaveLength(0); // 在电脑前、刚出的卡片：不外发
    away();
    notifier.escalate();
    notifier.escalate();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: dm.id, subject: `action:${a.id}` });
    const body = text(sent[0]!.card);
    expect(body).toContain('需要你做 · 在你那边跑一段查询');
    expect(body).toContain('1. 连上演示库\n2. 运行下面的查询');
    expect(body).toContain('SELECT count(*) FROM demo_orders;');
    expect(body).toContain('做完发回：把结果表粘贴回来');
    expect(body).toContain('到电脑上 PalDock 的那个对话里回复');
    // 发送失败：不再重发
    const b = card({ title: '查退款' });
    store.db.run(`INSERT INTO outbox (channel, target, subject, payload, next_attempt_at, created_at, status) VALUES ('telegram', ?, ?, '{}', '2026-01-01', '2026-01-01', 'failed')`, dm.id, `action:${b.id}`);
    notifier.escalate();
    expect(sent.filter((s) => s.subject === `action:${b.id}`)).toHaveLength(0);
    // 卡片关了：更新收到过的那条
    close(a, 'declined');
    expect(sent.at(-1)).toMatchObject({ subject: `action:${a.id}` });
    expect(text(sent.at(-1)!.card)).toContain('已处理：你不做了');
  });

  it('内容长：另存了的写文件名和大小，没另存但超过 20 行的写行数和大小，都写明全文在桌面上看，不贴内容', () => {
    away();
    card({ title: '跑长查询', content: null, contentPath: 'D:/data/artifacts/outputs/t1/订单统计.sql', contentBytes: 80 * 1024 });
    const lines = Array.from({ length: 30 }, (_, i) => `-- 第 ${i + 1} 行`).join('\n');
    card({ title: '跑三十行', content: lines, contentBytes: Buffer.byteLength(lines) });
    notifier.escalate();
    const [saved, long] = sent.map((s) => text(s.card));
    expect(saved).toContain('内容另存为 订单统计.sql（80.0 KB），全文在桌面上看。');
    expect(saved).not.toContain('D:/data');
    expect(long).toContain(`内容 30 行（${Buffer.byteLength(lines)} 字节），全文在桌面上看。`);
    expect(long).not.toContain('第 30 行');
  });
});

describe('「需要你做」卡片等了 24 小时还没回：再提醒一次，只一次', () => {
  it('桌面对话：再打断一次、发过第一条的单聊再发一条提醒；之后不再提醒；关了两条都更新', () => {
    const a = card();
    away();
    notifier.escalate();
    expect(sent.map((s) => s.subject)).toEqual([`action:${a.id}`]);
    nowMs += 23 * 3600_000;
    delivery.tick();
    notifier.escalate();
    expect(interrupts).toHaveLength(1);
    expect(sent).toHaveLength(1);
    nowMs += 3600_000;
    for (let i = 0; i < 3; i++) delivery.tick(), notifier.escalate();
    expect(interrupts.map((e) => e.matterKey)).toEqual([`action:${a.id}`, `action-24h:${a.id}`]);
    expect(interrupts[1]).toMatchObject({ title: '还在等你做（已经 24 小时）', body: '在你那边跑一段查询' });
    expect(sent.map((s) => s.subject)).toEqual([`action:${a.id}`, `action-24h:${a.id}`]);
    expect(sent[1]!.card.title).toBe('还在等你做（已经 24 小时） · 在你那边跑一段查询');
    close(a);
    expect(sent.slice(2).map((s) => [s.subject, s.card.lines[0]])).toEqual([
      [`action:${a.id}`, '已处理：你发回来了'],
      [`action-24h:${a.id}`, '已处理：你发回来了'],
    ]);
    nowMs += 48 * 3600_000;
    delivery.tick();
    notifier.escalate();
    expect(interrupts).toHaveLength(2);
    expect(sent).toHaveLength(4);
  });

  it('一直没发过第一条（一直在电脑前）：到 24 小时只发第一条，不一次连发两条', () => {
    const a = card();
    nowMs += 25 * 3600_000;
    away();
    notifier.escalate();
    expect(sent.map((s) => s.subject)).toEqual([`action:${a.id}`]);
  });

  it('免打扰期间到了 24 小时：不打断，留到摘要；结束后不再补打断', () => {
    card();
    nowMs += 24 * 3600_000;
    delivery.set({ minutes: 60, mode: 'silent', exceptions: [] });
    delivery.tick();
    expect(interrupts).toHaveLength(1);
    nowMs += 61 * 60_000;
    delivery.tick();
    expect(interrupts.at(-1)!.title).toBe('免打扰结束');
    delivery.tick();
    expect(interrupts.filter((e) => e.matterKey.startsWith('action-24h:'))).toHaveLength(0);
  });

  it('连着外部聊天的对话：在那个聊天里再提醒一次，桌面不弹', () => {
    store.channels.setMainSession(dm.id, main.sessionId);
    const a = card();
    nowMs += 24 * 3600_000;
    for (let i = 0; i < 2; i++) delivery.tick(), notifier.escalate();
    expect(interrupts).toHaveLength(0);
    expect(sent.map((s) => s.subject)).toEqual([`action:${a.id}`, `action-24h:${a.id}`]);
    expect([sent[1]!.card.title, ...sent[1]!.card.lines].join('\n')).toContain('做完直接在这里回复');
  });
});

describe('「需要你做」卡片的提醒：连着外部聊天的对话', () => {
  it('卡片当场发到那个聊天（做完在那里回），桌面不另弹，升级也不再发；关了更新那一条', () => {
    store.channels.setMainSession(dm.id, main.sessionId);
    const a = card();
    expect(interrupts).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(text(sent[0]!.card)).toContain('做完直接在这里回复');
    away();
    nowMs += 10 * 60_000;
    notifier.escalate();
    expect(sent).toHaveLength(1);
    close(a);
    expect(sent).toHaveLength(2);
    expect(text(sent[1]!.card)).toContain('已处理：你发回来了');
  });
});
