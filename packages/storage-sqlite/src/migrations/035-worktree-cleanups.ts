/**
 * 工作树清理（P4-17，2026-11-30 Willem 批准）。约定同 001。
 * 一次清理一行：盘点结果（scan，JSON）和确认后每一项的处置与结果（results，JSON）。不改 git_ops（它的 kind 有 CHECK 约束）。
 * 「你上次选了保留」从这里读：同一项目最近几次清理里你选了 keep 的目录。
 */
export const worktreeCleanupsSchema = /* sql */ `
CREATE TABLE worktree_cleanups (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id),
  session_id   TEXT,
  run_id       TEXT,
  status       TEXT NOT NULL CHECK (status IN ('proposed', 'running', 'done', 'cancelled')),
  scan         TEXT NOT NULL CHECK (json_valid(scan)),
  results      TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(results)),
  version      INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL,
  decided_at   TEXT
) STRICT;
CREATE INDEX worktree_cleanups_by_workspace ON worktree_cleanups (workspace_id, created_at);
CREATE INDEX worktree_cleanups_by_session ON worktree_cleanups (session_id, created_at) WHERE session_id IS NOT NULL;
`;
