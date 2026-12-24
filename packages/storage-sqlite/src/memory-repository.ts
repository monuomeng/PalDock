import {
  CodedError,
  type Change,
  type MemoryCandidateRecord,
  type MemoryItemRecord,
  type MemoryOpPayload,
  type MemoryOpRecord,
  type MemoryStatus,
  type MemoryStorePort,
  type MemoryTombstone,
  type NewMemoryItem,
  type RecoveredMemory,
  type PersistentEvent,
} from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { newId } from './writes.js';

const ITEM = `id, workspace_id AS workspaceId, kind, status, supersedes, source, channel, session_id AS sessionId, source_message_id AS sourceMessageId,
  source_run_id AS sourceRunId, created_at AS createdAt, updated_at AS updatedAt, version`;
const OP = `seq, op_id AS opId, memory_id AS memoryId, workspace_id AS workspaceId, op, payload, state, attempts, last_error AS lastError, created_at AS createdAt`;
const CANDIDATE = `id, workspace_id AS workspaceId, kind, text, quote, source_run_id AS sourceRunId, created_at AS createdAt`;

const SQL = {
  insertItem: `
    INSERT INTO memory_items (id, workspace_id, kind, status, supersedes, source, channel, session_id, source_message_id, source_run_id, created_at, updated_at, text_hash)
    VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${ITEM}`,
  recover: `
    INSERT INTO memory_items (id, workspace_id, kind, status, supersedes, source, created_at, updated_at, text_hash)
    VALUES (?1, ?2, ?3, ?4, ?5, 'recovered', ?6, ?6, ?7) RETURNING ${ITEM}`,
  getItem: `SELECT ${ITEM} FROM memory_items WHERE id = ?`,
  // 走 memory_items_by_workspace
  itemsOf: `SELECT ${ITEM} FROM memory_items WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC`,
  hasActive: `SELECT 1 FROM memory_items WHERE workspace_id = ? AND status = 'active' LIMIT 1`,
  // 走 memory_items_by_text；标忘掉的摘要已清空，墓碑再挡一次
  currentByText: `
    SELECT id FROM memory_items i WHERE workspace_id = ? AND text_hash = ? AND status IN ('active', 'pending')
      AND NOT EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.memory_id = i.id) LIMIT 1`,
  clearTextHash: `UPDATE memory_items SET text_hash = NULL WHERE id = ?`,
  setStatus: `UPDATE memory_items SET status = ?2, updated_at = ?3, version = version + 1 WHERE id = ?1 RETURNING ${ITEM}`,
  removeItem: `DELETE FROM memory_items WHERE id = ? RETURNING ${ITEM}`,
  insertOp: `INSERT INTO memory_ops (op_id, memory_id, workspace_id, op, payload, state, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
  // 走 memory_ops_pending（条件逐字一致）
  pendingOps: `SELECT ${OP} FROM memory_ops WHERE workspace_id = ? AND state = 'pending' ORDER BY seq`,
  // 走 memory_ops_pending；正文摘要清掉：他再说一遍要能另记
  holdWrites: `UPDATE memory_ops SET payload = json_set(payload, '$.held', json('true')) WHERE state = 'pending' AND op <> 'forget' RETURNING memory_id AS id`,
  // 走 memory_ops_pending
  dropWrites: `UPDATE memory_ops SET state = 'dropped', payload = NULL, done_at = ?3 WHERE workspace_id = ?1 AND state = 'pending' AND memory_id = ?2 AND op <> 'forget'`,
  pendingWorkspaces: `SELECT DISTINCT workspace_id AS workspaceId FROM memory_ops WHERE state = 'pending'`,
  finishOp: `UPDATE memory_ops SET state = ?2, payload = NULL, done_at = ?3, attempts = attempts + 1 WHERE seq = ?1`,
  // 没发出去的（unavailable）不算试过
  failOp: `UPDATE memory_ops SET attempts = attempts + (?2 <> 'unavailable'), last_error = ?2 WHERE seq = ?1`,
  tombstone: `INSERT OR IGNORE INTO memory_tombstones (memory_id, workspace_id, forgotten_at, op_id, clean) VALUES (?, ?, ?, ?, ?)`,
  isTombstoned: `SELECT 1 FROM memory_tombstones WHERE memory_id = ?`,
  // 走 memory_tombstones_unclean
  unclean: `SELECT memory_id AS memoryId, workspace_id AS workspaceId, forgotten_at AS forgottenAt, op_id AS opId, clean FROM memory_tombstones WHERE clean = 0`,
  markClean: `UPDATE memory_tombstones SET clean = 1 WHERE memory_id = ?`,
  insertCandidate: `INSERT INTO memory_candidates (id, workspace_id, kind, text, quote, source_run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING ${CANDIDATE}`,
  candidatesOf: `SELECT ${CANDIDATE} FROM memory_candidates WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC`,
  candidatesOfRun: `SELECT ${CANDIDATE} FROM memory_candidates WHERE source_run_id = ? ORDER BY created_at, rowid`,
  getCandidate: `SELECT ${CANDIDATE} FROM memory_candidates WHERE id = ?`,
  removeCandidate: `DELETE FROM memory_candidates WHERE id = ? RETURNING ${CANDIDATE}`,
  pruneCandidates: `DELETE FROM memory_candidates WHERE created_at < ? RETURNING ${CANDIDATE}`,
  removeItemsOf: `DELETE FROM memory_items WHERE workspace_id = ? RETURNING ${ITEM}`,
  removeOpsOf: `DELETE FROM memory_ops WHERE workspace_id = ?`,
  removeCandidatesOf: `DELETE FROM memory_candidates WHERE workspace_id = ? RETURNING ${CANDIDATE}`,
  removeTombstonesOf: `DELETE FROM memory_tombstones WHERE workspace_id = ?`,
} as const;

type OpRow = Omit<MemoryOpRecord, 'payload'> & { payload: string | null };
const toOp = (row: OpRow): MemoryOpRecord => ({ ...row, payload: row.payload === null ? null : (JSON.parse(row.payload) as MemoryOpPayload) });

/** 项目记忆在 PalDock 这边的表（迁移 069）。每次变化发 memory.changed（聚合 ID 是记忆或候选，不带正文）。 */
export class MemoryRepository implements MemoryStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  checkpoint(): void {
    try {
      this.db.all('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // 有别的连接在读、内存库：做不成就算了，下次再做
    }
  }

  getItem(id: string): MemoryItemRecord | undefined {
    return this.db.get<MemoryItemRecord>(SQL.getItem, id);
  }

  itemsOf(workspaceId: string): MemoryItemRecord[] {
    return this.db.all<MemoryItemRecord>(SQL.itemsOf, workspaceId);
  }

  hasActive(workspaceId: string): boolean {
    return this.db.get(SQL.hasActive, workspaceId) !== undefined;
  }

  currentByText(workspaceId: string, textHash: string): string | undefined {
    return this.db.get<{ id: string }>(SQL.currentByText, workspaceId, textHash)?.id;
  }

  enqueueWrite(item: NewMemoryItem, op: { opId: string; payload: Extract<MemoryOpPayload, { op: 'remember' | 'correct' }> }): Change<MemoryItemRecord> {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      const supersedes = op.payload.op === 'correct' ? op.payload.oldMemoryId : null;
      const record = this.db.get<MemoryItemRecord>(
        SQL.insertItem,
        item.id,
        item.workspaceId,
        item.kind,
        supersedes,
        item.source,
        item.channel ?? null,
        item.sessionId ?? null,
        item.sourceMessageId ?? null,
        item.sourceRunId ?? null,
        at,
        at,
        item.textHash ?? null,
      )!;
      this.db.run(SQL.insertOp, op.opId, item.id, item.workspaceId, op.payload.op, JSON.stringify(op.payload), at);
      const events = [this.changed(record.id, record.workspaceId, record.status, false, false)];
      if (supersedes) events.push(...this.setStatusIn(supersedes, 'superseded'));
      return { record, events };
    });
  }

  enqueueForget(workspaceId: string, opId: string, memoryIds: readonly string[]): PersistentEvent[] {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      this.db.run(SQL.insertOp, opId, memoryIds[0]!, workspaceId, 'forget', JSON.stringify({ op: 'forget', memoryIds }), at);
      for (const id of memoryIds) {
        this.db.run(SQL.tombstone, id, workspaceId, at, opId, 0);
        this.db.run(SQL.clearTextHash, id);
      }
      return memoryIds.map((id) => this.changed(id, workspaceId, null, false, false));
    });
  }

  setStatus(id: string, status: MemoryStatus): Change<MemoryItemRecord> {
    return this.db.transaction(() => {
      const row = this.db.get<MemoryItemRecord>(SQL.setStatus, id, status, this.clock.iso());
      if (!row) throw new CodedError('not_found', '这条记忆已经不在了');
      return { record: row, events: [this.changed(row.id, row.workspaceId, row.status, false, false)] };
    });
  }

  removeItems(ids: readonly string[], clean: boolean): PersistentEvent[] {
    return this.db.transaction(() =>
      ids.flatMap((id) => {
        if (clean) this.db.run(SQL.markClean, id);
        const row = this.db.get<MemoryItemRecord>(SQL.removeItem, id);
        return row ? [this.changed(row.id, row.workspaceId, null, false, true)] : [];
      }),
    );
  }

  recover(workspaceId: string, items: readonly RecoveredMemory[]): PersistentEvent[] {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      return items.map((i) => {
        const row = this.db.get<MemoryItemRecord>(SQL.recover, i.id, workspaceId, i.kind, i.status, i.supersedes, at, i.textHash)!;
        return this.changed(row.id, workspaceId, row.status, false, false);
      });
    });
  }

  removeGone(workspaceId: string, ids: readonly string[]): PersistentEvent[] {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      for (const id of ids) this.db.run(SQL.tombstone, id, workspaceId, at, null, 1);
      return this.removeItems(ids, true);
    });
  }

  adoptForgotten(tombstones: readonly MemoryTombstone[]): number {
    return this.db.transaction(() => {
      let shown = 0;
      for (const { memoryId, workspaceId, forgottenAt, opId } of tombstones) {
        if (this.db.run(SQL.tombstone, memoryId, workspaceId, forgottenAt, opId, 0) === 0) continue;
        this.db.run(SQL.dropWrites, workspaceId, memoryId, this.clock.iso());
        this.db.run(SQL.clearTextHash, memoryId);
        if (this.setStatusIn(memoryId, 'unclean').length > 0) shown++;
      }
      return shown;
    });
  }

  pendingOps(workspaceId: string): MemoryOpRecord[] {
    return this.db.all<OpRow>(SQL.pendingOps, workspaceId).map(toOp);
  }

  holdWrites(): void {
    this.db.transaction(() => this.db.all<{ id: string }>(SQL.holdWrites).forEach(({ id }) => this.db.run(SQL.clearTextHash, id)));
  }

  pendingWorkspaces(): string[] {
    return this.db.all<{ workspaceId: string }>(SQL.pendingWorkspaces).map((r) => r.workspaceId);
  }

  finishOp(seq: number, state: 'done' | 'dropped'): void {
    this.db.run(SQL.finishOp, seq, state, this.clock.iso());
  }

  failOp(seq: number, error: string): void {
    this.db.run(SQL.failOp, seq, error.slice(0, 200));
  }

  isTombstoned(memoryId: string): boolean {
    return this.db.get(SQL.isTombstoned, memoryId) !== undefined;
  }

  uncleanTombstones(): MemoryTombstone[] {
    return this.db.all<Omit<MemoryTombstone, 'clean'> & { clean: number }>(SQL.unclean).map((t) => ({ ...t, clean: t.clean === 1 }));
  }

  markClean(memoryIds: readonly string[]): void {
    this.db.transaction(() => memoryIds.forEach((id) => this.db.run(SQL.markClean, id)));
  }

  addCandidate(input: Omit<MemoryCandidateRecord, 'id' | 'createdAt'>): Change<MemoryCandidateRecord> {
    return this.db.transaction(() => {
      const record = this.db.get<MemoryCandidateRecord>(SQL.insertCandidate, newId('memc'), input.workspaceId, input.kind, input.text, input.quote, input.sourceRunId ?? null, this.clock.iso())!;
      return { record, events: [this.changed(record.id, record.workspaceId, null, true, false)] };
    });
  }

  candidatesOf(workspaceId: string): MemoryCandidateRecord[] {
    return this.db.all<MemoryCandidateRecord>(SQL.candidatesOf, workspaceId);
  }

  candidatesOfRun(runId: string): MemoryCandidateRecord[] {
    return this.db.all<MemoryCandidateRecord>(SQL.candidatesOfRun, runId);
  }

  getCandidate(id: string): MemoryCandidateRecord | undefined {
    return this.db.get<MemoryCandidateRecord>(SQL.getCandidate, id);
  }

  removeCandidate(id: string): PersistentEvent[] {
    return this.db.transaction(() => {
      const row = this.db.get<MemoryCandidateRecord>(SQL.removeCandidate, id);
      return row ? [this.changed(row.id, row.workspaceId, null, true, true)] : [];
    });
  }

  pruneCandidates(before: string): { count: number; events: PersistentEvent[] } {
    return this.db.transaction(() => {
      const events = this.db.all<MemoryCandidateRecord>(SQL.pruneCandidates, before).map((r) => this.changed(r.id, r.workspaceId, null, true, true));
      return { count: events.length, events };
    });
  }

  removeWorkspace(workspaceId: string): { count: number; events: PersistentEvent[] } {
    return this.db.transaction(() => {
      const items = this.db.all<MemoryItemRecord>(SQL.removeItemsOf, workspaceId).map((r) => this.changed(r.id, workspaceId, null, false, true));
      const candidates = this.db.all<MemoryCandidateRecord>(SQL.removeCandidatesOf, workspaceId).map((r) => this.changed(r.id, workspaceId, null, true, true));
      this.db.run(SQL.removeOpsOf, workspaceId);
      this.db.run(SQL.removeTombstonesOf, workspaceId);
      this.db.run(SQL.tombstone, `workspace:${workspaceId}`, workspaceId, this.clock.iso(), null, 1);
      return { count: items.length, events: [...items, ...candidates] };
    });
  }

  private setStatusIn(id: string, status: MemoryStatus): PersistentEvent[] {
    const row = this.db.get<MemoryItemRecord>(SQL.setStatus, id, status, this.clock.iso());
    return row ? [this.changed(row.id, row.workspaceId, row.status, false, false)] : [];
  }

  private changed(id: string, workspaceId: string, status: MemoryStatus | null, candidate: boolean, removed: boolean): PersistentEvent {
    return this.events.append(id, { type: 'memory.changed', payload: { workspaceId, status, candidate, removed } });
  }
}
