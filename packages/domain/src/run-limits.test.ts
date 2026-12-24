import { describe, expect, it } from 'vitest';
import { idleRounds, limitsClose, limitsHit, LIMIT_REACHED, NO_PROGRESS, spendOf, stepStanding, type RoundTrace, type SpendRound, type StandingFacts, type TaskLimits } from './run-limits.js';

const MIN = 60_000;
const limits: TaskLimits = { taskMaxTokens: 1000, taskMaxActiveMs: 60 * MIN, taskMaxRounds: 10, taskClosing: 0.8 };
const round = (from: number, to: number, tokens = 0, more: Partial<SpendRound> = {}): SpendRound => ({ from: from * MIN, to: to * MIN, tokens, waits: [], endCode: 'done', ...more });

describe('任务用了多少', () => {
  it('同时跑的几轮时间只算一次，中间空着的不算；token 和轮数照加', () => {
    expect(spendOf([round(0, 10, 100), round(5, 15, 200), round(30, 40, 50)])).toEqual({ tokens: 350, activeMs: 25 * MIN, rounds: 3 });
  });

  it('等你批准的时候不算干活；别的一轮这时候在干活的照算', () => {
    const waiting = round(0, 60, 0, { waits: [{ from: 10 * MIN, to: 50 * MIN }, { from: 40 * MIN, to: 55 * MIN }] });
    expect(spendOf([waiting]).activeMs).toBe(15 * MIN);
    expect(spendOf([waiting, round(20, 30)]).activeMs).toBe(25 * MIN);
  });

  it('没有正常退出才断的那一轮不知道断在什么时候：不算时间，算轮数和 token', () => {
    expect(spendOf([round(0, 600, 70, { endCode: 'service_restarted' })])).toEqual({ tokens: 70, activeMs: 0, rounds: 1 });
  });

  it('到了哪几样；轮数只在要开新的一轮时算到了', () => {
    expect(limitsHit({ tokens: 999, activeMs: 59 * MIN, rounds: 9 }, limits, true)).toEqual([]);
    expect(limitsHit({ tokens: 1000, activeMs: 60 * MIN, rounds: 10 }, limits, true)).toEqual(['额度用了 1000 token（上限 1000 token）', '干活时间 60 分钟（上限 60 分钟）', '跑了 10 轮（上限 10 轮）']);
    expect(limitsHit({ tokens: 0, activeMs: 0, rounds: 10 }, limits)).toEqual([]);
    expect([limitsClose({ tokens: 799, activeMs: 0, rounds: 7 }, limits), limitsClose({ tokens: 0, activeMs: 0, rounds: 8 }, limits)]).toEqual([false, true]);
  });
});

describe('有没有进展', () => {
  const same = (a: string, b: string) => a === b;
  const trace = (diffStat: string | null, commitSha: string | null, handoff: string | null = null, goalMet: boolean | null = true): RoundTrace => ({ diffStat, commitSha, handoff, goalMet });

  it('什么都没有的连着几轮；有一轮有新东西就重新数', () => {
    expect(idleRounds([trace(null, 'a'), trace(null, 'a')], same)).toBe(2);
    expect(idleRounds([trace('x', 'b'), trace('x', 'b'), trace('x', 'b')], same)).toBe(2);
    expect(idleRounds([trace('x', 'b'), trace('x', 'b'), trace('y', 'c')], same)).toBe(0);
  });

  it('改动没变但交接说了新的，或者对目标的判断变了，算有进展；原话再说一遍不算', () => {
    expect(idleRounds([trace('x', 'b', '做完了'), trace('x', 'b', '做完了'), trace('x', 'b', '做完了')], same)).toBe(2);
    expect(idleRounds([trace('x', 'b', '做完了'), trace('x', 'b', '缺一个账号')], same)).toBe(0);
    expect(idleRounds([trace('x', 'b', '做完了', true), trace('x', 'b', '做完了', false)], same)).toBe(0);
  });

  it('共享工作区没有提交号，改动按这一轮自己算：有就是新的', () => {
    expect(idleRounds([trace('x', null), trace('x', null)], same)).toBe(0);
  });
});

describe('一步现在算哪种', () => {
  const facts: StandingFacts = { status: 'running', human: false, statusReason: null, taskStopped: false, asksYou: false, waitingJob: false, lastEnd: null, exitUnclear: false, changeUnclear: false };
  const of = (more: Partial<StandingFacts>) => stepStanding({ ...facts, ...more });

  it.each<[string, Partial<StandingFacts>, string | undefined]>([
    ['在跑', {}, 'working'],
    ['在审', { status: 'review' }, 'working'],
    ['在等你批准', { asksYou: true }, 'waiting_you'],
    ['闸门交给了你', { status: 'review', human: true }, 'waiting_you'],
    ['执行器额度用完', { status: 'blocked', lastEnd: 'run_quota' }, 'waiting_outside'],
    ['执行器自己出错', { status: 'blocked', lastEnd: 'run_other' }, 'waiting_you'],
    ['等长任务跑完', { status: 'waiting_dependency', waitingJob: true }, 'waiting_outside'],
    ['没有进展', { status: 'review', human: true, statusReason: `${NO_PROGRESS}。` }, 'no_progress'],
    ['退出核实不了', { status: 'blocked', exitUnclear: true, statusReason: LIMIT_REACHED }, 'unverified'],
    ['远程变更不知道做成没有', { status: 'blocked', changeUnclear: true }, 'unverified'],
    ['还在跑，结果没出来不算待核实', { changeUnclear: true }, 'working'],
    ['到上限', { status: 'blocked', statusReason: LIMIT_REACHED }, 'stopped'],
    ['任务叫停了', { taskStopped: true, asksYou: true }, 'stopped'],
    ['还没轮到', { status: 'waiting_dependency' }, undefined],
    ['已经通过', { status: 'succeeded' }, undefined],
  ])('%s', (_name, more, want) => expect(of(more)).toBe(want));
});
