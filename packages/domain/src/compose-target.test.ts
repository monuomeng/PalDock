import { describe, expect, it } from 'vitest';
import { composeTarget, mentionsIn } from './compose-target.js';

const members = [
  { id: 'm-dev-a', name: '开发助手 A' },
  { id: 'm-dev-b', name: '开发助手 B' },
  { id: 'm-dev', name: '开发助手' },
  { id: 'm-review', name: '审阅助手' },
];

describe('输入框交给谁（AU-04）', () => {
  it('不 @ 任何人：交给协调助手', () => {
    expect(composeTarget('这一步先别做了', members, null)).toEqual({ kind: 'coordinator' });
    expect(composeTarget('发邮件到 a@b.com', members, null)).toEqual({ kind: 'coordinator' });
  });

  it('@ 成员：交给那个成员；名字里有空格、先认长的；@ 多个分别投递、去重、按出现顺序', () => {
    expect(composeTarget('@开发助手 B 先看看日志', members, null)).toEqual({ kind: 'members', memberIds: ['m-dev-b'] });
    expect(mentionsIn('@审阅助手 和 @开发助手 A 一起看，@审阅助手 你先', members)).toEqual(['m-review', 'm-dev-a']);
    // 「@开发助手Z」不是谁的名字：不算 @ 开发助手
    expect(mentionsIn('@开发助手Z 是谁', members)).toEqual([]);
    // 中文紧跟在名字后面照常算
    expect(mentionsIn('@审阅助手你怎么看', members)).toEqual(['m-review']);
  });

  it('正在回复编号问题：作为回答；同时 @ 了成员时以 @ 为准（一次只处于一种状态）', () => {
    expect(composeTarget('可以，放行', members, 'q_1')).toEqual({ kind: 'answer', questionId: 'q_1' });
    expect(composeTarget('@审阅助手 你怎么看', members, 'q_1')).toEqual({ kind: 'members', memberIds: ['m-review'] });
  });
});
