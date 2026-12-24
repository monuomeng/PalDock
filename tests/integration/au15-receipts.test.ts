/**
 * 等待时看得见状态（AU-15）：飞书 / Telegram 的回执卡片。离线，真实数据库（内存），假时钟、假执行器进度、记下发出的卡片。
 * plan 的六种情况：正常一轮、排队、执行器没接上（30 秒写原因）、长时间没事件（提醒一次、叫停 / 继续等）、回复到了收起、更新节流。
 * 另外：重启后照样接着更新（回执存库）；叫停只停这次唤醒自己那一轮；在等审批不算卡住；删对话时回执一起删。
 */
import type { Card, ConversationRecord, WakeRecord } from '@paldock/contracts';
import { ASK_WAKE_MARK, CoordinatorService, ReceiptService, receiptSubject, type ReceiptSupervisor } from '@paldock/application';
import { RECEIPT_LIMITS, withDetail } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expectSendableEvents } from './sendable-events.js';

let clock = new Date('2026-12-02T08:00:00.000Z');
const now = () => clock;
const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));

type Progress = ReturnType<ReceiptSupervisor['progress']>;
let store: Store;
let progress: Map<string, Progress>;
let supervisor: { progress: ReceiptSupervisor['progress']; cancel: ReturnType<typeof vi.fn>; isActive: () => boolean; enqueue: ReturnType<typeof vi.fn>; forwardDecision: () => void };
let coordinator: CoordinatorService;
let sent: { subject: string | undefined; card: Card; at: number }[];
let conversation: ConversationRecord;
let session: { sessionId: string; subtaskId: string };
const dm = { provider: 'feishu', account: 'cli_app', tenant: 't1', chatId: 'oc_wang', threadKey: '', kind: 'dm' } as const;

const service = () =>
  new ReceiptService({
    store,
    supervisor,
    stopRound: (wakeId) => coordinator.stopRound(wakeId),
    send: (_c, card, subject) => void sent.push({ subject, card, at: clock.getTime() }),
    now,
    actionTtlMs: 30 * 60_000,
  });

beforeEach(async () => {
  clock = new Date('2026-12-02T08:00:00.000Z');
  store = await openStore(':memory:', now);
  progress = new Map();
  supervisor = { progress: (id) => progress.get(id), cancel: vi.fn(() => true), isActive: () => false, enqueue: vi.fn(), forwardDecision: () => {} };
  coordinator = new CoordinatorService({ store, supervisor, publish: () => {}, log: () => {}, now: () => clock.getTime() });
  sent = [];
  const workspace = store.tasks.ensureWorkspace('PalDock', '/work/paldock');
  session = store.coordinator.createMainSession(workspace.id, '默认会话').record;
  const account = store.channels.upsertAccount(dm, 'ou_wang', '小王');
  conversation = store.channels.upsertConversation(dm, account.id, '小王');
});
afterEach(() => {
  coordinator.stop();
  expectSendableEvents(store);
  store.close();
});

const wakeOf = (key: string, trigger: WakeRecord['trigger'] = 'user_message') => store.coordinator.addWake({ sessionId: session.sessionId, trigger, dedupeKey: key, summary: key })!.record;
/** 执行器开了这一轮（开始时间取现在），进度由假执行器报。 */
function startRun(wakeId: number) {
  store.coordinator.setWake(wakeId, 'running');
  progress.set(session.subtaskId, { state: 'running', startedMs: clock.getTime(), last: null });
}
const titles = (subject: string) => sent.filter((s) => s.subject === subject).map((s) => s.card.title);
const stallCards = (wakeId: number) => sent.filter((s) => s.subject === `receipt-stall:${wakeId}`).map((s) => s.card);
const WHERE = '项目：PalDock。直接建任务请发 /new 内容';

