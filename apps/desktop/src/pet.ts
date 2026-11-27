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
  /** 换形象（P4-05）：导入的形象包编号；null 为自带的占位形象。 */
  avatar: z.string().regex(AVATAR_ID).nullable(),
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
}

/** 一次修改：给了的项才改（undefined 也算没给）。 */
export type PetUpdate = { [K in keyof PetSettings]?: PetSettings[K] | undefined };

/** 合并一次修改（设置页、右键菜单、托盘、拖动）。 */
export function applyPetChange(current: PetSettings, change: PetUpdate): PetSettings {
  const given = Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined));
  return { ...current, ...given };
}

/** 桌宠窗口比身体大一圈：上面留出气泡的地方。 */
export const petWindowSize = (size: PetSize) => ({ width: Math.max(340, PET_SIZES[size] + 160), height: PET_SIZES[size] + 330 });

export interface DisplayArea {
  id: number;
  workArea: { x: number; y: number; width: number; height: number };
}

/**
 * 桌宠窗口放在哪：有记录且那块屏还在，用记录（夹回工作区内）；否则主屏右下角。
 * 返回位置和所在显示器的 ID（拖动后按它记）。
 */
export function placePet(settings: Pick<PetSettings, 'positions'>, displays: DisplayArea[], primary: DisplayArea, size: { width: number; height: number }): { x: number; y: number; displayId: number } {
  for (const d of displays) {
    const saved = settings.positions[String(d.id)];
    if (saved) return { ...clampTo(d.workArea, saved, size), displayId: d.id };
  }
  const a = primary.workArea;
  return { x: a.x + a.width - size.width - 24, y: a.y + a.height - size.height - 12, displayId: primary.id };
}

/** 窗口至少有一半留在工作区里，免得拖出屏幕找不回来。 */
export function clampTo(area: DisplayArea['workArea'], pos: { x: number; y: number }, size: { width: number; height: number }): { x: number; y: number } {
  const halfW = size.width / 2;
  const halfH = size.height / 2;
  return {
    x: Math.round(Math.min(Math.max(pos.x, area.x - halfW), area.x + area.width - halfW)),
    y: Math.round(Math.min(Math.max(pos.y, area.y - halfH), area.y + area.height - halfH)),
  };
}

/** 拖动结束：记下这块屏上的位置（只保留最近 8 块屏，防止无限长）。 */
export function rememberPosition(positions: PetSettings['positions'], displayId: number, pos: { x: number; y: number }): PetSettings['positions'] {
  const rest = Object.entries(positions).filter(([id]) => id !== String(displayId));
  return Object.fromEntries([...rest.slice(-7), [String(displayId), { x: Math.round(pos.x), y: Math.round(pos.y) }]]);
}

