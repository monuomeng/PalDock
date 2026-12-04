import { describe, expect, it } from 'vitest';
import { interruptsLeft, mayInterrupt, parseFocusDuration, type FocusState } from './focus.js';

const now = Date.parse('2026-11-26T10:00:00Z');
const focus = (mode: FocusState['mode'] = 'exceptions'): FocusState => ({
  mode,
  until: '2026-11-26T12:00:00Z',
  setAt: '2026-11-26T10:00:00Z',
  exceptions: [{ kind: 'workspace', id: 'A', label: 'A' }],
});

describe('免打扰（P4-09）', () => {
  it('没开或已到期：都可以打断', () => {
    expect(mayInterrupt(undefined, { class: 'decision', workspaceId: 'B', taskId: null }, now)).toEqual({ interrupt: true, why: null });
    expect(mayInterrupt(focus(), { class: 'decision', workspaceId: 'B', taskId: null }, Date.parse('2026-11-26T12:00:01Z')).interrupt).toBe(true);
  });

  it('带例外：只有点名项目里的阻塞能打断并写明原因；例外项目的审批、其他项目的阻塞、结果都压住', () => {
    expect(mayInterrupt(focus(), { class: 'blocker', workspaceId: 'A', taskId: 't1' }, now)).toEqual({ interrupt: true, why: '你设了免打扰，A除外' });
    expect(mayInterrupt(focus(), { class: 'decision', workspaceId: 'A', taskId: 't1' }, now)).toEqual({ interrupt: false, held: true });
    expect(mayInterrupt(focus(), { class: 'blocker', workspaceId: 'B', taskId: 't2' }, now)).toEqual({ interrupt: false, held: true });
    expect(mayInterrupt(focus(), { class: 'result', workspaceId: 'A', taskId: 't1' }, now).interrupt).toBe(false);
  });

  it('点名任务的例外只认那个任务', () => {
    const state: FocusState = { ...focus(), exceptions: [{ kind: 'task', id: 't9', label: '发布' }] };
    expect(mayInterrupt(state, { class: 'blocker', workspaceId: 'A', taskId: 't9' }, now).interrupt).toBe(true);
    expect(mayInterrupt(state, { class: 'blocker', workspaceId: 'A', taskId: 't1' }, now).interrupt).toBe(false);
  });

  it('「所有项目」（AU-07）：任何项目里的阻塞都能打断，要你决定的和结果照样压住；没有例外时等于完全静音', () => {
    const all: FocusState = { ...focus(), exceptions: [{ kind: 'all', id: '', label: '所有项目' }] };
    expect(mayInterrupt(all, { class: 'blocker', workspaceId: 'B', taskId: 't2' }, now)).toEqual({ interrupt: true, why: '你设了免打扰，所有项目除外' });
    expect(mayInterrupt(all, { class: 'decision', workspaceId: 'B', taskId: 't2' }, now).interrupt).toBe(false);
    expect(mayInterrupt(all, { class: 'result', workspaceId: 'B', taskId: 't2' }, now).interrupt).toBe(false);
    const none: FocusState = { ...focus(), exceptions: [] };
    expect(mayInterrupt(none, { class: 'blocker', workspaceId: 'A', taskId: 't1' }, now).interrupt).toBe(false);
  });

  it('完全静音：例外也不打断', () => {
    expect(mayInterrupt(focus('silent'), { class: 'blocker', workspaceId: 'A', taskId: 't1' }, now).interrupt).toBe(false);
  });

  it('一个事项只打断一次，审批类可以再升级一次', () => {
    expect(interruptsLeft(0, false)).toBe(true);
    expect(interruptsLeft(1, false)).toBe(false);
    expect(interruptsLeft(1, true)).toBe(true);
    expect(interruptsLeft(2, true)).toBe(false);
  });

  it('/dnd 时长', () => {
    expect(parseFocusDuration('2h')).toBe(7_200_000);
    expect(parseFocusDuration('90m')).toBe(5_400_000);
    expect(parseFocusDuration('0.4m')).toBeUndefined();
    expect(parseFocusDuration('1.5小时')).toBe(5_400_000);
    expect(parseFocusDuration('30分钟')).toBe(1_800_000);
    expect(parseFocusDuration('off')).toBe('off');
    expect(parseFocusDuration('25h')).toBeUndefined();
    expect(parseFocusDuration('明天')).toBeUndefined();
  });
});
