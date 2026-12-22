import type { AuditEntry, AuditPort } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';

const INSERT = `INSERT INTO audit_log (at, actor, action, target, result) VALUES (?, ?, ?, ?, ?)`;

/** 只追加的审计日志；不放参数正文，只记谁、做了什么、对象和结果。 */
export class AuditLog implements AuditPort {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  append(actor: string, action: string, target: string | null, result: string): void {
    this.db.run(INSERT, this.clock.iso(), actor, action, target, result.slice(0, 500));
  }

  // 走索引 audit_by_actor
  ofActor(actor: string, action: string, limit = 200): AuditEntry[] {
    return this.db.all<AuditEntry>(`SELECT at, target, result FROM audit_log WHERE actor = ? AND action = ? ORDER BY id LIMIT ?`, actor, action, limit);
  }

  // 走索引 audit_by_actor
  ofTarget(actor: string, actions: readonly string[], target: string, since: string, limit = 200): (AuditEntry & { id: number; action: string })[] {
    if (actions.length === 0) return [];
    const marks = actions.map(() => '?').join(', ');
    return this.db.all<AuditEntry & { id: number; action: string }>(
      `SELECT id, at, action, target, result FROM audit_log WHERE actor = ? AND action IN (${marks}) AND target = ? AND at >= ? ORDER BY id DESC LIMIT ?`,
      actor,
      ...actions,
      target,
      since,
      limit,
    );
  }
}
