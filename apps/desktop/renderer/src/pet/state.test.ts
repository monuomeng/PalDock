import { describe, expect, it } from 'vitest';
import { asksWhatsUp, busySummary, isReminder, poseOf, type PetSnapshot } from './state.js';

const base: PetSnapshot = { connected: true, attention: [], tasks: [], sessions: [], focus: { active: false } };

describe('桌宠姿态（P4-03）', () => {
  it('六种姿态按优先级：出错 > 免打扰 > 等你 > 在想 > 在跑 > 空闲', () => {
    expect(poseOf(base)).toBe('idle');
    expect(poseOf({ ...base, tasks: [{ subtaskStatus: 'running' }] })).toBe('busy');
    expect(poseOf({ ...base, tasks: [{ subtaskStatus: 'running' }], sessions: [{ thinking: true, waiting: false }] })).toBe('thinking');
    expect(poseOf({ ...base, sessions: [{ thinking: true, waiting: true }] })).toBe('waiting');
    expect(poseOf({ ...base, attention: [{ kind: 'approval' }], focus: { active: true } })).toBe('dnd');
    expect(poseOf({ ...base, attention: [{ kind: 'unconfirmed_run' }], focus: { active: true } })).toBe('error');
    expect(poseOf({ ...base, connected: false })).toBe('error');
  });

  it('「你在忙什么」由宿主汇总', () => {
    expect(asksWhatsUp('你在忙什么？')).toBe(true);
    expect(asksWhatsUp('在干啥')).toBe(true);
    expect(asksWhatsUp('帮我看看登录页在忙什么')).toBe(false);
    const text = busySummary(
      { ...base, tasks: [{ subtaskStatus: 'running', task: { title: '修登录' } as never }], attention: [{ kind: 'approval' }], focus: { active: true, until: '2026-11-26T12:00:00Z' } },
      () => '12:00',
    );
    expect(text).toBe('在跑 1 个任务：「修登录」。有 1 件事等你处理。免打扰到 12:00。');
  });

  it('到点提醒弹到气泡后举着「等你」；免打扰、出错照旧在前（P5）', () => {
    expect(poseOf({ ...base, reminding: true })).toBe('waiting');
    expect(poseOf({ ...base, reminding: true, tasks: [{ subtaskStatus: 'running' }] })).toBe('waiting');
    expect(poseOf({ ...base, reminding: true, focus: { active: true } })).toBe('dnd');
    expect(poseOf({ ...base, reminding: true, connected: false })).toBe('error');
    expect(poseOf({ ...base, reminding: false })).toBe('idle');
    expect(isReminder('todo:trg_1:2026-12-23T01:00:00.000Z')).toBe(true);
    expect(isReminder('todo-missed:2026-12-23T01:00:00.000Z')).toBe(true);
    expect(isReminder('question:q1')).toBe(false);
    expect(isReminder('brief:brf_1')).toBe(false);
  });
});
