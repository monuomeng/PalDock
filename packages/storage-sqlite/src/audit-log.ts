import type { AuditEntry, AuditPort } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';

const INSERT = `INSERT INTO audit_log (at, actor, action, target, result) VALUES (?, ?, ?, ?, ?)`;
/** 0.6.0 以前，按他的话定的审批记着引用的那一句；截断过的解不开，整条换掉。现在只记消息编号。走索引 audit_by_actor。 */
const QUOTES = `
  UPDATE audit_log SET result = CASE WHEN json_valid(result) THEN json_remove(result, '$.quote') ELSE '{}' END
   WHERE actor >= 'run:' AND actor < 'run;' AND action = 'approval.conversation'
     AND CASE WHEN json_valid(result) THEN json_extract(result, '$.quote') IS NOT NULL ELSE result <> '{}' END`;
export const forgetQuotes = (db: Database): void => void db.run(QUOTES);

/** 只追加的审计日志；不放参数正文，只记谁、做了什么、对象和结果。 */
export class AuditLog implements AuditPort {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  append(actor: string, action: string, target: string | null, result: string): void {
    this.db.run(INSERT, this.clock.iso(), actor, action, target, result.slice(0, 500));
  }

  forgetQuotes(): void {
    forgetQuotes(this.db);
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
