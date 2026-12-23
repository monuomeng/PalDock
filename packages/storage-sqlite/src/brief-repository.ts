import type { AssistantSettingsRecord, AwayPeriodRecord, BriefExport, BriefMergePatch, BriefRecord, BriefStatus, BriefStorePort, DayEndExport, DayEndRecord, FocusSnapshotRecord, NewBrief, PersistentEvent } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { newId } from './writes.js';

const DEFAULT_MORNING_AT = '08:30';

const COLS = `id, kind, status, held_by AS heldBy, session_id AS sessionId, base, snapshot, changes, created_at AS createdAt, updated_at AS updatedAt, shown_at AS shownAt, quiet`;
const SETTINGS = `style, proactivity, morning_at AS morningAt, daily_cap AS dailyCap, updated_at AS updatedAt`;
const AWAY_COLS = `id, started_at AS startedAt, ended_at AS endedAt, snapshot`;
const FOCUS_COLS = `id, at, ended_at AS endedAt, snapshot`;
const DAY_END_COLS = `id, day, said_at AS saidAt, session_id AS sessionId, snapshot, items`;

const SQL = {
  insert: `INSERT INTO briefs (id, kind, status, held_by, session_id, base, snapshot, changes, created_at, updated_at, shown_at, quiet) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COLS}`,
  key: `INSERT INTO brief_keys (key, brief_id) VALUES (?, ?) ON CONFLICT (key) DO NOTHING`,
  byKey: `SELECT ${COLS} FROM briefs WHERE id = (SELECT brief_id FROM brief_keys WHERE key = ?)`,
  get: `SELECT ${COLS} FROM briefs WHERE id = ?`,
  // 走 briefs_created
  latest: `SELECT ${COLS} FROM briefs ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  // 走 briefs_held（条件逐字一致）
  held: `SELECT ${COLS} FROM briefs WHERE status = 'held' ORDER BY created_at, rowid`,
  // 走 briefs_session（条件逐字一致）
  ofSession: `SELECT ${COLS} FROM briefs WHERE session_id = ? AND status = 'shown' ORDER BY created_at, rowid`,
  merge: `
    UPDATE briefs SET base = ?2, snapshot = ?3, changes = ?4, updated_at = ?5,
           status = coalesce(?6, status), session_id = CASE WHEN ?7 THEN ?8 ELSE session_id END, kind = coalesce(?9, kind), quiet = CASE WHEN ?10 THEN ?11 ELSE quiet END,
           shown_at = CASE WHEN coalesce(?6, status) = 'shown' THEN coalesce(shown_at, ?5) ELSE shown_at END,
           held_by = CASE WHEN coalesce(?6, status) = 'shown' THEN NULL ELSE held_by END
     WHERE id = ?1 RETURNING ${COLS}`,
  rekey: `UPDATE brief_keys SET brief_id = ?1 WHERE brief_id IN (SELECT value FROM json_each(?2))`,
  removeMany: `DELETE FROM briefs WHERE id IN (SELECT value FROM json_each(?))`,
  dropHeld: `DELETE FROM briefs WHERE status = 'held'`,
  dropAway: `DELETE FROM away_periods WHERE ended_at IS NULL`,
  dropFocus: `DELETE FROM focus_snapshots WHERE ended_at IS NULL`,
  // 走 away_periods_open / focus_snapshots_open（条件逐字一致）
  openAway: `SELECT ${AWAY_COLS} FROM away_periods WHERE ended_at IS NULL ORDER BY started_at DESC LIMIT 1`,
  startAway: `INSERT INTO away_periods (id, started_at, snapshot) VALUES (?, ?, ?) RETURNING ${AWAY_COLS}`,
  endAway: `UPDATE away_periods SET ended_at = ?2 WHERE id = ?1 AND ended_at IS NULL RETURNING ${AWAY_COLS}`,
  removeAway: `DELETE FROM away_periods WHERE id = ?`,
  openFocus: `SELECT ${FOCUS_COLS} FROM focus_snapshots WHERE ended_at IS NULL ORDER BY at DESC LIMIT 1`,
  startFocus: `INSERT INTO focus_snapshots (id, at, snapshot) VALUES (?, ?, ?) RETURNING ${FOCUS_COLS}`,
  endFocus: `UPDATE focus_snapshots SET ended_at = ?2 WHERE id = ?1 AND ended_at IS NULL`,
  // 三处各取最新的一份（各走自己的时间索引），再比谁新
  latestSnapshot: `
    SELECT at, snapshot FROM (
      SELECT * FROM (SELECT updated_at AS at, snapshot FROM briefs ORDER BY created_at DESC LIMIT 1)
      UNION ALL SELECT * FROM (SELECT started_at AS at, snapshot FROM away_periods ORDER BY started_at DESC LIMIT 1)
      UNION ALL SELECT * FROM (SELECT at, snapshot FROM focus_snapshots ORDER BY at DESC LIMIT 1)
    ) ORDER BY at DESC LIMIT 1`,
  settings: `SELECT ${SETTINGS} FROM assistant_settings WHERE id = 1`,
  saveSettings: `
    INSERT INTO assistant_settings (id, style, proactivity, morning_at, daily_cap, updated_at) VALUES (1, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET style = excluded.style, proactivity = excluded.proactivity, morning_at = excluded.morning_at,
      daily_cap = excluded.daily_cap, updated_at = excluded.updated_at
    RETURNING ${SETTINGS}`,
  markNotified: `UPDATE briefs SET notified_at = coalesce(notified_at, ?2) WHERE id = ?1`,
  // 走 briefs_notified（条件逐字一致）
  notifiedSince: `SELECT count(*) AS n FROM briefs WHERE notified_at IS NOT NULL AND notified_at >= ?`,
  // 按这一份真的出的时刻（压着的一份并成当天那一份时 created_at 是之前的，监督审 6f841ee S6）
  lastMorningAt: `SELECT max(coalesce(shown_at, created_at)) AS at FROM briefs WHERE kind = 'morning' AND status = 'shown'`,
  cappedBetween: `SELECT count(*) AS n FROM briefs WHERE created_at >= ? AND created_at < ? AND quiet = 'cap'`,
  // 还压着的简报、还没结束的离开和免打扰是现状，不是历史：不清（监督审 5b877b5 N2）
  pruneBriefs: `DELETE FROM briefs WHERE created_at < ? AND status = 'shown'`,
  pruneAway: `DELETE FROM away_periods WHERE started_at < ? AND ended_at IS NOT NULL`,
  pruneFocus: `DELETE FROM focus_snapshots WHERE at < ? AND ended_at IS NOT NULL`,
  // 一天一份：同一天再说一遍替换那一行（编号不变）；replaced 看插入前有没有
  saveDayEnd: `
    INSERT INTO day_ends (id, day, said_at, session_id, snapshot, items) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (day) DO UPDATE SET said_at = excluded.said_at, session_id = excluded.session_id, snapshot = excluded.snapshot, items = excluded.items
    RETURNING ${DAY_END_COLS}`,
  dayEndOn: `SELECT ${DAY_END_COLS} FROM day_ends WHERE day = ?`,
  getDayEnd: `SELECT ${DAY_END_COLS} FROM day_ends WHERE id = ?`,
  // 走 day 的唯一索引
  dayEndBefore: `SELECT ${DAY_END_COLS} FROM day_ends WHERE day < ? ORDER BY day DESC LIMIT 1`,
  // 走 day_ends_session
  dayEndsOfSession: `SELECT ${DAY_END_COLS} FROM day_ends WHERE session_id = ? ORDER BY said_at`,
  pruneDayEnds: `DELETE FROM day_ends WHERE said_at < ?`,
  exportDayEnds: `SELECT id, day, said_at AS saidAt, items FROM day_ends ORDER BY said_at`,
  exportBriefs: `SELECT id, kind, status, changes, created_at AS createdAt, shown_at AS shownAt FROM briefs ORDER BY created_at, rowid`,
  exportAway: `SELECT id, started_at AS startedAt, ended_at AS endedAt FROM away_periods ORDER BY started_at, rowid`,
} as const;

type BriefRow = Omit<BriefRecord, 'base' | 'snapshot' | 'changes'> & { base: string; snapshot: string; changes: string };
type AwayRow = Omit<AwayPeriodRecord, 'snapshot'> & { snapshot: string };
type FocusRow = Omit<FocusSnapshotRecord, 'snapshot'> & { snapshot: string };
const toBrief = (r: BriefRow): BriefRecord => ({ ...r, base: JSON.parse(r.base) as unknown, snapshot: JSON.parse(r.snapshot) as unknown, changes: JSON.parse(r.changes) as unknown });
const toAway = (r: AwayRow): AwayPeriodRecord => ({ ...r, snapshot: JSON.parse(r.snapshot) as unknown });
const toFocus = (r: FocusRow): FocusSnapshotRecord => ({ ...r, snapshot: JSON.parse(r.snapshot) as unknown });
type DayEndRow = Omit<DayEndRecord, 'snapshot' | 'items'> & { snapshot: string; items: string };
const toDayEnd = (r: DayEndRow): DayEndRecord => ({ ...r, snapshot: JSON.parse(r.snapshot) as unknown, items: JSON.parse(r.items) as DayEndRecord['items'] });

/** 简报、离开记录、免打扰快照、助手设置（迁移 071），「今天先到这」（迁移 072）。简报变了发 brief.changed（聚合 ID 是简报，不带正文）。 */
export class BriefRepository implements BriefStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  byKey(key: string): BriefRecord | undefined {
    const row = this.db.get<BriefRow>(SQL.byKey, key);
    return row && toBrief(row);
  }

  get(id: string): BriefRecord | undefined {
    const row = this.db.get<BriefRow>(SQL.get, id);
    return row && toBrief(row);
  }

  latest(): BriefRecord | undefined {
    const row = this.db.get<BriefRow>(SQL.latest);
    return row && toBrief(row);
  }

  held(): BriefRecord[] {
    return this.db.all<BriefRow>(SQL.held).map(toBrief);
  }

  ofSession(sessionId: string): BriefRecord[] {
    return this.db.all<BriefRow>(SQL.ofSession, sessionId).map(toBrief);
  }

  add(key: string, input: NewBrief): { record: BriefRecord; events: PersistentEvent[] } {
    return this.db.transaction(() => {
      const now = this.clock.iso();
      const row = this.db.get<BriefRow>(
        SQL.insert,
        newId('brief'),
        input.kind,
        input.status,
        input.status === 'held' ? input.heldBy : null,
        input.sessionId,
        JSON.stringify(input.base),
        JSON.stringify(input.snapshot),
        JSON.stringify(input.changes),
        now,
        now,
        input.status === 'shown' ? now : null,
        input.status === 'shown' ? (input.quiet ?? null) : null,
      )!;
      this.db.run(SQL.key, key, row.id);
      return this.changed(toBrief(row));
    });
  }

  merge(id: string, key: string | null, patch: BriefMergePatch): { record: BriefRecord; events: PersistentEvent[] } {
    return this.db.transaction(() => {
      const row = this.db.get<BriefRow>(
        SQL.merge,
        id,
        JSON.stringify(patch.base),
        JSON.stringify(patch.snapshot),
        JSON.stringify(patch.changes),
        this.clock.iso(),
        patch.status ?? null,
        patch.sessionId !== undefined ? 1 : 0,
        patch.sessionId ?? null,
        patch.kind ?? null,
        patch.quiet !== undefined ? 1 : 0,
        patch.quiet ?? null,
      );
      if (!row) throw new Error(`brief ${id} not found`);
      if (key !== null) this.db.run(SQL.key, key, id);
      return this.changed(toBrief(row));
    });
  }

  absorb(into: string, ids: readonly string[]): void {
    const others = ids.filter((id) => id !== into);
    if (!others.length) return;
    this.db.transaction(() => {
      this.db.run(SQL.rekey, into, JSON.stringify(others));
      this.db.run(SQL.removeMany, JSON.stringify(others));
    });
  }

  dropOpen(): void {
    this.db.transaction(() => {
      this.db.run(SQL.dropHeld);
      this.db.run(SQL.dropAway);
      this.db.run(SQL.dropFocus);
    });
  }

  private changed(record: BriefRecord): { record: BriefRecord; events: PersistentEvent[] } {
    return { record, events: [this.events.append(record.id, { type: 'brief.changed', payload: { kind: record.kind, status: record.status } })] };
  }

  openAway(): AwayPeriodRecord | undefined {
    const row = this.db.get<AwayRow>(SQL.openAway);
    return row && toAway(row);
  }

  startAway(startedAt: string, snapshot: unknown): AwayPeriodRecord {
    return toAway(this.db.get<AwayRow>(SQL.startAway, newId('away'), startedAt, JSON.stringify(snapshot))!);
  }

  endAway(id: string, endedAt: string): AwayPeriodRecord | undefined {
    const row = this.db.get<AwayRow>(SQL.endAway, id, endedAt);
    return row && toAway(row);
  }

  removeAway(id: string): void {
    this.db.run(SQL.removeAway, id);
  }

  openFocus(): FocusSnapshotRecord | undefined {
    const row = this.db.get<FocusRow>(SQL.openFocus);
    return row && toFocus(row);
  }

  startFocus(at: string, snapshot: unknown): FocusSnapshotRecord {
    return toFocus(this.db.get<FocusRow>(SQL.startFocus, newId('focussnap'), at, JSON.stringify(snapshot))!);
  }

  endFocus(id: string, endedAt: string): void {
    this.db.run(SQL.endFocus, id, endedAt);
  }

  latestSnapshot(): { at: string; snapshot: unknown } | undefined {
    const row = this.db.get<{ at: string; snapshot: string }>(SQL.latestSnapshot);
    return row && { at: row.at, snapshot: JSON.parse(row.snapshot) as unknown };
  }

  settings(): AssistantSettingsRecord {
    return this.db.get<AssistantSettingsRecord>(SQL.settings) ?? { style: 'plain', proactivity: 'mid', morningAt: DEFAULT_MORNING_AT, dailyCap: null, updatedAt: null };
  }

  saveSettings(patch: Partial<Omit<AssistantSettingsRecord, 'updatedAt'>>): AssistantSettingsRecord {
    const next = { ...this.settings(), ...patch };
    return this.db.get<AssistantSettingsRecord>(SQL.saveSettings, next.style, next.proactivity, next.morningAt, next.dailyCap, this.clock.iso())!;
  }

  markNotified(id: string): void {
    this.db.run(SQL.markNotified, id, this.clock.iso());
  }

  lastMorningAt(): string | null {
    return this.db.get<{ at: string | null }>(SQL.lastMorningAt)?.at ?? null;
  }

  notifiedSince(since: string): number {
    return this.db.get<{ n: number }>(SQL.notifiedSince, since)!.n;
  }

  cappedBetween(from: string, to: string): number {
    return this.db.get<{ n: number }>(SQL.cappedBetween, from, to)!.n;
  }

  saveDayEnd(input: Omit<DayEndRecord, 'id'>): { record: DayEndRecord; replaced: boolean; events: PersistentEvent[] } {
    return this.db.transaction(() => {
      const replaced = this.dayEndOn(input.day) !== undefined;
      const record = toDayEnd(this.db.get<DayEndRow>(SQL.saveDayEnd, newId('dayend'), input.day, input.saidAt, input.sessionId, JSON.stringify(input.snapshot), JSON.stringify(input.items))!);
      return { record, replaced, events: [this.events.append(record.id, { type: 'day_end.saved', payload: { replaced } })] };
    });
  }

  dayEndOn(day: string): DayEndRecord | undefined {
    const row = this.db.get<DayEndRow>(SQL.dayEndOn, day);
    return row && toDayEnd(row);
  }

  getDayEnd(id: string): DayEndRecord | undefined {
    const row = this.db.get<DayEndRow>(SQL.getDayEnd, id);
    return row && toDayEnd(row);
  }

  dayEndBefore(day: string): DayEndRecord | undefined {
    const row = this.db.get<DayEndRow>(SQL.dayEndBefore, day);
    return row && toDayEnd(row);
  }

  dayEndsOfSession(sessionId: string): DayEndRecord[] {
    return this.db.all<DayEndRow>(SQL.dayEndsOfSession, sessionId).map(toDayEnd);
  }

  exportDayEnds(): DayEndExport {
    return this.db.all<{ id: string; day: string; saidAt: string; items: string }>(SQL.exportDayEnds).map((r) => ({ ...r, items: JSON.parse(r.items) as DayEndRecord['items'] }));
  }

  prune(before: string): number {
    return this.db.transaction(() => this.db.run(SQL.pruneBriefs, before) + this.db.run(SQL.pruneAway, before) + this.db.run(SQL.pruneFocus, before) + this.db.run(SQL.pruneDayEnds, before));
  }

  exportRows(): BriefExport {
    return {
      briefs: this.db.all<{ id: string; kind: BriefRecord['kind']; status: BriefStatus; changes: string; createdAt: string; shownAt: string | null }>(SQL.exportBriefs).map((r) => ({ ...r, changes: JSON.parse(r.changes) as unknown })),
      awayPeriods: this.db.all<BriefExport['awayPeriods'][number]>(SQL.exportAway),
    };
  }

  removeAll(): number {
    return this.db.transaction(() => this.db.run(`DELETE FROM briefs`) + this.db.run(`DELETE FROM away_periods`) + this.db.run(`DELETE FROM focus_snapshots`) + this.db.run(`DELETE FROM day_ends`));
  }
}
