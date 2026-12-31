import {
  CodedError,
  type Change,
  type NewTodo,
  type NewTodoTrigger,
  type PersistentEvent,
  type TodoExport,
  type TodoFireAdvance,
  type TodoFireRecord,
  type TodoMissed,
  type TodoPatch,
  type TodoRecord,
  type TodoRecurrence,
  type TodoStorePort,
  type TodoTriggerRecord,
} from '@paldock/contracts';
import type { SQLInputValue } from 'node:sqlite';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { newId } from './writes.js';

const COLS = `id, workspace_id AS workspaceId, title, note, planned_on AS plannedOn, due_at AS dueAt, importance, pinned_rank AS pinnedRank, status,
  needs_confirm AS needsConfirm, notify, next_step AS nextStep, waiting_on AS waitingOn, linked_task_id AS linkedTaskId, source,
  source_message_id AS sourceMessageId, origin_conversation_id AS originConversationId, postponed_from AS postponedFrom,
  created_at AS createdAt, updated_at AS updatedAt, done_at AS doneAt, version`;
const TRIGGER_COLS = `id, todo_id AS todoId, kind, fire_at AS fireAt, rule, active_from AS activeFrom, active_to AS activeTo, next_fire_at AS nextFireAt,
  last_fired_at AS lastFiredAt, snoozed_until AS snoozedUntil, created_at AS createdAt, updated_at AS updatedAt`;
const FIRE_COLS = `trigger_id AS triggerId, fire_at AS fireAt, todo_id AS todoId, status, created_at AS createdAt, delivered_at AS deliveredAt`;
const OPEN = `status NOT IN ('done', 'cancelled')`;

/** TodoPatch 的字段 → 列名（只有这些能改）。 */
const PATCH_COLUMNS: Record<keyof TodoPatch, string> = {
  title: 'title',
  note: 'note',
  plannedOn: 'planned_on',
  dueAt: 'due_at',
  importance: 'importance',
  pinnedRank: 'pinned_rank',
  status: 'status',
  needsConfirm: 'needs_confirm',
  notify: 'notify',
  nextStep: 'next_step',
  waitingOn: 'waiting_on',
  linkedTaskId: 'linked_task_id',
  postponedFrom: 'postponed_from',
  workspaceId: 'workspace_id',
};

/** 不给上界时用：比任何 ISO 时刻都大。 */
const MAX_TIME = '9999';

