/**
 * 等待时看得见状态（AU-15）：你在飞书 / Telegram 发的一句话交给协调助手后，回执卡片和桌面「正在回复」那一行写的那句话。
 * 只写宿主能核实的：排在第几个、执行器开了这一轮没有、最近一条宿主事件是哪一类（不贴命令原文）、回复到了没有。
 * 不正常时说原因：30 秒没开始写为什么、你能做什么；10 分钟没有任何新动静算「可能卡住了」。
 * 桌面页面和渠道卡片共用（构建时复制给页面，见 scripts/copy-shared.mjs），所以这个文件只能有编译后消失的 import type。
 */
import type { ReceiptProgress, ReceiptWaitingFor, RuntimeErrorKind } from '@paldock/contracts';

/**
 * 最近一条宿主事件的类别：写回复、运行命令、改文件、等审批、调用 PalDock 工具，
 * 以及执行器报的推理、看文件、别的工具（4.7 第 2 条：tool_activity、reasoning 事件）。
 */
export type ReceiptActivity = NonNullable<ReceiptProgress['last']>['kind'];

/** 还没开始的原因：前面有别的消息；同时在跑的助手满了；被上次没退干净的执行器挡着（locked_talk：说不清，再发一句就接着做）；执行器还在启动。 */
export type ReceiptWait = 'ahead' | 'busy' | 'locked' | 'locked_talk' | 'starting';

/** 宿主能核实的进度（字段说明见 contracts ReceiptProgress），加上现在的时间。 */
export type ReceiptInput = ReceiptProgress & { nowMs: number };

export interface ReceiptStatus {
  stage: 'queued' | 'starting' | 'working' | 'replied' | 'failed';
  /** 卡片标题、桌面那一行写的一句。 */
  text: string;
  /** 30 秒还没开始时的原因和你能做什么；没有为 null。 */
  reason: string | null;
  /** 10 分钟没有任何新动静（在等人的除外）：可能卡住了（只提醒一次由调用方管）。 */
  stalled: boolean;
  /** 卡住时说的一句：执行器在重试写「连不上模型服务…」，有命令在跑写「一条命令已经跑了 N 分钟，没有输出」，否则「N 分钟没有新动静」；没卡住为 null。 */
  stallText: string | null;
}

export const RECEIPT_LIMITS = { notStartedMs: 30_000, stalledMs: 10 * 60_000, minEditMs: 15_000, retryShownMs: 30_000, retryFreshMs: 2 * 60_000 } as const;

const ACTIVITY_TEXT: Record<ReceiptActivity, string> = {
  reply: '写回复',
  command: '运行命令',
  file: '改文件',
  approval: '等待审批',
  tool: '查看任务和项目',
  reasoning: '思考',
  read: '查看文件',
  other: '调用工具',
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
  locked: '上次的执行器可能还没退干净，等它停下；可以到电脑上的「待我处理」里看。',
  locked_talk: '说不清上次的执行器退了没有，先没有接着做。再发一句就接着做，也可以到电脑上的「待我处理」里看。',
  starting: '执行器还在启动（第一次启动、网络慢时会久一点）；一直不动的话到电脑上「设置 → 执行器」点「测试连接」。',
};

/** 在等什么（4.7 第 2 条）：「在等你批准 · 已等 3 分钟」「在等你做：在你那边跑一段查询 · 已等 3 分钟」「在等长任务「导出数据」跑完 · 已运行 12 分钟」。 */
export function waitingForText(w: ReceiptWaitingFor, nowMs: number): string {
  const since = elapsedText(nowMs - w.sinceMs);
  switch (w.kind) {
    case 'approval':
      return `在等你批准${w.label ? `：${w.label}` : ''} · 已等 ${since}`;
    case 'question':
      return `在等你回答${w.label ? ` ${w.label}` : '问题'} · 已等 ${since}`;
    case 'user_action':
      return `在等你做${w.label ? `：${w.label}` : '一件事'} · 已等 ${since}`;
    case 'job':
      return `在等长任务${w.label ? `「${w.label}」` : ''}跑完 · 已运行 ${since}`;
  }
}

/** 正在跑的执行器有没有进展（协调助手的回执和任务群成员的状态共用，4.7 第 2 条）。 */
export interface WorkProgress {
  startedMs: number;
  last: ReceiptProgress['last'];
  command?: ReceiptProgress['command'];
  retry?: ReceiptProgress['retry'];
  waitingFor?: ReceiptProgress['waitingFor'];
}

/** 执行器给模型服务的请求为什么没成（P6-14）。 */
const RETRY_WHY: Record<RuntimeErrorKind, string> = {
  network: '连不上模型服务',
  timeout: '模型服务没有回应',
  quota: '模型服务说额度或调用频率到上限了',
  auth: '模型服务说登录没通过',
  exited: '给模型服务的请求没成',
  other: '模型服务那边报错了',
};

/**
 * 在跑的这一轮：在等人的不算卡住，写在等什么；最近一次动静（开始、最近一条事件里晚的）过了 10 分钟算卡住，
 * 有命令在跑写「一条命令已经跑了 N 分钟，没有输出」。
 * 执行器说请求没成、它在自己重试的（P6-14）：过了半分钟还没好就写出来，不等到 10 分钟；它有两分钟没再提的，只在卡住时说一句上次什么时候试过。
 */
