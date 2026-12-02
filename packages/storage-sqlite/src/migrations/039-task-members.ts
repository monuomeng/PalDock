/**
 * 管理端改版 AU-04 任务群成员。约定同 001。
 * - task_members：每个任务里的成员 = 一个角色位（稳定 ID、角色、同角色序号、改过的显示名、运行方式）。
 * - member_steps：计划的每一步归哪个成员；一旦定下就不再重算（计划改版只给新步骤分配）。单子任务的任务按一步算，键是子任务 ID。
 * - dispatches.member_id、runs.member_id：派工和 Run 挂成员 ID。改版前的为 NULL，界面按派工记录和 Run 推断。
 */
export const taskMembersSchema = /* sql */ `
CREATE TABLE task_members (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL REFERENCES tasks (id),
  role        TEXT NOT NULL,
  seq         INTEGER NOT NULL CHECK (seq >= 1),
  custom_name TEXT,
  run_mode    TEXT NOT NULL DEFAULT 'local' CHECK (run_mode IN ('local')),
  created_at  TEXT NOT NULL,
  UNIQUE (task_id, role, seq)
) STRICT;

CREATE TABLE member_steps (
  task_id     TEXT NOT NULL REFERENCES tasks (id),
  node_key    TEXT NOT NULL,
  member_id   TEXT NOT NULL REFERENCES task_members (id),
  assigned_at TEXT NOT NULL,
  PRIMARY KEY (task_id, node_key)
) STRICT, WITHOUT ROWID;

ALTER TABLE dispatches ADD COLUMN member_id TEXT REFERENCES task_members (id);
ALTER TABLE runs ADD COLUMN member_id TEXT REFERENCES task_members (id);
`;
