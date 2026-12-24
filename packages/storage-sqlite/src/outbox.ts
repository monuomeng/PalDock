import type { Card, ChannelProvider, OutboxItem, OutboxPort, UnsureItem } from '@paldock/contracts';
import type { Clock } from './clock.js';
import { COLUMNS } from './columns.js';
import type { Database } from './database.js';
import { prefixRange } from './prefix-range.js';

/** 同主题的新卡片到了、旧的还没发：旧的作废（不是发送失败，收起时会删掉）。 */
const SUPERSEDED = '已被同主题的新卡片取代';
/** 确定没发出去的两种收场：等得太久；人先回到电脑前（或开了免打扰），改在电脑上说。 */
const EXPIRED = '一直没发出去，过期了';
const TAKEN_BACK = '还没发出去，改在电脑上说';

const DAY_MS = 24 * 3_600_000;

const SQL = {
  insert: `
    INSERT INTO outbox (channel, target, subject, payload, next_attempt_at, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
  /**
   * 取最早到期的一条并标为发送中（走部分索引 outbox_due）；同一时刻只有投递工作器一个消费者。
   * 到期时刻比最长的重试间隔还远：电脑的时钟往回调过，当场算到期。?3 是此刻停着不发的渠道。
   */
  claimDue: `
    UPDATE outbox SET status = 'sending', attempts = attempts + 1
     WHERE id = (SELECT id FROM outbox
                  WHERE status = 'pending' AND (next_attempt_at <= ?1 OR next_attempt_at > ?2) AND channel NOT IN (SELECT value FROM json_each(?3))
                  ORDER BY next_attempt_at, id LIMIT 1)
    RETURNING ${COLUMNS.outbox()}`,
  // 走部分索引 outbox_pending_by_subject（hasSubject 的前半同样）
  supersede: `UPDATE outbox SET status = 'failed', last_error = '${SUPERSEDED}' WHERE status = 'pending' AND target = ? AND subject = ?`,
  // 以下两条走 outbox_by_subject（044）
  prune: `
    DELETE FROM outbox WHERE target = ?1 AND subject = ?2 AND id < (SELECT max(id) FROM outbox WHERE target = ?1 AND subject = ?2)
       AND (status = 'sent' OR (status = 'failed' AND last_error = '${SUPERSEDED}'))`,
  subjectStatus: `SELECT status FROM outbox WHERE target = ? AND subject = ? ORDER BY id DESC LIMIT 1`,
  hasSubject: `
    SELECT 1 FROM channel_messages WHERE conversation_id = ? AND subject = ?
    UNION ALL
    SELECT 1 FROM outbox WHERE status = 'pending' AND target = ? AND subject = ?
    LIMIT 1`,
  markSent: `UPDATE outbox SET status = 'sent', sent_at = ?, last_error = NULL WHERE id = ?`,
  upsertRef: `
    INSERT INTO channel_messages (conversation_id, subject, message_ref, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (conversation_id, subject) DO UPDATE SET message_ref = excluded.message_ref, updated_at = excluded.updated_at`,
  selectRef: `SELECT message_ref AS ref FROM channel_messages WHERE conversation_id = ? AND subject = ?`,
  markRetry: `UPDATE outbox SET status = 'pending', next_attempt_at = ?, last_error = ?, attempts = attempts - ? WHERE id = ?`,
  markFinal: `UPDATE outbox SET status = ?, last_error = ? WHERE id = ?`,
  // 走部分索引 outbox_pending_by_channel
  failPending: `UPDATE outbox SET status = 'failed', last_error = ? WHERE channel = ? AND status = 'pending'`,
  resume: `UPDATE outbox SET next_attempt_at = ? WHERE channel = ? AND status = 'pending'`,
  expire: `UPDATE outbox SET status = 'failed', last_error = '${EXPIRED}' WHERE status = 'pending' AND created_at < ? RETURNING ${COLUMNS.outbox()}`,
  // 等着的不多：扫 pending 的部分索引
  waiting: `SELECT DISTINCT subject FROM outbox WHERE status = 'pending' AND subject >= ? AND subject < ? ORDER BY id`,
  // 没有按状态的索引（不加迁移）：只扫最近的 5000 行
  unsure: `
    SELECT id, channel AS provider, subject, payload, created_at AS createdAt FROM outbox AS o
     WHERE id > (SELECT COALESCE(MAX(id), 0) - 5000 FROM outbox) AND status = 'unknown' AND created_at >= ?
       AND (subject IS NULL
            OR (subject NOT LIKE 'receipt%'
                AND NOT EXISTS (SELECT 1 FROM channel_messages WHERE conversation_id = o.target AND subject = o.subject)
                AND NOT EXISTS (SELECT 1 FROM outbox AS later WHERE later.target = o.target AND later.subject = o.subject AND later.id > o.id)))
     ORDER BY id`,
  // 一次状态变化拿走：正在发的、发到了的、结果不明的（哪怕只有一个单聊是）都不动
  takeBack: `
    UPDATE outbox SET status = 'failed', last_error = '${TAKEN_BACK}'
     WHERE status = 'pending' AND subject = ?1
       AND NOT EXISTS (SELECT 1 FROM external_conversations c JOIN outbox o ON o.target = c.id AND o.subject = ?1 WHERE o.status IN ('sending', 'sent', 'unknown'))
    RETURNING ${COLUMNS.outbox()}`,
  // 有结果的卡片只抹正文：行、主题、状态还要用来防重、改原来那张。不确定到没到的留标题，设置里列着。整表扫，只在清除和删对话时做
  blankCards: `
    UPDATE outbox SET payload = json_object('title', iif(status = 'unknown', json_extract(payload, '$.title'), ''), 'tone', 'info', 'lines', json('[]'), 'buttons', json('[]'))
     WHERE status IN ('sent', 'failed', 'unknown')
       AND (json_array_length(payload, '$.lines') > 0 OR json_array_length(payload, '$.buttons') > 0 OR (status <> 'unknown' AND json_extract(payload, '$.title') <> ''))`,
  // 用过、作废、过期的按钮：「把这句话发给协调助手」带着原话
  blankButtons: `UPDATE channel_actions SET payload = NULL WHERE payload IS NOT NULL AND (status <> 'pending' OR expires_at <= ?)`,
  // 扫 pending 的部分索引
  discard: `
    UPDATE outbox SET status = 'failed', last_error = '个人数据清除了，不再发' WHERE status = 'pending' AND subject >= ? AND subject < ?`,
} as const;

/**
 * 发到手机的卡片和按钮在库里留的那份正文抹掉（P6-07）：清除个人数据、删对话时做。
 * 还排着、正在发的不动；手机上的不归这里管。返回抹了几张卡片。
 */
export function blankSent(db: Database, nowIso: string): number {
  db.run(SQL.blankButtons, nowIso);
  return db.run(SQL.blankCards);
}

type OutboxRow = Omit<OutboxItem, 'card'> & { payload: string };
const toItem = ({ payload, ...rest }: OutboxRow): OutboxItem => ({ ...rest, card: JSON.parse(payload) as Card });

/**
 * 出站队列：业务代码与状态变更同一事务写入，投递工作器按到期时间逐条发送。
 * 发送超时记为 unknown，不盲目重发；平台明确拒绝记为 failed。
 */
export class Outbox implements OutboxPort {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  /** 有主题时，同会话同主题还没发出的旧卡片作废：发出去的只会是最新内容，也不会在新卡片之后才到。 */
  enqueue(provider: ChannelProvider, conversationId: string, card: Card, subject: string | null = null): number {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      if (subject) this.db.run(SQL.supersede, conversationId, subject);
      return this.db.get<{ id: number }>(SQL.insert, provider, conversationId, subject, JSON.stringify(card), at, at)!.id;
    });
  }

  subjectStatus(conversationId: string, subject: string): 'pending' | 'sending' | 'sent' | 'failed' | 'unknown' | undefined {
    return this.db.get<{ status: 'pending' | 'sending' | 'sent' | 'failed' | 'unknown' }>(SQL.subjectStatus, conversationId, subject)?.status;
  }

  pruneSubject(conversationId: string, subject: string): number {
    return this.db.run(SQL.prune, conversationId, subject);
  }

  hasSubject(conversationId: string, subject: string): boolean {
    return this.db.get(SQL.hasSubject, conversationId, subject, conversationId, subject) !== undefined;
  }

  claimDue(maxDelayMs = DAY_MS, paused: readonly ChannelProvider[] = []): OutboxItem | undefined {
    const row = this.db.get<OutboxRow>(SQL.claimDue, this.clock.iso(), this.clock.isoAfter(maxDelayMs), JSON.stringify(paused));
    return row && toItem(row);
  }

  resume(provider: ChannelProvider): number {
    return this.db.run(SQL.resume, this.clock.iso(), provider);
  }

  expire(keepMs: number): OutboxItem[] {
    return this.db.all<OutboxRow>(SQL.expire, this.clock.isoAfter(-keepMs)).map(toItem);
  }

  waiting(prefix: string): string[] {
    return this.db.all<{ subject: string }>(SQL.waiting, ...prefixRange(prefix)).map((r) => r.subject);
  }

  takeBack(subject: string): OutboxItem | undefined {
    const [row] = this.db.all<OutboxRow>(SQL.takeBack, subject);
    return row && toItem(row);
  }

  forget(prefixes: readonly string[]): number {
    return this.db.transaction(() => {
      for (const prefix of prefixes) this.db.run(SQL.discard, ...prefixRange(prefix));
      return blankSent(this.db, this.clock.iso());
    });
  }

  unsure(withinMs: number): UnsureItem[] {
    return this.db.all<Omit<UnsureItem, 'card'> & { payload: string }>(SQL.unsure, this.clock.isoAfter(-withinMs)).map(({ payload, ...rest }) => ({ ...rest, card: JSON.parse(payload) as Card }));
  }

  messageRef(conversationId: string, subject: string): string | undefined {
    return this.db.get<{ ref: string }>(SQL.selectRef, conversationId, subject)?.ref;
  }

  markSent(item: OutboxItem, messageRef: string): void {
    this.db.transaction(() => {
      const at = this.clock.iso();
      this.db.run(SQL.markSent, at, item.id);
      if (item.subject) this.db.run(SQL.upsertRef, item.conversationId, item.subject, messageRef, at);
    });
  }

  markRetry(id: number, delayMs: number, error: string, counted: boolean): void {
    this.db.run(SQL.markRetry, this.clock.isoAfter(delayMs), error.slice(0, 500), counted ? 0 : 1, id);
  }

  markFinal(id: number, status: 'unknown' | 'failed', error: string): void {
    this.db.run(SQL.markFinal, status, error.slice(0, 500), id);
  }

  failPending(provider: ChannelProvider, error: string): number {
    return this.db.run(SQL.failPending, error, provider);
  }
}
