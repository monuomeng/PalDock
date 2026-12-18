/**
 * P5 第一片：个人待办和提醒（契约见 docs/phases/p5-personal-assistant/plan.md「P5-00 数据契约」）。约定同 001。
 * - todos：一条待办。workspace_id 是个人空间或某个项目；私事都在个人空间，宿主按它过滤。
 *   status 七种；needs_confirm = 1 时交办的任务成功后进 waiting_confirm 等你点完成；notify = group 才投回群里。
 * - todo_triggers：一条待办的提醒，一次性（fire_at）或周期（rule，只认四种）。next_fire_at 为空 = 不再响（完成、取消时清空）。
 * - todo_fires：每一次到点一行，主键 (trigger_id, fire_at) 兼去重。推进提醒和写这一行同一个事务；投递从 pending 取。
 *   missed = 错过超过 12 小时、等进错过事项汇总；delivered、summarized 的旧行跟着保留期清。
 * - day_plans：只存你手动调过的今日次序，「今天先做 B」只写这里。
 * 时间存 ISO UTC；planned_on、active_from / active_to、day_plans.date 是本机日期 YYYY-MM-DD。删除是真删（触发器、到点记录、今日次序跟着删）。
 */
export const todosSchema = /* sql */ `
CREATE TABLE todos (
  id                     TEXT PRIMARY KEY,
  workspace_id           TEXT NOT NULL REFERENCES workspaces (id),
  title                  TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  note                   TEXT CHECK (note IS NULL OR length(note) <= 2000),
  planned_on             TEXT,
  due_at                 TEXT,
  importance             INTEGER NOT NULL DEFAULT 2 CHECK (importance IN (1, 2, 3)),
  pinned_rank            INTEGER,
  status                 TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'doing', 'waiting_others', 'waiting_confirm', 'postponed', 'done', 'cancelled')),
  needs_confirm          INTEGER NOT NULL DEFAULT 1 CHECK (needs_confirm IN (0, 1)),
  notify                 TEXT NOT NULL DEFAULT 'me' CHECK (notify IN ('me', 'group')),
  next_step              TEXT,
  waiting_on             TEXT,
  linked_task_id         TEXT REFERENCES tasks (id) ON DELETE SET NULL,
  source                 TEXT NOT NULL CHECK (source IN ('desk', 'feishu', 'telegram', 'assistant')),
  source_message_id      INTEGER,
  origin_conversation_id TEXT,
  postponed_from         TEXT,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  done_at                TEXT,
  version                INTEGER NOT NULL DEFAULT 1
) STRICT;
CREATE INDEX todos_by_workspace ON todos (workspace_id, status, due_at);
CREATE INDEX todos_by_planned ON todos (status, planned_on);
CREATE INDEX todos_by_task ON todos (linked_task_id) WHERE linked_task_id IS NOT NULL;

CREATE TABLE todo_triggers (
  id            TEXT PRIMARY KEY,
  todo_id       TEXT NOT NULL REFERENCES todos (id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('once', 'recurring')),
  fire_at       TEXT,
  rule          TEXT CHECK (rule IS NULL OR json_valid(rule)),
  active_from   TEXT,
  active_to     TEXT,
  next_fire_at  TEXT,
  last_fired_at TEXT,
  snoozed_until TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  CHECK ((kind = 'once' AND fire_at IS NOT NULL AND rule IS NULL) OR (kind = 'recurring' AND rule IS NOT NULL))
) STRICT;
CREATE INDEX todo_triggers_by_todo ON todo_triggers (todo_id);
CREATE INDEX todo_triggers_due ON todo_triggers (next_fire_at) WHERE next_fire_at IS NOT NULL;

CREATE TABLE todo_fires (
  trigger_id   TEXT NOT NULL REFERENCES todo_triggers (id) ON DELETE CASCADE,
  fire_at      TEXT NOT NULL,
  todo_id      TEXT NOT NULL REFERENCES todos (id) ON DELETE CASCADE,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'missed', 'summarized')),
  created_at   TEXT NOT NULL,
  delivered_at TEXT,
  PRIMARY KEY (trigger_id, fire_at)
) STRICT, WITHOUT ROWID;
CREATE INDEX todo_fires_open ON todo_fires (status, fire_at) WHERE status IN ('pending', 'missed');
CREATE INDEX todo_fires_by_todo ON todo_fires (todo_id);

CREATE TABLE day_plans (
  date    TEXT NOT NULL,
  todo_id TEXT NOT NULL REFERENCES todos (id) ON DELETE CASCADE,
  rank    INTEGER NOT NULL,
  PRIMARY KEY (date, todo_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX day_plans_by_todo ON day_plans (todo_id);
`;
