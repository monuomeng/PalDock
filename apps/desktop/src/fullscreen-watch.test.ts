import { describe, expect, it } from 'vitest';
import { coversDisplay, parseForeground } from './fullscreen-watch.js';

const display = { x: 0, y: 0, width: 1920, height: 1080 };

describe('别的程序全屏（P4-22）', () => {
  it('解析小助手的输出', () => {
    expect(parseForeground('-8,-8,1936,1096,Chrome_WidgetWin_1')).toEqual({ rect: { x: -8, y: -8, width: 1936, height: 1096 }, className: 'Chrome_WidgetWin_1' });
    expect(parseForeground('none')).toBeNull();
  });

  it('盖满桌宠所在的屏才算全屏；桌面、任务栏不算', () => {
    expect(coversDisplay({ rect: { x: 0, y: 0, width: 1920, height: 1080 }, className: 'UnrealWindow' }, display)).toBe(true);
    expect(coversDisplay({ rect: { x: 0, y: 0, width: 1920, height: 1040 }, className: 'Notepad' }, display)).toBe(false);
    expect(coversDisplay({ rect: { x: 0, y: 0, width: 1920, height: 1080 }, className: 'Progman' }, display)).toBe(false);
    expect(coversDisplay({ rect: { x: 0, y: 0, width: 1920, height: 1080 }, className: 'x' }, { x: 1920, y: 0, width: 2560, height: 1440 })).toBe(false);
  });
});
