import { describe, expect, it } from 'vitest';
import { bodyRect, clampBody, DEFAULT_PET, inView, keepIn, PetSettings, petWindowSize, placePet, reach, recordCrash, rememberPosition, simulateFling, walkFrames } from './pet.js';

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

  it('坏的设置项回到默认；窗口大小', () => {
    expect(PetSettings.parse({ size: 'xl', opacity: 3, enabled: 'yes' })).toEqual(DEFAULT_PET);
    expect(petWindowSize('l')).toEqual({ width: 380, height: 550 });
  });
});

describe('拖拽：身体整个留在工作区里（P5 第五片）', () => {
  const m = petWindowSize('m');
  const inside = (area: { x: number; y: number; width: number; height: number }, pos: { x: number; y: number }, win: { width: number; height: number }) => {
    const b = bodyRect(win);
    return pos.x + b.x >= area.x && pos.y + b.y >= area.y && pos.x + b.x + b.width <= area.x + area.width && pos.y + b.y + b.height <= area.y + area.height;
  };

  it('身体在窗口底部居中，三档尺寸', () => {
    expect(bodyRect(petWindowSize('s'))).toEqual({ x: 110, y: 322, width: 120, height: 120 });
    expect(bodyRect(m)).toEqual({ x: 90, y: 322, width: 160, height: 160 });
    expect(bodyRect(petWindowSize('l'))).toEqual({ x: 80, y: 322, width: 220, height: 220 });
  });

  it('拖到屏幕最底下、左右两边外面松手：身体整个回到工作区里（只留一半窗口的旧规矩会让身体整个在屏幕下面）', () => {
    for (const pos of [{ x: 800, y: 5000 }, { x: -5000, y: 300 }, { x: 5000, y: 300 }, { x: 800, y: -5000 }]) {
      expect(inside(primary.workArea, clampBody(primary.workArea, pos, m), m), JSON.stringify(pos)).toBe(true);
    }
    expect(clampBody(primary.workArea, { x: 800, y: 5000 }, m)).toEqual({ x: 800, y: 1040 - 322 - 160 });
    // 在工作区里的不动
    expect(clampBody(primary.workArea, { x: 800, y: 300 }, m)).toEqual({ x: 800, y: 300 });
  });

  it('任务栏挪到下边以后按旧记录启动：身体看得见；多屏按所在屏夹', () => {
    const positions = rememberPosition({}, 1, { x: 1500, y: 800 });
    const taskbarBottom = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1000 } };
    const at = placePet({ positions }, [taskbarBottom], taskbarBottom, m);
    expect(inside(taskbarBottom.workArea, at, m)).toBe(true);
    const onSecond = placePet({ positions: rememberPosition({}, 2, { x: 4600, y: 1300 }) }, [primary, second], primary, m);
    expect(onSecond.displayId).toBe(2);
    expect(inside(second.workArea, onSecond, m)).toBe(true);
  });
});

