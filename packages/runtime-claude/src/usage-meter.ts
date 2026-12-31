import type { RuntimeUsage } from '@paldock/contracts';
import { hasUsage, sessionTotals, turnUsage, type ClaudeMessage } from './event-mapping.js';

const TOKENS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const;
const ZERO: RuntimeUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
const size = (u: RuntimeUsage) => TOKENS.reduce((sum, k) => sum + u[k], 0);
/** 费用是小数相减，抹掉二进制小数的尾巴。 */
const money = (usd: number) => Math.round(usd * 1e8) / 1e8;

const map = (fn: (k: (typeof TOKENS)[number]) => number): RuntimeUsage => ({ inputTokens: fn('inputTokens'), outputTokens: fn('outputTokens'), cacheReadTokens: fn('cacheReadTokens'), cacheWriteTokens: fn('cacheWriteTokens') });

/** 两段的用量加起来；有一段不知道费用，合计的费用就不知道。 */
export function addUsage(a: RuntimeUsage | undefined, b: RuntimeUsage | undefined): RuntimeUsage | undefined {
  if (!a || !b) return a ?? b;
  const sum = map((k) => a[k] + b[k]);
  return a.costUsd === undefined || b.costUsd === undefined ? sum : { ...sum, costUsd: money(a.costUsd + b.costUsd) };
}

/** 减去 base 以后还不少于这一轮主会话自己报的：这个 base 才可能是这一轮开始前的数。 */
const fits = (total: RuntimeUsage, base: RuntimeUsage, turn: RuntimeUsage) => TOKENS.every((k) => total[k] - base[k] >= turn[k]);

/**
 * 把 Claude Code 报的用量换算成每个 result 自己那一段（0.6.0-p6.2）。
 *
 * 官方说明（https://code.claude.com/docs/en/agent-sdk/cost-tracking，2026-12-31 核对）：modelUsage 和 total_cost_usd 是累计的，
 * 同一次调用里越报越大；2.1.277 起续用会话时还包含这个会话以前的（正常退出时存下、续用时读回来），以前的版本每次调用从零算起。
 * usage 只算这一轮、不含子代理。所以这一段 = 累计值 − 这一段开始前的累计值。
 *
 * 开始前是多少，执行器不说：同一进程里就是上一个 result 的；续用会话时从宿主记过的这个会话的累计值里找，取减完以后还不少于
 * 这一轮 usage 的最大那个。找不到就是从零算起的：新会话、清空过、上次崩溃没存下、不累计的老版本，都落在这里，不用另外分辨。
 */
export class ClaudeUsageMeter {
  private readonly known: RuntimeUsage[];
  private previous: RuntimeUsage | undefined;
  /** 上一个 result 之后主会话各次回复的用量（按消息编号，一次回复会拆成几条、数是同一份）。 */
  private readonly steps = new Map<string, RuntimeUsage>();

  constructor(known: readonly RuntimeUsage[] = []) {
    this.known = [...known].sort((a, b) => size(b) - size(a));
  }

  /** 主会话的每条回复都过一遍：崩溃时 result 里的数会归零，只能靠它们。 */
  note(message: ClaudeMessage): void {
    if (message.type !== 'assistant' || message.parent_tool_use_id != null) return;
    const reply = message.message as { id?: unknown; usage?: Record<string, unknown> } | undefined;
    if (typeof reply?.id === 'string' && reply.usage) this.steps.set(reply.id, turnUsage(reply.usage));
  }

  /** 一个 result：own 是它自己那一段，total 是执行器报的会话累计（没报为空）。 */
  result(message: ClaudeMessage): { own?: RuntimeUsage; total?: RuntimeUsage } {
    const steps = [...this.steps.values()].reduce<RuntimeUsage | undefined>(addUsage, undefined);
    this.steps.clear();
    if (!hasUsage(message)) return steps ? { own: steps } : {};
    const turn = message.usage ? turnUsage(message.usage as Record<string, unknown>) : ZERO;
    const total = sessionTotals(message);
    // 崩溃时报的 result 各项都是零：有回复就按回复算（输出只是开头的数，子代理和费用不知道）
    if (steps && size(turn) === 0 && (!total || size(total) === 0)) return { own: steps };
    // 老格式没有 modelUsage：只有这一轮的 usage，费用不知道是哪一段的，只在新会话的第一个 result 里照记
    if (!total) {
      const cost = message.total_cost_usd;
      return { own: typeof cost === 'number' && !this.previous && this.known.length === 0 ? { ...turn, costUsd: cost } : turn };
    }
    const base = (this.previous ? [this.previous] : this.known).find((b) => fits(total, b, turn)) ?? { ...ZERO, costUsd: 0 };
    this.previous = total;
    const own = map((k) => total[k] - base[k]);
    const known = total.costUsd !== undefined && base.costUsd !== undefined && total.costUsd >= base.costUsd;
    return { own: known ? { ...own, costUsd: money(total.costUsd! - base.costUsd!) } : own, total };
  }
}
