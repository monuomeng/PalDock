/**
 * 交给你决定的一步（AU-00 未达成、卡住；research-task-analysis.md 3.7）：桌面对话提出的任务，你不在电脑前时发一张卡片到已绑定的单聊，
 * 同一次交付只发一次；退回重做后又交给你，是新的一张。选了之后更新那一条。内容都是编的。
 */
import { ChannelNotifier, openDecisions, REVIEW_AGAIN, REVIEW_AGAIN_NOTE, withDecisions } from '@paldock/application';
import type { Card, ConversationRecord, PersistentEvent } from '@paldock/contracts';
import { P2_DEFAULTS, reviewFailed, withDetail } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let store: Store;
let nowMs: number;
const presence = { uiRunning: true, locked: false, idle: false };
let sent: { to: string; card: Card; subject: string | undefined }[];
let notifier: ChannelNotifier;
let dm: ConversationRecord;
let sessionId: string;

beforeEach(async () => {
  nowMs = Date.parse('2026-12-04T08:00:00Z');
  Object.assign(presence, { uiRunning: true, locked: false, idle: false });
  store = await openStore(':memory:', () => new Date(nowMs));
  sent = [];
  notifier = new ChannelNotifier({
    store,
    publish: () => {},
    send: (c, card, subject) => {
      sent.push({ to: c.id, card, subject });
      store.outbox.enqueue(c.provider, c.id, card, subject ?? null);
    },
    presence: () => presence,
    attached: () => true,
    now: () => new Date(nowMs),
    limits: P2_DEFAULTS,
    quiet: () => false,
  });
  const ref = { provider: 'telegram' as const, account: 'bot', tenant: '', chatId: 'c1', threadKey: '', kind: 'dm' as const };
  const account = store.channels.upsertAccount(ref, 'u1', '我');
  if (account.status !== 'active') store.channels.setAccountStatus(account.id, account.version, 'active');
  dm = store.channels.upsertConversation(ref, account.id, '我');
});

afterEach(() => store.close());

const publish = (events: readonly PersistentEvent[]) => notifier.onEvents([...events]);
const text = (c: Card) => [c.title, ...c.lines].join('\n');

/** 桌面对话提出、确认过的单节点计划，这一步交付后交给你（kind 为 unmet 时是没达成）。 */
function handedOver(kind?: 'unmet') {
  const ws = store.tasks.ensureWorkspace('demo', 'D:/demo');
  const main = store.coordinator.createMainSession(ws.id, '会话 1').record;
  sessionId = main.sessionId;
  const proposer = store.runs.createRun({ subtaskId: main.subtaskId, sessionId: main.sessionId, runtime: 'claude' }).record;
  const plan = store.plans.propose({ workspaceId: ws.id, title: '整理演示数据', goal: 'g', nodes: [{ key: 'a', role: 'developer', title: '导出报表', goal: '导出', paths: [], dependsOn: [] }], proposedByRunId: proposer.id }).record;
  const subtask = store.plans.confirm(plan.id, plan.version).record.created[0]!;
  return { subtaskId: subtask.id, deliver: () => deliver(subtask.id, kind) };
}

function deliver(subtaskId: string, kind?: 'unmet') {
  const session = store.tasks.getSessionOfSubtask(subtaskId)!;
  const run = store.runs.createRun({ subtaskId, sessionId: session.id, runtime: 'claude' }).record;
  let s = store.tasks.getSubtask(subtaskId)!;
  if (s.status === 'queued') s = store.tasks.transitionSubtask(subtaskId, s.version, 'running').record;
  s = store.tasks.transitionSubtask(subtaskId, s.version, 'review').record;
  const reason = withDetail(kind ? '导出的报表少了三月。' : '检查命令跑不起来。', kind ? '还要再查' : '缺少依赖');
  publish(store.tasks.setGateStage(subtaskId, s.version, 'human', { stage: 'review', outcome: 'human', runId: run.id, reason, ...(kind ? { kind } : {}) }).events);
  return run.id;
}

