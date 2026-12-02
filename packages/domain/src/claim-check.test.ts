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
    // 说的是一个节点 / 步骤、正在做的、等你确认的
    expect(claimsDone('开发节点完成了，交给测试')).toBe(false);
    expect(claimsDone('第一步做完了，接下来跑测试')).toBe(false);
    expect(claimsDone('计划已提出，确认后就能完成')).toBe(false);
    expect(claimsDone('正在收尾，马上搞定')).toBe(false);
  });

  it('任务事件唤醒的去重键里取任务 ID', () => {
    expect(eventTaskOf('evt:42:task:task_abc')).toBe('task_abc');
    expect(eventTaskOf('msg:1')).toBeUndefined();
  });
});
