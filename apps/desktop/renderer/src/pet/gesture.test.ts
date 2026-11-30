import { describe, expect, it } from 'vitest';
import { isThrow, PokeCounter, RubDetector, VelocityTracker } from './gesture.js';

describe('手势（P4-22）', () => {
  it('摸头：1.2 秒内来回换向 3 次', () => {
    const rub = new RubDetector();
    const xs = [0, 10, 0, 10, 0];
    expect(xs.map((x, i) => rub.feed(x, i * 100))).toEqual([false, false, false, false, true]);
    // 抖动不到 6 像素不算
    const still = new RubDetector();
    expect([0, 3, 0, 3, 0, 3, 0].some((x, i) => still.feed(x, i * 50))).toBe(false);
    // 太慢也不算
    const slow = new RubDetector();
    expect(xs.some((x, i) => slow.feed(x, i * 500))).toBe(false);
  });

  it('甩：只看最近 100 毫秒', () => {
    const v = new VelocityTracker();
    v.add(0, 0, 0);
    expect(v.velocity()).toEqual({ vx: 0, vy: 0 });
    v.add(0, 0, 100);
    v.add(100, 0, 150);
    expect(v.velocity()).toEqual({ vx: 2, vy: 0 });
    expect(isThrow(v.velocity())).toBe(true);
    expect(isThrow({ vx: 0.3, vy: 0.3 })).toBe(false);
  });

  it('连戳 4 下才晕，之后重新数', () => {
    const p = new PokeCounter();
    expect([0, 200, 400, 600, 800].map((t) => p.poke(t))).toEqual([false, false, false, true, false]);
    const slow = new PokeCounter();
    expect([0, 600, 1200, 1800].some((t) => slow.poke(t))).toBe(false);
  });
});
