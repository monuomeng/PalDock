import { z } from 'zod';
import type { AvatarInfo } from './avatar.js';

/**
 * 桌宠的设置与摆放（P4-03 / P4-05）。设置跟着桌面外壳存在 desktop-settings.json 里（只属于这台电脑）。
 * 位置按显示器记：同一块屏回到上次的位置；那块屏拔掉了就回到主屏右下角。
 */
export const PET_SIZES = { s: 120, m: 160, l: 220 } as const;
export type PetSize = keyof typeof PET_SIZES;

/** 导入的形象包编号（avatar.ts 生成）。 */
export const AVATAR_ID = /^[0-9a-f]{12}$/;

/** 设置页能改的几项，校验严格（PetChange）；读文件时同一套字段坏了的单项回到默认（PetSettings）。 */
const fields = {
  enabled: z.boolean(),
  size: z.enum(Object.keys(PET_SIZES) as [PetSize, ...PetSize[]]),
  /** 0.4–1。 */
  opacity: z.number().min(0.4).max(1),
  alwaysOnTop: z.boolean(),
  /** 减少动画：跟随系统，或一直减少（P4-05）。 */
  reducedMotion: z.enum(['system', 'always']),
  /** 换形象（P4-05）：导入的形象包编号；null 为港口信使飞鼠（内置）。 */
  avatar: z.string().regex(AVATAR_ID).nullable(),
  /** 空闲时沿当前高度左右走一走（P4-22）。 */
  walk: z.boolean(),
  /** 音效（P4-22）：完成、提醒、互动三种短音；免打扰和锁屏时不响。 */
  sounds: z.boolean(),
  volume: z.number().min(0).max(1),
  /** 气泡停留：auto 按字数（8–40 秒），数字为固定秒数（P4-22）。 */
  bubbleDwell: z.union([z.literal('auto'), z.number().int().min(5).max(60)]),
  /** 别的程序全屏时（P4-22，Windows）：变淡、隐藏或不管。 */
  fullscreen: z.enum(['fade', 'hide', 'none']),
};

export const PetSettings = z.object({
  /** 2026-11-26 Willem 定：桌宠默认开。 */
  enabled: fields.enabled.catch(true),
  size: fields.size.catch('m'),
  opacity: fields.opacity.catch(1),
  alwaysOnTop: fields.alwaysOnTop.catch(true),
  /** 显示器 ID → 左上角位置（DIP），只由拖动改。 */
  positions: z.record(z.string(), z.object({ x: z.number(), y: z.number() })).catch({}),
  reducedMotion: fields.reducedMotion.catch('system'),
  avatar: fields.avatar.catch(null),
  walk: fields.walk.catch(true),
  sounds: fields.sounds.catch(false),
  volume: fields.volume.catch(0.5),
  bubbleDwell: fields.bubbleDwell.catch('auto'),
  fullscreen: fields.fullscreen.catch('fade'),
});
export type PetSettings = z.infer<typeof PetSettings>;
export const DEFAULT_PET: PetSettings = PetSettings.parse({});

export const PetChange = z.object(fields).partial().strict();
export type PetChange = z.infer<typeof PetChange>;

/** 桌宠页面的显示设置；和渲染进程 api.ts 的 PetView 同形。 */
export interface PetView {
  size: PetSize;
  reducedMotion: PetSettings['reducedMotion'];
  avatar: AvatarInfo | null;
  /** 锁着屏：气泡只说有事，不露任何标题和正文（Codex 复核 P1）。 */
  locked: boolean;
  walk: boolean;
  sounds: boolean;
  volume: number;
  bubbleDwell: PetSettings['bubbleDwell'];
  /** 鼠标穿透（P4-22）：只在本次运行有效，不存。 */
  clickThrough: boolean;
  /** 别的程序正全屏盖着桌宠所在的屏（P4-22）。 */
  fullscreen: boolean;
}

/** 一次修改：给了的项才改（undefined 也算没给）。 */
export type PetUpdate = { [K in keyof PetSettings]?: PetSettings[K] | undefined };

/** 合并一次修改（设置页、右键菜单、托盘、拖动）。 */
export function applyPetChange(current: PetSettings, change: PetUpdate): PetSettings {
  const given = Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined));
  return { ...current, ...given };
}

/** 窗口比身体高这么多：上面留出气泡的地方。 */
const ABOVE_BODY = 330;
/** 身体离窗口底边（pet.css body 的 padding-bottom）。 */
const BODY_BOTTOM = 8;

/** 桌宠窗口比身体大一圈：上面留出气泡的地方。 */
export const petWindowSize = (size: PetSize) => ({ width: Math.max(340, PET_SIZES[size] + 160), height: PET_SIZES[size] + ABOVE_BODY });

