/**
 * 恢复数据以后从记忆文件里补回来的记忆（P6-02，监督线程 2026-12-24 同意）：memory_items 的 source 多一种 recovered。约定同 001。
 * source 是 CHECK 约束，照 065 的做法重建这张表（没有别的表引用它），列、索引照旧，数据按原来的先后原样搬过来
 * （同一时刻记的几条靠行的先后排，见 memory-repository 的 itemsOf）。
 */
export const memoryRecoveredSchema = /* sql */ `
CREATE TABLE memory_items_new (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspaces (id),
  kind              TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('pending', 'active', 'superseded', 'unclean')),
  supersedes        TEXT,
  source            TEXT NOT NULL CHECK (source IN ('own_words', 'page', 'confirmed', 'recovered')),
  channel           TEXT CHECK (channel IS NULL OR channel IN ('desk', 'feishu', 'telegram')),
  session_id        TEXT,
  source_message_id INTEGER,
  source_run_id     TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  version           INTEGER NOT NULL DEFAULT 1,
  text_hash         TEXT
) STRICT;
INSERT INTO memory_items_new (rowid, id, workspace_id, kind, status, supersedes, source, channel, session_id, source_message_id, source_run_id, created_at, updated_at, version, text_hash)
  SELECT rowid, id, workspace_id, kind, status, supersedes, source, channel, session_id, source_message_id, source_run_id, created_at, updated_at, version, text_hash FROM memory_items;
DROP TABLE memory_items;
ALTER TABLE memory_items_new RENAME TO memory_items;
CREATE INDEX memory_items_by_workspace ON memory_items (workspace_id, status);
CREATE INDEX memory_items_by_text ON memory_items (workspace_id, text_hash) WHERE text_hash IS NOT NULL;
`;
