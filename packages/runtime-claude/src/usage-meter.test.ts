import type { RuntimeUsage } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import type { ClaudeMessage } from './event-mapping.js';
import { ClaudeUsageMeter } from './usage-meter.js';

const u = (inputTokens: number, costUsd?: number, outputTokens = 0): RuntimeUsage => ({ inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, ...(costUsd === undefined ? {} : { costUsd }) });
/** 一条 result：total 是 modelUsage 的合计，turn 是 usage（这一轮主会话的）。 */
const result = (total: number, turn: number, cost?: number): ClaudeMessage => ({
  type: 'result',
  usage: { input_tokens: turn, output_tokens: 0 },
  modelUsage: { main: { inputTokens: total, outputTokens: 0 } },
  ...(cost === undefined ? {} : { total_cost_usd: cost }),
});
const reply = (id: string, input: number, parent: string | null = null): ClaudeMessage => ({ type: 'assistant', parent_tool_use_id: parent, message: { id, usage: { input_tokens: input, output_tokens: 1 } } });

/** 同一个会话一轮起一个进程，宿主把见过的累计值交回来：各轮记成多少。 */
function rounds(totals: readonly number[], turns: readonly number[] = totals.map((t, i) => t - (totals[i - 1] ?? 0))): number[] {
  const known: RuntimeUsage[] = [];
  return totals.map((total, i) => {
    const { own, total: seen } = new ClaudeUsageMeter(known).result(result(total, turns[i]!));
    if (seen) known.unshift(seen);
    return own!.inputTokens;
  });
}
const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);

describe('Claude 用量换算成每一轮自己的（0.6.0-p6.2）', () => {
  it('续用同一会话 5 轮（2026-12-31 他电脑上 Claude Code 2.1.358 报的数）：每轮只算自己的，合计等于最后一次报的', () => {
    const reported = [141_390, 229_595, 353_191, 452_194, 519_610];
    expect(sum(reported)).toBe(1_695_980);
    expect(rounds(reported)).toEqual([141_390, 88_205, 123_596, 99_003, 67_416]);
    expect(sum(rounds(reported))).toBe(519_610);
  });

  it('8 轮、分两段会话：逐轮相加 2,002,337，换算后 758,920（合计是那次实测的，各轮怎么分是照合计拼的）', () => {
    const [first, second] = [[60_000, 130_000, 210_000, 300_000], [90_000, 312_417, 441_000, 458_920]];
    expect(sum([...first!, ...second!])).toBe(2_002_337);
    expect(sum([...rounds(first!), ...rounds(second!)])).toBe(758_920);
  });

  it('子代理花的只在累计值里：也算进这一轮', () => {
    expect(rounds([100, 350], [100, 150])).toEqual([100, 250]);
  });

  it('费用同样做差；宿主那边不知道以前的费用时，这一轮的也不知道，不拿累计值充数', () => {
    expect(new ClaudeUsageMeter([u(100, 0.3)]).result(result(150, 50, 0.45)).own).toEqual(u(50, 0.15));
    expect(new ClaudeUsageMeter([u(100)]).result(result(150, 50, 0.45)).own).toEqual(u(50));
  });

  it('续用从零算起的老版本（2.1.277 以前）：报的就是这一轮的，不做差', () => {
    expect(rounds([100, 180, 120], [100, 180, 120])).toEqual([100, 180, 120]);
  });

  it('会话清空过、累计值比上次小：从零算起', () => {
    expect(new ClaudeUsageMeter([u(500, 2)]).result(result(80, 80, 0.2)).own).toEqual(u(80, 0.2));
    // 同一进程里清空
    const meter = new ClaudeUsageMeter();
    meter.result(result(500, 500, 2));
    expect(meter.result(result(80, 80, 0.2)).own).toEqual(u(80, 0.2));
    expect(meter.result(result(130, 50, 0.3)).own).toEqual(u(50, 0.1));
  });

  it('上次被强行结束、累计值没存下：接着的是更早那次存的，按更早那次算', () => {
    // 300 那次没存下，续用时读回来的是 100
    expect(new ClaudeUsageMeter([u(300, 3), u(100, 1)]).result(result(260, 160, 2.5)).own).toEqual(u(160, 1.5));
  });

  it('一次运行里两个 result（中途插话）：后一个减前一个；各报各的也认', () => {
    const cumulative = new ClaudeUsageMeter([u(1_000, 1)]);
    expect(cumulative.result(result(1_100, 100, 1.1)).own).toEqual(u(100, 0.1));
    expect(cumulative.result(result(1_130, 30, 1.13)).own).toEqual(u(30, 0.03));
    const each = new ClaudeUsageMeter();
    each.result(result(100, 100));
    expect(each.result(result(30, 30)).own).toEqual(u(30));
  });

  it('崩溃时 result 归零：按收到的回复算，同一条回复只算一次、不算子代理的；归零的累计值不交给宿主', () => {
    const meter = new ClaudeUsageMeter([u(1_000, 1)]);
    for (const message of [reply('m1', 40), reply('m1', 40), reply('s1', 999, 'toolu_1'), reply('m2', 25)]) meter.note(message);
    expect(meter.result(result(0, 0, 0))).toEqual({ own: u(65, undefined, 2) });
    // 一点用量都没有的（还没调模型就失败）照旧是零
    expect(new ClaudeUsageMeter().result(result(0, 0, 0)).own).toEqual(u(0, 0));
  });

  it('没有 modelUsage 的：按这一轮的 usage 记；什么都没报的不记', () => {
    expect(new ClaudeUsageMeter([u(500)]).result({ type: 'result', usage: { input_tokens: 7 } }).own).toEqual(u(7));
    expect(new ClaudeUsageMeter().result({ type: 'result' })).toEqual({});
  });
});
