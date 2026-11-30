import type { ChannelProvider, MessageRecord, MessageRole } from '@paldock/contracts';
import type { Clock } from './clock.js';
import { COLUMNS } from './columns.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';
import { insertWithEvent, type Change } from './writes.js';


/** trigram 分词至少需要 3 个字符；更短的查询（例如两字中文词）只能 LIKE 全表扫描。 */
const TRIGRAM_MIN_CHARS = 3;

const SQL = {
  insert: `
    INSERT INTO messages (session_id, run_id, role, body, channel, created_at, source, speaker) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING ${COLUMNS.message()}`,
  select: `SELECT ${COLUMNS.message()} FROM messages WHERE id = ?`,
  ofRun: `SELECT ${COLUMNS.message()} FROM messages WHERE run_id = ? ORDER BY id`,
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
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  /**
   * runId 为空表示不属于某次 Run 的消息（例如以后的主会话对话）。
   * speaker 是谁说的（P4-19，角色名或 paldock）：调用方写明；缺省时 PalDock 自己写的（source = paldock）记为 paldock，其余为空。
   */
  append(
    sessionId: string,
    role: MessageRole,
    body: string,
    runId: string | null = null,
    channel: ChannelProvider | null = null,
    source: string | null = null,
    speaker: string | null = role === 'system' && source === 'paldock' ? 'paldock' : null,
  ): Change<MessageRecord> {
    const params = [sessionId, runId, role, body, channel, this.clock.iso(), source, speaker];
    // 归档的会话收到新消息（外部聊天回到原对话、任务回报）就回到列表里（2026-11-30 会话管理）；按主键改一行
    this.db.run(`UPDATE sessions SET archived_at = NULL WHERE id = ? AND archived_at IS NOT NULL`, sessionId);
    return insertWithEvent<MessageRecord>(this.db, this.events, SQL.insert, params, () => ({
      type: 'message.created',
      payload: channel ? { sessionId, runId, role, channel } : { sessionId, runId, role },
    }));
  }

  get(id: number): MessageRecord | undefined {
    return this.db.get<MessageRecord>(SQL.select, id);
  }

  ofRun(runId: string): MessageRecord[] {
    return this.db.all<MessageRecord>(SQL.ofRun, runId);
  }

  search(query: string, limit: number): MessageRecord[] {
    const q = query.trim();
    if (q.length === 0) return [];
    return [...q].length >= TRIGRAM_MIN_CHARS
      ? this.db.all<MessageRecord>(SQL.searchFts, toFtsPhrase(q), limit)
      : this.db.all<MessageRecord>(SQL.searchLike, toLikePattern(q), limit);
  }
}
