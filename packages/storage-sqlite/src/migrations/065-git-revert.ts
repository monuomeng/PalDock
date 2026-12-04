/**
 * 撤回助手的改动（2026-12-04，AU-10）：Git 卡片多一种 revert，只在工作区里撤掉有写入证据的块（第 2 类），不碰暂存区。约定同 001。
 * git_ops 的 kind 是 CHECK 约束，照 018 的做法重建这张表（没有别的表引用它），列、索引照旧（含 040 的 confirmed_at），数据原样搬过来。
 */
export const gitRevertSchema = /* sql */ `
CREATE TABLE git_ops_new (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id),
  session_id   TEXT,
  run_id       TEXT,
  kind         TEXT NOT NULL CHECK (kind IN ('commit', 'push', 'merge', 'index', 'revert')),
  status       TEXT NOT NULL CHECK (status IN ('proposed', 'done', 'failed', 'cancelled', 'stale')),
  request      TEXT NOT NULL CHECK (json_valid(request)),
  result       TEXT,
  version      INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL,
  decided_at   TEXT,
  confirmed_at TEXT
) STRICT;
INSERT INTO git_ops_new (id, workspace_id, session_id, run_id, kind, status, request, result, version, created_at, decided_at, confirmed_at)
  SELECT id, workspace_id, session_id, run_id, kind, status, request, result, version, created_at, decided_at, confirmed_at FROM git_ops;
DROP TABLE git_ops;
ALTER TABLE git_ops_new RENAME TO git_ops;
CREATE INDEX git_ops_open ON git_ops (workspace_id, created_at) WHERE status = 'proposed';
CREATE INDEX git_ops_by_session ON git_ops (session_id, created_at);
CREATE INDEX git_ops_unfinished ON git_ops (confirmed_at) WHERE status = 'proposed' AND confirmed_at IS NOT NULL;
`;
