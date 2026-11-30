import type { AvatarInfo, PetActionName } from '../api.js';
import type { PetPose } from './state.js';

/**
 * 桌宠此刻该做什么（P4-22）的唯一判断处：页面每秒调一次 decide()。
 * 减少动画、锁屏、免打扰、开着气泡、在拖、别的程序全屏，都在这里一次性生效，各个动作不用各自判断。
 */
export interface IdleContext {
  pose: PetPose;
  locked: boolean;
  bubbleOpen: boolean;
  dragging: boolean;
  fullscreen: boolean;
  reducedMotion: boolean;
  walkEnabled: boolean;
  /** 窗口是否可见（全屏隐藏时不可见）。 */
  visible: boolean;
  /** 距离上一次「有动静」（事件、点击、鼠标靠近）多久，毫秒。 */
  idleMs: number;
}

export type Vigil = 'awake' | 'doze' | 'sleep';

export interface Decision {
  vigil: Vigil;
  /** 可以开始一次走动。 */
  canWalk: boolean;
  /** 要不要收光标位置（眼睛跟鼠标、靠近时醒来）；减少动画时不收。 */
  track: boolean;
  /** 可以眨眼、张望、伸懒腰这类小动作。 */
  fidget: boolean;
}

export const DOZE_AFTER_MS = 3 * 60_000;
export const SLEEP_AFTER_MS = 10 * 60_000;

export function decide(c: IdleContext): Decision {
  // 只有真正空闲时才会犯困；有任务在跑、在等你、出问题时一直醒着
  const sleepy = c.pose === 'idle' || c.pose === 'dnd';
  const vigil: Vigil = c.locked || (sleepy && c.idleMs >= SLEEP_AFTER_MS) ? 'sleep' : sleepy && c.idleMs >= DOZE_AFTER_MS ? 'doze' : 'awake';
  const still = c.reducedMotion || c.locked || !c.visible || c.fullscreen;
  return {
    vigil,
    canWalk: c.walkEnabled && !still && vigil === 'awake' && c.pose === 'idle' && !c.bubbleOpen && !c.dragging,
    // 减少动画时眼睛不动，也就不必每秒 8 次收光标
    track: c.visible && !c.locked && !c.fullscreen && !c.reducedMotion,
    fidget: !still && vigil === 'awake' && !c.dragging,
  };
}

/** 随机数可注入（测试用固定序列）。 */
export type Rng = () => number;
const between = (rng: Rng, min: number, max: number) => min + rng() * (max - min);

export const nextBlinkMs = (rng: Rng) => Math.round(between(rng, 3000, 7000));
export const nextWalkMs = (rng: Rng) => Math.round(between(rng, 25_000, 70_000));
/** 走多远：80–260 像素，方向随机；离左右边缘太近时往里走。 */
export function walkDistance(rng: Rng, room: { left: number; right: number }): number {
  const d = Math.round(between(rng, 80, 260));
  const wantLeft = rng() < 0.5;
  if (wantLeft && room.left >= d) return -d;
  if (!wantLeft && room.right >= d) return d;
  return room.left > room.right ? -Math.min(d, room.left) : Math.min(d, room.right);
}

/** 眼睛看向光标：瞳孔最多偏 max 像素（SVG 坐标）；光标就在眼前时不动。 */
export function eyeOffset(cursor: { x: number; y: number }, center: { x: number; y: number }, max = 3): { dx: number; dy: number } {
  const dx = cursor.x - center.x;
  const dy = cursor.y - center.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 8) return { dx: 0, dy: 0 };
  const k = Math.min(1, dist / 200) * max;
  return { dx: Math.round((dx / dist) * k * 10) / 10, dy: Math.round((dy / dist) * k * 10) / 10 };
}

/** 气泡停留多久（毫秒）：自动按字数 8–40 秒，固定档按秒数。 */
export function dwellMs(setting: 'auto' | number, textLength: number): number {
  if (setting !== 'auto') return setting * 1000;
  return Math.min(40_000, Math.max(8_000, 8_000 + textLength * 60));
}

