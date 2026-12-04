/**
 * 等待时看得见状态（AU-15）：你在飞书 / Telegram 发的一句话交给协调助手后，回执卡片和桌面「正在回复」那一行写的那句话。
 * 只写宿主能核实的：排在第几个、执行器开了这一轮没有、最近一条宿主事件是哪一类（不贴命令原文）、回复到了没有。
 * 不正常时说原因：30 秒没开始写为什么、你能做什么；10 分钟没有任何新动静算「可能卡住了」。
 * 桌面页面和渠道卡片共用（构建时复制给页面，见 scripts/copy-shared.mjs），所以这个文件只能有编译后消失的 import type。
 */
import type { ReceiptProgress } from '@paldock/contracts';

/**
 * 最近一条宿主事件的类别：写回复、运行命令、改文件、等审批、调用 PalDock 工具。
 * 没有「读代码」：执行器自己读文件不报事件（自动放行的命令也不报），宿主核实不了。
 */
export type ReceiptActivity = NonNullable<ReceiptProgress['last']>['kind'];

/** 还没开始的原因：前面有别的消息；同时在跑的助手满了；执行器还在启动。 */
export type ReceiptWait = 'ahead' | 'busy' | 'starting';

/** 宿主能核实的进度（字段说明见 contracts ReceiptProgress），加上现在的时间。 */
export type ReceiptInput = ReceiptProgress & { nowMs: number };

export interface ReceiptStatus {
  stage: 'queued' | 'starting' | 'working' | 'replied' | 'failed';
  /** 卡片标题、桌面那一行写的一句。 */
  text: string;
  /** 30 秒还没开始时的原因和你能做什么；没有为 null。 */
  reason: string | null;
  /** 10 分钟没有任何新动静（在等审批的除外）：可能卡住了（只提醒一次由调用方管）。 */
  stalled: boolean;
}

export const RECEIPT_LIMITS = { notStartedMs: 30_000, stalledMs: 10 * 60_000, minEditMs: 15_000 } as const;

const ACTIVITY_TEXT: Record<ReceiptActivity, string> = {
  reply: '写回复',
  command: '运行命令',
  file: '改文件',
  approval: '等待审批',
  tool: '查看任务和项目',
};

/** 「40 秒」「3 分钟」「1 小时 5 分钟」。 */
export function elapsedText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时${m % 60 ? ` ${m % 60} 分钟` : ''}`;
}

const WAIT_REASON: Record<ReceiptWait, string> = {
  ahead: '前面还有消息在处理，处理完就轮到它；不急的话不用管。',
  busy: '同时在跑的助手已经满了，排在后面；可以到电脑上看看是哪些任务占着。',
  starting: '执行器还在启动（第一次启动、网络慢时会久一点）；一直不动的话到电脑上「设置 → 助手」点「重新检测」。',
};

export function receiptStatus(input: ReceiptInput): ReceiptStatus {
  const { nowMs } = input;
  if (input.wake === 'done') return { stage: 'replied', text: '已回复', reason: null, stalled: false };
  if (input.wake === 'failed' || input.wake === 'dropped') {
    return { stage: 'failed', text: `这一轮没做成${input.failure ? `：${input.failure}` : ''}`, reason: null, stalled: false };
  }
  // 最近一次有动静的时间：收到、开始、最近一条宿主事件里最晚的；最近在等审批的是在等人，不算卡住
  const lastMs = Math.max(input.receivedMs, input.startedMs ?? 0, input.last?.atMs ?? 0);
  const stalled = nowMs - lastMs >= RECEIPT_LIMITS.stalledMs && input.last?.kind !== 'approval';
  if (input.startedMs === null) {
    // 前面有别的：排队；前面没有了（马上轮到或已交给执行器）：在启动
    const queued = input.wake === 'pending' && input.ahead > 0;
    const wait: ReceiptWait = queued ? 'ahead' : (input.waiting ?? 'starting');
    const late = nowMs - input.receivedMs >= RECEIPT_LIMITS.notStartedMs;
    const text = queued ? `已收到，排在第 ${input.ahead + 1} 个` : '已收到，正在启动协调助手';
    return { stage: queued ? 'queued' : 'starting', text: `${text} · 已等 ${elapsedText(nowMs - input.receivedMs)}`, reason: late ? WAIT_REASON[wait] : null, stalled };
  }
  const used = elapsedText(nowMs - input.startedMs);
  const queue = behindText(input.behind);
  // 一分钟以内只说开始了；之后带上最近在做什么
  if (nowMs - input.startedMs < 60_000 || !input.last) return { stage: 'working', text: `协调助手已开始处理 · 已用 ${used}${queue}`, reason: null, stalled };
  return { stage: 'working', text: `还在处理 · 已用 ${used} · 最近在：${ACTIVITY_TEXT[input.last.kind]}${queue}`, reason: null, stalled };
}

/** 「 · 后面还有 3 条在等：你的消息 1 条、任务动态 2 条」；没有在等的为空（长调研时你能看出自己的话在排队，research-task-analysis.md 2.4.1）。 */
function behindText(behind: ReceiptProgress['behind']): string {
  if (!behind || behind.user + behind.other === 0) return '';
  const parts = [behind.user ? `你的消息 ${behind.user} 条` : '', behind.other ? `任务动态 ${behind.other} 条` : ''].filter(Boolean);
  return ` · 后面还有 ${behind.user + behind.other} 条在等：${parts.join('、')}`;
}
