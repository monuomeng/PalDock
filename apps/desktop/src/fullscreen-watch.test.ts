import { describe, expect, it } from 'vitest';
import { coversDisplay, parseForeground, powershellPath } from './fullscreen-watch.js';

const display = { x: 0, y: 0, width: 1920, height: 1080 };

describe('别的程序全屏（P4-22）', () => {
  it('解析小助手的输出', () => {
    expect(parseForeground('-8,-8,1936,1096,1,Chrome_WidgetWin_1')).toEqual({ rect: { x: -8, y: -8, width: 1936, height: 1096 }, framed: true, className: 'Chrome_WidgetWin_1' });
    expect(parseForeground('0,0,1920,1080,0,A,B')).toMatchObject({ framed: false, className: 'A,B' });
    expect(parseForeground('0,0,1920,1080,Notepad')).toBeNull();
    expect(parseForeground('none')).toBeNull();
  });

  it('盖满桌宠所在的屏才算全屏；桌面、任务栏不算', () => {
    const full = { x: 0, y: 0, width: 1920, height: 1080 };
    expect(coversDisplay({ rect: full, framed: false, className: 'UnrealWindow' }, display)).toBe(true);
    expect(coversDisplay({ rect: { ...full, height: 1040 }, framed: false, className: 'Notepad' }, display)).toBe(false);
    expect(coversDisplay({ rect: full, framed: false, className: 'Progman' }, display)).toBe(false);
    expect(coversDisplay({ rect: full, framed: false, className: 'x' }, { x: 1920, y: 0, width: 2560, height: 1440 })).toBe(false);
  });

  it('任务栏自动隐藏时，普通窗口最大化（带标题栏、超出屏 8 像素）不算全屏', () => {
    expect(coversDisplay({ rect: { x: -8, y: -8, width: 1936, height: 1096 }, framed: true, className: 'Chrome_WidgetWin_1' }, display)).toBe(false);
    // 同一个浏览器按 F11 后去掉了边框，才算
    expect(coversDisplay({ rect: { x: 0, y: 0, width: 1920, height: 1080 }, framed: false, className: 'Chrome_WidgetWin_1' }, display)).toBe(true);
  });

  it('PowerShell 用 System32 下的完整路径，没有 SystemRoot 才按名字找', () => {
    expect(powershellPath({ SystemRoot: 'C:\\Windows' })).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(powershellPath({ SYSTEMROOT: 'D:\\Win' })).toBe('D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(powershellPath({})).toBe('powershell.exe');
  });
});
