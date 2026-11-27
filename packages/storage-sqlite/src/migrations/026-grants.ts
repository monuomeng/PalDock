/**
 * 项目授权与任务授权记录（P4-14，2026-11-27 Willem 定）。约定同 001。
 * - project_grants：每个项目只配置一次的授权（在哪里工作、谁来批、联网能否代批、启用的外部 MCP）。
 *   没有行的项目按新项目默认（当前项目 + 协调助手代批）。**已有项目升级时保留原先较严格的授权**：这里给迁移前就有的项目写一行
 *   「当前项目 + 我来批 + 联网问我」，和升级前「工作目录内自动批准、其余都问你」一致。
 * - run_grants：每次 Run 开始时的任务授权记录快照（范围 JSON、执行器、平台、各项限制落在哪一层），角色说明、宿主审批、团队动态都从这里取值。
 * - grant_exceptions：你或协调助手批准过的例外（「本任务内允许同范围复测」），按任务和范围指纹复用（开发修正后测试重跑仍算同一项工作）；任务结束、取消或范围变化即失效。
 */
export const grantsSchema = /* sql */ `
CREATE TABLE project_grants (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces (id),
  access       TEXT NOT NULL CHECK (access IN ('readonly', 'project', 'full')),
  approver     TEXT NOT NULL CHECK (approver IN ('me', 'coordinator')),
  network      TEXT NOT NULL CHECK (network IN ('off', 'delegated')),
  external_mcp TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(external_mcp) AND json_type(external_mcp) = 'array'),
  version      INTEGER NOT NULL,
  updated_at   TEXT NOT NULL
) STRICT;
INSERT INTO project_grants (workspace_id, access, approver, network, external_mcp, version, updated_at)
  SELECT id, 'project', 'me', 'off', '[]', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM workspaces;

CREATE TABLE run_grants (
  run_id         TEXT PRIMARY KEY REFERENCES runs (id),
  subtask_id     TEXT NOT NULL REFERENCES subtasks (id),
  role           TEXT NOT NULL,
  executor       TEXT NOT NULL,
  platform       TEXT NOT NULL,
  workspace_mode TEXT NOT NULL CHECK (workspace_mode IN ('current', 'worktree')),
  scope          TEXT NOT NULL CHECK (json_valid(scope)),
  enforcement    TEXT NOT NULL CHECK (json_valid(enforcement)),
  created_at     TEXT NOT NULL
) STRICT;
CREATE INDEX run_grants_by_subtask ON run_grants (subtask_id);

CREATE TABLE grant_exceptions (
  id          INTEGER PRIMARY KEY,
  task_id     TEXT NOT NULL REFERENCES tasks (id),
  op          TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  label       TEXT NOT NULL,
  decided_by  TEXT NOT NULL CHECK (decided_by IN ('you', 'coordinator')),
  approval_id TEXT,
  created_at  TEXT NOT NULL,
  revoked_at  TEXT
) STRICT;
CREATE INDEX grant_exceptions_active ON grant_exceptions (task_id, op) WHERE revoked_at IS NULL;
`;
