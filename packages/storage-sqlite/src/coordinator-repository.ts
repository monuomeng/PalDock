import {
  CodedError,
  type Change,
  type ChannelProvider,
  type CoordinatorStorePort,
  type MainSessionRecord,
  type MessageRecord,
  type NewWake,
  type NoticeKind,
  type NoticeRecord,
  type PersistentEvent,
  type SummaryRecord,
  type WakeRecord,
  type WakeStatus,
  type WakeTrigger,
} from '@paldock/contracts';
import { forgetQuotes } from './audit-log.js';
import type { Clock } from './clock.js';
import { COLUMNS } from './columns.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { blankSent } from './outbox.js';
import { insertWithEvent, newId } from './writes.js';

const MAIN_SESSION = `ss.id AS sessionId, t.id AS taskId, s.id AS subtaskId, t.workspace_id AS workspaceId, t.title, ss.created_at AS createdAt, ss.lane,
  ss.pinned_at AS pinnedAt, ss.archived_at AS archivedAt, ss.title_source AS titleSource`;

const SQL = {
  // 对话任务走部分索引 tasks_conversations，Run 走 runs_by_subtask
  startedChats: `
    SELECT ss.id AS sessionId, t.workspace_id AS workspaceId
      FROM tasks t
      JOIN subtasks s ON s.task_id = t.id
      JOIN sessions ss ON ss.subtask_id = s.id
     WHERE t.kind = 'conversation' AND ss.lane = 'chat' AND ss.deleted_at IS NULL
       AND EXISTS (SELECT 1 FROM runs r WHERE r.subtask_id = s.id AND r.native_thread_id IS NOT NULL)
     ORDER BY t.workspace_id, t.created_at`,
  requestFresh: `UPDATE sessions SET fresh_requested = 1 WHERE id = ? AND kind = 'main'`,
  freshRequested: `SELECT fresh_requested AS v FROM sessions WHERE id = ?`,
  clearFresh: `UPDATE sessions SET fresh_requested = 0 WHERE id = ? AND fresh_requested = 1`,
  insertTask: `
    INSERT INTO tasks (id, workspace_id, title, goal, status, kind, created_at, updated_at)
    VALUES (?1, ?2, ?3, '与协调助手的对话', 'draft', 'conversation', ?4, ?4)`,
  insertSubtask: `
    INSERT INTO subtasks (id, task_id, role, goal, status, created_at, updated_at) VALUES (?1, ?2, 'coordinator', '协调助手主会话', 'draft', ?3, ?3)`,
  insertSession: `INSERT INTO sessions (id, kind, subtask_id, role, created_at, lane) VALUES (?, 'main', ?, 'coordinator', ?, ?)`,
  // 走部分索引 tasks_conversations；子任务和会话各走自己的索引（subtasks_by_task、sessions_by_subtask）
  mainSessions: `
    SELECT ${MAIN_SESSION}
      FROM tasks t
      JOIN subtasks s ON s.task_id = t.id
      JOIN sessions ss ON ss.subtask_id = s.id
     WHERE t.workspace_id = ?1 AND t.kind = 'conversation' AND ss.lane = ?2 AND ss.deleted_at IS NULL
     ORDER BY t.created_at`,
  mainSession: `
    SELECT ${MAIN_SESSION}
      FROM sessions ss
      JOIN subtasks s ON s.id = ss.subtask_id
      JOIN tasks t ON t.id = s.task_id
     WHERE ss.id = ? AND ss.kind = 'main' AND ss.deleted_at IS NULL`,
  // 任务是哪个对话提出的（迁移 048）：任务按主键、对话任务的子任务走 subtasks_by_task、会话走 sessions_by_subtask；对话删了就没有
  originSession: `
    SELECT ${MAIN_SESSION}
      FROM tasks w
      JOIN tasks t ON t.id = w.from_conversation_task_id
      JOIN subtasks s ON s.task_id = t.id
      JOIN sessions ss ON ss.subtask_id = s.id
     WHERE w.id = ? AND ss.kind = 'main' AND ss.lane = 'chat' AND ss.deleted_at IS NULL`,
  // 会话名就是对话任务的标题；auto 只在还是默认名时生效（自动命名只发生一次，你改过就不再动）
  renameTask: `
    UPDATE tasks SET title = ?2, updated_at = ?3
     WHERE id = (SELECT s.task_id FROM sessions ss JOIN subtasks s ON s.id = ss.subtask_id WHERE ss.id = ?1)`,
  setTitleSource: `UPDATE sessions SET title_source = ?2 WHERE id = ?1`,
  setPinned: `UPDATE sessions SET pinned_at = ?2 WHERE id = ?1`,
  setArchived: `UPDATE sessions SET archived_at = ?2 WHERE id = ?1`,
  // 删除：先删引用别人的行（问题的决定 → 问题，通知 → 消息），各走按会话的索引
  deleteQuestionDecisions: `DELETE FROM question_decisions WHERE question_id IN (SELECT id FROM approval_questions WHERE session_id = ?)`,
  deleteQuestions: `DELETE FROM approval_questions WHERE session_id = ?`,
  deleteNotices: `DELETE FROM user_notices WHERE session_id = ?`,
  deleteMessages: `DELETE FROM messages WHERE session_id = ?`,
  deleteSummaries: `DELETE FROM session_summaries WHERE session_id = ?`,
  // 回执跟着唤醒删（AU-15，channel_receipts 的主键就是 wake_id）
  deleteReceipts: `DELETE FROM channel_receipts WHERE wake_id IN (SELECT id FROM wakes WHERE session_id = ?)`,
  deleteWakes: `DELETE FROM wakes WHERE session_id = ?`,
  unbindConversations: `UPDATE external_conversations SET main_session_id = NULL WHERE main_session_id = ?`,
  markDeleted: `UPDATE sessions SET deleted_at = ?2, pinned_at = NULL, archived_at = NULL WHERE id = ?1`,
  // 自动起的名字是你第一句话的前 20 个字
  dropTitle: `UPDATE tasks SET title = '已删除的对话' WHERE id = (SELECT s.task_id FROM sessions ss JOIN subtasks s ON s.id = ss.subtask_id WHERE ss.id = ?)`,
  isDeleted: `SELECT 1 AS yes FROM sessions WHERE id = ? AND deleted_at IS NOT NULL`,
  getWake: `SELECT ${COLUMNS.wake()} FROM wakes WHERE id = ?`,
  // 唯一索引（dedupe_key）
  wakeByKey: `SELECT ${COLUMNS.wake()} FROM wakes WHERE dedupe_key = ?`,
  // 同一会话里编号更小的待处理唤醒（按会话的索引）
  pendingWakesBefore: `SELECT trigger, summary, handling FROM wakes WHERE session_id = ? AND status = 'pending' AND id < ? ORDER BY id`,
  // 按会话走索引（wakes_by_session 或 wakes_pending，规划器按排序选）
  pendingWakes: `SELECT id, trigger, summary, handling FROM wakes WHERE session_id = ? AND status = 'pending' ORDER BY id`,
  insertWake: `
    INSERT INTO wakes (session_id, trigger, dedupe_key, summary, created_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING ${COLUMNS.wake()}`,
  // 部分索引 wakes_pending / wakes_running，条件逐字一致
  nextPending: `SELECT ${COLUMNS.wake()} FROM wakes WHERE session_id = ? AND status = 'pending' ORDER BY id LIMIT 1`,
  nextPendingOf: `SELECT ${COLUMNS.wake()} FROM wakes WHERE session_id = ? AND status = 'pending' AND trigger = ? ORDER BY id LIMIT 1`,
  running: `SELECT ${COLUMNS.wake()} FROM wakes WHERE session_id = ? AND status = 'running'`,
  dedupeKey: `SELECT dedupe_key AS key FROM wakes WHERE id = ?`,
  sessionsPending: `SELECT DISTINCT session_id AS sessionId FROM wakes WHERE status = 'pending'`,
  setWake: `
    UPDATE wakes SET status = ?2, run_id = coalesce(?3, run_id), note = coalesce(?4, note), handling = coalesce(?6, handling),
           started_at = CASE WHEN ?2 = 'running' THEN ?5 ELSE started_at END,
           ended_at = CASE WHEN ?2 IN ('done', 'failed', 'dropped') THEN ?5 ELSE ended_at END
     WHERE id = ?1
    RETURNING ${COLUMNS.wake()}`,
  countRequest: `UPDATE wakes SET requests = requests + 1 WHERE id = ? RETURNING requests`,
  // 叫停的任务（P4-21）：它还没开始的任务事件唤醒一律不跑。任务事件唤醒的去重键形如 evt:<序号>:task:<任务 ID>
  dropTaskWakes: `
    UPDATE wakes SET status = 'dropped', note = ?2, ended_at = ?3
     WHERE status = 'pending' AND trigger = 'task_event' AND dedupe_key LIKE 'evt:%:task:' || ?1
    RETURNING ${COLUMNS.wake()}`,
  // wakes_event_starts：(session_id, started_at) WHERE trigger = 'task_event'
  eventWakesSince: `
    SELECT count(*) AS count, max(started_at) AS lastStartedAt
      FROM wakes WHERE session_id = ?1 AND trigger = 'task_event' AND started_at >= ?2
       AND (?3 IS NULL OR substr(summary, 1, length(?3)) <> ?3)`,
  doneWakes: `SELECT count(*) AS n FROM wakes WHERE session_id = ? AND status = 'done'`,
  // wakes_by_run
  eventWakeKeysOfRun: `SELECT dedupe_key AS key FROM wakes WHERE run_id = ? AND trigger = 'task_event'`,
  listWakes: `SELECT ${COLUMNS.wake()} FROM wakes WHERE session_id = ? ORDER BY id DESC LIMIT ?`,
  // 正在处理的那次说的是已经叫停的任务：不再重开一轮（叫停不能撤回，P4-21）；没跑完的唤醒只有几条
  dropStopped: `
    UPDATE wakes SET status = 'dropped', note = '任务已叫停', ended_at = ?
     WHERE status = 'running' AND trigger = 'task_event'
       AND EXISTS (SELECT 1 FROM tasks t WHERE t.stop_requested_at IS NOT NULL AND wakes.dedupe_key LIKE 'evt:%:task:' || t.id)
    RETURNING ${COLUMNS.wake()}`,
  tellWake: `
    UPDATE wakes SET handling = 'told', into_wake = ?2, note = ?3 WHERE id = ?1 AND handling = 'kept'
    RETURNING ${COLUMNS.wake()}`,
  joinWake: `
    UPDATE wakes SET handling = 'joined', into_wake = ?2, note = ?3 WHERE id = ?1 AND status = 'pending'
    RETURNING ${COLUMNS.wake()}`,
  // wakes_pending（合进去的在那一轮了结之前一直是待处理）
  joinedInto: `SELECT id FROM wakes INDEXED BY wakes_pending WHERE session_id = ? AND status = 'pending' AND handling = 'joined' AND into_wake = ? ORDER BY id`,
  releaseJoined: `
    UPDATE wakes INDEXED BY wakes_pending SET handling = NULL, into_wake = NULL, note = '合在一起的那一轮没跑成，照旧排队'
     WHERE session_id = ? AND status = 'pending' AND handling = 'joined' AND into_wake = ?
    RETURNING ${COLUMNS.wake()}`,
  runningMessages: `SELECT ${COLUMNS.wake()} FROM wakes WHERE status = 'running' AND trigger = 'user_message' AND run_id IS NOT NULL ORDER BY id`,
  // 这一轮提过计划的任务（plans_by_proposer）：created 是这一轮建的（第一版就是它提的），stopped 是他叫停的（协调助手自己停的不算）
  plannedInRun: `
    SELECT t.id, t.title, min(p.revision) = 1 AS created, t.stop_requested_at IS NOT NULL AND t.stop_requested_by <> 'coordinator' AS stopped
      FROM plans p JOIN tasks t ON t.id = p.task_id
     WHERE p.proposed_by_run_id = ?
     GROUP BY t.id ORDER BY t.created_at`,
  // wakes_kept；每开一轮查一次
  keptWakes: `SELECT ${COLUMNS.wake()} FROM wakes WHERE session_id = ? AND handling = 'kept' ORDER BY id LIMIT ?`,
  requeueRunning: `
    UPDATE wakes SET status = 'pending', note = ?, run_id = NULL WHERE status = 'running'
    RETURNING ${COLUMNS.wake()}`,
  // messages_by_session 倒序取最近 N 条
  recentMessages: `SELECT ${COLUMNS.message()} FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT ?`,
  // 对话从哪开始（AU-17）：你说的第一句，走 messages_by_session 从头找
  firstUserMessage: `SELECT ${COLUMNS.message()} FROM messages WHERE session_id = ? AND role = 'user' ORDER BY id LIMIT 1`,
  insertNotice: `
    INSERT INTO user_notices (session_id, run_id, kind, body, created_at, ask_native_id) VALUES (?, ?, ?, ?, ?, ?)
    RETURNING ${COLUMNS.notice()}`,
  closeAsksOfRun: `
    UPDATE user_notices SET answered_at = ?2, status = 'read'
     WHERE run_id = ?1 AND ask_native_id IS NOT NULL AND answered_at IS NULL
    RETURNING ${COLUMNS.notice()}`,
  // 协调助手问你、还没答的问题（不含专业助手的提问）：没有可停的任务时一并收掉
  closeOpenQuestions: `
    UPDATE user_notices SET answered_at = ?2, status = 'read'
     WHERE session_id = ?1 AND kind = 'question' AND ask_native_id IS NULL AND answered_at IS NULL
    RETURNING id`,
  openAsks: `SELECT ${COLUMNS.notice()} FROM user_notices WHERE session_id = ? AND ask_native_id IS NOT NULL AND answered_at IS NULL ORDER BY id`,
  openQuestions: `SELECT ${COLUMNS.notice()} FROM user_notices WHERE session_id = ? AND kind = 'question' AND answered_at IS NULL ORDER BY id`,
  notices: `SELECT ${COLUMNS.notice()} FROM user_notices WHERE session_id = ? ORDER BY id DESC LIMIT ?`,
  getNotice: `SELECT ${COLUMNS.notice()} FROM user_notices WHERE id = ?`,
  ackNotices: `UPDATE user_notices SET status = 'read' WHERE session_id = ? AND status = 'open'`,
  // 已答的同时记为已读：升级扫描（notices_unescalated）不再选中
  answerNotice: `
    UPDATE user_notices SET answered_at = ?, answer_message_id = ?, status = 'read'
     WHERE id = ? AND answered_at IS NULL
    RETURNING ${COLUMNS.notice()}`,
  // 发到过这个外部会话（channel_messages 主题 notice:<编号>）、还没答的问题；主键 (conversation_id, subject) 按会话取
  openQuestionsSentTo: `
    SELECT ${COLUMNS.notice('n.')}
      FROM channel_messages m
      JOIN user_notices n ON m.subject = 'notice:' || n.id
     WHERE m.conversation_id = ? AND m.subject LIKE 'notice:%' AND n.kind = 'question' AND n.answered_at IS NULL
     ORDER BY n.id`,
  // notices_unescalated，条件逐字一致
  unescalated: `SELECT ${COLUMNS.notice()} FROM user_notices WHERE status = 'open' AND escalated_at IS NULL ORDER BY created_at`,
  markEscalated: `
    UPDATE user_notices SET escalated_at = ? WHERE id = ? AND status = 'open' AND escalated_at IS NULL
    RETURNING session_id AS sessionId`,
  insertSummary: `
    INSERT INTO session_summaries (session_id, version, body, run_id, wakes_done, created_at)
    VALUES (?1, (SELECT coalesce(max(version), 0) + 1 FROM session_summaries WHERE session_id = ?1), ?2, ?3, ?4, ?5)
    RETURNING ${COLUMNS.summary()}`,
  // 主键 (session_id, version) 倒序取一条；老版本交接那一轮写的不算（里面可能转述了外部文字）
  latestSummary: `
    SELECT ${COLUMNS.summary()} FROM session_summaries
     WHERE session_id = ? AND NOT EXISTS (SELECT 1 FROM handover_runs h WHERE h.run_id = session_summaries.run_id)
     ORDER BY version DESC LIMIT 1`,
} as const;

