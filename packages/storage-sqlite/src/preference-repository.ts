import {
  CodedError,
  type Change,
  type NewPreference,
  type PersistentEvent,
  type PreferencePatch,
  type PreferenceRecord,
  type PreferenceStorePort,
} from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { newId } from './writes.js';

const COLS = `id, scope, workspace_id AS workspaceId, session_id AS sessionId, kind, topic, rule, text, status, superseded_by AS supersededBy, source, channel,
  source_quote AS sourceQuote, source_message_id AS sourceMessageId, source_run_id AS sourceRunId, valid_until AS validUntil, skip_until AS skipUntil,
  created_at AS createdAt, updated_at AS updatedAt, version`;

/** PreferencePatch 的字段 → 列名（只有这些能改）。 */
const PATCH_COLUMNS: Record<keyof PreferencePatch, string> = {
  status: 'status',
  validUntil: 'valid_until',
  skipUntil: 'skip_until',
  scope: 'scope',
  workspaceId: 'workspace_id',
  source: 'source',
};

const SQL = {
  insert: `
    INSERT INTO preferences (id, scope, workspace_id, session_id, kind, topic, rule, text, status, source, channel, source_quote, source_message_id,
                             source_run_id, valid_until, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COLS}`,
  get: `SELECT ${COLS} FROM preferences WHERE id = ?`,
  // 走 preferences_active（条件逐字一致）
  // 先后按存进去的顺序（同一毫秒的按 rowid，不按随机的 id；领域层「同级后说的赢」靠它，监督 12-18 D1）
  active: `SELECT ${COLS} FROM preferences WHERE status = 'active' ORDER BY created_at, rowid`,
  // 偏好页：一个人的偏好最多几百条
  all: `SELECT ${COLS} FROM preferences ORDER BY created_at DESC, rowid DESC`,
  // 走 preferences_candidates（条件逐字一致）
  candidatesOf: `SELECT ${COLS} FROM preferences WHERE status = 'candidate' AND source_run_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid`,
  supersede: `UPDATE preferences SET status = 'superseded', superseded_by = ?3, updated_at = ?4, version = version + 1 WHERE id = ?1 AND version = ?2 RETURNING ${COLS}`,
  skip: `UPDATE preferences SET skip_until = ?2, updated_at = ?3, version = version + 1 WHERE id = ?1 RETURNING ${COLS}`,
  remove: `DELETE FROM preferences WHERE id = ? RETURNING ${COLS}`,
  pruneCandidates: `DELETE FROM preferences WHERE status = 'candidate' AND created_at < ? RETURNING ${COLS}`,
  removeAll: `DELETE FROM preferences RETURNING ${COLS}`,
  removeOfSession: `DELETE FROM preferences WHERE session_id = ? RETURNING ${COLS}`,
} as const;

type Row = Omit<PreferenceRecord, 'rule'> & { rule: string | null };
const toRecord = (row: Row): PreferenceRecord => ({ ...row, rule: row.rule === null ? null : (JSON.parse(row.rule) as PreferenceRecord['rule']) });