export function workState(p: WorkProgress, nowMs: number): { text: string; stalled: boolean; stallText: string | null } {
  if (p.waitingFor) return { text: waitingForText(p.waitingFor, nowMs), stalled: false, stallText: null };
  const used = elapsedText(nowMs - p.startedMs);
  const quietMs = nowMs - Math.max(p.startedMs, p.last?.atMs ?? 0);
  const stalled = quietMs >= RECEIPT_LIMITS.stalledMs && p.last?.kind !== 'approval';
  if (p.retry && nowMs - p.retry.nextMs < RECEIPT_LIMITS.retryFreshMs && nowMs - p.retry.sinceMs >= RECEIPT_LIMITS.retryShownMs) {
    const text = `${RETRY_WHY[p.retry.kind]}，执行器在自己重试，已经 ${elapsedText(nowMs - p.retry.sinceMs)}`;
    return { text: `还在处理 · 已用 ${used} · ${text}`, stalled, stallText: stalled ? text : null };
  }
  const stallText = stalled ? (p.command ? commandStallText(p.command, nowMs) : quietText(quietMs, p.retry, nowMs)) : null;
  if (stallText) return { text: `还在处理 · 已用 ${used} · ${stallText}`, stalled, stallText };
  // 一分钟以内只说开始了；之后带上最近在做什么
  const text = nowMs - p.startedMs < 60_000 || !p.last ? `已开始处理 · 已用 ${used}` : `还在处理 · 已用 ${used} · 最近在：${ACTIVITY_TEXT[p.last.kind]}`;
  return { text, stalled, stallText };
}

/** 「12 分钟没有新动静，可能卡住了」；之前请求没成过的不猜，写是哪种、多久以前（提醒那张卡的标题已经是「可能卡住了」）。 */
function quietText(quietMs: number, retry: WorkProgress['retry'], nowMs: number): string {
  const why = retry ? `${elapsedText(nowMs - retry.nextMs)}前${RETRY_WHY[retry.kind]}，执行器重试过` : '可能卡住了';
  return `${elapsedText(quietMs)}没有新动静，${why}`;
}

/** 「一条命令已经跑了 12 分钟，没有输出」；跑的中途有过输出的写「最近 10 分钟没有输出」。 */
function commandStallText(command: NonNullable<ReceiptProgress['command']>, nowMs: number): string {
  const ran = `一条命令已经跑了 ${elapsedText(nowMs - command.sinceMs)}`;
  return command.outputMs === null ? `${ran}，没有输出` : `${ran}，最近 ${elapsedText(nowMs - command.outputMs)}没有输出`;
}

export function receiptStatus(input: ReceiptInput): ReceiptStatus {
  const { nowMs } = input;
  if (input.wake === 'done') return { stage: 'replied', text: '已回复', reason: null, stalled: false, stallText: null };
  if (input.wake === 'failed' || input.wake === 'dropped') {
    return { stage: 'failed', text: `这一轮没做成${input.failure ? `：${input.failure}` : ''}`, reason: null, stalled: false, stallText: null };
  }
  if (input.startedMs === null) {
    // 前面有别的：排队；前面没有了（马上轮到或已交给执行器）：在启动
    const queued = input.wake === 'pending' && input.ahead > 0;
    const wait: ReceiptWait = queued ? 'ahead' : (input.waiting ?? 'starting');
    const late = nowMs - input.receivedMs >= RECEIPT_LIMITS.notStartedMs;
    const stalled = nowMs - input.receivedMs >= RECEIPT_LIMITS.stalledMs;
    const text = queued ? `已收到，排在第 ${input.ahead + 1} 个` : '已收到，正在启动协调助手';
    const stallText = stalled ? `${elapsedText(nowMs - input.receivedMs)}没有新动静，可能卡住了` : null;
    return { stage: queued ? 'queued' : 'starting', text: `${text} · 已等 ${elapsedText(nowMs - input.receivedMs)}`, reason: late ? WAIT_REASON[wait] : null, stalled, stallText };
  }
  const state = workState({ startedMs: input.startedMs, last: input.last, command: input.command ?? null, retry: input.retry ?? null, waitingFor: input.waitingFor ?? null }, nowMs);
  const text = state.text.startsWith('已开始处理') ? `协调助手${state.text}` : state.text;
  return { stage: 'working', text: `${text}${input.joined ? ' · 和你后面说的几句一起处理' : ''}${behindText(input.behind)}`, reason: null, stalled: state.stalled, stallText: state.stallText };
}

/** 「 · 后面还有 3 条在等：你的消息 1 条、任务动态 2 条」；没有在等的为空（长调研时你能看出自己的话在排队，research-task-analysis.md 2.4.1）。 */
function behindText(behind: ReceiptProgress['behind']): string {
  if (!behind || behind.user + behind.other === 0) return '';
  const parts = [behind.user ? `你的消息 ${behind.user} 条` : '', behind.other ? `任务动态 ${behind.other} 条` : ''].filter(Boolean);
  return ` · 后面还有 ${behind.user + behind.other} 条在等：${parts.join('、')}`;
}
