import type { ChannelProvider, MessageRecord, MessageRole, TaskMessage } from '@paldock/contracts';
import type { Clock } from './clock.js';
import { COLUMNS } from './columns.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { insertWithEvent, type Change } from './writes.js';


/** trigram 分词至少需要 3 个字符；更短的查询（例如两字中文词）只能 LIKE 全表扫描。 */
const TRIGRAM_MIN_CHARS = 3;

const SQL = {
  insert: `
    INSERT INTO messages (session_id, run_id, role, body, channel, created_at, source, speaker, task_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING ${COLUMNS.message()}`,
  select: `SELECT ${COLUMNS.message()} FROM messages WHERE id = ?`,
  ofRun: `SELECT ${COLUMNS.message()} FROM messages WHERE run_id = ? ORDER BY id`,
  // 那句话的唤醒按 wakes_by_message 找（迁移 047），这一轮协调助手的回复有没记到这个任务上的就算「回复在对话里」
  ofTask: `
    SELECT ${COLUMNS.message('m.')},
           (m.role = 'user' AND EXISTS (
             SELECT 1 FROM wakes w JOIN messages r ON r.run_id = w.run_id AND r.role = 'assistant'
              WHERE w.message_id = m.id AND r.task_id IS NOT m.task_id)) AS replyElsewhere
      FROM messages AS m
     WHERE m.task_id = ?
     ORDER BY m.id`,
  // 走 messages_by_session 扫这个对话的消息
  tasksOfSession: `SELECT DISTINCT task_id AS taskId FROM messages WHERE session_id = ? AND task_id IS NOT NULL`,
  trackingSince: `SELECT applied_at AS at FROM schema_migrations WHERE version = 46`,
  // 一轮协调助手处理的各个唤醒的消息各说的是哪个任务；任务事件唤醒没有消息，算「不带任务」
  taskOfRunWakes: `SELECT DISTINCT m.task_id AS taskId FROM wakes w LEFT JOIN messages m ON m.id = w.message_id WHERE w.run_id = ?`,
  searchFts: `
    SELECT ${COLUMNS.message('m.')}
      FROM messages_fts AS f
      JOIN messages AS m ON m.id = f.rowid
     WHERE messages_fts MATCH ?
     ORDER BY f.rank
     LIMIT ?`,
  searchLike: `
    SELECT ${COLUMNS.message('m.')}
      FROM messages AS m
     WHERE m.body LIKE ? ESCAPE '\\'
     ORDER BY m.id DESC
     LIMIT ?`,
} as const;

/** 用双引号包成 FTS5 短语，用户输入里的运算符（AND、*、:）不会被解释。 */
const toFtsPhrase = (query: string) => `"${query.replaceAll('"', '""')}"`;
const toLikePattern = (query: string) => `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export class MessageStore {
  /** 迁移 046 的时间（读一次记住）。 */
  private trackingSince: string | null | undefined;

  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  /**
   * runId 为空表示不属于某次 Run 的消息（例如以后的主会话对话）。
   * speaker 是谁说的（P4-19，角色名或 paldock）：调用方写明；缺省时 PalDock 自己写的（source = paldock）记为 paldock，其余为空。
   * taskId：说的是哪个任务（迁移 046），正文照样是原话。
   */
  append(
    sessionId: string,
    role: MessageRole,
    body: string,
    runId: string | null = null,
    channel: ChannelProvider | null = null,
    source: string | null = null,
    speaker: string | null = role === 'system' && source === 'paldock' ? 'paldock' : null,
    taskId: string | null = null,
    sentAt: string | null = null,
  ): Change<MessageRecord> {
    const params = [sessionId, runId, role, body, channel, sentAt ?? this.clock.iso(), source, speaker, taskId];
    // 归档的会话收到新消息（外部聊天回到原对话、任务回报）就回到列表里（2026-11-30 会话管理）；按主键改一行
    this.db.run(`UPDATE sessions SET archived_at = NULL WHERE id = ? AND archived_at IS NOT NULL`, sessionId);
    return insertWithEvent<MessageRecord>(this.db, this.events, SQL.insert, params, () => ({
      type: 'message.created',
      payload: { sessionId, runId, role, ...(channel ? { channel } : {}), ...(taskId ? { taskId } : {}) },
    }));
  }

  get(id: number): MessageRecord | undefined {
    return this.db.get<MessageRecord>(SQL.select, id);
  }

  ofRun(runId: string): MessageRecord[] {
    return this.db.all<MessageRecord>(SQL.ofRun, runId);
  }

  /** 任务群发言流里记到这个任务上的话（AU-02 b 段）。 */
  ofTask(taskId: string): TaskMessage[] {
    return this.db.all<Omit<TaskMessage, 'replyElsewhere'> & { replyElsewhere: number }>(SQL.ofTask, taskId).map((m) => ({ ...m, replyElsewhere: m.replyElsewhere === 1 }));
  }

  /** 这个对话里记了哪些任务的任务群发言（删对话前要看这些任务结束没有）。 */
  tasksOfSession(sessionId: string): string[] {
    return this.db.all<{ taskId: string }>(SQL.tasksOfSession, sessionId).map((r) => r.taskId);
  }

  /** 从什么时候起开始把话记到任务上（迁移 046 的时间）。 */
  taskTrackingSince(): string | null {
    // 迁移跑完就不会变：读一次记住
    if (this.trackingSince === undefined) this.trackingSince = this.db.get<{ at: string }>(SQL.trackingSince)?.at ?? null;
    return this.trackingSince;
  }

  /** 协调助手这一轮的回复记到哪个任务上：这一轮处理的消息都说同一个任务时就是它；混了别的任务、不带任务的消息或任务事件时不记。 */
  replyTaskOf(runId: string): string | null {
    const rows = this.db.all<{ taskId: string | null }>(SQL.taskOfRunWakes, runId);
    return rows.length === 1 ? (rows[0]!.taskId ?? null) : null;
  }

  search(query: string, limit: number): MessageRecord[] {
    const q = query.trim();
    if (q.length === 0) return [];
    return [...q].length >= TRIGRAM_MIN_CHARS
      ? this.db.all<MessageRecord>(SQL.searchFts, toFtsPhrase(q), limit)
      : this.db.all<MessageRecord>(SQL.searchLike, toLikePattern(q), limit);
  }
}