describe('AU-15 回执卡片', () => {
  it('正常一轮：收到 → 开始 → 最近在做什么 → 已回复，同一张卡片原地更新，收起后不再动', () => {
    const receipts = service();
    const wake = wakeOf('a');
    receipts.open(conversation, wake.id);
    startRun(wake.id);
    advance(20_000);
    receipts.tick();
    advance(70_000);
    progress.set(session.subtaskId, { state: 'running', startedMs: clock.getTime() - 90_000, last: { atMs: clock.getTime() - 1_000, kind: 'command' } });
    receipts.tick();
    advance(20_000);
    store.coordinator.setWake(wake.id, 'done');
    receipts.tick();
    advance(60_000);
    receipts.tick();
    expect(titles(receiptSubject(wake.id))).toEqual(['已收到，正在启动协调助手 · 已等 0 秒', '协调助手已开始处理 · 已用 20 秒', '还在处理 · 已用 1 分钟 · 最近在：运行命令', '已回复']);
    // 全部是同一个 subject（渠道据此改原卡片 / 编辑原消息）；卡片上带项目、不带命令原文
    expect(sent.every((s) => s.subject === receiptSubject(wake.id))).toBe(true);
    expect(sent.map((s) => s.card.lines)).toEqual([[WHERE], [WHERE], [WHERE], ['项目：PalDock']]);
    expect(store.receipts.get(wake.id)!.closedAt).not.toBeNull();
    expect(store.receipts.active()).toEqual([]);
  });

  it('排队：前面有在跑的、排着的写第几个，30 秒后写原因；受频率限制的任务事件会让你的消息先跑，不算在前面', () => {
    const receipts = service();
    startRun(wakeOf('a').id);
    wakeOf('事件：步骤完成', 'task_event');
    wakeOf(`${ASK_WAKE_MARK}审批`, 'task_event');
    const mine = wakeOf('b');
    receipts.open(conversation, mine.id);
    advance(RECEIPT_LIMITS.notStartedMs);
    receipts.tick();
    const cards = sent.map((s) => s.card);
    expect(cards.map((c) => c.title)).toEqual(['已收到，排在第 3 个 · 已等 0 秒', '已收到，排在第 3 个 · 已等 30 秒']);
    expect(cards[0]!.lines).toEqual([WHERE]);
    expect(cards[1]!.lines[0]).toContain('前面还有消息在处理');
  });

  it('执行器没接上：同时在跑的满了、执行器还在启动，30 秒后各写原因和你能做什么', () => {
    const receipts = service();
    const wake = wakeOf('a');
    store.coordinator.setWake(wake.id, 'running');
    progress.set(session.subtaskId, { state: 'queued' });
    receipts.open(conversation, wake.id);
    advance(RECEIPT_LIMITS.notStartedMs);
    receipts.tick();
    expect(sent.at(-1)!.card.lines[0]).toContain('同时在跑的助手已经满了');
    progress.set(session.subtaskId, { state: 'starting' });
    advance(RECEIPT_LIMITS.minEditMs);
    receipts.tick();
    expect(sent.at(-1)!.card.title).toBe('已收到，正在启动协调助手 · 已等 45 秒');
    expect(sent.at(-1)!.card.lines[0]).toContain('「设置 → 执行器」点「测试连接」');
  });

  it('P6-14：执行器连不上模型服务：回执半分钟后就写，10 分钟时那张「可能卡住了」说的是连不上，不说没动静', () => {
    const receipts = service();
    const wake = wakeOf('a');
    receipts.open(conversation, wake.id);
    startRun(wake.id);
    const from = clock.getTime();
    const retrying = () => progress.set(session.subtaskId, { state: 'running', startedMs: from, last: null, retry: { sinceMs: from + 5_000, nextMs: clock.getTime(), kind: 'network' } });
    advance(40_000);
    retrying();
    receipts.tick();
    expect(sent.at(-1)!.card.title).toBe('还在处理 · 已用 40 秒 · 连不上模型服务，执行器在自己重试，已经 35 秒');
    expect(stallCards(wake.id)).toEqual([]);
    advance(RECEIPT_LIMITS.stalledMs);
    retrying();
    receipts.tick();
    expect(stallCards(wake.id).map((c) => c.lines[0])).toEqual(['协调助手这一轮：连不上模型服务，执行器在自己重试，已经 10 分钟。可以叫停这一轮，也可以继续等。']);
  });

  it('10 分钟没有任何新动静：另发一张「可能卡住了」（只一次），叫停停下这一轮，继续等不再动', () => {
    const receipts = service();
    const wake = wakeOf('a');
    receipts.open(conversation, wake.id);
    startRun(wake.id);
    advance(RECEIPT_LIMITS.stalledMs - 1_000);
    receipts.tick();
    expect(stallCards(wake.id)).toEqual([]);
    advance(1_000);
    receipts.tick();
    advance(RECEIPT_LIMITS.stalledMs);
    receipts.tick();
    const stall = stallCards(wake.id);
    expect(stall).toHaveLength(1);
    expect(stall[0]).toMatchObject({ title: '可能卡住了', tone: 'warning' });
    expect(stall[0]!.buttons.map((b) => b.label)).toEqual(['叫停', '继续等']);
    // 按钮各是这个对话里的一个动作令牌，指向这次唤醒
    const actions = stall[0]!.buttons.map((b) => store.channels.useAction(b.token, conversation.id));
    expect(actions.map((a) => [a?.kind, a?.targetId])).toEqual([
      ['receipt_stop', `wake:${wake.id}`],
      ['receipt_wait', `wake:${wake.id}`],
    ]);
    expect(receipts.onAction('receipt_wait', wake.id)).toContain('继续等');
    expect(supervisor.cancel).not.toHaveBeenCalled();
    // 执行器在跑：中断它，Run 结束时唤醒照常记「没做成」
    expect(receipts.onAction('receipt_stop', wake.id)).toContain('已叫停');
    expect(supervisor.cancel).toHaveBeenCalledWith(session.subtaskId);
    store.coordinator.setWake(wake.id, 'failed', { note: '已取消' });
    expect(receipts.onAction('receipt_stop', wake.id)).toBe('这一轮已经结束了');
    advance(RECEIPT_LIMITS.minEditMs);
    receipts.tick();
    expect(sent.at(-1)!.card).toMatchObject({ title: '这一轮没做成：已取消', tone: 'warning', lines: ['项目：PalDock'] });
  });

  it('叫停只停这次唤醒自己那一轮：还在排队的不停别人；排在并发上限后面（没开 Run）的直接记下，接着处理后面的', () => {
    const receipts = service();
    const first = wakeOf('a');
    store.coordinator.setWake(first.id, 'running');
    const second = wakeOf('b');
    expect(receipts.onAction('receipt_stop', second.id)).toBe('它还在排队，没有在跑的可以叫停');
    expect(supervisor.cancel).not.toHaveBeenCalled();
    // 第一次排在并发上限后面：supervisor 从队列拿掉、返回 false，唤醒由这里记下
    supervisor.cancel.mockReturnValueOnce(false);
    expect(receipts.onAction('receipt_stop', first.id)).toContain('已叫停');
    expect(store.coordinator.getWake(first.id)).toMatchObject({ status: 'failed', note: '你叫停了' });
  });

  it('在等审批：等的是人，过了 10 分钟也不提醒「可能卡住了」，卡片写「最近在：等待审批」', () => {
    const receipts = service();
    const wake = wakeOf('a');
    receipts.open(conversation, wake.id);
    store.coordinator.setWake(wake.id, 'running');
    // 执行器在等审批时报的最近一条（RunSupervisor.progress 把它记成等审批）
    progress.set(session.subtaskId, { state: 'running', startedMs: clock.getTime(), last: { atMs: clock.getTime(), kind: 'approval' } });
    advance(RECEIPT_LIMITS.stalledMs * 2);
    receipts.tick();
    expect(stallCards(wake.id)).toEqual([]);
    expect(sent.at(-1)!.card.title).toBe('还在处理 · 已用 20 分钟 · 最近在：等待审批');
  });

  it('4.7 第 2 条：有命令在跑、10 分钟没有输出，提醒写命令跑了多久；在等你回答问题时不提醒，写在等什么', () => {
    const receipts = service();
    const wake = wakeOf('a');
    receipts.open(conversation, wake.id);
    store.coordinator.setWake(wake.id, 'running');
    const startedMs = clock.getTime();
    progress.set(session.subtaskId, { state: 'running', startedMs, last: { atMs: startedMs + 60_000, kind: 'command' }, command: { sinceMs: startedMs + 60_000, outputMs: null }, waitingFor: null });
    advance(60_000 + RECEIPT_LIMITS.stalledMs);
    receipts.tick();
    expect(sent.at(-1)!.card.title).toBe('还在处理 · 已用 11 分钟 · 一条命令已经跑了 10 分钟，没有输出');
    expect(stallCards(wake.id)[0]!.lines[0]).toContain('协调助手这一轮：一条命令已经跑了 10 分钟，没有输出。');

    const asking = wakeOf('b');
    receipts.open(conversation, asking.id);
    store.coordinator.setWake(wake.id, 'done');
    store.coordinator.setWake(asking.id, 'running');
    const askedMs = clock.getTime();
    progress.set(session.subtaskId, { state: 'running', startedMs: askedMs, last: { atMs: askedMs, kind: 'approval' }, waitingFor: { kind: 'question', label: null, sinceMs: askedMs } });
    advance(RECEIPT_LIMITS.stalledMs * 2);
    receipts.tick();
    expect(stallCards(asking.id)).toEqual([]);
    expect(titles(`receipt:${asking.id}`).at(-1)).toBe('在等你回答问题 · 已等 20 分钟');
  });

  it('群里：提醒卡片只给「继续等」（叫停只在单聊）', () => {
    const group = store.channels.upsertConversation({ ...dm, chatId: 'oc_group', kind: 'group' }, null, '项目群');
    const receipts = service();
    const wake = wakeOf('a');
    receipts.open(group, wake.id);
    startRun(wake.id);
    advance(RECEIPT_LIMITS.stalledMs);
    receipts.tick();
    const [stall] = stallCards(wake.id);
    expect(stall!.buttons.map((b) => b.label)).toEqual(['继续等']);
    expect(stall!.lines[0]).toContain('群里只能继续等');
  });

  it('没做成：卡片只写原因的第一句并脱敏，细节（路径、报错原文）不发到渠道', () => {
    const receipts = service();
    const wake = wakeOf('a');
    receipts.open(conversation, wake.id);
    startRun(wake.id);
    const secret = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789';
    store.coordinator.setWake(wake.id, 'failed', { note: withDetail(`执行器出错了 ${secret}`, 'Error: ENOENT C:\\Users\\w\\.codex\\auth.json') });
    advance(RECEIPT_LIMITS.minEditMs);
    receipts.tick();
    const card = sent.at(-1)!.card;
    const shown = [card.title, ...card.lines].join('\n');
    expect(card.title.startsWith('这一轮没做成：执行器出错了')).toBe(true);
    expect(shown).not.toContain('细节');
    expect(shown).not.toContain('auth.json');
    expect(shown).not.toContain(secret);
  });

  it('回复到了收起：最后一次也守 15 秒间隔，到点改成「已回复」再收起', () => {
    const receipts = service();
    const wake = wakeOf('a');
    receipts.open(conversation, wake.id);
    startRun(wake.id);
    advance(1_000);
    store.coordinator.setWake(wake.id, 'done');
    receipts.tick();
    expect(titles(receiptSubject(wake.id))).toEqual(['已收到，正在启动协调助手 · 已等 0 秒']);
    expect(store.receipts.active()).toHaveLength(1);
    advance(RECEIPT_LIMITS.minEditMs);
    receipts.tick();
    expect(titles(receiptSubject(wake.id)).at(-1)).toBe('已回复');
    expect(store.receipts.active()).toEqual([]);
  });

  it('更新节流：两次更新间隔不小于 15 秒，内容没变不更新', () => {
    const receipts = service();
    const wake = wakeOf('a');
    receipts.open(conversation, wake.id);
    // 每秒扫一次，扫两分钟（还没开始时「已等」每秒都在变）
    for (let i = 0; i < 120; i++) {
      advance(1_000);
      receipts.tick();
    }
    // 秒数每秒在变，但两次之间至少隔 15 秒：0、15、30、45 秒；之后按分钟写，只在变成 1 分钟、2 分钟时各改一次
    expect(sent.map((x) => (x.at - sent[0]!.at) / 1_000)).toEqual([0, 15, 30, 45, 60, 120]);
    expect(sent.map((x) => x.card.title.split(' · ')[1])).toEqual(['已等 0 秒', '已等 15 秒', '已等 30 秒', '已等 45 秒', '已等 1 分钟', '已等 2 分钟']);
    const before = sent.length;
    receipts.tick();
    expect(sent).toHaveLength(before);
  });

  it('重启后照样接着更新：回执和「已提醒」都存在库里', () => {
    const wake = wakeOf('a');
    service().open(conversation, wake.id);
    startRun(wake.id);
    advance(RECEIPT_LIMITS.stalledMs);
    service().tick();
    expect(stallCards(wake.id)).toHaveLength(1);
    // 换一个服务实例（宿主重启）：接着改同一张卡片，不再重复提醒
    const restarted = service();
    advance(RECEIPT_LIMITS.minEditMs);
    restarted.tick();
    store.coordinator.setWake(wake.id, 'done');
    advance(RECEIPT_LIMITS.minEditMs);
    restarted.tick();
    expect(stallCards(wake.id)).toHaveLength(1);
    expect(titles(receiptSubject(wake.id)).at(-1)).toBe('已回复');
  });

  it('发件箱不越积越多：一轮里每次更新各记一行，收起时同主题只留最后一行；平台拒绝的留着', () => {
    // 回执走真实发件箱，投递即时标成已发出（第 3 次更新被平台拒绝）
    let delivered = 0;
    const receipts = new ReceiptService({
      store,
      supervisor,
      stopRound: () => 'stopped',
      send: (c, card, subject) => {
        store.outbox.enqueue(c.provider, c.id, card, subject ?? null);
        for (let item; (item = store.outbox.claimDue()); ) ++delivered === 3 ? store.outbox.markFinal(item.id, 'failed', '飞书拒绝：卡片格式') : store.outbox.markSent(item, 'om_1');
      },
      now,
      actionTtlMs: 30 * 60_000,
    });
    const rows = () => store.db.all<{ status: string; e: string | null }>(`SELECT status, last_error AS e FROM outbox WHERE subject = ? ORDER BY id`, receiptSubject(wake.id));
    const wake = wakeOf('a');
    receipts.open(conversation, wake.id);
    startRun(wake.id);
    // 还没发出就被新内容取代的一行（同主题的旧卡片作废）
    store.outbox.enqueue('feishu', conversation.id, { title: '旧', tone: 'info', lines: [], buttons: [] }, receiptSubject(wake.id));
    for (let i = 0; i < 20; i++) {
      advance(RECEIPT_LIMITS.minEditMs);
      receipts.tick();
    }
    expect(rows().length).toBeGreaterThan(5);
    store.coordinator.setWake(wake.id, 'done');
    advance(RECEIPT_LIMITS.minEditMs);
    receipts.tick();
    expect(rows()).toEqual([
      { status: 'failed', e: '飞书拒绝：卡片格式' },
      { status: 'sent', e: null },
    ]);
    expect(store.outbox.subjectStatus(conversation.id, receiptSubject(wake.id))).toBe('sent');
  });

  it('删对话时回执跟着唤醒一起删', () => {
    const wake = wakeOf('a');
    service().open(conversation, wake.id);
    store.coordinator.setWake(wake.id, 'done');
    expect(() => store.coordinator.deleteMainSession(session.sessionId)).not.toThrow();
    expect(store.receipts.get(wake.id)).toBeUndefined();
  });

  it('回执的查询走索引', () => {
    const plan = (sql: string) =>
      store.db.raw
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all()
        .map((r) => String(r.detail))
        .join(' | ');
    expect(plan('SELECT wake_id FROM channel_receipts WHERE closed_at IS NULL ORDER BY wake_id')).toContain('channel_receipts_open');
    expect(plan("DELETE FROM outbox WHERE target = 'c' AND subject = 's' AND id < 9")).toContain('outbox_by_subject');
    expect(plan("SELECT status FROM outbox WHERE target = 'c' AND subject = 's' ORDER BY id DESC LIMIT 1")).toContain('outbox_by_subject');
    expect(plan("SELECT trigger, summary FROM wakes WHERE session_id = 's' AND status = 'pending' AND id < 3 ORDER BY id")).toMatch(/USING (COVERING )?INDEX wakes_/);
    expect(plan("SELECT id, trigger, summary FROM wakes WHERE session_id = 's' AND status = 'pending' ORDER BY id")).toMatch(/USING (COVERING )?INDEX wakes_/);
  });
});

