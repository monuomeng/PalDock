import { describe, expect, it } from 'vitest';
import { avatarMotion, avatarSrc, decide, dwellMs, eyeOffset, faceOf, facing, footLift, gait, walkDistance, type IdleContext } from './idle.js';

const base: IdleContext = { pose: 'idle', locked: false, bubbleOpen: false, dragging: false, fullscreen: false, reducedMotion: false, walkEnabled: true, visible: true, idleMs: 0 };
const seq = (...xs: number[]) => () => xs.shift() ?? 0;

describe('空闲判断（P4-22）', () => {
  it('空闲 3 分钟打盹、10 分钟睡着；有活时一直醒着；锁屏就睡', () => {
    expect(decide({ ...base, idleMs: 2 * 60_000 }).vigil).toBe('awake');
    expect(decide({ ...base, idleMs: 4 * 60_000 }).vigil).toBe('doze');
    expect(decide({ ...base, idleMs: 11 * 60_000 }).vigil).toBe('sleep');
    expect(decide({ ...base, pose: 'busy', idleMs: 60 * 60_000 }).vigil).toBe('awake');
    expect(decide({ ...base, locked: true }).vigil).toBe('sleep');
  });

  it('走动只在醒着、空闲、没开气泡、没在拖、没减少动画、没全屏时', () => {
    expect(decide(base).canWalk).toBe(true);
    for (const c of [{ walkEnabled: false }, { pose: 'busy' as const }, { bubbleOpen: true }, { dragging: true }, { reducedMotion: true }, { fullscreen: true }, { visible: false }, { idleMs: 4 * 60_000 }]) {
      expect(decide({ ...base, ...c }).canWalk).toBe(false);
    }
  });

  it('锁屏、全屏、看不见、减少动画时不收光标；减少动画时也不做小动作', () => {
    expect(decide(base).track).toBe(true);
    expect(decide({ ...base, locked: true }).track).toBe(false);
    expect(decide({ ...base, fullscreen: true }).track).toBe(false);
    expect(decide({ ...base, reducedMotion: true })).toMatchObject({ track: false, fidget: false });
  });

  it('走动距离：边上没地方时往里走', () => {
    expect(walkDistance(seq(0, 0.2), { left: 500, right: 500 })).toBe(-80);
    expect(walkDistance(seq(1, 0.9), { left: 500, right: 500 })).toBe(260);
    expect(walkDistance(seq(1, 0.2), { left: 0, right: 100 })).toBe(100);
    expect(walkDistance(seq(0, 0.9), { left: 0, right: 0 })).toBe(0);
  });

  it('眼睛最多偏 3，光标就在眼前不动', () => {
    expect(eyeOffset({ x: 62, y: 56 }, { x: 60, y: 56 })).toEqual({ dx: 0, dy: 0 });
    expect(eyeOffset({ x: 1000, y: 56 }, { x: 60, y: 56 })).toEqual({ dx: 3, dy: 0 });
    expect(eyeOffset({ x: 60, y: 156 }, { x: 60, y: 56 })).toEqual({ dx: 0, dy: 1.5 });
  });

  it('气泡停留：自动 8–40 秒，固定档按秒', () => {
    expect(dwellMs('auto', 0)).toBe(8_000);
    expect(dwellMs('auto', 100)).toBe(14_000);
    expect(dwellMs('auto', 10_000)).toBe(40_000);
    expect(dwellMs(20, 10_000)).toBe(20_000);
  });

  it('脸：动作 > 困意 > 姿态', () => {
    expect(faceOf('error', null, 'awake')).toMatchObject({ eyes: 'cross', mouth: 'frown' });
    expect(faceOf('idle', null, 'sleep')).toMatchObject({ eyes: 'closed', mark: 'zzz' });
    expect(faceOf('idle', 'dizzy', 'sleep')).toMatchObject({ eyes: 'dizzy', mark: 'stars' });
    expect(faceOf('busy', 'worried', 'awake')).toEqual({ eyes: 'open', mouth: 'frown', mark: 'sweat', brows: true });
  });

  it('导入形象：动作或困意有图就用，没有用姿态的图', () => {
    const avatar = { poses: { idle: 'i.png', busy: 'b.png' } as never, actions: { cheer: 'c.png', sleep: 's.png' } };
    expect(avatarSrc(avatar, 'busy', 'cheer', 'awake')).toBe('c.png');
    expect(avatarSrc(avatar, 'busy', 'worried', 'awake')).toBe('b.png');
    expect(avatarSrc(avatar, 'idle', null, 'sleep')).toBe('s.png');
    expect(avatarSrc(avatar, 'idle', null, 'doze')).toBe('i.png');
  });
});

describe('走路步态（P4-22）', () => {
  it('左右脚交替：任何时刻不会同时抬起，各自在半个周期里抬一次', () => {
    const phases = Array.from({ length: 40 }, (_, i) => i / 40);
    for (const p of phases) {
      const g = gait(p);
      expect(g.left * g.right).toBe(0);
    }
    expect(gait(0.25)).toEqual({ left: 1, right: 0, body: 1 });
    expect(gait(0.75)).toEqual({ left: 0, right: 1, body: 1 });
  });

  it('身体一周期起伏两次，脚落地时身体也落下；停下（相位 0）双脚都踩着', () => {
    expect(gait(0).body).toBe(0);
    expect(gait(0.5).body).toBe(0);
    expect(gait(0)).toMatchObject({ left: 0, right: 0 });
    expect(footLift(1.25)).toBe(footLift(0.25));
    expect(footLift(-0.75)).toBe(footLift(0.25));
  });
});

describe('导入形象的动作（P4-22）', () => {
  it('有这个动作的图或 GIF 用自己的；没有就用通用动作；放下的缓冲总是通用的；没动作时什么都不加', () => {
    const avatar = { actions: { walk: 'walk.gif' } };
    expect(avatarMotion(avatar, 'walk')).toBe('own');
    expect(avatarMotion(avatar, 'lifted')).toBe('generic');
    expect(avatarMotion({ actions: {} }, 'walk')).toBe('generic');
    expect(avatarMotion(avatar, 'settle')).toBe('generic');
    expect(avatarMotion(avatar, null)).toBeNull();
  });
});

describe('朝向（P4-22）', () => {
  it('只在走路时侧身；往左走过之后被拎起来面向你，倾斜不会跟着镜像反过来', () => {
    expect(facing('walk', 'left')).toBe('left');
    expect(facing('walk', 'right')).toBe('right');
    expect(facing('lifted', 'left')).toBeNull();
    expect(facing(null, 'left')).toBeNull();
    expect(facing('cheer', 'left')).toBeNull();
  });
});
