import type { RunEndCode, StepStanding } from '@paldock/contracts';

/**
 * 没人看着时的护栏（自主协作专项 AR-5，run_limits 组，评估开关后面）：任务的额度、时间、轮数上限，连续没有进展，一步现在算哪种状态。
 * 都是纯函数，读库、停执行器在应用层（run-limits.ts、run-supervisor.ts）。
 */

export interface TaskLimits {
  /** 输入 + 输出 + 缓存读写，和角色会话轮换同一个口径。 */
  taskMaxTokens: number;
  /** 有助手在干活的时间；等你批准的不算。 */
  taskMaxActiveMs: number;
  /** 干活、审阅、开工会、答复各算一轮。 */
  taskMaxRounds: number;
  /** 用到上限的这个比例就请助手收尾。 */
  taskClosing: number;
}

export interface TaskSpend {
  tokens: number;
  activeMs: number;
  rounds: number;
}

interface Span {
  from: number;
  to: number;
}

/** 几段时间合起来多长，重叠的只算一次。 */
function merged(spans: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const s of [...spans].filter((x) => x.to > x.from).sort((a, b) => a.from - b.from)) {
    const last = out.at(-1);
    if (last && s.from <= last.to) last.to = Math.max(last.to, s.to);
    else out.push({ ...s });
  }
  return out;
}

const lengthOf = (spans: readonly Span[]) => spans.reduce((n, s) => n + (s.to - s.from), 0);

/** 一轮里真正在干活的几段：去掉等批准的时候。 */
function without(run: Span, waits: readonly Span[]): Span[] {
  const out: Span[] = [];
  let from = run.from;
  for (const w of merged(waits)) {
    if (w.to <= from || w.from >= run.to) continue;
    if (w.from > from) out.push({ from, to: w.from });
    from = w.to;
  }
  if (from < run.to) out.push({ from, to: run.to });
  return out;
}

export interface SpendRound {
  from: number;
  /** 还在跑的给现在。 */
  to: number;
  tokens: number;
  /** 等批准的时段（毫秒）。 */
  waits: readonly Span[];
  /** 上次没有正常退出才断的：不知道什么时候断的，不算时间。 */
  endCode: RunEndCode | null;
}

/** 几轮加起来用了多少；同时跑的几轮时间只算一次。 */
export function spendOf(rounds: readonly SpendRound[]): TaskSpend {
  const active = rounds.filter((r) => r.endCode !== 'service_restarted').flatMap((r) => without({ from: r.from, to: r.to }, r.waits));
  return { tokens: rounds.reduce((n, r) => n + r.tokens, 0), activeMs: lengthOf(merged(active)), rounds: rounds.length };
}

