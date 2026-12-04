import { describe, expect, it } from 'vitest';
import { elapsedText, RECEIPT_LIMITS, receiptStatus, type ReceiptInput } from './receipt-status.js';

const T0 = Date.parse('2026-12-02T08:00:00Z');
const base: ReceiptInput = { receivedMs: T0, nowMs: T0, wake: 'pending', ahead: 0, startedMs: null, waiting: null, last: null, failure: null };
const at = (ms: number, input: Partial<ReceiptInput> = {}) => receiptStatus({ ...base, ...input, nowMs: T0 + ms });

describe('等待时的状态句（AU-15）', () => {
  it('已用多久：秒、分钟、小时', () => {
    expect([elapsedText(-5), elapsedText(40_000), elapsedText(3 * 60_000 + 59_000), elapsedText(65 * 60_000), elapsedText(120 * 60_000)]).toEqual(['0 秒', '40 秒', '3 分钟', '1 小时 5 分钟', '2 小时']);
  });

  it('前面有别的消息：排在第几个；30 秒后说原因', () => {
    expect(at(10_000, { ahead: 2 })).toEqual({ stage: 'queued', text: '已收到，排在第 3 个 · 已等 10 秒', reason: null, stalled: false });
    expect(at(RECEIPT_LIMITS.notStartedMs, { ahead: 1 }).reason).toContain('前面还有消息在处理');
  });

  it('前面没有了：在启动；30 秒没开始按卡在哪一步说原因（同时在跑的满了 / 执行器还在启动）', () => {
    expect(at(0)).toMatchObject({ stage: 'starting', text: '已收到，正在启动协调助手 · 已等 0 秒', reason: null });
    expect(at(29_999, { wake: 'running', waiting: 'busy' }).reason).toBeNull();
    expect(at(30_000, { wake: 'running', waiting: 'busy' }).reason).toContain('同时在跑的助手已经满了');
    expect(at(30_000, { wake: 'running', waiting: 'starting' }).reason).toContain('「设置 → 助手」点「重新检测」');
    expect(at(30_000).reason).toContain('执行器还在启动');
  });

  it('开始了：一分钟内只说开始；之后带最近在做什么的类别，不带命令原文', () => {
    const started = { wake: 'running' as const, startedMs: T0 + 5_000 };
    expect(at(30_000, { ...started, last: { atMs: T0 + 20_000, kind: 'command' } })).toMatchObject({ stage: 'working', text: '协调助手已开始处理 · 已用 25 秒' });
    expect(at(125_000, { ...started, last: { atMs: T0 + 120_000, kind: 'command' } }).text).toBe('还在处理 · 已用 2 分钟 · 最近在：运行命令');
    expect(at(125_000, { ...started, last: { atMs: T0 + 120_000, kind: 'approval' } }).text).toBe('还在处理 · 已用 2 分钟 · 最近在：等待审批');
    expect(at(125_000, started).text).toBe('协调助手已开始处理 · 已用 2 分钟');
  });

  it('处理时同一对话里有在排队的：写后面还有几条、各是什么；没有在等的不写（长调研时看得出自己的话在排队）', () => {
    const started = { wake: 'running' as const, startedMs: T0 + 5_000, last: { atMs: T0 + 120_000, kind: 'command' as const } };
    expect(at(125_000, { ...started, behind: { user: 1, other: 2 } }).text).toBe('还在处理 · 已用 2 分钟 · 最近在：运行命令 · 后面还有 3 条在等：你的消息 1 条、任务动态 2 条');
    expect(at(30_000, { ...started, behind: { user: 0, other: 1 } }).text).toBe('协调助手已开始处理 · 已用 25 秒 · 后面还有 1 条在等：任务动态 1 条');
    expect(at(125_000, { ...started, behind: { user: 0, other: 0 } }).text).toBe('还在处理 · 已用 2 分钟 · 最近在：运行命令');
  });

  it('10 分钟没有任何新动静算可能卡住了：从收到、开始、最近一条事件里最晚的算起', () => {
    const started = { wake: 'running' as const, startedMs: T0 };
    expect(at(RECEIPT_LIMITS.stalledMs - 1, started).stalled).toBe(false);
    expect(at(RECEIPT_LIMITS.stalledMs, started).stalled).toBe(true);
    expect(at(RECEIPT_LIMITS.stalledMs + 60_000, { ...started, last: { atMs: T0 + 120_000, kind: 'reply' } }).stalled).toBe(false);
    expect(at(RECEIPT_LIMITS.stalledMs, { ahead: 1 }).stalled).toBe(true);
    // 最近在等审批：等的是人，不算卡住
    expect(at(RECEIPT_LIMITS.stalledMs * 3, { ...started, last: { atMs: T0, kind: 'approval' } }).stalled).toBe(false);
  });

  it('回复到了收成「已回复」；没做成写原因', () => {
    expect(at(RECEIPT_LIMITS.stalledMs * 2, { wake: 'done' })).toEqual({ stage: 'replied', text: '已回复', reason: null, stalled: false });
    expect(at(0, { wake: 'failed', failure: '执行器退出' })).toMatchObject({ stage: 'failed', text: '这一轮没做成：执行器退出' });
    expect(at(0, { wake: 'dropped' }).text).toBe('这一轮没做成');
  });
});
