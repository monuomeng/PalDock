/**
 * 助手之间的请示（P4-16，2026-11-27 Willem 定）。约定同 001。
 * 专业助手原话问协调助手、协调助手原话回复，按编号关联；团队动态从这里取，主对话不出声。
 */
export const agentRequestsSchema = /* sql */ `
CREATE TABLE agent_requests (
  id              TEXT PRIMARY KEY,
  task_id         TEXT NOT NULL REFERENCES tasks (id),
  subtask_id      TEXT NOT NULL REFERENCES subtasks (id),
  run_id          TEXT NOT NULL REFERENCES runs (id),
  from_role       TEXT NOT NULL,
  body            TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'cancelled')),
  answer          TEXT,
  answered_by_run TEXT,
  created_at      TEXT NOT NULL,
  answered_at     TEXT
) STRICT;
CREATE INDEX agent_requests_by_subtask ON agent_requests (subtask_id, created_at);
CREATE INDEX agent_requests_open_by_task ON agent_requests (task_id) WHERE status = 'open';
`;