const tokensText = (n: number) => (n >= 10_000 ? `${Math.round(n / 10_000)} 万 token` : `${n} token`);
const minutesText = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${Math.round(ms / 1000)} 秒`);

/** 到了（starting：再开一轮就超）哪几样上限；没有时是空的。 */
export function limitsHit(spend: TaskSpend, limits: TaskLimits, starting = false): string[] {
  return [
    ...(spend.tokens >= limits.taskMaxTokens ? [`额度用了 ${tokensText(spend.tokens)}（上限 ${tokensText(limits.taskMaxTokens)}）`] : []),
    ...(spend.activeMs >= limits.taskMaxActiveMs ? [`干活时间 ${minutesText(spend.activeMs)}（上限 ${minutesText(limits.taskMaxActiveMs)}）`] : []),
    // 轮数按开了几轮算：最后一轮让它跑完，不再开新的
    ...(starting && spend.rounds >= limits.taskMaxRounds ? [`跑了 ${spend.rounds} 轮（上限 ${limits.taskMaxRounds} 轮）`] : []),
  ];
}

/** 快到上限了：有一样用到了 taskClosing 这个比例。 */
export const limitsClose = (spend: TaskSpend, limits: TaskLimits): boolean =>
  spend.tokens >= limits.taskMaxTokens * limits.taskClosing || spend.activeMs >= limits.taskMaxActiveMs * limits.taskClosing || spend.rounds >= limits.taskMaxRounds * limits.taskClosing;

/** 一轮干完留下了什么（宿主看得到的）。 */
export interface RoundTrace {
  /** 这一轮的改动统计；没有改动为空。 */
  diffStat: string | null;
  commitSha: string | null;
  /** 交接（submit_result）说的；没交为 null。最后一句话不算结论。 */
  handoff: string | null;
  goalMet: boolean | null;
}

/** 这一轮和上一轮比有没有新东西：新改动，或者交接里有新结论。 */
export function madeProgress(round: RoundTrace, before: RoundTrace | undefined, same: (a: string, b: string) => boolean): boolean {
  const changed = !!round.diffStat?.trim() && (!before || (round.commitSha !== null ? round.commitSha !== before.commitSha : true));
  if (changed) return true;
  if (!round.handoff?.trim()) return false;
  return !before?.handoff?.trim() || round.goalMet !== before.goalMet || !same(round.handoff, before.handoff);
}

/** 末尾连着几轮没有新东西。 */
export function idleRounds(rounds: readonly RoundTrace[], same: (a: string, b: string) => boolean): number {
  let idle = 0;
  for (let i = rounds.length - 1; i >= 0 && !madeProgress(rounds[i]!, rounds[i - 1], same); i--) idle++;
  return idle;
}

/** 连着这么多轮没有新东西就停下来交给你。 */
export const MAX_IDLE_ROUNDS = 2;

/** 连续没有进展交给你时写的原因（开头固定，stepStanding 据此认）。 */
export const NO_PROGRESS = `连续 ${MAX_IDLE_ROUNDS} 轮没有新改动，也没有新结论，先停下，不再自动重做`;

/** 到上限停下的那一步写的原因开头。 */
export const LIMIT_REACHED = '到了这个任务的上限，先停下';

export const STANDING_LABEL: Record<StepStanding, string> = {
  working: '在做',
  waiting_you: '等你',
  waiting_outside: '等外部服务',
  no_progress: '没有进展',
  unverified: '结果待核实',
  stopped: '已停',
};

export interface StandingFacts {
  /** 子任务状态。 */
  status: string;
  /** 闸门交给了你。 */
  human: boolean;
  statusReason: string | null;
  /** 任务叫停了。 */
  taskStopped: boolean;
  /** 有审批、提问、「需要你做」的卡片在等你。 */
  asksYou: boolean;
  /** 在等长任务跑完。 */
  waitingJob: boolean;
  /** 最近一轮：为什么结束、退出核实不了或结果不明、批准过的远程变更没有回报。 */
  lastEnd: RunEndCode | null;
  exitUnclear: boolean;
  changeUnclear: boolean;
}

/** 额度、网络、执行器没回应：过后再试就行，不是这一步做错了。 */
const OUTSIDE = /_(?:quota|auth|network|timeout)$/;

/**
 * 顺序有讲究：已停最先（叫停了的不再说在等）；结果说不清的排在「等你」前面，因为要先核实才谈得上接着做。
 * 没有新文字不在判断里：多久没动静都还是「在做」，不据此重试。
 */
export function stepStanding(f: StandingFacts): StepStanding | undefined {
  if (f.status === 'succeeded') return undefined;
  if (f.taskStopped || f.status === 'cancelled' || f.status === 'failed') return 'stopped';
  const settled = f.status === 'blocked' || (f.status === 'review' && f.human);
  if (settled && (f.exitUnclear || f.changeUnclear)) return 'unverified';
  if (settled && f.statusReason?.includes(LIMIT_REACHED)) return 'stopped';
  if (settled && f.statusReason?.includes(NO_PROGRESS)) return 'no_progress';
  if (f.status === 'blocked' && f.lastEnd && OUTSIDE.test(f.lastEnd)) return 'waiting_outside';
  if (settled || f.asksYou) return 'waiting_you';
  if (f.waitingJob) return 'waiting_outside';
  return f.status === 'running' || f.status === 'review' || f.status === 'waiting_approval' ? 'working' : undefined;
}
