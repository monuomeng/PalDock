import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AwakeClock, awakeTimeout } from './awake.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

describe('醒着的时间', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('没睡着时和墙上的钟走得一样；睡着的几个小时只算一拍', () => {
    const clock = new AwakeClock();
    const start = clock.now();
    vi.advanceTimersByTime(10 * MIN);
    expect(clock.now() - start).toBe(10 * MIN);
    vi.setSystemTime(Date.now() + 9 * HOUR);
    expect(clock.now() - start).toBe(10 * MIN + 5_000);
    vi.advanceTimersByTime(MIN);
    expect(clock.now() - start).toBe(11 * MIN + 5_000);
    clock.stop();
  });

  it('电脑的时间往回调，醒着的钟不倒走', () => {
    const clock = new AwakeClock();
    vi.advanceTimersByTime(MIN);
    const before = clock.now();
    vi.setSystemTime(Date.now() - 2 * HOUR);
    expect(clock.now()).toBeGreaterThanOrEqual(before);
    clock.stop();
  });

  it('醒着满了才叫，叫一次；停掉就不叫', () => {
    const [run, stopped] = [vi.fn(), vi.fn()];
    awakeTimeout(run, 10 * MIN);
    awakeTimeout(stopped, 10 * MIN).stop();
    vi.advanceTimersByTime(4 * MIN);
    vi.setSystemTime(Date.now() + 9 * HOUR);
    vi.advanceTimersByTime(6 * MIN - 1);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(MIN);
    expect(run).toHaveBeenCalledTimes(1);
    expect(stopped).not.toHaveBeenCalled();
  });
});
