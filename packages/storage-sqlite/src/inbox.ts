import type { InboxPort } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';

export interface InboxItem {
  queue: string;
  eventId: string;
  conversationKey: string;
  payload: string;
  attempts: number;
}

const SQL = {
  accept: `
    INSERT INTO inbox (queue, event_id, conversation_key, payload, received_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (queue, event_id) DO NOTHING
    RETURNING event_id`,
  /**
   * 取最早的可处理事件，同一会话串行：该会话已有未过期租约时跳过。
   * 过期的 processing 视为崩溃遗留，可被重新领取；租约比一整段还长的，是电脑的时钟往回调过，同样算过期。候选走 inbox_open，会话占用检查走 inbox_processing。
   */
  claim: `
    UPDATE inbox SET status = 'processing', lease_until = $leaseUntil, attempts = attempts + 1
     WHERE (queue, event_id) = (
       SELECT queue, event_id FROM inbox AS candidate
        WHERE status IN ('pending', 'processing')
          AND (status = 'pending' OR lease_until < $now OR lease_until > $leaseUntil)
          AND NOT EXISTS (
            SELECT 1 FROM inbox AS busy
             WHERE busy.status = 'processing'
               AND busy.conversation_key = candidate.conversation_key
               AND busy.lease_until BETWEEN $now AND $leaseUntil)
        ORDER BY received_at
        LIMIT 1)
    RETURNING queue, event_id AS eventId, conversation_key AS conversationKey, payload, attempts`,
  // 墓碑：清空正文，保留主键以拒绝迟到的重复事件
  finish: `
    UPDATE inbox SET status = ?, payload = NULL, lease_until = NULL
     WHERE queue = ? AND event_id = ? AND status IN ('pending', 'processing')`,
  // 还是「在处理」：会话占用检查照样挡住它后面的，到时候和过期的租约一样重新领
  defer: `UPDATE inbox SET lease_until = ? WHERE queue = ? AND event_id = ? AND status = 'processing'`,
  openCount: `
    SELECT count(*) AS n FROM inbox INDEXED BY inbox_open
     WHERE status IN ('pending', 'processing') AND conversation_key = ?`,
  waiting: `
    SELECT queue, event_id AS eventId, payload FROM inbox INDEXED BY inbox_open
     WHERE status IN ('pending', 'processing') AND conversation_key = ? AND event_id NOT IN (SELECT value FROM json_each(?)) ORDER BY received_at`,
  isOpen: `SELECT 1 AS yes FROM inbox WHERE queue = ? AND event_id = ? AND status IN ('pending', 'processing')`,
} as const;

/** 入站先落库再处理；以（队列, 平台事件 ID）为主键去重，重启后依然有效。 */
export class Inbox implements InboxPort {
  /** 上一条记下的收到时刻：一批里同一毫秒到的挨个加一，领的时候才不会乱了次序。 */
  private last = 0;

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  /** 返回 false 表示重复事件，调用方直接丢弃。 */
  accept(queue: string, eventId: string, conversationKey: string, payload: string): boolean {
    return this.db.get(SQL.accept, queue, eventId, conversationKey, payload, new Date(this.stamp()).toISOString()) !== undefined;
  }

  claim(leaseMs: number): InboxItem | undefined {
    return this.db.statement(SQL.claim).get({ now: this.clock.iso(), leaseUntil: this.clock.isoAfter(leaseMs) }) as
      | InboxItem
      | undefined;
  }

  finish(queue: string, eventId: string, outcome: 'done' | 'rejected'): boolean {
    return this.db.run(SQL.finish, outcome, queue, eventId) === 1;
  }

  defer(queue: string, eventId: string, delayMs: number): void {
    this.db.run(SQL.defer, this.clock.isoAfter(delayMs), queue, eventId);
  }

  openCount(conversationKey: string): number {
    return this.db.get<{ n: number }>(SQL.openCount, conversationKey)!.n;
  }

  waiting(conversationKey: string, except: readonly string[]): { queue: string; eventId: string; payload: string }[] {
    return this.db.all(SQL.waiting, conversationKey, JSON.stringify(except));
  }

  isOpen(queue: string, eventId: string): boolean {
    return this.db.get(SQL.isOpen, queue, eventId) !== undefined;
  }

  private stamp(): number {
    const now = Date.parse(this.clock.iso());
    // 差得远的是时钟往回调过，照现在的记
    this.last = now <= this.last && this.last - now < 1_000 ? this.last + 1 : now;
    return this.last;
  }
}