/** 个人偏好（迁移 068）。每次变化发 preference.changed（聚合 ID 是偏好，不带正文）。 */
export class PreferenceRepository implements PreferenceStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  create(input: NewPreference): Change<PreferenceRecord> {
    return this.db.transaction(() => {
      const record = this.insert(input);
      return { record, events: [this.changed(record, ['added'], false)] };
    });
  }

  get(id: string): PreferenceRecord | undefined {
    const row = this.db.get<Row>(SQL.get, id);
    return row && toRecord(row);
  }

  active(): PreferenceRecord[] {
    return this.db.all<Row>(SQL.active).map(toRecord);
  }

  all(): PreferenceRecord[] {
    return this.db.all<Row>(SQL.all).map(toRecord);
  }

  candidatesOf(runIds: readonly string[]): PreferenceRecord[] {
    return runIds.length === 0 ? [] : this.db.all<Row>(SQL.candidatesOf, JSON.stringify(runIds)).map(toRecord);
  }

  update(id: string, expectedVersion: number, patch: PreferencePatch): Change<PreferenceRecord> {
    const keys = (Object.keys(patch) as (keyof PreferencePatch)[]).filter((k) => patch[k] !== undefined);
    return this.db.transaction(() => {
      const sets = keys.map((k, i) => `${PATCH_COLUMNS[k]} = ?${i + 4}`);
      const sql = `UPDATE preferences SET ${[...sets, 'updated_at = ?3', 'version = version + 1'].join(', ')} WHERE id = ?1 AND version = ?2 RETURNING ${COLS}`;
      const row = this.db.get<Row>(sql, id, expectedVersion, this.clock.iso(), ...keys.map((k) => patch[k] ?? null));
      if (!row) throw this.conflict(id);
      const record = toRecord(row);
      return { record, events: [this.changed(record, keys, false)] };
    });
  }

  supersede(olds: readonly Pick<PreferenceRecord, 'id' | 'version'>[], input: NewPreference): Change<PreferenceRecord> {
    return this.db.transaction(() => {
      const record = this.insert(input);
      const replaced = olds.map(({ id, version }) => {
        const old = this.db.get<Row>(SQL.supersede, id, version, record.id, this.clock.iso());
        if (!old) throw this.conflict(id);
        return this.changed(toRecord(old), ['status'], false);
      });
      return { record, events: [...replaced, this.changed(record, ['added'], false)] };
    });
  }

  skip(entries: readonly { id: string; until: string }[]): PersistentEvent[] {
    return this.db.transaction(() =>
      entries.flatMap(({ id, until }) => {
        const row = this.db.get<Row>(SQL.skip, id, until, this.clock.iso());
        return row ? [this.changed(toRecord(row), ['skipUntil'], false)] : [];
      }),
    );
  }

  remove(id: string): Change<PreferenceRecord> {
    return this.db.transaction(() => {
      const row = this.db.get<Row>(SQL.remove, id);
      if (!row) throw new CodedError('not_found', '这条偏好已经不在了');
      const record = toRecord(row);
      return { record, events: [this.changed(record, [], true)] };
    });
  }

  pruneCandidates(before: string): { count: number; events: PersistentEvent[] } {
    return this.removeRows(SQL.pruneCandidates, before);
  }

  removeAll(): { count: number; events: PersistentEvent[] } {
    return this.removeRows(SQL.removeAll);
  }

  removeOfSession(sessionId: string): { count: number; events: PersistentEvent[] } {
    return this.removeRows(SQL.removeOfSession, sessionId);
  }

  /** 成批真删：每条一个删除事件（不带正文），和删的同一个事务。 */
  private removeRows(sql: string, ...params: string[]): { count: number; events: PersistentEvent[] } {
    return this.db.transaction(() => {
      const events = this.db.all<Row>(sql, ...params).map((row) => this.changed(toRecord(row), [], true));
      return { count: events.length, events };
    });
  }

  private insert(input: NewPreference): PreferenceRecord {
    const at = this.clock.iso();
    const row = this.db.get<Row>(
      SQL.insert,
      newId('pref'),
      input.scope,
      input.workspaceId ?? null,
      input.sessionId ?? null,
      input.kind,
      input.topic ?? null,
      input.rule ? JSON.stringify(input.rule) : null,
      input.text,
      input.status,
      input.source,
      input.channel ?? null,
      input.sourceQuote ?? null,
      input.sourceMessageId ?? null,
      input.sourceRunId ?? null,
      input.validUntil ?? null,
      at,
      at,
    )!;
    return toRecord(row);
  }

  private conflict(id: string): CodedError {
    return this.get(id) ? new CodedError('conflict', '这条偏好刚被改过，请刷新') : new CodedError('not_found', '这条偏好已经不在了');
  }

  private changed(record: PreferenceRecord, fields: readonly string[], removed: boolean) {
    return this.events.append(record.id, {
      type: 'preference.changed',
      payload: { scope: record.scope, kind: record.kind, status: record.status, fields: [...fields], removed },
    });
  }
}
