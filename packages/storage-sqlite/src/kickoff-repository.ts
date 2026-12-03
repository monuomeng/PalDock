import {
  CodedError,
  OPEN_KICKOFF,
  type Change,
  type KickoffMemberRecord,
  type KickoffMemberStatus,
  type KickoffQuestionRecord,
  type KickoffRecord,
  type KickoffStatus,
  type KickoffStorePort,
} from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { newId } from './writes.js';

const COLS = `id, task_id AS taskId, plan_id AS planId, status, held, brief, notice_id AS noticeId, note, version, created_at AS createdAt, updated_at AS updatedAt`;
const MEMBER_COLS = `kickoff_id AS kickoffId, role, subtask_id AS subtaskId, run_id AS runId, status, reason, updated_at AS updatedAt`;
const QUESTION_COLS = `id, kickoff_id AS kickoffId, role, body, answer, answered_by AS answeredBy, ask_user AS askUser, later, created_at AS createdAt`;
const OPEN = OPEN_KICKOFF.map((s) => `'${s}'`).join(', ');

type Row = Omit<KickoffRecord, 'held'> & { held: string };
type QuestionRow = Omit<KickoffQuestionRecord, 'askUser' | 'later'> & { askUser: number; later: number };

const SQL = {
  insert: `INSERT INTO kickoffs (id, task_id, plan_id, status, held, created_at, updated_at) VALUES (?, ?, ?, 'asking', ?, ?, ?) RETURNING ${COLS}`,
  insertMember: `INSERT INTO kickoff_members (kickoff_id, role, subtask_id, status, updated_at) VALUES (?, ?, ?, 'pending', ?)`,
  get: `SELECT ${COLS} FROM kickoffs WHERE id = ?`,
  // 走 kickoffs_by_task 倒序
  latestOfTask: `SELECT ${COLS} FROM kickoffs WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  // 走 kickoffs_open
  open: `SELECT ${COLS} FROM kickoffs WHERE status IN (${OPEN}) ORDER BY created_at`,
  // 走 kickoffs_by_task，held 是这次挂起的几个子任务
  holding: `
    SELECT ${COLS} FROM kickoffs k
     WHERE k.task_id = ? AND k.status IN (${OPEN}) AND EXISTS (SELECT 1 FROM json_each(k.held) WHERE value = ?)
     LIMIT 1`,
  // 同上，不管状态，取最近的
  heldBy: `
    SELECT ${COLS} FROM kickoffs k
     WHERE k.task_id = ? AND EXISTS (SELECT 1 FROM json_each(k.held) WHERE value = ?)
     ORDER BY k.created_at DESC, k.rowid DESC LIMIT 1`,
  // 主键前缀
  members: `SELECT ${MEMBER_COLS} FROM kickoff_members WHERE kickoff_id = ? ORDER BY rowid`,
  member: `SELECT ${MEMBER_COLS} FROM kickoff_members WHERE kickoff_id = ? AND role = ?`,
  // 走 kickoff_members_by_run
  memberOfRun: `SELECT ${MEMBER_COLS} FROM kickoff_members WHERE run_id = ?`,
  setMember: `UPDATE kickoff_members SET status = ?3, run_id = coalesce(?4, run_id), reason = ?5, updated_at = ?6 WHERE kickoff_id = ?1 AND role = ?2`,
  insertQuestion: `INSERT INTO kickoff_questions (kickoff_id, role, body, created_at) VALUES (?, ?, ?, ?) RETURNING ${QUESTION_COLS}`,
  // 走 kickoff_questions_by_kickoff
  questions: `SELECT ${QUESTION_COLS} FROM kickoff_questions WHERE kickoff_id = ? ORDER BY id`,
  answer: `UPDATE kickoff_questions SET answer = ?2, answered_by = ?3, ask_user = ?4, later = ?5 WHERE id = ?1`,
  setStatus: `
    UPDATE kickoffs SET status = ?3, brief = coalesce(?4, brief), notice_id = coalesce(?5, notice_id), note = coalesce(?6, note),
      version = version + 1, updated_at = ?7
     WHERE id = ?1 AND version = ?2`,
} as const;

const toRecord = (row: Row): KickoffRecord => ({ ...row, held: JSON.parse(row.held) as string[] });
const toQuestion = (row: QuestionRow): KickoffQuestionRecord => ({ ...row, askUser: row.askUser === 1, later: row.later === 1 });

/** 开工会（AU-13）：每次状态变化发 kickoff.changed（聚合 ID 是开工会，带任务 ID），界面和渠道据此刷新。 */
export class KickoffRepository implements KickoffStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  create(input: { taskId: string; planId: string; held: readonly string[]; members: readonly { role: string; subtaskId: string }[] }): Change<KickoffRecord> {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      const record = toRecord(this.db.get<Row>(SQL.insert, newId('kick'), input.taskId, input.planId, JSON.stringify(input.held), at, at)!);
      for (const m of input.members) this.db.run(SQL.insertMember, record.id, m.role, m.subtaskId, at);
      return { record, events: [this.changed(record)] };
    });
  }

  get(id: string): KickoffRecord | undefined {
    const row = this.db.get<Row>(SQL.get, id);
    return row && toRecord(row);
  }

  latestOfTask(taskId: string): KickoffRecord | undefined {
    const row = this.db.get<Row>(SQL.latestOfTask, taskId);
    return row && toRecord(row);
  }

  open(): KickoffRecord[] {
    return this.db.all<Row>(SQL.open).map(toRecord);
  }

  holding(taskId: string, subtaskId: string): KickoffRecord | undefined {
    const row = this.db.get<Row>(SQL.holding, taskId, subtaskId);
    return row && toRecord(row);
  }

  heldBy(taskId: string, subtaskId: string): KickoffRecord | undefined {
    const row = this.db.get<Row>(SQL.heldBy, taskId, subtaskId);
    return row && toRecord(row);
  }

  members(kickoffId: string): KickoffMemberRecord[] {
    return this.db.all<KickoffMemberRecord>(SQL.members, kickoffId);
  }

  memberOfRun(runId: string): KickoffMemberRecord | undefined {
    return this.db.get<KickoffMemberRecord>(SQL.memberOfRun, runId);
  }

  setMember(kickoffId: string, role: string, status: KickoffMemberStatus, extra: { runId?: string; reason?: string | null } = {}): Change<KickoffMemberRecord> {
    return this.db.transaction(() => {
      if (this.db.run(SQL.setMember, kickoffId, role, status, extra.runId ?? null, extra.reason ?? null, this.clock.iso()) === 0) {
        throw new CodedError('not_found', '开工会里没有这个成员');
      }
      const kickoff = this.get(kickoffId)!;
      return { record: this.db.get<KickoffMemberRecord>(SQL.member, kickoffId, role)!, events: [this.changed(kickoff)] };
    });
  }

  addQuestions(kickoffId: string, role: string, bodies: readonly string[]): KickoffQuestionRecord[] {
    const at = this.clock.iso();
    return this.db.transaction(() => bodies.map((body) => toQuestion(this.db.get<QuestionRow>(SQL.insertQuestion, kickoffId, role, body, at)!)));
  }

  questions(kickoffId: string): KickoffQuestionRecord[] {
    return this.db.all<QuestionRow>(SQL.questions, kickoffId).map(toQuestion);
  }

  answer(questionId: number, patch: { answer: string | null; answeredBy: 'coordinator' | 'user' | null; askUser: boolean; later: boolean }): void {
    this.db.run(SQL.answer, questionId, patch.answer, patch.answeredBy, patch.askUser ? 1 : 0, patch.later ? 1 : 0);
  }

  setStatus(id: string, expectedVersion: number, status: KickoffStatus, patch: { brief?: string; noticeId?: number; note?: string } = {}): Change<KickoffRecord> {
    return this.db.transaction(() => {
      const changed = this.db.run(SQL.setStatus, id, expectedVersion, status, patch.brief ?? null, patch.noticeId ?? null, patch.note ?? null, this.clock.iso());
      if (changed === 0) throw new CodedError('conflict', '开工会已经变了，请刷新');
      const record = this.get(id)!;
      return { record, events: [this.changed(record)] };
    });
  }

  private changed(record: KickoffRecord) {
    return this.events.append(record.id, { type: 'kickoff.changed', payload: { taskId: record.taskId, status: record.status } });
  }
}
