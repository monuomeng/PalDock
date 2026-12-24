import { describe, expect, it } from 'vitest';
import { elapsedText, RECEIPT_LIMITS, receiptStatus, workState, type ReceiptInput } from './receipt-status.js';

const T0 = Date.parse('2026-12-02T08:00:00Z');
const base: ReceiptInput = { receivedMs: T0, nowMs: T0, wake: 'pending', ahead: 0, startedMs: null, waiting: null, last: null, failure: null };
const at = (ms: number, input: Partial<ReceiptInput> = {}) => receiptStatus({ ...base, ...input, nowMs: T0 + ms });

describe('等待时的状态句（AU-15）', () => {
  it('已用多久：秒、分钟、小时', () => {
    expect([elapsedText(-5), elapsedText(40_000), elapsedText(3 * 60_000 + 59_000), elapsedText(65 * 60_000), elapsedText(120 * 60_000)]).toEqual(['0 秒', '40 秒', '3 分钟', '1 小时 5 分钟', '2 小时']);
  });

  it('前面有别的消息：排在第几个；30 秒后说原因', () => {
    expect(at(10_000, { ahead: 2 })).toEqual({ stage: 'queued', text: '已收到，排在第 3 个 · 已等 10 秒', reason: null, stalled: false, stallText: null });
    expect(at(RECEIPT_LIMITS.notStartedMs, { ahead: 1 }).reason).toContain('前面还有消息在处理');
  });

  it('前面没有了：在启动；30 秒没开始按卡在哪一步说原因（同时在跑的满了 / 执行器还在启动）', () => {
    expect(at(0)).toMatchObject({ stage: 'starting', text: '已收到，正在启动协调助手 · 已等 0 秒', reason: null });
    expect(at(29_999, { wake: 'running', waiting: 'busy' }).reason).toBeNull();
    expect(at(30_000, { wake: 'running', waiting: 'busy' }).reason).toContain('同时在跑的助手已经满了');
    expect(at(30_000, { wake: 'running', waiting: 'starting' }).reason).toContain('「设置 → 执行器」点「测试连接」');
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

  it('4.7 第 2 条：推理、看文件、别的工具也写最近在做什么；卡住时说清楚，有命令在跑写命令跑了多久、有没有输出', () => {
    const started = { wake: 'running' as const, startedMs: T0 };
    expect(at(125_000, { ...started, last: { atMs: T0 + 120_000, kind: 'reasoning' } }).text).toBe('还在处理 · 已用 2 分钟 · 最近在：思考');
    expect(at(125_000, { ...started, last: { atMs: T0 + 120_000, kind: 'read' } }).text).toBe('还在处理 · 已用 2 分钟 · 最近在：查看文件');
    const quiet = at(RECEIPT_LIMITS.stalledMs, started);
    expect(quiet).toMatchObject({ stalled: true, stallText: '10 分钟没有新动静，可能卡住了', text: '还在处理 · 已用 10 分钟 · 10 分钟没有新动静，可能卡住了' });
    const cmd = { ...started, last: { atMs: T0 + 60_000, kind: 'command' as const } };
    expect(at(60_000 + RECEIPT_LIMITS.stalledMs - 1, { ...cmd, command: { sinceMs: T0 + 60_000, outputMs: null } }).stalled).toBe(false);
    expect(at(13 * 60_000, { ...cmd, command: { sinceMs: T0 + 60_000, outputMs: null } }).stallText).toBe('一条命令已经跑了 12 分钟，没有输出');
    // 命令有过输出：从最近一次输出算起
    const output = { ...started, last: { atMs: T0 + 2 * 60_000, kind: 'command' as const }, command: { sinceMs: T0 + 60_000, outputMs: T0 + 2 * 60_000 } };
    expect(at(11 * 60_000, output).stalled).toBe(false);
    expect(at(12 * 60_000, output).stallText).toBe('一条命令已经跑了 11 分钟，最近 10 分钟没有输出');
  });

  it('P6-14：执行器连不上、在自己重试，和没动静分开说：半分钟后就写，10 分钟算卡住也写这个', () => {
    const started = { wake: 'running' as const, startedMs: T0, last: { atMs: T0 + 60_000, kind: 'read' as const } };
    const retry = (sinceMs: number, nextMs: number, kind: NonNullable<ReceiptInput['retry']>['kind'] = 'network') => ({ ...started, retry: { sinceMs: T0 + sinceMs, nextMs: T0 + nextMs, kind } });
    // 一闪而过的不写
    expect(at(149_999, retry(120_000, 149_000)).text).toBe('还在处理 · 已用 2 分钟 · 最近在：查看文件');
    expect(at(150_000, retry(120_000, 149_000))).toMatchObject({ stalled: false, stallText: null, text: '还在处理 · 已用 2 分钟 · 连不上模型服务，执行器在自己重试，已经 30 秒' });
    expect(at(180_000, retry(120_000, 179_000, 'quota')).text).toContain('模型服务说额度或调用频率到上限了');
    expect(at(12 * 60_000, retry(120_000, 11.5 * 60_000))).toMatchObject({ stalled: true, stallText: '连不上模型服务，执行器在自己重试，已经 10 分钟' });
    // 它说要等很久再试的，等着的这段照样算在重试
    expect(at(20 * 60_000, retry(120_000, 60 * 60_000, 'quota')).stallText).toContain('在自己重试，已经 18 分钟');
    // 两分钟没再提：不敢说还在重试；卡住时写上次什么时候试过
    expect(at(6 * 60_000, retry(120_000, 180_000)).text).toBe('还在处理 · 已用 6 分钟 · 最近在：查看文件');
    expect(at(12 * 60_000, retry(120_000, 180_000)).stallText).toBe('11 分钟没有新动静，可能卡住了（9 分钟前连不上模型服务，执行器重试过）');
    // 在等你的时候只写在等你
    expect(at(12 * 60_000, { ...retry(120_000, 11.5 * 60_000), waitingFor: { kind: 'approval', label: null, sinceMs: T0 + 60_000 } }).text).toBe('在等你批准 · 已等 11 分钟');
  });

  it('4.7 第 2 条：在等人、等长任务时不判卡住，写在等什么', () => {
    const started = { wake: 'running' as const, startedMs: T0 };
    const waiting = (waitingFor: NonNullable<ReceiptInput['waitingFor']>) => at(RECEIPT_LIMITS.stalledMs * 2, { ...started, waitingFor });
    expect(waiting({ kind: 'approval', label: null, sinceMs: T0 + 60_000 })).toMatchObject({ stalled: false, stallText: null, text: '在等你批准 · 已等 19 分钟' });
    expect(waiting({ kind: 'question', label: null, sinceMs: T0 }).text).toBe('在等你回答问题 · 已等 20 分钟');
    expect(workState({ startedMs: T0, last: null, waitingFor: { kind: 'user_action', label: '在你那边跑一段查询', sinceMs: T0 + 17 * 60_000 } }, T0 + 20 * 60_000).text).toBe('在等你做：在你那边跑一段查询 · 已等 3 分钟');
    expect(workState({ startedMs: T0, last: null, waitingFor: { kind: 'job', label: '导出数据', sinceMs: T0 + 8 * 60_000 } }, T0 + 20 * 60_000)).toEqual({ text: '在等长任务「导出数据」跑完 · 已运行 12 分钟', stalled: false, stallText: null });
  });

  it('回复到了收成「已回复」；没做成写原因', () => {
    expect(at(RECEIPT_LIMITS.stalledMs * 2, { wake: 'done' })).toEqual({ stage: 'replied', text: '已回复', reason: null, stalled: false, stallText: null });
    expect(at(0, { wake: 'failed', failure: '执行器退出' })).toMatchObject({ stage: 'failed', text: '这一轮没做成：执行器退出' });
    expect(at(0, { wake: 'dropped' }).text).toBe('这一轮没做成');
  });
});
