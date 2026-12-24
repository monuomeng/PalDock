import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchTimeZone } from './time-zone.js';

const saved = process.env.TZ;
beforeEach(() => void vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }));
afterEach(() => {
  vi.useRealTimers();
  if (saved === undefined) delete process.env.TZ;
  else process.env.TZ = saved;
});

describe('电脑的时区改了', () => {
  it('没变不回调；变了只回调一次，带先前的和现在的名字；停掉以后不再看', () => {
    process.env.TZ = 'Asia/Shanghai';
    const changes: string[] = [];
    const stop = watchTimeZone((from, to) => void changes.push(`${from} → ${to}`), 1000);
    vi.advanceTimersByTime(3000);
    expect(changes).toEqual([]);
    process.env.TZ = 'America/Los_Angeles';
    vi.advanceTimersByTime(3000);
    expect(changes).toEqual(['Asia/Shanghai → America/Los_Angeles']);
    stop();
    process.env.TZ = 'Asia/Shanghai';
    vi.advanceTimersByTime(3000);
    expect(changes).toHaveLength(1);
  });

  it('自己指定了 TZ 的不动它', () => {
    process.env.TZ = 'Asia/Shanghai';
    const stop = watchTimeZone(() => {}, 1000);
    vi.advanceTimersByTime(2000);
    expect(process.env.TZ).toBe('Asia/Shanghai');
    stop();
  });
});
