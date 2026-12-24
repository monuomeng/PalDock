/**
 * P4-02 / P4-09 验收（离线）：提醒投递与免打扰。
 * 真实存储 + DeliveryService；事件来自存储的真实状态变更（子任务阻塞、任务完成），渠道出口和桌面在线状态由测试控制。
 */
import { DeliveryService } from '@paldock/application';
import type { Card, EphemeralEvent, PersistentEvent } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

let store: Store;
afterEach(() => store?.close());

async function setup() {
  let nowMs = Date.parse('2026-11-26T10:00:00Z');
  store = await openStore(':memory:', () => new Date(nowMs));
  const interrupts: Extract<EphemeralEvent, { type: 'delivery.interrupt' }>[] = [];
  const phone: { card: Card; subject: string }[] = [];
  const presence = { uiRunning: true, locked: false, idle: false };
  let bound = true;
  const delivery = new DeliveryService({
    store,
    publish: (events) => delivery.onEvents(events),
    publishEphemeral: (e) => {
      if (e.type === 'delivery.interrupt') interrupts.push(e);
    },
    log: () => {},
    presence: () => presence,
    sessionOfTask: () => undefined,
    toPhone: (card, subject) => {
      if (bound) phone.push({ card, subject });
      return bound;
    },
    now: () => new Date(nowMs),
  });
  const a = store.tasks.ensureWorkspace('A', 'D:/a');
  const b = store.tasks.ensureWorkspace('B', 'D:/b');
  const task = (workspaceId: string, title: string) =>
    store.tasks.createTask({ workspaceId, title, goal: title, role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: title }).record;
  /** 子任务走到 to，事件交给投递服务。 */
  const move = (subtaskId: string, ...path: Parameters<Store['tasks']['transitionSubtask']>[2][]) => {
    for (const to of path) {
      const s = store.tasks.getSubtask(subtaskId)!;
      if (s.status === to) continue;
      delivery.onEvents(store.tasks.transitionSubtask(s.id, s.version, to, to === 'failed' ? '检查没过' : undefined).events as PersistentEvent[]);
    }
  };
  return { delivery, interrupts, phone, presence, a, b, task, move, advance: (ms: number) => (nowMs += ms), unbind: () => (bound = false) };
}

