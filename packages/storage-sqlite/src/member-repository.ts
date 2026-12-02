import type { Change, MemberStep, MemberStorePort, TaskMemberRecord } from '@paldock/contracts';
import type { EventLog } from './event-log.js';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import { newId } from './writes.js';

const COLS = `id, task_id AS taskId, role, seq, custom_name AS customName, run_mode AS runMode, created_at AS createdAt`;

const SQL = {
  // 序号接着同一任务同角色的最大序号排（唯一约束的索引覆盖 task_id, role）
  create: `
    INSERT INTO task_members (id, task_id, role, seq, created_at)
    VALUES (?1, ?2, ?3, (SELECT coalesce(max(seq), 0) + 1 FROM task_members WHERE task_id = ?2 AND role = ?3), ?4)
    RETURNING ${COLS}`,
  first: `SELECT ${COLS} FROM task_members WHERE task_id = ? AND role = ? AND seq = 1`,
  get: `SELECT ${COLS} FROM task_members WHERE id = ?`,
  ofTask: `SELECT ${COLS} FROM task_members WHERE task_id = ? ORDER BY role, seq`,
  // 归属定下就不改：已有就跳过
  assign: `INSERT INTO member_steps (task_id, node_key, member_id, assigned_at) VALUES (?, ?, ?, ?) ON CONFLICT (task_id, node_key) DO NOTHING`,
  steps: `SELECT node_key AS nodeKey, member_id AS memberId FROM member_steps WHERE task_id = ?`,
  rename: `UPDATE task_members SET custom_name = ?2 WHERE id = ?1 RETURNING ${COLS}`,
} as const;

/** 任务群成员（AU-04）。 */
export class MemberRepository implements MemberStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  create(taskId: string, role: string): TaskMemberRecord {
    return this.db.get<TaskMemberRecord>(SQL.create, newId('mem'), taskId, role, this.clock.iso())!;
  }

  ensureRole(taskId: string, role: string): TaskMemberRecord {
    return this.db.transaction(() => this.db.get<TaskMemberRecord>(SQL.first, taskId, role) ?? this.create(taskId, role));
  }

  get(memberId: string): TaskMemberRecord | undefined {
    return this.db.get<TaskMemberRecord>(SQL.get, memberId);
  }

  ofTask(taskId: string): TaskMemberRecord[] {
    return this.db.all<TaskMemberRecord>(SQL.ofTask, taskId);
  }

  assign(taskId: string, nodeKey: string, memberId: string): void {
    this.db.run(SQL.assign, taskId, nodeKey, memberId, this.clock.iso());
  }

  steps(taskId: string): MemberStep[] {
    return this.db.all<MemberStep>(SQL.steps, taskId);
  }

  rename(memberId: string, name: string | null): Change<TaskMemberRecord> | undefined {
    return this.db.transaction(() => {
      const record = this.db.get<TaskMemberRecord>(SQL.rename, memberId, name?.trim().slice(0, 40) || null);
      return record && { record, events: [this.events.append(record.taskId, { type: 'task.member_renamed', payload: { memberId } })] };
    });
  }
}
