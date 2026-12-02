import type { ReceiptRecord, ReceiptStorePort } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';

const COLS = `wake_id AS wakeId, conversation_id AS conversationId, created_at AS createdAt, sent_at AS sentAt, sent_text AS sentText,
  stall_noticed_at AS stallNoticedAt, closed_at AS closedAt`;

const SQL = {
  open: `INSERT INTO channel_receipts (wake_id, conversation_id, created_at) VALUES (?, ?, ?) ON CONFLICT (wake_id) DO NOTHING`,
  // 部分索引 channel_receipts_open，条件逐字一致
  active: `SELECT ${COLS} FROM channel_receipts WHERE closed_at IS NULL ORDER BY wake_id`,
  get: `SELECT ${COLS} FROM channel_receipts WHERE wake_id = ?`,
  sent: `UPDATE channel_receipts SET sent_at = ?2, sent_text = ?3 WHERE wake_id = ?1`,
  stall: `UPDATE channel_receipts SET stall_noticed_at = ?2 WHERE wake_id = ?1 AND stall_noticed_at IS NULL`,
  close: `UPDATE channel_receipts SET closed_at = ?2 WHERE wake_id = ?1 AND closed_at IS NULL`,
} as const;

/** 回执卡片（AU-15）。 */
export class ReceiptRepository implements ReceiptStorePort {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  open(wakeId: number, conversationId: string): void {
    this.db.run(SQL.open, wakeId, conversationId, this.clock.iso());
  }

  active(): ReceiptRecord[] {
    return this.db.all<ReceiptRecord>(SQL.active);
  }

  get(wakeId: number): ReceiptRecord | undefined {
    return this.db.get<ReceiptRecord>(SQL.get, wakeId);
  }

  markSent(wakeId: number, text: string): void {
    this.db.run(SQL.sent, wakeId, this.clock.iso(), text);
  }

  markStall(wakeId: number): boolean {
    return this.db.run(SQL.stall, wakeId, this.clock.iso()) > 0;
  }

  close(wakeId: number): void {
    this.db.run(SQL.close, wakeId, this.clock.iso());
  }
}