describe('交给你决定的一步：桌面对话', () => {
  it('在电脑前不外发；不在时发一张到单聊（原因第一句、能做的决定、按钮），只发一次；选了更新那一条', () => {
    const { subtaskId, deliver: go } = handedOver('unmet');
    const runId = go();
    notifier.escalate();
    expect(sent).toHaveLength(0);
    Object.assign(presence, { uiRunning: false });
    notifier.escalate();
    notifier.escalate();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: dm.id, subject: `decide:${subtaskId}@${runId}` });
    const body = text(sent[0]!.card); // 细节不外发
    expect(body).toContain('这一步没有达成，要你决定：导出报表');
    expect(body).toContain('导出的报表少了三月。');
    expect(body).not.toContain('还要再查');
    expect(body).toContain('接受（记为没达成并关掉）、换个做法、放弃');
    expect(sent[0]!.card.buttons.map((b) => b.label)).toEqual(['接受', '换个做法', '放弃']);
    // 你接受了：这一步结束，那一条写上结果
    const s = store.tasks.getSubtask(subtaskId)!;
    publish(store.tasks.transitionSubtask(subtaskId, s.version, 'succeeded').events);
    expect(sent.at(-1)).toMatchObject({ subject: `decide:${subtaskId}@${runId}` });
    expect(sent.at(-1)!.card.lines).toEqual(['已处理：你接受了，记为没达成']);
  });

  it('退回重做后又交给你：是新的一张，再发一次；卡住的只有「换个做法、放弃」', () => {
    Object.assign(presence, { uiRunning: false });
    const { subtaskId, deliver: go } = handedOver();
    go();
    notifier.escalate();
    const s = store.tasks.getSubtask(subtaskId)!;
    publish(store.tasks.transitionSubtask(subtaskId, s.version, 'queued', '换个做法').events);
    expect(sent.at(-1)!.card.lines).toEqual(['已处理：你选了换个做法，接着做']);
    const second = deliver(subtaskId);
    notifier.escalate();
    const cards = sent.filter((x) => x.card.buttons.length > 0);
    expect(cards.map((x) => x.subject)).toEqual([expect.stringMatching(/^decide:/), `decide:${subtaskId}@${second}`]);
    expect(cards[1]!.card.buttons.map((b) => b.label)).toEqual(['换个做法', '放弃']);
    expect(text(cards[1]!.card)).toContain('这一步卡住了，要你处理：导出报表');
  });

  it('审阅没做成（0.6.0-p6.2）：主按钮是「再审一次」；点了以后那张收掉，又没审成是新的一张', () => {
    Object.assign(presence, { uiRunning: false });
    const { subtaskId } = handedOver();
    const session = store.tasks.getSessionOfSubtask(subtaskId)!;
    const run = store.runs.createRun({ subtaskId, sessionId: session.id, runtime: 'claude' }).record;
    let s = store.tasks.getSubtask(subtaskId)!;
    if (s.status === 'queued') s = store.tasks.transitionSubtask(subtaskId, s.version, 'running').record;
    s = store.tasks.transitionSubtask(subtaskId, s.version, 'review').record;
    const failed = () => publish(store.tasks.setGateStage(subtaskId, store.tasks.getSubtask(subtaskId)!.version, 'human', { stage: 'review', outcome: 'human', runId: run.id, reason: reviewFailed('Claude Code 这一轮没做完：额度用完了'), kind: 'stuck' }).events);
    failed();
    notifier.escalate();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.card.buttons.map((b) => [b.label, b.style])).toEqual([['再审一次', 'primary'], ['换个做法', 'default'], ['放弃', 'danger']]);
    expect(text(sent[0]!.card)).toContain('再审一次（这一步做完的不重做）');
    // 他点了（闸门记一条审计，再回到审阅中）
    store.audit.append(`subtask:${subtaskId}`, REVIEW_AGAIN, run.id, 'user');
    publish(store.tasks.setGateStage(subtaskId, store.tasks.getSubtask(subtaskId)!.version, 'review', { stage: 'check', outcome: 'passed', runId: run.id, reason: REVIEW_AGAIN_NOTE }).events);
    expect(sent.at(-1)).toMatchObject({ subject: sent[0]!.subject });
    expect(sent.at(-1)!.card.lines).toEqual(['已处理：你选了再审一次，审阅助手在重新看']);
    failed();
    notifier.escalate();
    notifier.escalate();
    expect(sent).toHaveLength(3);
    expect(sent[2]!.subject).not.toBe(sent[0]!.subject);
    expect(sent[2]!.card.buttons.map((b) => b.label)).toEqual(['再审一次', '换个做法', '放弃']);
  });

  it('你在对话里说话时，唤醒里带上开着的卡片；处理完就不带了', () => {
    const { subtaskId, deliver: go } = handedOver();
    expect(withDecisions(store, sessionId, '你好')).toBe('你好');
    go();
    expect(openDecisions(store, sessionId).map((d) => d.subtask.id)).toEqual([subtaskId]);
    const woke = withDecisions(store, sessionId, '你好');
    expect(woke).toContain('「这一步卡住了，要你处理：导出报表」，原因：检查命令跑不起来。');
    expect(woke).toContain('你不能替他选');
    const s = store.tasks.getSubtask(subtaskId)!;
    store.tasks.transitionSubtask(subtaskId, s.version, 'failed', '放弃');
    expect(withDecisions(store, sessionId, '你好')).toBe('你好');
  });
});
