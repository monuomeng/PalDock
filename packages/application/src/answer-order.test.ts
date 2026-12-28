import type { ConversationRecord } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { answerOrder } from './answer-order.js';

const T = Date.parse('2026-12-24T03:00:00.000Z');
const at = (ms: number) => new Date(T + ms).toISOString();
const question = { subjects: ['question:q1'], createdAt: at(0) };

/** 发出去的卡片：主题 → 平台编号。 */
const order = (provider: 'telegram' | 'feishu', cards: Record<string, string>, said: { replyTo?: string; messageId?: string; sentAt?: string; unsure?: boolean }, editedAt?: string) =>
  answerOrder(
    {
      channels: { subjectOfMessage: (_c: string, ref: string) => Object.keys(cards).find((s) => cards[s] === ref) },
      outbox: { messageRef: (_c: string, subject: string) => cards[subject] },
    } as never,
    { conversation: { id: 'c1', provider } as ConversationRecord, ...said },
  )({ ...question, editedAt });

describe('手机来的一句话是不是在回答那个问题', () => {
  const cards = { 'question:q1': '50', 'plan:p1': '60', 'receipt:9': '70' };

  it('先看引用：引用了它就是；引用了别的要他决定的卡片就不是，哪怕时间在后；引用了别的消息接着往下看', () => {
    expect(order('feishu', cards, { replyTo: '50', unsure: true })).toBe('after');
    expect(order('feishu', cards, { replyTo: '60', sentAt: at(60_000) })).toBe('other');
    expect(order('feishu', cards, { replyTo: '70', sentAt: at(60_000) })).toBe('after');
    expect(order('feishu', cards, { replyTo: '7', sentAt: at(-60_000) })).toBe('before');
  });

  it('Telegram 编号比卡片大就在后面，不看电脑的钟；按数比，不按字比；编号小的接着看时间', () => {
    expect(order('telegram', cards, { messageId: '51', sentAt: at(-600_000) })).toBe('after');
    expect(order('telegram', cards, { messageId: '100', unsure: true })).toBe('after');
    expect(order('telegram', cards, { messageId: '49', sentAt: at(60_000) })).toBe('after');
    expect(order('telegram', cards, { messageId: '49', sentAt: at(-1) })).toBe('before');
    expect(order('telegram', {}, { messageId: '51', unsure: true })).toBe('unsure');
    // 飞书的编号没有次序
    expect(order('feishu', cards, { messageId: '51', sentAt: at(-60_000) })).toBe('before');
  });

  it('只剩时间：早的是之前，2 秒以内分不清，再晚是之后；没对过钟分不清；平台没给时间的按刚收到算', () => {
    expect([-1, 0, 1_999, 2_000].map((ms) => order('feishu', {}, { sentAt: at(ms) }))).toEqual(['before', 'unsure', 'unsure', 'after']);
    expect(order('feishu', {}, { unsure: true })).toBe('unsure');
    expect(order('feishu', {}, {})).toBe('after');
  });

  it('内容后来改过的：引用、编号只说明回的是这件事，还要看是不是改过以后发的；没有时间可看就分不清', () => {
    const edited = at(60_000);
    expect(order('feishu', cards, { replyTo: '50', sentAt: at(30_000) }, edited)).toBe('before');
    expect(order('feishu', cards, { replyTo: '50', sentAt: at(61_000) }, edited)).toBe('unsure');
    expect(order('feishu', cards, { replyTo: '50', sentAt: at(62_000) }, edited)).toBe('after');
    expect(order('feishu', cards, { replyTo: '60', sentAt: at(90_000) }, edited)).toBe('other');
    expect(order('telegram', cards, { messageId: '51', sentAt: at(30_000) }, edited)).toBe('before');
    expect(order('telegram', cards, { messageId: '51', sentAt: at(90_000) }, edited)).toBe('after');
    expect(order('telegram', cards, { messageId: '51', unsure: true }, edited)).toBe('unsure');
    expect(order('feishu', cards, { replyTo: '50' }, edited)).toBe('unsure');
  });
});
