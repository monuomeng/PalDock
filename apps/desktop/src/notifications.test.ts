import { describe, expect, it } from 'vitest';
import { interruptLink, LOCKED_BODY, notificationOf, shouldNotify, shouldReportShown, type InterruptEvent } from './notifications.js';

const base: InterruptEvent = { type: 'delivery.interrupt', matterKey: 'blocker:s1', title: '任务卡住了', body: '#abc「修登录」失败', why: null, sessionId: null, taskId: 't1', sensitive: false };

describe('系统通知（P4-02）', () => {
  it('点开回到原对话，没有对话时回到任务，都没有去「待我处理」', () => {
    expect(interruptLink({ sessionId: 's 1', taskId: 't1' })).toBe('#/chat?session=s%201');
    expect(interruptLink({ sessionId: null, taskId: 't1' })).toBe('#/task/t1');
    expect(interruptLink({ sessionId: null, taskId: null })).toBe('#/attention');
    // 「需要你做」卡片：打开那个对话并定位到卡片
    expect(interruptLink({ sessionId: 's1', taskId: 't1', matterKey: 'action:act_1' })).toBe('#/chat?session=s1&action=act_1');
  });

  it('带「为什么现在提醒」；锁屏时只写概要', () => {
    expect(notificationOf({ ...base, why: '你设了免打扰，项目「A」除外' }).body).toBe('#abc「修登录」失败\n为什么现在提醒：你设了免打扰，项目「A」除外');
    expect(notificationOf({ ...base, sensitive: true })).toEqual({ title: 'PalDock', body: LOCKED_BODY });
    expect(shouldNotify(true)).toBe(false);
  });

  it('弹到眼前以后：只有普通消息、没锁屏的才回报算进每日上限（P5 第四片）', () => {
    expect(shouldReportShown({ ...base, ordinary: true })).toBe(true);
    expect(shouldReportShown({ ...base, ordinary: true, sensitive: true })).toBe(false);
    expect(shouldReportShown(base)).toBe(false);
    expect(shouldReportShown({ ...base, ordinary: false })).toBe(false);
  });
});
