/**
 * P5 第三片项目管家：阶段和巡检（规则见 domain/inspection.ts，监督审 X1–X14）。约定同 001。
 * - project_status：他手动改的阶段和里程碑；没有这一行 = 迭代、没有里程碑。
 * - inspection_sources：每个项目一个巡检来源（这一版只有 github）。enabled = 0 时一次请求都不发（X1）。
 *   watch 是 JSON（看哪几类、哪些标签算要叫我）；credential 只存凭据库里那一项的名字，令牌不进库（X14）。
 * - inspection_seen：见过的 issue / PR 编号、那时是否指派给他、还开没开着（等跟进只列开着、还指派给他的），不存外部文字。
 * - inspection_lines：每条（分支、工作流）线的检查状态，带上一个状态（健康要看出「恢复了」）。
 * - inspection_hits：命中记录；标题等外部文字进库前已清过、截到 120 字；url 只存核对过是这个仓库的。
 *   head_sha 只存 40 位小写十六进制（别的存空），显示截前 7 位。
 * - inspection_requests：每次巡检发了几个请求，不带令牌的预算按滑动一小时算（X6）；一天前的清掉。
 * - watch_rules：关注规则。GitHub 那几类（actions、new_issue、assigned、label）和巡检「看什么」的勾是同一个开关，
 *   这里只记是哪句话、哪天、在哪说的，暂不暂停看勾；本地那一类（local_check）是规则独有的，paused、armed 只对它有意义：
 *   存下时上膛，记下一次没过的检查就叫一次并卸掉，记下一次通过再上膛。
 * - todo_origins：「记成待办」那条待办来自哪条命中。todos.title 由宿主写（只含类别和编号），外部标题只放这里，
 *   给人看的地方从这里取，给模型的地方不读这张表。同一条命中只建一条待办。
 */