describe('气泡露在屏幕里（第二次独立审查 A1）', () => {
  it('放在最上面、最左、最右、角上：有气泡时连气泡一起留在工作区里，没有气泡时身体可以贴边', () => {
    for (const s of ['s', 'm', 'l'] as const) {
      const win = petWindowSize(s);
      // 最高的气泡：从窗口顶到身体上方，两边各空 8 像素（pet.css）
      const bubble = { x: 8, y: 0, width: win.width - 16, height: bodyRect(win).y - 6 };
      for (const pos of [{ x: 800, y: -9999 }, { x: -9999, y: 300 }, { x: 9999, y: 300 }, { x: -9999, y: -9999 }, { x: 9999, y: 9999 }]) {
        const home = clampBody(primary.workArea, pos, win);
        const at = keepIn(reach(primary.workArea, win, bubble), home);
        expect(inView(primary.workArea, at, bubble), `${s} ${JSON.stringify(pos)}`).toBe(true);
        expect(inView(primary.workArea, at, bodyRect(win)), `${s} ${JSON.stringify(pos)}`).toBe(true);
      }
      const top = clampBody(primary.workArea, { x: 800, y: -9999 }, win);
      expect(top.y + bodyRect(win).y).toBe(0);
      expect(inView(primary.workArea, top, bubble)).toBe(false);
    }
    // 本来就放得下的不动
    const m = petWindowSize('m');
    expect(keepIn(reach(primary.workArea, m, { x: 8, y: 200, width: 324, height: 100 }), { x: 800, y: 300 })).toEqual({ x: 800, y: 300 });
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

describe('走动、甩出去（P4-22）', () => {
  const bounds = { minX: 0, maxX: 1600, minY: 0, maxY: 620 };

  it('新设置项的默认值；坏值回到默认', () => {
    expect(DEFAULT_PET).toMatchObject({ walk: true, sounds: false, volume: 0.5, bubbleDwell: 'auto', fullscreen: 'fade' });
    expect(PetSettings.parse({ volume: 9, bubbleDwell: 999, fullscreen: 'x' })).toMatchObject({ volume: 0.5, bubbleDwell: 'auto', fullscreen: 'fade' });
  });

  it('设置页能改新几项', async () => {
    const { PetChange } = await import('./pet.js');
    expect(PetChange.safeParse({ walk: false, sounds: true, volume: 0.3, bubbleDwell: 20, fullscreen: 'hide' }).success).toBe(true);
    expect(PetChange.safeParse({ bubbleDwell: 2 }).success).toBe(false);
  });

  it('和拖动松手是同一个范围：放在哪儿松手，走动、甩出去都从那儿起，不跳（第二次独立审查 A2）', () => {
    for (const s of ['s', 'm', 'l'] as const) {
      const win = petWindowSize(s);
      const range = reach(primary.workArea, win);
      for (const pos of [{ x: 800, y: -9999 }, { x: 800, y: 9999 }, { x: -9999, y: 300 }, { x: 9999, y: 300 }]) {
        const at = clampBody(primary.workArea, pos, win);
        expect(keepIn(range, at)).toEqual(at);
        const first = simulateFling({ ...at, vx: 0.06, vy: 0 }, range).frames[0]!;
        expect(Math.abs(first.x - at.x), s).toBeLessThanOrEqual(1);
        expect(first.y, s).toBe(at.y);
      }
    }
  });

  it('走动每帧最多 3 像素，夹在范围内', () => {
    expect(walkFrames(100, 110, bounds)).toEqual([103, 106, 109, 110]);
    expect(walkFrames(1590, 2000, bounds)).toEqual([1593, 1596, 1599, 1600]);
    expect(walkFrames(1600, 2000, bounds)).toEqual([]);
  });

  it('甩出去：滑行减速、碰边反弹且不出界，撞得重时报撞击速度', () => {
    const soft = simulateFling({ x: 800, y: 300, vx: 0.5, vy: 0 }, bounds);
    expect(soft.impact).toBe(0);
    expect(soft.frames.at(-1)!.x).toBeGreaterThan(800);
    const hard = simulateFling({ x: 1500, y: 300, vx: 10, vy: 0 }, bounds);
    expect(hard.impact).toBeGreaterThanOrEqual(1.5);
    expect(hard.frames.every((f) => f.x >= 0 && f.x <= 1600 && f.y >= 0 && f.y <= 620)).toBe(true);
    expect(hard.frames.length).toBeLessThanOrEqual(125);
  });

  it('起点在工作区外时先夹进来，不算撞墙', () => {
    const outside = simulateFling({ x: 800, y: 900, vx: 0.3, vy: 0 }, bounds);
    expect(outside.impact).toBe(0);
    expect(outside.frames.every((f) => f.y === 620)).toBe(true);
  });
});

describe('桌宠页面崩溃（P4-22）', () => {
  it('一分钟内重建 3 次，第 4 次不再重建；一分钟前的不算', () => {
    let crashes: number[] = [];
    const rebuilds = [0, 1000, 2000, 3000].map((t) => {
      const r = recordCrash(crashes, t);
      crashes = r.crashes;
      return r.rebuild;
    });
    expect(rebuilds).toEqual([true, true, true, false]);
    expect(recordCrash([0, 1000, 2000], 61_000)).toEqual({ crashes: [2000, 61_000], rebuild: true });
    // 主窗口只自己重新载入一次
    expect([recordCrash([], 0, 1).rebuild, recordCrash([0], 1000, 1).rebuild, recordCrash([0], 61_000, 1).rebuild]).toEqual([true, false, true]);
  });
});