/** 身体在窗口里的那一块：底部居中（pet.css 的 justify-content: flex-end、align-items: center），边长按窗口高推回去。 */
export function bodyRect(size: { width: number; height: number }): { x: number; y: number; width: number; height: number } {
  const side = Math.max(0, size.height - ABOVE_BODY);
  return { x: Math.round((size.width - side) / 2), y: size.height - BODY_BOTTOM - side, width: side, height: side };
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 窗口左上角能去的范围。 */
export interface Reach {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface DisplayArea {
  id: number;
  workArea: { x: number; y: number; width: number; height: number };
}

/**
 * 桌宠窗口放在哪：有记录且那块屏还在，用记录（身体夹回工作区内，以前记下的坏位置也就拉回来了）；否则主屏右下角。
 * 返回位置和所在显示器的 ID（拖动后按它记）。
 */
export function placePet(settings: Pick<PetSettings, 'positions'>, displays: DisplayArea[], primary: DisplayArea, size: { width: number; height: number }): { x: number; y: number; displayId: number } {
  for (const d of displays) {
    const saved = settings.positions[String(d.id)];
    if (saved) return { ...clampBody(d.workArea, saved, size), displayId: d.id };
  }
  const a = primary.workArea;
  return { x: a.x + a.width - size.width - 24, y: a.y + a.height - size.height - 12, displayId: primary.id };
}

/**
 * 窗口能去的范围：身体整个留在工作区里，上面放气泡的透明部分可以出界。拖动松手、启动摆放、走动、甩出去都用它（各用各的就会跳）。
 * need：正画着的气泡或状态行（窗口内坐标），给了就连它一起留在工作区里。
 */
export function reach(area: DisplayArea['workArea'], size: { width: number; height: number }, need?: Rect | null): Reach {
  const body = bodyRect(size);
  const all = need ? [body, need] : [body];
  const minX = area.x - Math.min(...all.map((r) => r.x));
  const minY = area.y - Math.min(...all.map((r) => r.y));
  const maxX = area.x + area.width - Math.max(...all.map((r) => r.x + r.width));
  const maxY = area.y + area.height - Math.max(...all.map((r) => r.y + r.height));
  return { minX, maxX: Math.max(minX, maxX), minY, maxY: Math.max(minY, maxY) };
}

/** 夹进范围。 */
export const keepIn = (range: Reach, pos: { x: number; y: number }): { x: number; y: number } => ({
  x: Math.round(Math.min(Math.max(pos.x, range.minX), range.maxX)),
  y: Math.round(Math.min(Math.max(pos.y, range.minY), range.maxY)),
});

/** 身体整个留在工作区里（P5 第五片）。 */
export const clampBody = (area: DisplayArea['workArea'], pos: { x: number; y: number }, size: { width: number; height: number }) => keepIn(reach(area, size), pos);

/** 窗口里的这一块（气泡）此刻整个在工作区里、看得见。 */
export const inView = (area: DisplayArea['workArea'], pos: { x: number; y: number }, r: Rect): boolean =>
  pos.x + r.x >= area.x && pos.y + r.y >= area.y && pos.x + r.x + r.width <= area.x + area.width && pos.y + r.y + r.height <= area.y + area.height;

/** 拖动结束：记下这块屏上的位置（只保留最近 8 块屏，防止无限长）。 */
export function rememberPosition(positions: PetSettings['positions'], displayId: number, pos: { x: number; y: number }): PetSettings['positions'] {
  const rest = Object.entries(positions).filter(([id]) => id !== String(displayId));
  return Object.fromEntries([...rest.slice(-7), [String(displayId), { x: Math.round(pos.x), y: Math.round(pos.y) }]]);
}

export interface Fling {
  x: number;
  y: number;
  /** 像素 / 毫秒。 */
  vx: number;
  vy: number;
}

/**
 * 甩出去（P4-22）：按松手时的速度滑行，摩擦减速，碰到工作区边缘反弹（损失一半速度）。
 * 返回每一帧的位置和最大的一次撞击速度（页面据此决定要不要晕）。纯函数，帧间隔固定 16 毫秒，最多 2 秒。
 */
export function simulateFling(start: Fling, bounds: Reach): { frames: { x: number; y: number }[]; impact: number } {
  const DT = 16;
  const FRICTION = 0.93;
  const clampSpeed = (v: number) => Math.max(-4, Math.min(4, v));
  // 起点先夹进范围，免得第一帧就被当成撞墙
  let x = Math.min(Math.max(start.x, bounds.minX), bounds.maxX);
  let y = Math.min(Math.max(start.y, bounds.minY), bounds.maxY);
  let vx = clampSpeed(start.vx);
  let vy = clampSpeed(start.vy);
  let impact = 0;
  const frames: { x: number; y: number }[] = [];
  for (let i = 0; i < 125 && Math.hypot(vx, vy) > 0.05; i++) {
    x += vx * DT;
    y += vy * DT;
    if (x < bounds.minX || x > bounds.maxX) {
      impact = Math.max(impact, Math.abs(vx));
      x = Math.min(Math.max(x, bounds.minX), bounds.maxX);
      vx = -vx * 0.5;
    }
    if (y < bounds.minY || y > bounds.maxY) {
      impact = Math.max(impact, Math.abs(vy));
      y = Math.min(Math.max(y, bounds.minY), bounds.maxY);
      vy = -vy * 0.5;
    }
    vx *= FRICTION;
    vy *= FRICTION;
    frames.push({ x: Math.round(x), y: Math.round(y) });
  }
  return { frames, impact };
}

/** 走动（P4-22）：从 from 走到 to（夹在范围内），每帧最多 speed 像素；返回各帧横坐标。 */
export function walkFrames(from: number, to: number, bounds: Pick<Reach, 'minX' | 'maxX'>, speed = 3): number[] {
  const target = Math.round(Math.min(Math.max(to, bounds.minX), bounds.maxX));
  const frames: number[] = [];
  let x = from;
  while (Math.abs(target - x) > speed) {
    x += Math.sign(target - x) * speed;
    frames.push(Math.round(x));
  }
  if (frames.at(-1) !== target && target !== from) frames.push(target);
  return frames;
}

/** 桌宠页面一分钟内最多重建几次（P4-22）；再崩就关掉桌宠并告诉你，免得反复闪。 */
export const CRASH_REBUILDS = 3;

/** 记一次崩溃（只留一分钟内的）；rebuild：还要不要重建。 */
export function recordCrash(crashes: number[], now: number, limit = CRASH_REBUILDS): { crashes: number[]; rebuild: boolean } {
  const recent = crashes.filter((t) => now - t < 60_000).concat(now);
  return { crashes: recent, rebuild: recent.length <= limit };
}
