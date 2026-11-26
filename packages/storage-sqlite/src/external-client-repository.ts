import type { ExternalClientRecord, ExternalClientStorePort } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import { newId } from './writes.js';

const COLUMNS = `id, name, workspace_ids AS workspaceIds, session_id AS sessionId, created_at AS createdAt, revoked_at AS revokedAt, last_used_at AS lastUsedAt`;
type Row = Omit<ExternalClientRecord, 'workspaceIds'> & { workspaceIds: string };
const toRecord = (row: Row): ExternalClientRecord => ({ ...row, workspaceIds: JSON.parse(row.workspaceIds) as string[] });

const SQL = {
  insert: `INSERT INTO external_clients (id, name, token_hash, workspace_ids, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`,
  list: `SELECT ${COLUMNS} FROM external_clients ORDER BY created_at DESC`,
  // token_hash 的唯一索引
  byHash: `SELECT ${COLUMNS} FROM external_clients WHERE token_hash = ? AND revoked_at IS NULL`,
  revoke: `UPDATE external_clients SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`,
  touch: `UPDATE external_clients SET last_used_at = ? WHERE id = ?`,
} as const;

/** 对外 MCP 接口的客户端令牌（试验）：只存哈希。 */
export class ExternalClientRepository implements ExternalClientStorePort {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  create({ name, tokenHash, workspaceIds, sessionId = null }: { name: string; tokenHash: string; workspaceIds: string[]; sessionId?: string | null }): ExternalClientRecord {
    return toRecord(this.db.get<Row>(SQL.insert, newId('ext'), name, tokenHash, JSON.stringify(workspaceIds), sessionId, this.clock.iso())!);
  }

  list(): ExternalClientRecord[] {
    return this.db.all<Row>(SQL.list).map(toRecord);
  }

  byTokenHash(tokenHash: string): ExternalClientRecord | undefined {
    const row = this.db.get<Row>(SQL.byHash, tokenHash);
    return row && toRecord(row);
  }

  revoke(id: string): boolean {
    return this.db.run(SQL.revoke, this.clock.iso(), id) > 0;
  }

  touch(id: string): void {
    this.db.run(SQL.touch, this.clock.iso(), id);
  }
}
