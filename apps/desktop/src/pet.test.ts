import { describe, expect, it } from 'vitest';
import { clampTo, DEFAULT_PET, PetSettings, petWindowSize, placePet, rememberPosition } from './pet.js';

const primary = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
const second = { id: 2, workArea: { x: 1920, y: 0, width: 2560, height: 1400 } };
const size = { width: 320, height: 420 };

describe('桌宠摆放（P4-03）', () => {
  it('没有记录时放主屏右下角；有记录且那块屏还在时回到原处；屏拔掉后回主屏', () => {
    expect(placePet(DEFAULT_PET, [primary], primary, size)).toEqual({ x: 1920 - 320 - 24, y: 1040 - 420 - 12, displayId: 1 });
    const positions = rememberPosition({}, 2, { x: 3000, y: 200 });
    expect(placePet({ positions }, [primary, second], primary, size)).toEqual({ x: 3000, y: 200, displayId: 2 });
    expect(placePet({ positions }, [primary], primary, size).displayId).toBe(1);
  });

  it('位置夹回工作区（至少留一半在屏上）；坏的设置项回到默认', () => {
    expect(clampTo(primary.workArea, { x: -5000, y: 5000 }, size)).toEqual({ x: -160, y: 830 });
    expect(PetSettings.parse({ size: 'xl', opacity: 3, enabled: 'yes' })).toEqual(DEFAULT_PET);
    expect(petWindowSize('l')).toEqual({ width: 380, height: 550 });
  });
});

describe('设置页改桌宠（P4-05）', () => {
  it('只收能改的几项，值不对就拒绝；位置不能从设置页改', async () => {
    const { PetChange } = await import('./pet.js');
    expect(PetChange.safeParse({ size: 'l', opacity: 0.6, reducedMotion: 'always' }).success).toBe(true);
    expect(PetChange.safeParse({ opacity: 0.1 }).success).toBe(false);
    expect(PetChange.safeParse({ avatar: '../x' }).success).toBe(false);
    expect(PetChange.safeParse({ positions: {} }).success).toBe(false);
  });
});
