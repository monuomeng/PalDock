import { MAX_FRAME_BYTES } from '@paldock/contracts';
import type { Store } from '@paldock/storage-sqlite';
import { expect } from 'vitest';

/**
 * 库里的持久事件都要能发到桌面：过得了契约（读库时 events.since 按 PersistentEvent 校验，和主进程收帧用的是同一份），
 * 一帧不超过 MAX_FRAME_BYTES。过不了的那一帧会让主进程断开连接（2026-12-04 开工会 Run 的 attempt 是负数，run.created 过不了契约）。
 * 用 expect.soft：放在 afterEach 里关库之前，不合格也照样往下清理，不连累后面的用例。
 */
export function expectSendableEvents(store: Store | undefined): void {
  if (!store) return;
  let problems: string[];
  try {
    problems = store.events
      .since(0, 1_000_000)
      .map((event) => ({ event, bytes: Buffer.byteLength(JSON.stringify({ kind: 'event', event })) + 1 }))
      .filter(({ bytes }) => bytes > MAX_FRAME_BYTES)
      .map(({ event, bytes }) => `${event.type} #${event.seq} ${bytes} 字节`);
  } catch (error) {
    problems = [`读库时过不了契约：${(error as Error).message}`];
  }
  expect.soft(problems, '发不到桌面的事件').toEqual([]);
}
