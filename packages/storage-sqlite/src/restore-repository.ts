import { existsSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { CodedError, HELD_TARGET, type MemoryChecked, type PersistentEvent, type RestoreLoss, type RestoreRecord, type RestoreStorePort, type RestoreSummary, type VoidedQueues } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';

const DATA = 'data';
const KEY = 'restore:';
/** 记忆要对的项目、对完的（后面是事件号），和 KEY 一样在投递记录里各占一行。 */
const CHECK = 'restore-memory:';
const CHECKED = 'restore-memory-done:';
/** 前缀的那一段：冒号后面是分号。 */
const range = (key: string) => `matter_key >= '${key}' AND matter_key < '${key.slice(0, -1)};'`;

const SQL = {
  // 走 outbox_due
  outbox: `UPDATE outbox SET status = 'failed', last_error = ? WHERE status = 'pending'`,
  // 走 inbox_open；和处理完一样清空正文，留主键挡迟到的重复事件
  inbox: `UPDATE inbox SET status = 'rejected', payload = NULL, lease_until = NULL WHERE status IN ('pending', 'processing')`,
  // 走 wakes_pending、wakes_running（写成 IN 用不上部分索引）
  wakes: `
    UPDATE wakes SET status = 'dropped', note = ?1, ended_at = ?2
     WHERE id IN (SELECT id FROM wakes WHERE status = 'pending' UNION ALL SELECT id FROM wakes WHERE status = 'running')
    RETURNING id, session_id AS sessionId, trigger`,
  receipts: `UPDATE channel_receipts SET closed_at = ? WHERE closed_at IS NULL`,
  // 走 deliveries_held、deliveries_held_by
  held: `UPDATE deliveries SET held = 0 WHERE held = 1`,
  heldBy: `UPDATE deliveries SET held_by = NULL WHERE held_by IS NOT NULL`,
  // 走 plans_auto_confirm
  plans: `UPDATE plans SET auto_confirm_at = NULL, version = version + 1 WHERE status = 'proposed' AND auto_confirm_at IS NOT NULL RETURNING id`,
  // 走 channel_actions_pending_by_target；过期的一起收掉，不算数
  buttons: `UPDATE channel_actions SET status = 'void' WHERE status = 'pending' RETURNING target_id AS targetId, expires_at > ? AS live`,
  exceptions: `UPDATE grant_exceptions SET revoked_at = ? WHERE revoked_at IS NULL`,
  // 和刚打开巡检时一样：下一轮只记现状
  inspections: `UPDATE inspection_sources SET baseline_at = NULL, baselined_branches = '[]', issues_since = NULL, issues_etag = NULL`,
  enabledInspections: `SELECT count(*) AS n FROM inspection_sources WHERE enabled = 1`,
  // 投递记录里占一行：主键一段就能找到，不用翻事件表；算已解决，摘要和提醒都不会带上它
  record: `
    INSERT INTO deliveries (matter_key, class, workspace_id, title, resolved_at, created_at, updated_at) VALUES (?1, 'result', '', '从备份恢复', ?2, ?2, ?2)`,
  keysOf: {
    [CHECK]: `SELECT substr(matter_key, ${CHECK.length + 1}) AS key FROM deliveries WHERE ${range(CHECK)} ORDER BY matter_key`,
    [CHECKED]: `SELECT substr(matter_key, ${CHECKED.length + 1}) AS key FROM deliveries WHERE ${range(CHECKED)}`,
  },
  forgetChecks: `DELETE FROM deliveries WHERE ${range(CHECK)} OR ${range(CHECKED)}`,
  removeKey: `DELETE FROM deliveries WHERE matter_key = ?`,
  list: `
    SELECT CAST(substr(matter_key, ${KEY.length + 1}) AS INTEGER) AS seq, created_at AS at, acknowledged_at AS acknowledgedAt
      FROM deliveries WHERE ${range(KEY)} ORDER BY seq DESC`,
  acknowledge: `UPDATE deliveries SET acknowledged_at = ? WHERE matter_key = ? AND acknowledged_at IS NULL`,
  lastEvent: `SELECT occurred_at AS at FROM events ORDER BY seq DESC LIMIT 1`,
  // 对话按到达的先后数（晚到的消息记的是发送时刻，不随编号递增）：从最后的事件往回找到那一刻为止，不翻整张表；任务走 tasks_in_progress、tasks_by_created；待办不多
  loss: `
    SELECT (SELECT count(*) FROM tasks WHERE status IN ('queued', 'running')) AS running,
           (SELECT count(*) FROM events WHERE seq > coalesce((SELECT seq FROM events WHERE occurred_at <= ?1 ORDER BY seq DESC LIMIT 1), 0) AND type = 'message.created') AS messages,
           (SELECT count(*) FROM tasks WHERE created_at > ?1 AND kind <> 'conversation') AS tasks,
           (SELECT count(*) FROM todos WHERE created_at > ?1) AS todos`,
  // 恢复以后数一次，整表扫
  files: `
    SELECT check_output_ref AS ref FROM run_results WHERE check_output_ref IS NOT NULL
    UNION ALL SELECT path FROM saved_outputs WHERE status = 'saved' AND path IS NOT NULL`,
  cursor: `UPDATE event_wake_cursor SET seq = MAX(seq, ?) WHERE id = 1`,
} as const;

/** 从备份恢复（P6-02）：排着的队列一次作废，恢复过几次、点没点「知道了」记在投递记录里（没有迁移）。 */
export class RestoreRepository implements RestoreStorePort {
  /** 最近一次恢复的时刻；undefined 是还没读过。每轮外发都要看，读一次记住。 */
  private last: string | null | undefined;

  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  voidQueues(reason: string): VoidedQueues {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      const wakes = this.db.all<{ id: number; sessionId: string; trigger: 'user_message' | 'task_event' }>(SQL.wakes, reason, at);
      for (const w of wakes) this.events.append(w.sessionId, { type: 'wake.changed', payload: { wakeId: w.id, status: 'dropped', trigger: w.trigger } });
      const plans = this.db.all<{ id: string }>(SQL.plans);
      for (const p of plans) this.events.append(p.id, { type: 'plan.auto_confirm_changed', payload: { at: null } });
      this.db.run(SQL.receipts, at);
      this.db.run(SQL.held);
      this.db.run(SQL.heldBy);
      this.db.run(SQL.inspections);
      const buttons = this.db.all<{ targetId: string; live: number }>(SQL.buttons, at).filter((b) => b.live);
      const held = buttons.filter((b) => b.targetId.startsWith(HELD_TARGET)).length;
      return {
        buttons: buttons.length - held,
        held,
        exceptions: this.db.run(SQL.exceptions, at),
        cards: this.db.run(SQL.outbox, reason),
        inbound: this.db.run(SQL.inbox),
        plans: plans.length,
        inspections: this.db.get<{ n: number }>(SQL.enabledInspections)!.n,
        wakes: wakes.map((w) => ({ sessionId: w.sessionId, byUser: w.trigger === 'user_message' })),
      };
    });
  }

  lossSince(since: string): RestoreLoss {
    return this.db.get<RestoreLoss>(SQL.loss, since)!;
  }

  lastRecordAt(): string | null {
    return this.db.get<{ at: string }>(SQL.lastEvent)?.at ?? null;
  }

  record(summary: RestoreSummary): RestoreRecord {
    return this.db.transaction(() => {
      const { seq, occurredAt: at } = this.events.append(DATA, { type: 'data.restored', payload: summary });
      this.db.run(SQL.record, KEY + seq, at);
      this.last = undefined;
      return { seq, at, acknowledgedAt: null, summary };
    });
  }

  missingFiles(dataRoot: string): number {
    const artifacts = join(dataRoot, 'artifacts');
    return this.db.all<{ ref: string }>(SQL.files).filter(({ ref }) => {
      const path = isAbsolute(ref) ? ref : join(artifacts, ref);
      const inside = relative(artifacts, path);
      return !inside.startsWith('..') && !isAbsolute(inside) && !existsSync(path);
    }).length;
  }

  skipEvents(lookback: number): void {
    this.db.run(SQL.cursor, this.events.headSeq() + lookback);
  }

  list(): RestoreRecord[] {
    return this.db.all<Omit<RestoreRecord, 'summary'>>(SQL.list).flatMap((row) => {
      const [event] = this.events.since(row.seq - 1, 1);
      return event?.seq === row.seq && event.type === 'data.restored' ? [{ ...row, summary: event.payload }] : [];
    });
  }

  lastAt(): string | null {
    if (this.last === undefined) this.last = this.db.all<{ at: string }>(SQL.list)[0]?.at ?? null;
    return this.last;
  }

  checkMemory(workspaceIds: readonly string[]): void {
    this.db.transaction(() => {
      this.db.run(SQL.forgetChecks);
      for (const id of workspaceIds) this.db.run(SQL.record, CHECK + id, this.clock.iso());
    });
  }

  memoryToCheck(): string[] {
    return this.db.all<{ key: string }>(SQL.keysOf[CHECK]).map((r) => r.key);
  }

  memoryChecked(result: MemoryChecked): PersistentEvent {
    return this.db.transaction(() => {
      const event = this.events.append(DATA, { type: 'data.memory_checked', payload: result });
      this.db.run(SQL.removeKey, CHECK + result.workspaceId);
      this.db.run(SQL.record, CHECKED + event.seq, event.occurredAt);
      return event;
    });
  }

  memoryResults(): MemoryChecked[] {
    return this.db.all<{ key: string }>(SQL.keysOf[CHECKED]).flatMap(({ key }) => {
      const [event] = this.events.since(Number(key) - 1, 1);
      return event?.type === 'data.memory_checked' ? [event.payload] : [];
    });
  }

  heldChanged(waiting: number): PersistentEvent {
    return this.events.append(DATA, { type: 'data.held_changed', payload: { waiting } });
  }

  acknowledge(seq: number): PersistentEvent[] {
    return this.db.transaction(() => {
      if (!this.list().some((r) => r.seq === seq)) throw new CodedError('not_found', '没有这次恢复的记录');
      if (this.db.run(SQL.acknowledge, this.clock.iso(), KEY + seq) === 0) return [];
      return [this.events.append(DATA, { type: 'data.restore_seen', payload: { seq } })];
    });
  }
}