describe('协调助手长时间处理时（research-task-analysis.md 2.4.1）', () => {
  const PROGRESS = '【进度：这一轮的回复不会发给用户】';
  const progressWake = (seq: number, text: string, taskId = 'task_x') => store.coordinator.addWake({ sessionId: session.sessionId, trigger: 'task_event', dedupeKey: `evt:${seq}:task:${taskId}`, summary: `${PROGRESS}任务「演示」：${text}` })!.record;

  it('处理中那一行写后面还有几条在等：你的消息、任务动态分开数', () => {
    const running = wakeOf('在查的那件事');
    startRun(running.id);
    wakeOf('又问了一句');
    progressWake(1, '第一步做完了');
    progressWake(2, '第二步做完了');
    expect(coordinator.detail(session.sessionId, 20).receipt).toMatchObject({ behind: { user: 1, other: 2 } });
  });

  it('同一任务攒下的进度唤醒出队时只处理一次、用最新那条，摘要写一共几条；别的任务和你的消息照常排队', async () => {
    const first = progressWake(1, '第一步做完了');
    progressWake(2, '第一步被退回重做');
    const other = progressWake(3, '别的任务开始了', 'task_y');
    progressWake(4, '第一步重做完了');
    const mine = wakeOf('你那边怎么样了');
    coordinator.poke(session.sessionId);
    await vi.waitFor(() => expect(supervisor.enqueue).toHaveBeenCalledTimes(1));
    const prompt = (supervisor.enqueue.mock.calls[0]![1] as { prompt: string }).prompt;
    expect(prompt).toContain('（这段时间同一任务共有 3 条进度，这是最新的一条）任务「演示」：第一步重做完了');
    expect(prompt).not.toContain('第一步被退回重做');
    expect(store.coordinator.getWake(first.id)!.status).toBe('running');
    expect(store.coordinator.pendingWakes(session.sessionId).map((w) => w.id)).toEqual([other.id, mine.id]);
    expect(store.coordinator.listWakes(session.sessionId, 10).filter((w) => w.status === 'dropped').map((w) => w.note)).toEqual([`合并到唤醒 #${first.id}（同一任务的进度，只处理最新的一条）`, `合并到唤醒 #${first.id}（同一任务的进度，只处理最新的一条）`]);
  });
});
