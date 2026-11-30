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

  /** 像素 / 毫秒；样本不够时为 0。传 now 时先丢掉 100 毫秒以前的样本（手停住了速度就归零）。 */
  velocity(now?: number): { vx: number; vy: number } {
    if (now !== undefined) this.samples = this.samples.filter((s) => now - s.t <= 100);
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

/**
 * 被拎着时的身体倾斜（P4-22）：拎的是头顶，往右拖时身体往左甩（顺时针为正），越快越斜，最多 14 度。
 * 速度单位像素 / 毫秒，系数让 1 像素 / 毫秒的拖动斜 10 度左右。
 */
export const MAX_LEAN = 14;
export function dragLean(vx: number): number {
  return Math.max(-MAX_LEAN, Math.min(MAX_LEAN, vx * 10));
}

/**
 * 摆动：带阻尼的弹簧，追着目标角度走。拖着走时目标随速度变，手一停目标回到 0，摆幅一下下变小直到停住。
 * step 的 dt 是毫秒；刚度、阻尼让一次摆动大约 0.6 秒、三四下内停住。
 */
export class Swing {
  angle = 0;
  private speed = 0;

  constructor(
    private readonly stiffness = 0.00012,
    private readonly damping = 0.006,
  ) {}

  step(target: number, dt: number): number {
    // 帧间隔太大（切走、卡顿）时分几小步算，免得一下子飞出去
    for (let left = Math.min(dt, 100); left > 0; left -= 16) {
      const h = Math.min(16, left);
      const accel = -this.stiffness * (this.angle - target) - this.damping * this.speed;
      this.speed += accel * h;
      this.angle += this.speed * h;
    }
    return this.angle;
  }

  /** 角度和速度都很小了：可以停掉逐帧计算。 */
  get settled(): boolean {
    return Math.abs(this.angle) < 0.2 && Math.abs(this.speed) < 0.002;
  }

  reset(): void {
    this.angle = 0;
    this.speed = 0;
  }
}
