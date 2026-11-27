import type { AgentRequestRecord, AgentRequestStorePort, Change, PersistentEvent } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { newId } from './writes.js';

const COLS = `id, task_id AS taskId, subtask_id AS subtaskId, run_id AS runId, from_role AS fromRole, body, status, answer,
  answered_by_run AS answeredByRun, escalated_at AS escalatedAt, escalation, created_at AS createdAt, answered_at AS answeredAt`;

const SQL = {
  insert: `
    INSERT INTO agent_requests (id, task_id, subtask_id, run_id, from_role, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    RETURNING ${COLS}`,
  get: `SELECT ${COLS} FROM agent_requests WHERE id = ?`,
  answer: `
    UPDATE agent_requests SET status = 'answered', answer = ?2, answered_by_run = ?3, answered_at = ?4
     WHERE id = ?1 AND status = 'open'
    RETURNING ${COLS}`,
  escalate: `
    UPDATE agent_requests SET escalated_at = ?3, escalation = ?2
     WHERE id = ?1 AND status = 'open' AND escalated_at IS NULL
    RETURNING ${COLS}`,
  cancel: `
    UPDATE agent_requests SET status = 'cancelled', answer = ?2, answered_at = ?3
     WHERE task_id = ?1 AND status = 'open'
    RETURNING id`,
  ofSubtask: `SELECT ${COLS} FROM agent_requests WHERE subtask_id = ? ORDER BY created_at, id`,
} as const;

/** 助手之间的请示（P4-16）：原话进、原话出，只回一次。 */
export class AgentRequestRepository implements AgentRequestStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  create(input: Pick<AgentRequestRecord, 'taskId' | 'subtaskId' | 'runId' | 'fromRole' | 'body'>): Change<AgentRequestRecord> {
    return this.db.transaction(() => {
      // 编号短一些，方便在原话里引用（R- 加 8 位）
      const id = `R-${newId('').slice(1, 9)}`;
      const record = this.db.get<AgentRequestRecord>(SQL.insert, id, input.taskId, input.subtaskId, input.runId, input.fromRole, input.body, this.clock.iso())!;
      return { record, events: [this.events.append(id, { type: 'agent_request.created', payload: { taskId: input.taskId, runId: input.runId } })] };
    });
  }

  get(id: string): AgentRequestRecord | undefined {
    return this.db.get<AgentRequestRecord>(SQL.get, id);
  }

  answer(id: string, answer: string, byRun: string | null): Change<AgentRequestRecord> | undefined {
    return this.db.transaction(() => {
      const record = this.db.get<AgentRequestRecord>(SQL.answer, id, answer, byRun, this.clock.iso());
      return record ? { record, events: [this.events.append(id, { type: 'agent_request.closed', payload: { status: 'answered' } })] } : undefined;
    });
  }

  escalate(id: string, question: string): Change<AgentRequestRecord> | undefined {
    return this.db.transaction(() => {
      const record = this.db.get<AgentRequestRecord>(SQL.escalate, id, question, this.clock.iso());
      return record ? { record, events: [this.events.append(id, { type: 'agent_request.escalated', payload: { taskId: record.taskId } })] } : undefined;
    });
  }

  cancelOfTask(taskId: string, reason: string): PersistentEvent[] {
    return this.db.transaction(() =>
      this.db.all<{ id: string }>(SQL.cancel, taskId, reason, this.clock.iso()).map((r) => this.events.append(r.id, { type: 'agent_request.closed', payload: { status: 'cancelled' } })),
    );
  }

  ofSubtask(subtaskId: string): AgentRequestRecord[] {
    return this.db.all<AgentRequestRecord>(SQL.ofSubtask, subtaskId);
  }
}
