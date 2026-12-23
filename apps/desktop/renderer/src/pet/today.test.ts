import type { TodoBoard, TodoBoardItem } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { asksToday, hourLater, todayAnswer } from './today.js';

const item = (id: string, extra: Partial<TodoBoardItem> = {}): TodoBoardItem =>
  ({ id, version: 1, title: `待办 ${id}`, reasons: [], repeatText: null, occurrenceToday: false, status: 'open', ...extra }) as TodoBoardItem;
const board = (today: TodoBoardItem[], confirm: TodoBoardItem[] = []): TodoBoard => ({ dateText: '12 月 23 日（周三）', today, confirm, upcoming: [], parked: [], closed: [], missed: [] });

describe('桌宠答「今天先做什么」（P5）', () => {
  it('整句是问今天先做什么才接；带别的事的照常发给协调助手', () => {
    for (const t of ['今天先做什么', '今天先做什么？', '今天 做 什么', '我今天该干啥', '今天有什么要做的吗', '今天有哪些待办']) expect(asksToday(t), t).toBe(true);
    for (const t of ['今天做什么饭', '帮我看看今天先做什么', '明天做什么', '今天先做什么，顺便看下登录页', '你在忙什么']) expect(asksToday(t), t).toBe(false);
  });

  it('列宿主排的次序和依据，按钮和待办页的主按钮一样', () => {
    const a = todayAnswer(board([item('a', { reasons: ['今天到期', '重要'] }), item('b', { repeatText: '每天 08:00', occurrenceToday: true }), item('c', { repeatText: '每周一 09:00' })]));
    expect(a.text).toBe('今天先做这几条，按 PalDock 排的次序：');
    expect(a.rows.map((r) => [r.id, r.why, r.done?.action ?? null, r.done?.label ?? null])).toEqual([
      ['a', '今天到期、重要', 'done', '完成'],
      ['b', null, 'done_once', '这次做了'],
      ['c', null, null, null],
    ]);
  });

  it('最多列五条，多的和等你确认的去待办页看；没有就照直说', () => {
    const a = todayAnswer(board(['1', '2', '3', '4', '5', '6', '7'].map((id) => item(id)), [item('x')]));
    expect(a.rows).toHaveLength(5);
    expect(a.text).toBe('今天先做这几条，按 PalDock 排的次序：\n还有 2 条在待办页。另有 1 条等你确认做完了没有，在待办页。');
    expect(todayAnswer(board([])).text).toBe('今天没有排着的待办。');
    expect(todayAnswer(board([], [item('x')])).text).toBe('今天没有排着的待办。另有 1 条等你确认做完了没有，在待办页。');
  });

  it('稍后提醒是一小时后的本机时刻（跨天也对）', () => {
    expect(hourLater(new Date(2026, 11, 23, 9, 5))).toBe('2026-12-23 10:05');
    expect(hourLater(new Date(2026, 11, 31, 23, 30))).toBe('2027-01-01 00:30');
  });
});
