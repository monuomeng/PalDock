/**
 * P5 第二片：个人偏好（契约见 docs/phases/p5-personal-assistant/plan.md「P5-04 数据契约」）。约定同 001。
 * - scope：session（带 session_id，只在那个对话）/ project（带 workspace_id）/ long（你的所有空间；personal 种类只在个人空间）。
 * - topic 不空时 rule 是规则 JSON（带 "v":1，领域层校验）；这一片只有 notify.quiet、notify.hold。
 * - text 是给人看、也是注入的那句话，存之前压成一行。status：active / paused / candidate / superseded（superseded_by 指顶掉它的那条）。
 * - skip_until 只 notify.quiet 用（「这次先关掉」）：focus_state 冻结，不能加列。
 * 删除是真删，审计不含正文。审批、权限、命令判定、授权都不读这张表。
 */
export const preferencesSchema = /* sql */ `
CREATE TABLE preferences (
  id                TEXT PRIMARY KEY,
  scope             TEXT NOT NULL CHECK (scope IN ('session', 'project', 'long')),
  workspace_id      TEXT REFERENCES workspaces (id),
  session_id        TEXT,
  kind              TEXT NOT NULL CHECK (kind IN ('style', 'notify', 'project_rule', 'personal')),
  topic             TEXT CHECK (topic IS NULL OR topic IN ('notify.quiet', 'notify.hold')),
  rule              TEXT CHECK (rule IS NULL OR json_valid(rule)),
  text              TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 300),
  status            TEXT NOT NULL CHECK (status IN ('active', 'paused', 'candidate', 'superseded')),
  superseded_by     TEXT,
  source            TEXT NOT NULL CHECK (source IN ('own_words', 'settings', 'inferred', 'confirmed')),
  channel           TEXT CHECK (channel IS NULL OR channel IN ('desk', 'feishu', 'telegram')),
  source_quote      TEXT CHECK (source_quote IS NULL OR length(source_quote) <= 200),
  source_message_id INTEGER,
  source_run_id     TEXT,
  valid_until       TEXT,
  skip_until        TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  version           INTEGER NOT NULL DEFAULT 1,
  CHECK ((scope = 'project' AND workspace_id IS NOT NULL AND session_id IS NULL)
      OR (scope = 'session' AND session_id IS NOT NULL)
      OR (scope = 'long' AND workspace_id IS NULL AND session_id IS NULL)),
  CHECK ((topic IS NULL) = (rule IS NULL)),
  CHECK (kind <> 'personal' OR scope = 'long'),
  CHECK (source <> 'inferred' OR status = 'candidate')
) STRICT;
CREATE INDEX preferences_active ON preferences (scope, workspace_id) WHERE status = 'active';
CREATE INDEX preferences_candidates ON preferences (status, source_run_id) WHERE status = 'candidate';
CREATE INDEX preferences_by_session ON preferences (session_id) WHERE session_id IS NOT NULL;
`;
