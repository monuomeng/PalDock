import { describe, expect, it } from 'vitest';
import { dragLean, isThrow, MAX_LEAN, PokeCounter, RubDetector, Swing, VelocityTracker } from './gesture.js';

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

describe('拎着拖动的摆动（P4-22）', () => {
  it('往右拖身体往左甩（正角度），反向时跟着反过来，越快越斜，有上限', () => {
    expect(dragLean(0.5)).toBe(5);
    expect(dragLean(-0.5)).toBe(-5);
    expect(dragLean(5)).toBe(MAX_LEAN);
    expect(dragLean(0)).toBe(0);
  });

  it('手停住：最近 100 毫秒没有样本，速度归零', () => {
    const v = new VelocityTracker();
    v.add(0, 0, 0);
    v.add(50, 0, 50);
    expect(v.velocity(60).vx).toBe(1);
    expect(v.velocity(400)).toEqual({ vx: 0, vy: 0 });
  });

  it('追着目标斜过去；目标回到 0 后来回摆、摆幅一次比一次小，最后停住', () => {
    const swing = new Swing();
    for (let i = 0; i < 60; i++) swing.step(10, 16);
    expect(swing.angle).toBeGreaterThan(5);
    const peaks: number[] = [];
    let last = swing.angle;
    let rising = false;
    for (let i = 0; i < 400; i++) {
      const a = swing.step(0, 16);
      const up = Math.abs(a) > Math.abs(last);
      if (rising && !up) peaks.push(Math.abs(last));
      rising = up;
      last = a;
    }
    expect(peaks.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < peaks.length; i++) expect(peaks[i]!).toBeLessThan(peaks[i - 1]!);
    expect(swing.settled).toBe(true);
  });

  it('帧间隔很大（切走又回来）也不会一下子甩飞', () => {
    const swing = new Swing();
    expect(Math.abs(swing.step(MAX_LEAN, 5_000))).toBeLessThanOrEqual(MAX_LEAN * 2);
  });
});