export const stewardSchema = /* sql */ `
CREATE TABLE project_status (
  workspace_id     TEXT PRIMARY KEY REFERENCES workspaces (id),
  stage            TEXT NOT NULL DEFAULT 'iterating' CHECK (stage IN ('iterating', 'pre_release', 'released')),
  stage_changed_at TEXT,
  milestone_title  TEXT CHECK (milestone_title IS NULL OR length(milestone_title) BETWEEN 1 AND 120),
  milestone_on     TEXT,
  updated_at       TEXT NOT NULL
) STRICT;

CREATE TABLE inspection_sources (
  workspace_id    TEXT PRIMARY KEY REFERENCES workspaces (id),
  kind            TEXT NOT NULL CHECK (kind IN ('github')),
  owner           TEXT NOT NULL,
  repo            TEXT NOT NULL,
  enabled         INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  default_branch  TEXT,
  branches        TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(branches)),
  watch           TEXT NOT NULL CHECK (json_valid(watch)),
  on_hit          TEXT NOT NULL DEFAULT 'notify' CHECK (on_hit IN ('notify', 'task')),
  credential      TEXT,
  login           TEXT,
  baseline_at     TEXT,
  baselined_branches TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(baselined_branches)),
  issues_since    TEXT,
  issues_etag     TEXT,
  last_checked_at TEXT,
  last_result     TEXT CHECK (last_result IS NULL OR last_result IN ('ok', 'not_found', 'limited', 'budget', 'unauthorized', 'token_missing', 'failed')),
  last_reason     TEXT,
  failing_since   TEXT,
  limited_until   TEXT,
  moved           INTEGER NOT NULL DEFAULT 0 CHECK (moved IN (0, 1)),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
) STRICT;
CREATE INDEX inspection_sources_enabled ON inspection_sources (enabled) WHERE enabled = 1;

CREATE TABLE inspection_seen (
  workspace_id   TEXT NOT NULL REFERENCES workspaces (id),
  number         INTEGER NOT NULL,
  assigned_to_me INTEGER NOT NULL CHECK (assigned_to_me IN (0, 1)),
  open           INTEGER NOT NULL DEFAULT 1 CHECK (open IN (0, 1)),
  PRIMARY KEY (workspace_id, number)
) STRICT, WITHOUT ROWID;

CREATE TABLE inspection_lines (
  workspace_id    TEXT NOT NULL REFERENCES workspaces (id),
  branch          TEXT NOT NULL,
  workflow_id     INTEGER NOT NULL,
  workflow_name   TEXT NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('green', 'red')),
  last_run_id     INTEGER NOT NULL,
  acknowledged    INTEGER NOT NULL DEFAULT 0 CHECK (acknowledged IN (0, 1)),
  run_url         TEXT,
  changed_at      TEXT NOT NULL,
  prev_state      TEXT CHECK (prev_state IS NULL OR prev_state IN ('green', 'red')),
  prev_changed_at TEXT,
  head_sha        TEXT CHECK (head_sha IS NULL OR (length(head_sha) = 40 AND head_sha NOT GLOB '*[^0-9a-f]*')),
  PRIMARY KEY (workspace_id, branch, workflow_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE inspection_hits (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspaces (id),
  round_at        TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('new_issue', 'new_pr', 'assigned', 'check_failed', 'check_recovered')),
  stable_key      TEXT NOT NULL,
  number          INTEGER,
  title           TEXT NOT NULL CHECK (length(title) <= 120),
  labels          TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(labels)),
  branch          TEXT,
  workflow        TEXT,
  url             TEXT,
  urgent          INTEGER NOT NULL DEFAULT 0 CHECK (urgent IN (0, 1)),
  assigned_to_me  INTEGER NOT NULL DEFAULT 0 CHECK (assigned_to_me IN (0, 1)),
  head_sha        TEXT CHECK (head_sha IS NULL OR (length(head_sha) = 40 AND head_sha NOT GLOB '*[^0-9a-f]*')),
  acknowledged_at TEXT,
  created_at      TEXT NOT NULL
) STRICT;
CREATE INDEX inspection_hits_by_workspace ON inspection_hits (workspace_id, created_at);

CREATE TABLE inspection_requests (
  at           TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  authed       INTEGER NOT NULL CHECK (authed IN (0, 1)),
  count        INTEGER NOT NULL CHECK (count >= 0)
) STRICT;
CREATE INDEX inspection_requests_by_time ON inspection_requests (authed, at);

CREATE TABLE watch_rules (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspaces (id),
  kind              TEXT NOT NULL CHECK (kind IN ('local_check', 'actions', 'new_issue', 'assigned', 'label')),
  label             TEXT CHECK ((kind = 'label') = (label IS NOT NULL) AND (label IS NULL OR length(label) BETWEEN 1 AND 120)),
  source            TEXT NOT NULL CHECK (source IN ('desk', 'feishu', 'telegram', 'page')),
  source_message_id INTEGER,
  paused            INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  armed             INTEGER NOT NULL DEFAULT 1 CHECK (armed IN (0, 1)),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
) STRICT;
-- 同一个项目同一类（标签按小写）只有一条
CREATE UNIQUE INDEX watch_rules_one ON watch_rules (workspace_id, kind, lower(coalesce(label, '')));

CREATE TABLE todo_origins (
  todo_id    TEXT PRIMARY KEY REFERENCES todos (id) ON DELETE CASCADE,
  hit_id     TEXT NOT NULL UNIQUE REFERENCES inspection_hits (id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('issue', 'pr', 'check')),
  number     INTEGER,
  url        TEXT,
  title      TEXT NOT NULL CHECK (length(title) <= 120),
  created_at TEXT NOT NULL
) STRICT;

-- 「交给助手看看」开的唤醒（同一条命中还在排队或在跑时不再开）和它开出来的协调助手那几次 Run（只能看和汇报，提的计划不自动确认）。
-- 唤醒重启后会重排、换一次新的 Run，所以 Run 单记一张表，旧的那次也留着。
CREATE TABLE handover_wakes (
  wake_id    INTEGER PRIMARY KEY REFERENCES wakes (id) ON DELETE CASCADE,
  hit_id     TEXT NOT NULL REFERENCES inspection_hits (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX handover_wakes_by_hit ON handover_wakes (hit_id);
CREATE TABLE handover_runs (
  run_id     TEXT PRIMARY KEY REFERENCES runs (id) ON DELETE CASCADE,
  wake_id    INTEGER NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
`;
