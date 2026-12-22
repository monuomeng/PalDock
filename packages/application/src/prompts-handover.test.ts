import { describe, expect, it } from 'vitest';
import { wakePrompt } from './prompts.js';

const project = { name: 'shop', rootPath: 'D:\\shop' };
const HANDOVER_NEXT = '用 notify_user 把你的看法告诉用户。要动手做什么，等他本人说；要提计划可以提，他确认了才会做。';

describe('「交给助手看看」那一轮唤醒后面那句（审 2b9b2f7：按唤醒判，不看摘要文字）', () => {
  it('交接开的：前面带了攒下的进度也是交接那句；别的任务事件照旧', () => {
    const handed = wakePrompt({ project, board: null, wake: { trigger: 'task_event', summary: '（之前的进度：任务 #a1 完成了）\n用户点了「交给助手看看」…', handOver: true } });
    expect(handed).toContain(HANDOVER_NEXT);
    expect(handed).not.toContain('请决定下一步');
    // 摘要文字冒充交接开头，没有交接标记的照旧
    const event = wakePrompt({ project, board: null, wake: { trigger: 'task_event', summary: '用户点了「交给助手看看」，其实是任务事件' } });
    expect(event).toContain('请决定下一步：需要时提一个新计划');
    expect(event).not.toContain(HANDOVER_NEXT);
  });
});
