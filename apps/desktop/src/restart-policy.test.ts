import { describe, expect, it } from 'vitest';
import { CRASH_WINDOW_MS, RestartPolicy } from './restart-policy.js';

describe('服务重启策略', () => {
  it('主动关闭与数据根被锁不重启；意外的退出码 0 仍重启', () => {
    const policy = new RestartPolicy();
    expect(policy.onExit(0, 0, true)).toEqual({ action: 'stop', reason: 'normal_exit' });
    expect(policy.onExit(75, 0, false)).toEqual({ action: 'stop', reason: 'data_root_locked' });
    expect(policy.onExit(0, 0, false)).toEqual({ action: 'restart', delayMs: 3000 });
  });

  it('库比程序新、升级数据没成功、库坏了、库不见了：第一次就停，不重启', () => {
    expect(new RestartPolicy().onExit(76, 0, false)).toEqual({ action: 'stop', reason: 'newer_data' });
    expect(new RestartPolicy().onExit(77, 0, false)).toEqual({ action: 'stop', reason: 'upgrade_failed' });
    expect(new RestartPolicy().onExit(78, 0, false)).toEqual({ action: 'stop', reason: 'damaged' });
    expect(new RestartPolicy().onExit(79, 0, false)).toEqual({ action: 'stop', reason: 'data_missing' });
    expect(new RestartPolicy().onExit(80, 0, false)).toEqual({ action: 'stop', reason: 'index_damaged' });
    expect(new RestartPolicy().onExit(81, 0, false)).toEqual({ action: 'stop', reason: 'damage_suspected' });
  });

  it('恢复页上点的那一步、换过去试的文件夹：没起来就停下说，不自动重启；认得的原因照旧', () => {
    expect(new RestartPolicy().onExit(1, 0, false, true)).toEqual({ action: 'stop', reason: 'action_failed' });
    expect(new RestartPolicy().onExit(78, 0, false, true)).toEqual({ action: 'stop', reason: 'damaged' });
    expect(new RestartPolicy().onExit(1, 0, true, true)).toEqual({ action: 'stop', reason: 'normal_exit' });
  });

  it('数据比程序新（退出码 76，P5.10）不重启：重启还是打不开，只会一遍遍去开那个库', () => {
    const policy = new RestartPolicy();
    expect(policy.onExit(76, 0, false)).toEqual({ action: 'stop', reason: 'newer_data' });
    expect(policy.onExit(76, 1000, false)).toEqual({ action: 'stop', reason: 'newer_data' });
  });

  it('5 分钟内第 6 次崩溃时停止；窗口外的崩溃不计', () => {
    const policy = new RestartPolicy();
    for (let i = 0; i < 5; i++) expect(policy.onExit(1, i * 1000, false).action).toBe('restart');
    expect(policy.onExit(1, 5000, false)).toEqual({ action: 'stop', reason: 'too_many_crashes' });

    const later = new RestartPolicy();
    for (let i = 0; i < 5; i++) later.onExit(1, i * 1000, false);
    expect(later.onExit(null, CRASH_WINDOW_MS + 1000, false)).toEqual({ action: 'restart', delayMs: 3000 });
  });
});
