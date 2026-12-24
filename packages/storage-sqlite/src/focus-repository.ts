import type { Change, DeliveryRecord, FocusException, FocusState, FocusStorePort, PersistentEvent } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { prefixRange } from './prefix-range.js';

const FOCUS_ID = 'focus';
const FOCUS_COLS = `mode, until, exceptions, set_at AS setAt`;
type FocusRow = Omit<FocusState, 'exceptions'> & { exceptions: string };
const toFocus = (row: FocusRow): FocusState => ({ ...row, exceptions: JSON.parse(row.exceptions) as FocusException[] });

const COLS = `matter_key AS matterKey, class, workspace_id AS workspaceId, task_id AS taskId, session_id AS sessionId, title, interrupts,
  last_via AS lastVia, why, last_interrupt_at AS lastInterruptAt, held, acknowledged_at AS acknowledgedAt, resolved_at AS resolvedAt, created_at AS createdAt, updated_at AS updatedAt`;
type Row = Omit<DeliveryRecord, 'held'> & { held: number };
const toRecord = (row: Row): DeliveryRecord => ({ ...row, held: row.held === 1 });

/** 免打扰与投递记录（P4-09 / P4-02）。 */
export class FocusRepository implements FocusStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  current(): FocusState | undefined {
    const row = this.db.get<FocusRow>(`SELECT ${FOCUS_COLS} FROM focus_state WHERE id = 1`);
    return row && toFocus(row);
  }

  set(state: Omit<FocusState, 'setAt'>): Change<FocusState> {
    return this.db.transaction(() => {
      const row = this.db.get<FocusRow>(
        `INSERT INTO focus_state (id, mode, until, exceptions, set_at) VALUES (1, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET mode = excluded.mode, until = excluded.until, exceptions = excluded.exceptions,
           -- 还在免打扰中改时长或例外：起点不变，摘要从最初开始算
           set_at = CASE WHEN focus_state.until > excluded.set_at THEN focus_state.set_at ELSE excluded.set_at END
         RETURNING ${FOCUS_COLS}`,
        state.mode,
        state.until,
        JSON.stringify(state.exceptions),
        this.clock.iso(),
      )!;
      return { record: toFocus(row), events: [this.events.append(FOCUS_ID, { type: 'focus.changed', payload: { active: true, until: state.until } })] };
    });
  }

  announce(active: boolean, until: string | null): PersistentEvent {
    return this.events.append(FOCUS_ID, { type: 'focus.changed', payload: { active, until } });
  }

  clear(): Change<FocusState | undefined> {
    return this.db.transaction(() => {
      const row = this.db.get<FocusRow>(`DELETE FROM focus_state WHERE id = 1 RETURNING ${FOCUS_COLS}`);
      return { record: row && toFocus(row), events: row ? [this.events.append(FOCUS_ID, { type: 'focus.changed', payload: { active: false, until: null } })] : [] };
    });
  }

  delivery(matterKey: string): DeliveryRecord | undefined {
    const row = this.db.get<Row>(`SELECT ${COLS} FROM deliveries WHERE matter_key = ?`, matterKey);
    return row && toRecord(row);
  }

  track(input: Pick<DeliveryRecord, 'matterKey' | 'class' | 'workspaceId' | 'taskId' | 'sessionId' | 'title'>): DeliveryRecord {
    const now = this.clock.iso();
    return toRecord(
      this.db.get<Row>(
        `INSERT INTO deliveries (matter_key, class, workspace_id, task_id, session_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (matter_key) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at,
           interrupts = CASE WHEN resolved_at IS NULL THEN interrupts ELSE 0 END,
           acknowledged_at = CASE WHEN resolved_at IS NULL THEN acknowledged_at ELSE NULL END,
           resolved_at = NULL
         RETURNING ${COLS}`,
        input.matterKey,
        input.class,
        input.workspaceId,
        input.taskId,
        input.sessionId,
        input.title.slice(0, 200),
        now,
        now,
      )!,
    );
  }

  recordInterrupt(matterKey: string, via: 'desktop' | 'channel', why: string | null): DeliveryRecord {
    const now = this.clock.iso();
    return toRecord(
      this.db.get<Row>(
        `UPDATE deliveries SET interrupts = interrupts + 1, last_via = ?, why = ?, held = 0, updated_at = ?, last_interrupt_at = ? WHERE matter_key = ? RETURNING ${COLS}`,
        via,
        why,
        now,
        now,
        matterKey,
      )!,
    );
  }

  takeBack(matterKey: string): DeliveryRecord | undefined {
    const row = this.db.get<Row>(
      `UPDATE deliveries SET interrupts = MAX(interrupts - 1, 0), last_via = NULL, updated_at = ? WHERE matter_key = ? RETURNING ${COLS}`,
      this.clock.iso(),
      matterKey,
    );
    return row && toRecord(row);
  }

  markHeld(matterKey: string): void {
    this.db.run(`UPDATE deliveries SET held = 1, updated_at = ? WHERE matter_key = ? AND interrupts = 0`, this.clock.iso(), matterKey);
  }

  acknowledge(matterKey: string): void {
    this.db.run(`UPDATE deliveries SET acknowledged_at = COALESCE(acknowledged_at, ?1), updated_at = ?1 WHERE matter_key = ?2`, this.clock.iso(), matterKey);
  }

  resolve(matterKey: string): void {
    this.db.run(`UPDATE deliveries SET resolved_at = COALESCE(resolved_at, ?1), updated_at = ?1 WHERE matter_key = ?2`, this.clock.iso(), matterKey);
  }

  touchedSince(iso: string): DeliveryRecord[] {
    return this.db.all<Row>(`SELECT ${COLS} FROM deliveries WHERE updated_at >= ? ORDER BY created_at, rowid`, iso).map(toRecord);
  }

  held(): DeliveryRecord[] {
    return this.db.all<Row>(`SELECT ${COLS} FROM deliveries WHERE held = 1 ORDER BY created_at, rowid`).map(toRecord);
  }

  forget(prefixes: readonly string[], workspaceId: string | null = null): number {
    // 每个前缀一段主键范围（matter_key 是主键，走索引，不扫全表；监督审 3d2bb9b M6）
    let removed = 0;
    for (const [from, to] of prefixes.map(prefixRange))
      removed += this.db.run(`DELETE FROM deliveries WHERE matter_key >= ?1 AND matter_key < ?2 AND (?3 IS NULL OR workspace_id = ?3)`, from, to, workspaceId);
    return removed;
  }

  resolveMatching(prefixes: readonly string[]): void {
    const now = this.clock.iso();
    for (const [from, to] of prefixes.map(prefixRange))
      this.db.run(`UPDATE deliveries SET resolved_at = ?3, updated_at = ?3 WHERE matter_key >= ?1 AND matter_key < ?2 AND resolved_at IS NULL`, from, to, now);
  }

  release(matterKeys: readonly string[]): void {
    if (matterKeys.length) this.db.run(`UPDATE deliveries SET held = 0 WHERE held = 1 AND matter_key IN (SELECT value FROM json_each(?))`, JSON.stringify(matterKeys));
  }

  holdOrdinary(matterKey: string, by: 'busy' | 'cap'): void {
    this.db.run(`UPDATE deliveries SET held_by = ?, updated_at = ? WHERE matter_key = ? AND interrupts = 0`, by, this.clock.iso(), matterKey);
  }

  heldBusy(): DeliveryRecord[] {
    // 走 deliveries_held_by（条件逐字一致）
    return this.db.all<Row>(`SELECT ${COLS} FROM deliveries WHERE held_by IS NOT NULL AND held_by = 'busy' AND resolved_at IS NULL AND acknowledged_at IS NULL ORDER BY created_at, rowid`).map(toRecord);
  }

  releaseOrdinary(matterKeys: readonly string[]): void {
    if (matterKeys.length) this.db.run(`UPDATE deliveries SET held_by = NULL WHERE matter_key IN (SELECT value FROM json_each(?))`, JSON.stringify(matterKeys));
  }

  markOrdinary(matterKey: string): void {
    this.db.run(`UPDATE deliveries SET ordinary_at = ?1 WHERE matter_key = ?2`, this.clock.iso(), matterKey);
  }

  ordinarySince(since: string): number {
    // 走 deliveries_ordinary（条件逐字一致）
    return this.db.get<{ n: number }>(`SELECT count(*) AS n FROM deliveries WHERE ordinary_at IS NOT NULL AND ordinary_at >= ?`, since)!.n;
  }

  cappedBetween(from: string, to: string): number {
    return this.db.get<{ n: number }>(`SELECT count(*) AS n FROM deliveries WHERE held_by IS NOT NULL AND held_by = 'cap' AND created_at >= ? AND created_at < ?`, from, to)!.n;
  }
}
