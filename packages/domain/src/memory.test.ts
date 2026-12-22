import { describe, expect, it } from 'vitest';
import { memoryKindOf, memoryProjectOk, memoryText, memoryTextProblem } from './memory.js';

describe('项目记忆的纯规则', () => {
  it('正文规矩和垫片一致', () => {
    expect(memoryTextProblem('商城后台用 SQLite')).toBeNull();
    expect(memoryTextProblem(' 前面有空格')).toBe('前后有空白');
    expect(memoryTextProblem('两行\n文字')).toBe('带换行或控制字符');
    expect(memoryTextProblem('零宽\u200b字符')).toBe('带换行或控制字符');
    expect(memoryTextProblem('字'.repeat(301))).toBe('超过 300 字');
    expect(memoryTextProblem('字'.repeat(300))).toBeNull();
    expect(memoryText('  两行\n文字  ')).toEqual({ text: '两行 文字', problem: null });
  });

  it('种类：决定词记 Decision，其余 Fact（设计 Q1 句子表 1–9）', () => {
    const decision = ['商城后台决定用 SQLite，因为要离线运行', '订单号统一用 18 位数字', '我们不支持 IE', '数据库选了 PostgreSQL', '本项目用 pnpm 不用 npm'];
    const fact = ['支付回调的超时是 30 秒', '接口前缀是 /api/v2', 'A 和 B 两个方案选 B', '客户叫张总，喜欢先看数字'];
    for (const t of decision) expect(memoryKindOf(t), t).toBe('Decision');
    for (const t of fact) expect(memoryKindOf(t), t).toBe('Fact');
  });

  it('项目编号：只认 ws_<UUID>（监督审 W2）', () => {
    expect(memoryProjectOk('ws_0b5e3c1a-1111-4222-8333-444455556666')).toBe(true);
    for (const id of ['ws-1', 'ws_0B5E3C1A-1111-4222-8333-444455556666', 'p1', 'ws_0b5e3c1a-1111-4222-8333-444455556666\n']) expect(memoryProjectOk(id), id).toBe(false);
  });
});