describe('提醒投递与免打扰', () => {
  it('平时：阻塞打断一次，重复失败合并不再打断；锁屏时只给概要', async () => {
    const { interrupts, presence, a, task, move } = await setup();
    const { subtask } = task(a.id, '修登录');
    move(subtask.id, 'queued', 'running', 'failed');
    expect(interrupts).toHaveLength(1);
    expect(interrupts[0]).toMatchObject({ matterKey: `blocker:${subtask.id}`, why: null, sensitive: false });
    expect(interrupts[0]!.body).toContain('修登录');
    // 同一个子任务再失败（重试）不再打断
    move(subtask.id, 'queued', 'running', 'failed');
    expect(interrupts).toHaveLength(1);
    presence.locked = true;
    const other = task(a.id, '写文档');
    move(other.subtask.id, 'queued', 'running', 'failed');
    expect(interrupts[1]).toMatchObject({ sensitive: true });
  });

  it('协调助手问的事里有敏感路径（AU-06）：系统通知不带路径，问题原文只在桌面对话里', async () => {
    const { delivery, interrupts, a } = await setup();
    const session = store.coordinator.createMainSession(a.id, '主对话').record;
    const secret = 'C:/Users/willem/.ssh/id_ed25519';
    const item = { ref: 'appr_x', kind: 'approval' as const, version: 1, decision: 'deny' as const, label: `读 ${secret}`, target: secret, highImpact: true, sensitive: true };
    const q = store.questions.create({ sessionId: session.sessionId, runId: null, messageId: null, author: 'coordinator', text: `开发助手要读 ${secret}，建议拒绝`, items: [item], delivery: 'desktop' });
    delivery.onEvents(q.events as PersistentEvent[]);
    expect(interrupts).toHaveLength(1);
    expect(interrupts[0]!.body).toBe('有 1 项要你决定，其中有敏感路径：需到桌面确认');
    expect(JSON.stringify(interrupts[0])).not.toContain('.ssh');
  });

  it('两小时免打扰：任务完成和普通阻塞都只留着，例外项目的阻塞打断一次并写明原因，到点给摘要', async () => {
    const { delivery, interrupts, phone, presence, a, b, task, move, advance } = await setup();
    const view = delivery.set({ minutes: 120, mode: 'exceptions', exceptions: [{ kind: 'workspace', id: a.id }] });
    expect(view).toMatchObject({ active: true, mode: 'exceptions', exceptions: [{ label: '项目「A」' }] });
    expect(delivery.quiet()).toBe(true);

    const done = task(b.id, 'B 的重构');
    move(done.subtask.id, 'queued', 'running', 'review', 'succeeded');
    for (const to of ['queued', 'running', 'succeeded'] as const) {
      const t = store.tasks.getTask(done.task.id)!;
      if (t.status !== to) delivery.onEvents(store.tasks.transitionTask(t.id, t.version, to).events as PersistentEvent[]);
    }
    const quiet = task(b.id, 'B 的测试');
    move(quiet.subtask.id, 'queued', 'running', 'failed');
    expect(interrupts).toHaveLength(0);

    // 例外项目：锁屏时走平时的出口（单聊），带「为什么现在提醒」
    presence.locked = true;
    const urgent = task(a.id, 'A 的发布前测试');
    move(urgent.subtask.id, 'queued', 'running', 'failed');
    expect(interrupts).toHaveLength(1);
    expect(interrupts[0]!.why).toBe('你设了免打扰，项目「A」除外');
    expect(phone).toHaveLength(1);
    expect(phone[0]!.card.lines[0]).toBe('为什么现在提醒：你设了免打扰，项目「A」除外');
    move(urgent.subtask.id, 'queued', 'running', 'failed');
    expect(interrupts).toHaveLength(1);

    advance(121 * 60_000);
    delivery.tick();
    expect(delivery.view().active).toBe(false);
    const summary = delivery.view().lastSummary!;
    expect(summary).toContain('完成了 1 个任务');
    expect(summary).toContain('卡住了 1 个');
    expect(summary).toContain('B 的测试');
    expect(summary).toContain('例外打断了你 1 件事');
    // 摘要本身打断一次（锁屏时也发到单聊）
    expect(interrupts.at(-1)).toMatchObject({ title: '免打扰结束' });
    expect(phone.at(-1)!.card.title).toBe('免打扰结束');
  });

  it('「所有项目」这一档（AU-07）：哪个项目的阻塞都打断一次并写明原因；任务完成照样压住；预览用的 draft 不写库', async () => {
    const { delivery, interrupts, a, b, task, move } = await setup();
    expect(delivery.draft({ minutes: 60, mode: 'exceptions', exceptions: [{ kind: 'all' }] }).exceptions).toEqual([{ kind: 'all', id: '', label: '所有项目' }]);
    expect(delivery.view().active).toBe(false);
    delivery.set({ minutes: 60, mode: 'exceptions', exceptions: [{ kind: 'all' }] });
    const done = task(a.id, 'A 的重构');
    move(done.subtask.id, 'queued', 'running', 'review', 'succeeded');
    expect(interrupts).toHaveLength(0);
    for (const [ws, title] of [[a.id, 'A 的测试'], [b.id, 'B 的测试']] as const) move(task(ws, title).subtask.id, 'queued', 'running', 'failed');
    expect(interrupts.map((i) => i.why)).toEqual(['你设了免打扰，所有项目除外', '你设了免打扰，所有项目除外']);
  });

  it('托盘、桌宠、/dnd 开的免打扰（没有例外）行为不变：阻塞也压住', async () => {
    const { delivery, interrupts, a, task, move } = await setup();
    delivery.set({ minutes: 60, mode: 'exceptions', exceptions: [] });
    move(task(a.id, 'A 的测试').subtask.id, 'queued', 'running', 'failed');
    expect(interrupts).toHaveLength(0);
  });

  it('免打扰中途延长：之前压住的事仍进摘要；下一次免打扰不把上次的例外打断算进来', async () => {
    const { delivery, a, b, task, move, advance } = await setup();
    delivery.set({ minutes: 120, mode: 'exceptions', exceptions: [{ kind: 'workspace', id: a.id }] });
    const quiet = task(b.id, 'B 的测试');
    move(quiet.subtask.id, 'queued', 'running', 'failed');
    const urgent = task(a.id, 'A 的发布前测试');
    move(urgent.subtask.id, 'queued', 'running', 'failed');
    advance(30 * 60_000);
    delivery.set({ minutes: 120, mode: 'exceptions', exceptions: [{ kind: 'workspace', id: a.id }] });
    advance(121 * 60_000);
    delivery.tick();
    const first = delivery.view().lastSummary!;
    expect(first).toContain('B 的测试');
    expect(first).toContain('例外打断了你 1 件事');

    delivery.set({ minutes: 60, mode: 'exceptions', exceptions: [] });
    move(urgent.subtask.id, 'queued', 'running', 'failed');
    advance(61 * 60_000);
    delivery.tick();
    expect(delivery.view().lastSummary!).not.toContain('例外打断');
  });

  it('完全静音：例外也不打断；重启（新的服务实例）后结束时间不变', async () => {
    const { delivery, interrupts, a, task, move } = await setup();
    delivery.set({ minutes: 60, mode: 'silent', exceptions: [{ kind: 'workspace', id: a.id }] });
    const t = task(a.id, 'A 的检查');
    move(t.subtask.id, 'queued', 'running', 'failed');
    expect(interrupts).toHaveLength(0);
    const until = delivery.view().until;
    const again = new DeliveryService({ store, publish: () => {}, publishEphemeral: () => {}, log: () => {}, presence: () => ({ uiRunning: true, locked: false, idle: false }), sessionOfTask: () => undefined, toPhone: () => false, now: () => new Date('2026-11-26T10:30:00Z') });
    again.start();
    again.stop();
    expect(again.view()).toMatchObject({ active: true, until, mode: 'silent', exceptions: [] });
  });

  it('交给你处理的一步（0.4.0 挡发布 #1）：「待我处理」按种类和原因写，和对话里的卡片同一套；检查阶段没交结论、目标没达成不再写成「检查没过」', async () => {
    const { delivery, interrupts, a, task, move } = await setup();
    const handTo = (title: string, decision: { stage: 'check' | 'review'; reason: string; kind?: 'unmet' | 'stuck' }) => {
      const { subtask } = task(a.id, title);
      move(subtask.id, 'queued', 'running', 'review');
      const s = store.tasks.getSubtask(subtask.id)!;
      const change = store.tasks.setGateStage(s.id, s.version, 'human', { ...decision, outcome: 'human', runId: 'r1' });
      delivery.onEvents(change.events as PersistentEvent[]);
      return interrupts.at(-1)!.body;
    };
    const missing = handTo('交接', { stage: 'check', reason: '开发助手没有交结论', kind: 'stuck' });
    expect(missing).toContain('卡住了，要你处理：开发助手没有交结论');
    expect(missing).not.toContain('检查没过');
    const unmet = handTo('目标', { stage: 'check', reason: '开发助手说这一步的目标没有达成：缺数据', kind: 'unmet' });
    expect(unmet).toContain('没有达成，要你决定：开发助手说这一步的目标没有达成');
    expect(unmet).not.toContain('检查没过');
    expect(handTo('审阅', { stage: 'review', reason: '审阅助手没有给出结论' })).toContain('卡住了，要你处理：审阅助手没有给出结论');
  });

  it('「我知道了」之后这一条静默；手动结束也给摘要', async () => {
    const { delivery, interrupts, a, task, move } = await setup();
    const t = task(a.id, '迁移');
    store.focus.track({ matterKey: `blocker:${t.subtask.id}`, class: 'blocker', workspaceId: a.id, taskId: t.task.id, sessionId: null, title: '迁移' });
    delivery.acknowledge(`blocker:${t.subtask.id}`);
    move(t.subtask.id, 'queued', 'running', 'failed');
    expect(interrupts).toHaveLength(0);
    delivery.set({ minutes: 30, mode: 'exceptions', exceptions: [] });
    expect(delivery.end().lastSummary).toContain('期间没有需要你知道的事');
    expect(() => delivery.set({ minutes: 25 * 60, mode: 'silent', exceptions: [] })).toThrow('最长 24 小时');
  });

  it('恢复记录借用的那一行（P6-02）不进免打扰结束的摘要', async () => {
    const { delivery, advance } = await setup();
    delivery.set({ minutes: 60, mode: 'silent', exceptions: [] });
    advance(60_000);
    store.restores.record({ from: null, lastRecordAt: null, todoIds: [], reminders: 0, cards: 0, messages: 0, steps: 0, plans: 0, processIds: [], processes: 0, approvals: 0, gitOps: 0, buttons: 0, exceptions: 0, inspections: 0 });
    // 就算被压住也算已解决，不列
    store.focus.markHeld(store.focus.touchedSince('2000-01-01T00:00:00Z').find((d) => d.matterKey.startsWith('restore:'))!.matterKey);
    delivery.end();
    expect(delivery.view().lastSummary).toMatch(/结束。\n期间没有需要你知道的事。$/);
  });
});
