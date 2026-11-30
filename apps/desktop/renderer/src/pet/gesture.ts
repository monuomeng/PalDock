/**
 * 身体互动的手势判断（P4-22），都是纯计算，页面喂指针位置和时间：
 * - 摸头：不按键、在头上来回划，1.2 秒内换向 3 次（每段至少 6 像素）；
 * - 甩出去：拖动中松手时，最近 100 毫秒的速度超过 0.8 像素 / 毫秒；
 * - 连戳：1.5 秒内点 4 下就晕。
 */
export class RubDetector {
  private points: { x: number; t: number }[] = [];

  /** 喂一个点；够了就返回 true 并清空，免得一直触发。 */
  feed(x: number, t: number): boolean {
    this.points = this.points.filter((p) => t - p.t < 1200);
    this.points.push({ x, t });
    let reversals = 0;
    let dir = 0;
    let anchor = this.points[0]!.x;
    for (const p of this.points) {
      const d = p.x - anchor;
      if (Math.abs(d) < 6) continue;
      const s = Math.sign(d);
      if (dir !== 0 && s !== dir) reversals++;
      dir = s;
      anchor = p.x;
    }
    if (reversals < 3) return false;
    this.points = [];
    return true;
  }

  reset(): void {
    this.points = [];
  }
}

export class VelocityTracker {
  private samples: { x: number; y: number; t: number }[] = [];

  add(x: number, y: number, t: number): void {
    this.samples.push({ x, y, t });
    this.samples = this.samples.filter((s) => t - s.t <= 100);
  }

  /** 像素 / 毫秒；样本不够时为 0。 */
  velocity(): { vx: number; vy: number } {
    const first = this.samples[0];
    const last = this.samples.at(-1);
    if (!first || !last || last.t - first.t < 16) return { vx: 0, vy: 0 };
    const dt = last.t - first.t;
    return { vx: (last.x - first.x) / dt, vy: (last.y - first.y) / dt };
  }

  reset(): void {
    this.samples = [];
  }
}

export const THROW_SPEED = 0.8;
export const isThrow = (v: { vx: number; vy: number }) => Math.hypot(v.vx, v.vy) >= THROW_SPEED;
/** 撞得多重才晕（像素 / 毫秒）。 */
export const DIZZY_IMPACT = 1.5;

export class PokeCounter {
  private times: number[] = [];

  /** 记一次戳；连戳够了返回 true。 */
  poke(t: number): boolean {
    this.times = this.times.filter((x) => t - x < 1500).concat(t);
    if (this.times.length < 4) return false;
    this.times = [];
    return true;
  }
}