const SQL = {
  insert: `
    INSERT INTO todos (id, workspace_id, title, note, planned_on, due_at, importance, notify, needs_confirm, next_step, waiting_on, linked_task_id,
                       source, source_message_id, origin_conversation_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COLS}`,
  get: `SELECT ${COLS} FROM todos WHERE id = ?`,
  // 走 todos_by_workspace
  openOf: `SELECT ${COLS} FROM todos WHERE workspace_id = ? AND ${OPEN} ORDER BY created_at`,
  allOpen: `SELECT ${COLS} FROM todos WHERE ${OPEN} ORDER BY created_at`,
  // 走 todos_by_task（条件逐字一致）
  ofTask: `SELECT ${COLS} FROM todos WHERE linked_task_id = ? AND linked_task_id IS NOT NULL ORDER BY created_at`,
  remove: `DELETE FROM todos WHERE id = ? RETURNING ${COLS}`,
  // 稍后提醒改过的时刻（snoozed_until）留着：重新打开时按它接回
  stopTriggers: `UPDATE todo_triggers SET next_fire_at = NULL, updated_at = ? WHERE todo_id = ? AND next_fire_at IS NOT NULL`,
  triggersOf: `SELECT ${TRIGGER_COLS} FROM todo_triggers WHERE todo_id = ? ORDER BY created_at, id`,
  insertTrigger: `
    INSERT INTO todo_triggers (id, todo_id, kind, fire_at, rule, active_from, active_to, next_fire_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${TRIGGER_COLS}`,
  snooze: `UPDATE todo_triggers SET snoozed_until = ?2, next_fire_at = ?2, updated_at = ?3 WHERE id = ?1 RETURNING ${TRIGGER_COLS}`,
  dropOnce: `DELETE FROM todo_triggers WHERE todo_id = ? AND kind = 'once' AND NOT EXISTS (SELECT 1 FROM todo_fires WHERE trigger_id = todo_triggers.id)`,
  stopOnce: `UPDATE todo_triggers SET next_fire_at = NULL, snoozed_until = NULL, updated_at = ? WHERE todo_id = ? AND kind = 'once'`,
  setRule: `UPDATE todo_triggers SET rule = ?2, next_fire_at = ?3, snoozed_until = NULL, updated_at = ?4 WHERE id = ?1`,
  // 走 todo_triggers_due（条件逐字一致）
  dueTriggers: `SELECT ${TRIGGER_COLS} FROM todo_triggers WHERE next_fire_at IS NOT NULL AND next_fire_at <= ? ORDER BY next_fire_at`,
  // 推进：这一次已经记过（主键冲突）就不动
  recordFire: `INSERT OR IGNORE INTO todo_fires (trigger_id, fire_at, todo_id, status, created_at) SELECT id, ?2, todo_id, ?3, ?4 FROM todo_triggers WHERE id = ?1`,
  advance: `UPDATE todo_triggers SET next_fire_at = ?2, snoozed_until = NULL, last_fired_at = coalesce(?3, last_fired_at), updated_at = ?4 WHERE id = ?1`,
  // 走 todo_fires_open（条件逐字一致）
  pendingFires: `SELECT ${FIRE_COLS} FROM todo_fires WHERE status IN ('pending', 'missed') AND status = 'pending' ORDER BY fire_at`,
  missedFires: `SELECT ${FIRE_COLS} FROM todo_fires WHERE status IN ('pending', 'missed') AND status = 'missed' ORDER BY fire_at`,
  markFire: `UPDATE todo_fires SET status = ?3, delivered_at = ?4 WHERE trigger_id = ?1 AND fire_at = ?2 AND status IN ('pending', 'missed')`,
  fire: `SELECT ${FIRE_COLS} FROM todo_fires WHERE trigger_id = ? AND fire_at = ?`,
  missFire: `UPDATE todo_fires SET status = 'missed', delivered_at = NULL WHERE trigger_id = ? AND fire_at = ? AND status = 'delivered'`,
  pruneFires: `DELETE FROM todo_fires WHERE status IN ('delivered', 'summarized') AND created_at < ?`,
  // 走 todos_by_planned 的 status 前缀；了结的个人待办一年也就几千条
  closedSince: `SELECT ${COLS} FROM todos WHERE status IN ('done', 'cancelled') AND done_at >= ? ORDER BY done_at DESC LIMIT ?`,
  // 到点记录过 30 天就清（pruneFires），整表不大
  missedSince: `
    SELECT todo_id AS todoId, COUNT(*) AS count, MAX(fire_at) AS lastAt FROM todo_fires
    WHERE status IN ('missed', 'summarized') AND fire_at >= ?1 AND fire_at <= ?2 GROUP BY todo_id ORDER BY lastAt DESC`,
  dayPlan: `SELECT todo_id AS todoId, rank FROM day_plans WHERE date = ?`,
  // 导出、清除（P5-00，监督 12-18 G3）
  exportTodos: `SELECT ${COLS} FROM todos ORDER BY created_at, id`,
  exportTriggers: `SELECT ${TRIGGER_COLS} FROM todo_triggers ORDER BY created_at, id`,
  exportDayPlans: `SELECT date, todo_id AS todoId, rank FROM day_plans ORDER BY date, rank`,
  removeOf: `DELETE FROM todos WHERE workspace_id = ? RETURNING ${COLS}`,
  countByWorkspace: `SELECT workspace_id AS workspaceId, count(*) AS n FROM todos GROUP BY workspace_id`,
  clearDayPlan: `DELETE FROM day_plans WHERE date = ?`,
  insertDayPlan: `INSERT INTO day_plans (date, todo_id, rank) VALUES (?, ?, ?)`,
} as const;

type Row = Omit<TodoRecord, 'needsConfirm'> & { needsConfirm: number };
const toRecord = (row: Row): TodoRecord => ({ ...row, needsConfirm: row.needsConfirm === 1 });
type TriggerRow = Omit<TodoTriggerRecord, 'rule'> & { rule: string | null };
const toTrigger = (row: TriggerRow): TodoTriggerRecord => ({ ...row, rule: row.rule === null ? null : (JSON.parse(row.rule) as TodoTriggerRecord['rule']) });
const asColumn = (value: TodoPatch[keyof TodoPatch]): SQLInputValue => (typeof value === 'boolean' ? Number(value) : (value ?? null));

