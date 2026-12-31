import type { TaskActions } from '@paldock/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nodeDecisions } from './plan-view.js';

/** 只够 h() 用的假页面：按钮上写了什么、是不是主按钮。 */
class FakeNode {
  readonly attrs: Record<string, string> = {};
  text = '';
  setAttribute(key: string, value: string) {
    this.attrs[key] = value;
  }
  addEventListener() {}
  append(child: unknown) {
    if (typeof child === 'string') this.text += child;
  }
  replaceChildren(...children: unknown[]) {
    for (const child of children) if (child instanceof FakeNode) this.text += child.text;
  }
}
beforeEach(() => {
  vi.stubGlobal('Node', FakeNode);
  vi.stubGlobal('document', { createElement: () => new FakeNode() });
});
afterEach(() => vi.unstubAllGlobals());

const NONE: TaskActions = { cancel: false, review: false, continueFrom: false, resume: false, restart: false, abandon: false };
/** 按钮从左到右，主按钮前面加 *。 */
function buttons(status: 'review' | 'blocked', actions: Partial<TaskActions>, outcome: 'unmet' | null = null): string[] {
  const view = { subtask: { id: 's1', version: 1, status, outcome }, actions: { ...NONE, ...actions }, merge: null, node: { title: '实现' } };
  return (nodeDecisions(view as never, () => async () => {}) as unknown as FakeNode[]).map((n) => (n.attrs.class === 'primary' ? '*' : '') + n.text);
}

describe('等你决定的一步：哪个是主按钮', () => {
  it('审阅没做成：主按钮是「再审一次」，放行说明白是不审了', () => {
    expect(buttons('review', { review: true, abandon: true, reviewAgain: true })).toEqual(['*再审一次', '不审了，直接通过', '退回', '放弃这一步']);
  });
  it('停在半路、会话还在：主按钮是「继续」', () => {
    expect(buttons('blocked', { resume: true, restart: true, abandon: true })).toEqual(['*继续', '重新开始']);
    expect(buttons('blocked', { resume: true, restart: true, abandon: true }, 'unmet').filter((b) => b.startsWith('*'))).toEqual(['*继续']);
  });
  it('别的照旧', () => {
    expect(buttons('review', { review: true, abandon: true })).toEqual(['*通过', '退回', '放弃这一步']);
    expect(buttons('review', { review: true, abandon: true }, 'unmet')).toEqual(['接受并关闭', '退回', '放弃这一步']);
    expect(buttons('blocked', { restart: true, abandon: true })).toEqual(['重新开始']);
  });
});
