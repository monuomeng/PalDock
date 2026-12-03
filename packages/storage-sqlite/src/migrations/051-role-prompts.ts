/**
 * 管理端改版 AU-21（按项目、按助手改提示词）。约定同 001。
 * 每个项目每个角色一行：用户写的职责、做事习惯、汇报风格，拼在基础运行约定和使用者档案后面；三段都空 = 和没有这个功能时逐字相同。
 * 只存当前一版（version 每存一次加 1，存时带上看到的版本，防止两处同时改互相覆盖）；每次开工用的全文由运行快照（AU-03）存着。
 * 「恢复默认」= 三段清空（行留着，版本照加）。项目删了这几行跟着留（项目不删库）。
 */
export const rolePromptsSchema = /* sql */ `
CREATE TABLE role_prompts (
  workspace_id TEXT NOT NULL REFERENCES workspaces (id),
  role         TEXT NOT NULL,
  duty         TEXT NOT NULL DEFAULT '',
  habits       TEXT NOT NULL DEFAULT '',
  reporting    TEXT NOT NULL DEFAULT '',
  version      INTEGER NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (workspace_id, role)
) STRICT;
`;