/** 待办、提醒、到点记录、今日次序（迁移 067）。待办的每次变化发 todo.changed，到点交出去发 todo.reminded（聚合 ID 都是待办）。 */
export class TodoRepository implements TodoStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  create(input: NewTodo, trigger: NewTodoTrigger | null): Change<TodoRecord> {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      const row = this.db.get<Row>(
        SQL.insert,
        newId('todo'),
        input.workspaceId,
        input.title,
        input.note ?? null,
        input.plannedOn ?? null,
        input.dueAt ?? null,
        input.importance ?? 2,
        input.notify ?? 'me',
        Number(input.needsConfirm ?? true),
        input.nextStep ?? null,
        input.waitingOn ?? null,
        input.linkedTaskId ?? null,
        input.source,
        input.sourceMessageId ?? null,
        input.originConversationId ?? null,
        at,
        at,
      )!;
      const record = toRecord(row);
      if (trigger) this.addTrigger(record.id, trigger);
      return { record, events: [this.changed(record, false)] };
    });
  }

  get(id: string): TodoRecord | undefined {
    const row = this.db.get<Row>(SQL.get, id);
    return row && toRecord(row);
  }

  openOf(workspaceId: string): TodoRecord[] {
    return this.db.all<Row>(SQL.openOf, workspaceId).map(toRecord);
  }

  allOpen(): TodoRecord[] {
    return this.db.all<Row>(SQL.allOpen).map(toRecord);
  }

  ofTask(taskId: string): TodoRecord[] {
    return this.db.all<Row>(SQL.ofTask, taskId).map(toRecord);
  }

  update(id: string, expectedVersion: number, patch: TodoPatch): Change<TodoRecord> {
    const keys = (Object.keys(patch) as (keyof TodoPatch)[]).filter((k) => patch[k] !== undefined);
    return this.db.transaction(() => {
      const at = this.clock.iso();
      const sets = keys.map((k, i) => `${PATCH_COLUMNS[k]} = ?${i + 4}`);
      // done_at 跟着状态走：改成完成、取消时写，重新打开时清
      // （SET 里读到的 status 是旧值，所以按传进来的新状态判）
      const doneAt = patch.status === undefined ? '' : `, done_at = CASE WHEN ?${keys.indexOf('status') + 4} IN ('done', 'cancelled') THEN ?3 ELSE NULL END`;
      const sql = `UPDATE todos SET ${[...sets, 'updated_at = ?3', 'version = version + 1'].join(', ')}${doneAt} WHERE id = ?1 AND version = ?2 RETURNING ${COLS}`;
      const row = this.db.get<Row>(sql, id, expectedVersion, at, ...keys.map((k) => asColumn(patch[k])));
      if (!row) throw new CodedError('conflict', '这条待办刚被改过，请刷新');
      const record = toRecord(row);
      if (record.status === 'done' || record.status === 'cancelled') this.db.run(SQL.stopTriggers, at, id);
      return { record, events: [this.changed(record, false)] };
    });
  }

  remove(id: string): Change<TodoRecord> {
    return this.db.transaction(() => {
      const row = this.db.get<Row>(SQL.remove, id);
      if (!row) throw new CodedError('not_found', '这条待办已经不在了');
      const record = toRecord(row);
      return { record, events: [this.changed(record, true)] };
    });
  }

  triggersOf(todoId: string): TodoTriggerRecord[] {
    return this.db.all<TriggerRow>(SQL.triggersOf, todoId).map(toTrigger);
  }

  addTrigger(todoId: string, input: NewTodoTrigger): TodoTriggerRecord {
    const at = this.clock.iso();
    const rule = input.rule === null ? null : JSON.stringify(input.rule);
    return toTrigger(this.db.get<TriggerRow>(SQL.insertTrigger, newId('trg'), todoId, input.kind, input.fireAt, rule, input.activeFrom ?? null, input.activeTo ?? null, input.nextFireAt, at, at)!);
  }

  snooze(triggerId: string, until: string): TodoTriggerRecord {
    const row = this.db.get<TriggerRow>(SQL.snooze, triggerId, until, this.clock.iso());
    if (!row) throw new CodedError('not_found', '这条提醒已经不在了');
    return toTrigger(row);
  }

  remindAgain(todoId: string, at: string): Change<TodoTriggerRecord> {
    return this.db.transaction(() => {
      const todo = this.get(todoId);
      if (!todo) throw new CodedError('not_found', '这条待办已经不在了');
      // 只动一次性的：周期那条照旧按它的规则响（监督 12-18 定稿意见）
      const once = this.triggersOf(todoId).filter((t) => t.kind === 'once');
      const trigger = once.find((t) => t.nextFireAt !== null) ?? once[0];
      const record = trigger ? this.snooze(trigger.id, at) : this.addTrigger(todoId, { kind: 'once', fireAt: at, rule: null, nextFireAt: at });
      return { record, events: [this.changed(todo, false)] };
    });
  }

  resetReminders(todoId: string, repeat: { rule: TodoRecurrence; nextFireAt: string } | null): Change<TodoRecord> {
    return this.db.transaction(() => {
      const todo = this.get(todoId);
      if (!todo) throw new CodedError('not_found', '这条待办已经不在了');
      const at = this.clock.iso();
      this.db.run(SQL.dropOnce, todoId);
      this.db.run(SQL.stopOnce, at, todoId);
      if (repeat) {
        const recurring = this.triggersOf(todoId).filter((t) => t.kind === 'recurring');
        const current = recurring.find((t) => t.nextFireAt !== null) ?? recurring[0];
        if (current) this.db.run(SQL.setRule, current.id, JSON.stringify(repeat.rule), repeat.nextFireAt, at);
        else this.addTrigger(todoId, { kind: 'recurring', fireAt: null, ...repeat });
      }
      return { record: todo, events: [this.changed(todo, false)] };
    });
  }

  reschedule(triggerId: string, next: string | null): Change<TodoTriggerRecord> {
    return this.db.transaction(() => {
      this.advance({ triggerId, fireAt: null, status: 'pending', nextFireAt: next });
      const record = this.db.get<TriggerRow>(`SELECT ${TRIGGER_COLS} FROM todo_triggers WHERE id = ?`, triggerId);
      if (!record) throw new CodedError('not_found', '这条提醒已经不在了');
      const trigger = toTrigger(record);
      return { record: trigger, events: [this.changed(this.get(trigger.todoId)!, false)] };
    });
  }

  dueTriggers(at: string): TodoTriggerRecord[] {
    return this.db.all<TriggerRow>(SQL.dueTriggers, at).map(toTrigger);
  }

  advance(step: TodoFireAdvance): void {
    this.db.transaction(() => {
      const at = this.clock.iso();
      if (step.fireAt !== null) this.db.run(SQL.recordFire, step.triggerId, step.fireAt, step.status, at);
      this.db.run(SQL.advance, step.triggerId, step.nextFireAt, step.status === 'pending' ? step.fireAt : null, at);
    });
  }

  pendingFires(): TodoFireRecord[] {
    return this.db.all<TodoFireRecord>(SQL.pendingFires);
  }

  missedFires(): TodoFireRecord[] {
    return this.db.all<TodoFireRecord>(SQL.missedFires);
  }

  fire(triggerId: string, fireAt: string): TodoFireRecord | undefined {
    return this.db.get<TodoFireRecord>(SQL.fire, triggerId, fireAt);
  }

  missFire(triggerId: string, fireAt: string): boolean {
    return this.db.run(SQL.missFire, triggerId, fireAt) > 0;
  }

  markFires(fires: Pick<TodoFireRecord, 'triggerId' | 'fireAt'>[], status: 'delivered' | 'summarized'): PersistentEvent[] {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      const events: PersistentEvent[] = [];
      for (const f of fires) {
        if (this.db.run(SQL.markFire, f.triggerId, f.fireAt, status, at) === 0 || status !== 'delivered') continue;
        const todoId = this.db.get<{ todoId: string }>(`SELECT todo_id AS todoId FROM todo_fires WHERE trigger_id = ? AND fire_at = ?`, f.triggerId, f.fireAt)!.todoId;
        events.push(this.events.append(todoId, { type: 'todo.reminded', payload: { triggerId: f.triggerId, fireAt: f.fireAt } }));
      }
      return events;
    });
  }

  dayPlan(date: string): Map<string, number> {
    return new Map(this.db.all<{ todoId: string; rank: number }>(SQL.dayPlan, date).map((r) => [r.todoId, r.rank]));
  }

  setDayPlan(date: string, order: string[]): PersistentEvent[] {
    return this.db.transaction(() => {
      this.db.run(SQL.clearDayPlan, date);
      order.forEach((todoId, i) => this.db.run(SQL.insertDayPlan, date, todoId, i + 1));
      return order.flatMap((todoId) => {
        const todo = this.get(todoId);
        return todo ? [this.changed(todo, false)] : [];
      });
    });
  }

  pruneFires(before: string): number {
    return this.db.run(SQL.pruneFires, before);
  }

  closedSince(since: string, limit: number): TodoRecord[] {
    return this.db.all<Row>(SQL.closedSince, since, limit).map(toRecord);
  }

  missedSince(since: string, until = MAX_TIME): TodoMissed[] {
    return this.db.all<TodoMissed>(SQL.missedSince, since, until);
  }

  exportRows(): TodoExport {
    return {
      todos: this.db.all<Row>(SQL.exportTodos).map(toRecord),
      triggers: this.db.all<TriggerRow>(SQL.exportTriggers).map(toTrigger),
      dayPlans: this.db.all<TodoExport['dayPlans'][number]>(SQL.exportDayPlans),
    };
  }

  removeAllOf(workspaceId: string): { count: number; events: PersistentEvent[] } {
    return this.db.transaction(() => {
      const rows = this.db.all<Row>(SQL.removeOf, workspaceId);
      return { count: rows.length, events: rows.map((row) => this.changed(toRecord(row), true)) };
    });
  }

  countByWorkspace(): Map<string, number> {
    return new Map(this.db.all<{ workspaceId: string; n: number }>(SQL.countByWorkspace).map((r) => [r.workspaceId, r.n]));
  }

  private changed(record: TodoRecord, removed: boolean) {
    return this.events.append(record.id, { type: 'todo.changed', payload: { workspaceId: record.workspaceId, status: record.status, removed } });
  }
}
