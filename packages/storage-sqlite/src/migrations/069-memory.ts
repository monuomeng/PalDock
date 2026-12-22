/**
 * P5-12 M1：项目记忆在 PalDock 这边的几张表（正文和改口链在 octop-memory 的库文件里，见 contracts/memory.ts）。约定同 001。
 * - memory_items：每条记忆的来源和状态，不存正文；忘干净的行删掉，只留墓碑。text_hash 是清理后正文的 SHA-256（同一句再说一遍不另记时在本地同步查），
 *   反推不出正文，但能验证一个猜测；标忘掉的那一刻清空。
 * - memory_ops：待写队列，按 seq 逐条重放（和在线同一条路，靠 op_id 幂等）；做完的一步 payload 置空，不留正文。
 * - memory_tombstones：忘掉的编号（重放旧写入时挡住）；clean = 0 是还没清干净、要重试的。
 * - memory_candidates：助手推断的候选（这里有正文，7 天过期）；确认才写进 octop-memory，拒绝就删行。
 * 种类、状态的值由领域层校验之外，这里只写 CHECK 里不会再变的；kind 不写值清单（监督审 V15）。
 */
export const memorySchema = /* sql */ `
CREATE TABLE memory_items (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspaces (id),
  kind              TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('pending', 'active', 'superseded', 'unclean')),
  supersedes        TEXT,
  source            TEXT NOT NULL CHECK (source IN ('own_words', 'page', 'confirmed')),
  channel           TEXT CHECK (channel IS NULL OR channel IN ('desk', 'feishu', 'telegram')),
  session_id        TEXT,
  source_message_id INTEGER,
  source_run_id     TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  version           INTEGER NOT NULL DEFAULT 1,
  text_hash         TEXT
) STRICT;
CREATE INDEX memory_items_by_workspace ON memory_items (workspace_id, status);
CREATE INDEX memory_items_by_text ON memory_items (workspace_id, text_hash) WHERE text_hash IS NOT NULL;

CREATE TABLE memory_ops (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id        TEXT NOT NULL UNIQUE,
  memory_id    TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  op           TEXT NOT NULL CHECK (op IN ('remember', 'correct', 'forget')),
  payload      TEXT CHECK (payload IS NULL OR json_valid(payload)),
  state        TEXT NOT NULL CHECK (state IN ('pending', 'done', 'dropped', 'failed')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  created_at   TEXT NOT NULL,
  done_at      TEXT,
  CHECK (state = 'pending' OR state = 'failed' OR payload IS NULL)
) STRICT;
CREATE INDEX memory_ops_pending ON memory_ops (workspace_id, seq) WHERE state = 'pending';

CREATE TABLE memory_tombstones (
  memory_id    TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  forgotten_at TEXT NOT NULL,
  -- 忘掉那一步的 op_id：没清干净时拿它重放，垫片按同一个 op_id 从留着的记忆重建（整个项目清掉的那条为空）
  op_id        TEXT,
  clean        INTEGER NOT NULL DEFAULT 0 CHECK (clean IN (0, 1))
) STRICT;
CREATE INDEX memory_tombstones_unclean ON memory_tombstones (workspace_id) WHERE clean = 0;

CREATE TABLE memory_candidates (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspaces (id),
  kind          TEXT NOT NULL,
  text          TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 300),
  quote         TEXT NOT NULL CHECK (length(quote) <= 200),
  source_run_id TEXT,
  created_at    TEXT NOT NULL
) STRICT;
CREATE INDEX memory_candidates_by_workspace ON memory_candidates (workspace_id, created_at);
CREATE INDEX memory_candidates_by_run ON memory_candidates (source_run_id) WHERE source_run_id IS NOT NULL;
`;