/** 协调助手主会话的存储：会话、唤醒、通知、滚动摘要。每个写方法一个事务，写入与事件同时提交。 */
export class CoordinatorRepository implements CoordinatorStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  createMainSession(workspaceId: string, title: string, lane: MainSessionRecord['lane'] = 'chat'): Change<MainSessionRecord> {
    return this.db.transaction(() => {
      const at = this.clock.iso();
      const [taskId, subtaskId, sessionId] = [newId('task'), newId('sub'), newId('sess')];
      this.db.run(SQL.insertTask, taskId, workspaceId, title, at);
      this.db.run(SQL.insertSubtask, subtaskId, taskId, at);
      this.db.run(SQL.insertSession, sessionId, subtaskId, at, lane);
      const record: MainSessionRecord = { sessionId, taskId, subtaskId, workspaceId, title, createdAt: at, lane, pinnedAt: null, archivedAt: null, titleSource: 'default' };
      return { record, events: [this.events.append(sessionId, { type: 'main_session.created', payload: { workspaceId } })] };
    });
  }

  mainSessions(workspaceId: string): MainSessionRecord[] {
    return this.db.all<MainSessionRecord>(SQL.mainSessions, workspaceId, 'chat');
  }

  delegateSession(workspaceId: string): Change<MainSessionRecord> {
    return this.db.transaction(() => {
      const existing = this.db.get<MainSessionRecord>(SQL.mainSessions, workspaceId, 'delegate');
      return existing ? { record: existing, events: [] } : this.createMainSession(workspaceId, '代批席位', 'delegate');
    });
  }

  originSession(taskId: string): MainSessionRecord | undefined {
    return this.db.get<MainSessionRecord>(SQL.originSession, taskId);
  }

  getMainSession(sessionId: string): MainSessionRecord | undefined {
    return this.db.get<MainSessionRecord>(SQL.mainSession, sessionId);
  }

  startedChatSessions(): { sessionId: string; workspaceId: string }[] {
    return this.db.all(SQL.startedChats);
  }

  requestFresh(sessionIds: readonly string[]): void {
    this.db.transaction(() => sessionIds.forEach((id) => this.db.run(SQL.requestFresh, id)));
  }

  freshRequested(sessionId: string): boolean {
    return this.db.get<{ v: number }>(SQL.freshRequested, sessionId)?.v === 1;
  }

  clearFresh(sessionId: string): void {
    this.db.run(SQL.clearFresh, sessionId);
  }

  sessionDeleted(sessionId: string): boolean {
    return this.db.get(SQL.isDeleted, sessionId) !== undefined;
  }

  renameMainSession(sessionId: string, title: string, source: 'auto' | 'user'): Change<MainSessionRecord> | undefined {
    return this.db.transaction(() => {
      const session = this.existing(sessionId);
      if (source === 'auto' && session.titleSource !== 'default') return undefined;
      this.db.run(SQL.renameTask, sessionId, title, this.clock.iso());
      this.db.run(SQL.setTitleSource, sessionId, source);
      return this.updated(sessionId, 'title');
    });
  }

  setSessionPinned(sessionId: string, pinned: boolean): Change<MainSessionRecord> {
    return this.db.transaction(() => {
      this.existing(sessionId);
      this.db.run(SQL.setPinned, sessionId, pinned ? this.clock.iso() : null);
      return this.updated(sessionId, 'pinned');
    });
  }

  setSessionArchived(sessionId: string, archived: boolean): Change<MainSessionRecord> {
    return this.db.transaction(() => {
      this.existing(sessionId);
      this.db.run(SQL.setArchived, sessionId, archived ? this.clock.iso() : null);
      return this.updated(sessionId, 'archived');
    });
  }

  deleteMainSession(sessionId: string): Change<{ sessionId: string; workspaceId: string }> {
    return this.db.transaction(() => {
      const { workspaceId } = this.existing(sessionId);
      const purge = [SQL.deleteQuestionDecisions, SQL.deleteQuestions, SQL.deleteNotices, SQL.deleteMessages, SQL.deleteSummaries, SQL.deleteReceipts, SQL.deleteWakes, SQL.unbindConversations, SQL.dropTitle];
      for (const sql of purge) this.db.run(sql, sessionId);
      // 以前的审计里引用着他说的话，没记是哪个对话的，一起抹
      forgetQuotes(this.db);
      this.db.run(SQL.markDeleted, sessionId, this.clock.iso());
      // 发到手机的那份里也有这个对话的话（卡片没记是哪个对话的，有了结果的一起抹）
      blankSent(this.db, this.clock.iso());
      return { record: { sessionId, workspaceId }, events: [this.events.append(sessionId, { type: 'main_session.deleted', payload: { workspaceId } })] };
    });
  }

  private existing(sessionId: string): MainSessionRecord {
    const session = this.getMainSession(sessionId);
    if (!session) throw new CodedError('not_found', '会话不存在');
    return session;
  }

  private updated(sessionId: string, change: 'title' | 'pinned' | 'archived'): Change<MainSessionRecord> {
    const record = this.existing(sessionId);
    return { record, events: [this.events.append(sessionId, { type: 'main_session.updated', payload: { workspaceId: record.workspaceId, change } })] };
  }

  addWake(input: NewWake): Change<WakeRecord> | undefined {
    return this.db.transaction(() => {
      const record = this.db.get<WakeRecord>(SQL.insertWake, input.sessionId, input.trigger, input.dedupeKey, input.summary.slice(0, 2000), this.clock.iso());
      return record && { record, events: [this.wakeEvent(record)] };
    });
  }

  /** 游标之后（往回多看 lookback 条）的事件，按事件号，最多 limit 条。 */
  eventsAfterWakeCursor(limit: number, lookback = 0): PersistentEvent[] {
    const cursor = this.db.get<{ seq: number }>(`SELECT seq FROM event_wake_cursor WHERE id = 1`)?.seq ?? 0;
    return this.events.since(Math.max(0, cursor - lookback), limit);
  }

  advanceWakeCursor(seq: number): void {
    this.db.run(`UPDATE event_wake_cursor SET seq = MAX(seq, ?) WHERE id = 1`, seq);
  }

  setWakeMessage(wakeId: number, messageId: number): void {
    this.db.run(`UPDATE wakes SET message_id = ? WHERE id = ?`, messageId, wakeId);
  }

  /** 这个会话里比 afterId 新的用户消息（交决定前核对：之后又说了话就不执行）。 */
  newerUserMessage(sessionId: string, afterId: number): MessageRecord | undefined {
    return this.db.get<MessageRecord>(`SELECT ${COLUMNS.message()} FROM messages WHERE session_id = ? AND role = 'user' AND id > ? ORDER BY id LIMIT 1`, sessionId, afterId);
  }

  private wakeEvent(wake: WakeRecord): PersistentEvent {
    return this.events.append(wake.sessionId, { type: 'wake.changed', payload: { wakeId: wake.id, status: wake.status, trigger: wake.trigger } });
  }

  nextPendingWake(sessionId: string, trigger?: WakeTrigger): WakeRecord | undefined {
    return trigger ? this.db.get<WakeRecord>(SQL.nextPendingOf, sessionId, trigger) : this.db.get<WakeRecord>(SQL.nextPending, sessionId);
  }

  runningWake(sessionId: string): WakeRecord | undefined {
    return this.db.get<WakeRecord>(SQL.running, sessionId);
  }
  wakeTask(wakeId: number): string | undefined {
    // 任务事件唤醒的去重键是 evt:<序号>:task:<任务 ID>（见 coordinator.ts）
    const key = this.db.get<{ key: string }>(SQL.dedupeKey, wakeId)?.key;
    return key ? /:task:(.+)$/.exec(key)?.[1] : undefined;
  }


  sessionsWithPendingWakes(): string[] {
    return this.db.all<{ sessionId: string }>(SQL.sessionsPending).map((r) => r.sessionId);
  }

  setWake(id: number, status: WakeStatus, fields: { runId?: string; note?: string; handling?: 'kept' } = {}): Change<WakeRecord> {
    return this.db.transaction(() => {
      const record = this.db.get<WakeRecord>(SQL.setWake, id, status, fields.runId ?? null, fields.note?.slice(0, 500) ?? null, this.clock.iso(), fields.handling ?? null);
      if (!record) throw new CodedError('not_found', '唤醒不存在');
      return { record, events: [this.wakeEvent(record)] };
    });
  }

  /** 逐条改（一次最多几百条，按主键），改到了的各发一条事件。 */
  private eachWake(sql: string, ids: readonly number[], intoWake: number, note: string): PersistentEvent[] {
    return this.db.transaction(() => ids.flatMap((id) => this.db.all<WakeRecord>(sql, id, intoWake, note)).map((w) => this.wakeEvent(w)));
  }

  tellWakes(ids: readonly number[], intoWake: number): PersistentEvent[] {
    return this.eachWake(SQL.tellWake, ids, intoWake, `已带给唤醒 #${intoWake}`);
  }

  joinWakes(ids: readonly number[], intoWake: number): PersistentEvent[] {
    return this.eachWake(SQL.joinWake, ids, intoWake, `合到唤醒 #${intoWake} 一起处理`);
  }

  joinedInto(wake: Pick<WakeRecord, 'id' | 'sessionId'>): number[] {
    return this.db.all<{ id: number }>(SQL.joinedInto, wake.sessionId, wake.id).map((r) => r.id);
  }

  releaseJoined(wake: Pick<WakeRecord, 'id' | 'sessionId'>): PersistentEvent[] {
    return this.db.transaction(() => this.db.all<WakeRecord>(SQL.releaseJoined, wake.sessionId, wake.id).map((w) => this.wakeEvent(w)));
  }

  dropTaskWakes(taskId: string, note: string): PersistentEvent[] {
    return this.db.all<WakeRecord>(SQL.dropTaskWakes, taskId, note.slice(0, 500), this.clock.iso()).map((record) => this.wakeEvent(record));
  }

  eventWakeKeysOfRun(runId: string): string[] {
    return this.db.all<{ key: string }>(SQL.eventWakeKeysOfRun, runId).map((r) => r.key);
  }

  countRequest(wakeId: number): number {
    return this.db.get<{ requests: number }>(SQL.countRequest, wakeId)?.requests ?? 0;
  }

  eventWakesSince(sessionId: string, sinceIso: string, excludePrefix?: string): { count: number; lastStartedAt: string | null } {
    return this.db.get<{ count: number; lastStartedAt: string | null }>(SQL.eventWakesSince, sessionId, sinceIso, excludePrefix ?? null)!;
  }

  doneWakes(sessionId: string): number {
    return this.db.get<{ n: number }>(SQL.doneWakes, sessionId)!.n;
  }

  wakeByKey(dedupeKey: string): WakeRecord | undefined {
    return this.db.get<WakeRecord>(SQL.wakeByKey, dedupeKey);
  }

  getWake(id: number): WakeRecord | undefined {
    return this.db.get<WakeRecord>(SQL.getWake, id);
  }

  pendingWakes(sessionId: string): Pick<WakeRecord, 'id' | 'trigger' | 'summary' | 'handling'>[] {
    return this.db.all<Pick<WakeRecord, 'id' | 'trigger' | 'summary' | 'handling'>>(SQL.pendingWakes, sessionId);
  }

  pendingWakesBefore(wake: Pick<WakeRecord, 'id' | 'sessionId'>): Pick<WakeRecord, 'trigger' | 'summary' | 'handling'>[] {
    return this.db.all<Pick<WakeRecord, 'trigger' | 'summary' | 'handling'>>(SQL.pendingWakesBefore, wake.sessionId, wake.id);
  }

  listWakes(sessionId: string, limit: number): WakeRecord[] {
    return this.db.all<WakeRecord>(SQL.listWakes, sessionId, limit);
  }

  dropStoppedMessages(): Change<{ wake: WakeRecord; tasks: { id: string; title: string }[]; joined: number }[]> {
    return this.db.transaction(() => {
      const record: { wake: WakeRecord; tasks: { id: string; title: string }[]; joined: number }[] = [];
      const events: PersistentEvent[] = [];
      for (const running of this.db.all<WakeRecord>(SQL.runningMessages)) {
        const planned = this.db.all<{ id: string; title: string; created: number; stopped: number }>(SQL.plannedInRun, running.runId);
        const tasks = planned.filter((t) => t.created);
        if (tasks.length === 0 || planned.some((t) => !t.stopped)) continue;
        const { record: wake, events: changed } = this.setWake(running.id, 'dropped', { note: '它建的任务已叫停' });
        const joined = this.joinedInto(running);
        record.push({ wake, tasks: tasks.map(({ id, title }) => ({ id, title })), joined: joined.length });
        events.push(...changed, ...joined.flatMap((id) => this.setWake(id, 'dropped', { note: '它建的任务已叫停' }).events));
      }
      return { record, events };
    });
  }

  keptWakes(sessionId: string, limit: number): WakeRecord[] {
    return this.db.all<WakeRecord>(SQL.keptWakes, sessionId, limit);
  }

  requeueRunningWakes(note: string): Change<WakeRecord[]> {
    return this.db.transaction(() => {
      const dropped = this.db.all<WakeRecord>(SQL.dropStopped, this.clock.iso());
      const record = this.db.all<WakeRecord>(SQL.requeueRunning, note);
      const released = record.flatMap((w) => this.releaseJoined(w));
      return { record, events: [...[...dropped, ...record].map((w) => this.wakeEvent(w)), ...released] };
    });
  }

  firstUserMessage(sessionId: string): MessageRecord | undefined {
    return this.db.get<MessageRecord>(SQL.firstUserMessage, sessionId);
  }

  recentMessages(sessionId: string, limit: number): MessageRecord[] {
    return this.db.all<MessageRecord>(SQL.recentMessages, sessionId, limit).reverse();
  }

  addNotice(input: { sessionId: string; runId: string | null; kind: NoticeKind; body: string; askNativeId?: string | null }): Change<NoticeRecord> {
    const params = [input.sessionId, input.runId, input.kind, input.body, this.clock.iso(), input.askNativeId ?? null];
    return insertWithEvent<NoticeRecord>(this.db, this.events, SQL.insertNotice, params, (r) => ({ type: 'notice.created', payload: { noticeId: r.id, kind: r.kind } }), (r) => r.sessionId);
  }

  closeAsksOfRun(runId: string): PersistentEvent[] {
    return this.db
      .all<NoticeRecord>(SQL.closeAsksOfRun, runId, this.clock.iso())
      .map((r) => this.events.append(r.sessionId, { type: 'notice.read', payload: { count: 1 } }));
  }

  closeOpenQuestions(sessionId: string): { ids: number[]; events: PersistentEvent[] } {
    const ids = this.db.all<{ id: number }>(SQL.closeOpenQuestions, sessionId, this.clock.iso()).map((r) => r.id);
    return { ids, events: ids.length > 0 ? [this.events.append(sessionId, { type: 'notice.read', payload: { count: ids.length } })] : [] };
  }

  openAsks(sessionId: string): NoticeRecord[] {
    return this.db.all<NoticeRecord>(SQL.openAsks, sessionId);
  }

  openQuestions(sessionId: string): NoticeRecord[] {
    return this.db.all<NoticeRecord>(SQL.openQuestions, sessionId);
  }

  notices(sessionId: string, limit: number): NoticeRecord[] {
    return this.db.all<NoticeRecord>(SQL.notices, sessionId, limit);
  }

  getNotice(id: number): NoticeRecord | undefined {
    return this.db.get<NoticeRecord>(SQL.getNotice, id);
  }

  ackNotices(sessionId: string): Change<number> {
    return this.db.transaction(() => {
      const count = this.db.run(SQL.ackNotices, sessionId);
      return { record: count, events: count > 0 ? [this.events.append(sessionId, { type: 'notice.read', payload: { count } })] : [] };
    });
  }

  answerNotice(id: number, messageId: number, channel: ChannelProvider | null): Change<NoticeRecord> | undefined {
    return this.db.transaction(() => {
      const record = this.db.get<NoticeRecord>(SQL.answerNotice, this.clock.iso(), messageId, id);
      if (!record) return undefined;
      // 桌面上答的（channel 为 null）记成「已看过」
      const event = channel
        ? this.events.append(record.sessionId, { type: 'notice.answered', payload: { noticeId: id, channel } })
        : this.events.append(record.sessionId, { type: 'notice.read', payload: { count: 1 } });
      return { record, events: [event] };
    });
  }

  openQuestionsSentTo(conversationId: string): NoticeRecord[] {
    return this.db.all<NoticeRecord>(SQL.openQuestionsSentTo, conversationId);
  }

  unescalatedNotices(): NoticeRecord[] {
    return this.db.all<NoticeRecord>(SQL.unescalated);
  }

  markNoticeEscalated(id: number, channels: ChannelProvider[]): PersistentEvent | undefined {
    const row = this.db.get<{ sessionId: string }>(SQL.markEscalated, this.clock.iso(), id);
    return row && this.events.append(row.sessionId, { type: 'notice.escalated', payload: { noticeId: id, channels } });
  }

  writeSummary(input: { sessionId: string; body: string; runId: string | null; wakesDone: number }): Change<SummaryRecord> {
    const params = [input.sessionId, input.body, input.runId, input.wakesDone, this.clock.iso()];
    return insertWithEvent<SummaryRecord>(this.db, this.events, SQL.insertSummary, params, (r) => ({ type: 'summary.written', payload: { version: r.version } }), (r) => r.sessionId);
  }

  latestSummary(sessionId: string): SummaryRecord | undefined {
    return this.db.get<SummaryRecord>(SQL.latestSummary, sessionId);
  }
}