/** 自带形象的脸（眼睛、嘴、角标）：动作优先，其次困意，最后姿态。 */
export interface Face {
  eyes: 'open' | 'closed' | 'cross' | 'happy' | 'dizzy';
  mouth: 'smile' | 'frown' | 'o';
  mark: 'sparkle' | 'sweat' | 'stars' | 'zzz' | 'none';
  brows: boolean;
}

export function faceOf(pose: PetPose, action: PetActionName | null, vigil: Vigil): Face {
  const face = (eyes: Face['eyes'], mouth: Face['mouth'], mark: Face['mark'] = 'none', brows = false): Face => ({ eyes, mouth, mark, brows });
  switch (action) {
    case 'cheer':
      return face('happy', 'o', 'sparkle');
    case 'happy':
      return face('happy', 'smile', 'sparkle');
    case 'poke':
    case 'raise':
    case 'lifted':
      return face('open', 'o');
    case 'worried':
      return face('open', 'frown', 'sweat', true);
    case 'dizzy':
      return face('dizzy', 'frown', 'stars');
    case 'halt':
      return face('open', 'smile');
    default:
      break;
  }
  if (vigil !== 'awake') return face('closed', 'smile', 'zzz');
  if (pose === 'error') return face('cross', 'frown');
  if (pose === 'dnd') return face('closed', 'smile');
  return face('open', 'smile');
}

/** 导入形象的图：动作或困意有配图就用，没有就用姿态的图。 */
export function avatarSrc(avatar: Pick<AvatarInfo, 'poses' | 'actions'>, pose: PetPose, action: PetActionName | null, vigil: Vigil): string {
  const state: PetActionName | null = action ?? (vigil === 'sleep' ? 'sleep' : vigil === 'doze' ? 'doze' : null);
  return (state && avatar.actions[state]) || avatar.poses[pose];
}

/**
 * 走路的步态（P4-22）：一个周期里左右脚各迈一次，相差半个周期，不会同时抬起；
 * 一只脚在前半个自己的周期里抬起落下，后半个踩在地上。身体在任一只脚抬到最高时也升到最高（一周期两次起伏）。
 * pet.css 的 step / gait 关键帧按这里写：脚 0%→25% 抬到最高→50% 落地→100% 踩着；右脚延后半个周期；身体周期减半。
 */
export const GAIT_MS = 560;

/** 一只脚在自己相位 phase（0–1，可越界）抬多高，0–1。 */
export function footLift(phase: number): number {
  const p = ((phase % 1) + 1) % 1;
  return p < 0.5 ? Math.round(Math.sin(p * 2 * Math.PI) * 1000) / 1000 : 0;
}

/** 整个步态在 phase 时的样子：左脚、右脚抬多高，身体抬多高。 */
export function gait(phase: number): { left: number; right: number; body: number } {
  const left = footLift(phase);
  const right = footLift(phase + 0.5);
  return { left, right, body: Math.max(left, right) };
}

/**
 * 导入形象怎么动（P4-22）：形象包给了这个动作的图（或 GIF）就用它自己的，不再叠通用动作，免得重复；
 * 没给就用通用动作（走路起伏、被拎倾斜、放下缓冲），只有一张静态图也不会像贴纸。
 * 减少动画时两种都不播动画，只保留静态的姿势（被拎时的倾斜、放下时的压一下）。
 */
export type AvatarMotion = 'own' | 'generic';
export function avatarMotion(avatar: Pick<AvatarInfo, 'actions'>, action: PetActionName | 'settle' | null): AvatarMotion | null {
  if (!action) return null;
  return action !== 'settle' && avatar.actions[action] ? 'own' : 'generic';
}

/**
 * 朝向（P4-22）：只在走路时侧过身朝走的方向；其余时候（被拎着、演动作、站着）都面向你。
 * 自带形象朝左是把整个 svg 镜像，被拎时的倾斜写在 svg 里面，要是还朝左，倾斜方向就跟着反了。
 */
export function facing(action: PetActionName | null, walkDir: 'left' | 'right' | null): 'left' | 'right' | null {
  return action === 'walk' ? walkDir : null;
}
