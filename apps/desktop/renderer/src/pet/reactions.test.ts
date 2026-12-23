import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PetActionName } from '../api.js';
import { reactionOf, ReactionQueue, reactsNow } from './reactions.js';

const ev = (type: string, payload: object) => ({ type, payload }) as never;

describe('事件驱动的动作（P4-22）', () => {
  it('映射', () => {
    expect(reactionOf(ev('task.status_changed', { to: 'succeeded' }))).toBe('cheer');
    expect(reactionOf(ev('task.status_changed', { to: 'failed' }))).toBe('worried');
    expect(reactionOf(ev('task.status_changed', { to: 'running' }))).toBeNull();
    expect(reactionOf(ev('subtask.status_changed', { to: 'failed' }))).toBe('worried');
    expect(reactionOf(ev('gate.decided', { outcome: 'rework' }))).toBe('worried');
    expect(reactionOf(ev('gate.decided', { outcome: 'human' }))).toBe('raise');
    expect(reactionOf(ev('approval.requested', {}))).toBe('raise');
    expect(reactionOf(ev('task.stop_requested', {}))).toBe('halt');
    expect(reactionOf(ev('message.created', {}))).toBeNull();
  });

  it('待办做完了演「做完了」；删掉的、别的状态不演（P5）', () => {
    expect(reactionOf(ev('todo.changed', { status: 'done', removed: false }))).toBe('cheer');
    expect(reactionOf(ev('todo.changed', { status: 'done', removed: true }))).toBeNull();
    expect(reactionOf(ev('todo.changed', { status: 'open', removed: false }))).toBeNull();
    expect(reactionOf(ev('todo.reminded', {}))).toBeNull();
  });

  describe('队列', () => {
    let shown: (PetActionName | null)[];
    let q: ReactionQueue;
    beforeEach(() => {
      vi.useFakeTimers();
      shown = [];
      q = new ReactionQueue((a) => shown.push(a));
    });
    afterEach(() => vi.useRealTimers());

    it('一个一个放，放完回到姿态；最多排两个，同样的不重复排', () => {
      q.push('cheer');
      q.push('worried');
      q.push('worried');
      q.push('raise');
      q.push('halt');
      expect(q.current).toBe('cheer');
      vi.runAllTimers();
      expect(shown).toEqual(['cheer', 'raise', 'halt', null]);
    });

    it('反射插队并清掉排着的；clear 立刻回到姿态', () => {
      q.push('cheer');
      q.push('worried');
      q.push('poke', true);
      expect(q.current).toBe('poke');
      vi.runAllTimers();
      expect(shown).toEqual(['cheer', 'poke', null]);
      q.push('raise');
      q.clear();
      expect(q.current).toBeNull();
      vi.runAllTimers();
      expect(shown.at(-1)).toBeNull();
      expect(shown.filter((a) => a === 'raise')).toHaveLength(1);
    });
  });
});

describe('免打扰时哪些动作不演（P5 第五片）', () => {
  const ev = (type: string, payload: object) => ({ type, payload }) as never;
  const done = ev('task.status_changed', { to: 'succeeded' });
  const todoDone = ev('todo.changed', { workspaceId: 'w', status: 'done', removed: false });

  it('免打扰时宿主事件的动作不演；待办做完的「做完了」照演；锁屏都不演', () => {
    expect(reactsNow(done, { locked: false, dnd: false })).toBe(true);
    expect(reactsNow(done, { locked: false, dnd: true })).toBe(false);
    expect(reactsNow(ev('approval.requested', {}), { locked: false, dnd: true })).toBe(false);
    expect(reactsNow(todoDone, { locked: false, dnd: true })).toBe(true);
    expect(reactsNow(todoDone, { locked: true, dnd: false })).toBe(false);
  });
});
