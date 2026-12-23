import type { PersistentEvent } from '@paldock/contracts';
import type { PetActionName } from '../api.js';

/**
 * 事件驱动的一次性动作（P4-22）：宿主的持久事件直接映射成身体语言，不调模型。
 * 动作放完回到当前姿态；同一时刻只放一个，后到的排队，最多排两个（再多就丢最旧的，免得一串事件之后演半天）。
 */
export function reactionOf(event: PersistentEvent): PetActionName | null {
  switch (event.type) {
    case 'task.status_changed':
      return event.payload.to === 'succeeded' ? 'cheer' : event.payload.to === 'failed' ? 'worried' : null;
    case 'subtask.status_changed':
      return event.payload.to === 'failed' ? 'worried' : null;
    case 'gate.decided':
      return event.payload.outcome === 'rework' ? 'worried' : event.payload.outcome === 'human' ? 'raise' : null;
    case 'approval.requested':
    case 'question.created':
    case 'agent_request.escalated':
    case 'plan.proposed':
      return 'raise';
    case 'task.stop_requested':
      return 'halt';
    // 待办做完了（待办页、对话里、气泡里点的都算；删掉的不算）：和任务做成一样「做完了」
    case 'todo.changed':
      return event.payload.status === 'done' && !event.payload.removed ? 'cheer' : null;
    default:
      return null;
  }
}

/**
 * 这次要不要演（P5 第五片）：锁屏不演；免打扰时宿主事件带出来的动作不演，姿态保持戴耳机。
 * 待办做完的「做完了」照演：多半是你自己点的完成，算你的动作。你的手势、能穿过免打扰的打断不走这里。
 */
export function reactsNow(event: PersistentEvent, s: { locked: boolean; dnd: boolean }): boolean {
  return !s.locked && (!s.dnd || event.type === 'todo.changed');
}

/** 每个动作放多久（毫秒）。walk、lifted、doze、sleep 是持续状态，不走这里。 */
export const ACTION_MS: Partial<Record<PetActionName, number>> = {
  cheer: 1800,
  worried: 2000,
  raise: 1600,
  poke: 600,
  happy: 1600,
  dizzy: 2200,
  halt: 1200,
};

const MAX_QUEUE = 2;

type Timer = ReturnType<typeof setTimeout>;
interface Timers {
  set(fn: () => void, ms: number): Timer;
  clear(timer: Timer): void;
}

/** 动作队列：play 开始放一个，结束后调 done 再放下一个。计时器可注入，便于测试。 */
export class ReactionQueue {
  private playing: PetActionName | null = null;
  private readonly queue: PetActionName[] = [];
  private timer: Timer | undefined;

  constructor(
    private readonly show: (action: PetActionName | null) => void,
    // 包一层：浏览器里 setTimeout 不能挂在别的对象上调（Illegal invocation）
    private readonly timers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t) },
  ) {}

  get current(): PetActionName | null {
    return this.playing;
  }

  /** 反射（戳、摸、晕）插到最前面并立刻放，打断正在放的；事件驱动的动作排队。 */
  push(action: PetActionName, urgent = false): void {
    if (urgent) {
      this.queue.length = 0;
      return this.start(action);
    }
    if (!this.playing) return this.start(action);
    if (this.queue.at(-1) === action || this.playing === action) return;
    this.queue.push(action);
    if (this.queue.length > MAX_QUEUE) this.queue.shift();
  }

  /** 拖动、锁屏这类状态开始时清掉一切。 */
  clear(): void {
    this.queue.length = 0;
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
    if (this.playing) {
      this.playing = null;
      this.show(null);
    }
  }

  private start(action: PetActionName): void {
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.playing = action;
    this.show(action);
    this.timer = this.timers.set(() => {
      this.timer = undefined;
      const next = this.queue.shift();
      if (next) return this.start(next);
      this.playing = null;
      this.show(null);
    }, ACTION_MS[action] ?? 1500);
  }
}
