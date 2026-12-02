import { describe, expect, it } from 'vitest';
import { claimsDone, eventTaskOf } from './claim-check.js';

describe('协调助手的说法和记录核对（AU-00）', () => {
  it('只认没带限定的整体说法', () => {
    expect(claimsDone('「跑 tree」已经完成了')).toBe(true);
    expect(claimsDone('搞定，tree.cjs 跑起来了')).toBe(true);
    expect(claimsDone('部分完成，测试还在跑')).toBe(false);
    expect(claimsDone('开发子任务完成了，测试还没开始')).toBe(false);
    expect(claimsDone('没有完成：脚本不存在')).toBe(false);
    expect(claimsDone('启动失败')).toBe(false);
    expect(claimsDone('我去看看')).toBe(false);
  });

  it('任务事件唤醒的去重键里取任务 ID', () => {
    expect(eventTaskOf('evt:42:task:task_abc')).toBe('task_abc');
    expect(eventTaskOf('msg:1')).toBeUndefined();
  });
});
