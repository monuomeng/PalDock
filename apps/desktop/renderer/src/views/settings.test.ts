import { describe, expect, it } from 'vitest';
import { LIFECYCLE_CHOICES } from './settings.js';

describe('设置「运行方式」', () => {
  it('说明不写死 Windows（0.4.0 #4）：Mac 上显示同一句也是真话', () => {
    const login = LIFECYCLE_CHOICES.find(([mode]) => mode === 'login')!;
    expect(login[2]).toBe('登录电脑后在后台启动，不弹窗口；不会自动恢复高风险任务。');
    for (const [, label, hint] of LIFECYCLE_CHOICES) expect(`${label}${hint}`).not.toMatch(/Windows|macOS/);
  });
});
