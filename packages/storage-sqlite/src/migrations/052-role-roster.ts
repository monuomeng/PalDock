/**
 * 管理端改版 AU-22（按任务自动加助手）。约定同 001。
 * 新项目默认只启用协调助手和审阅助手（没有行时按这个默认）；协调助手的计划用到别的角色，你确认计划时宿主在同一个事务里加上，
 * 记下来源：original 升级前就有、default 新建项目时默认、task 因为哪个任务加的（source_task_id）、manual 你在项目页手动加或撤。
 * source_task_id 不加外键（任务在库里不删）。source_at 是记下这个来源的时间。撤掉 = enabled 置 0、来源记 manual，不删行。
 * 老项目：每个项目补齐专业助手的行，保持升级前的启用情况（原来没有行的按原来的默认全启用），来源记 original。
 */
export const roleRosterSchema = /* sql */ `
ALTER TABLE project_role_settings ADD COLUMN source TEXT NOT NULL DEFAULT 'original' CHECK (source IN ('original', 'default', 'task', 'manual'));
ALTER TABLE project_role_settings ADD COLUMN source_task_id TEXT;
ALTER TABLE project_role_settings ADD COLUMN source_at TEXT;

INSERT INTO project_role_settings (workspace_id, role, enabled, isolation, approval, version, updated_at, source)
SELECT w.id, p.role, 1, CASE p.workspace_access WHEN 'worktree_write' THEN 'worktree' ELSE 'readonly' END, 'worktree_auto', 1,
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'original'
  FROM workspaces w CROSS JOIN agent_profiles p
 WHERE p.role <> 'coordinator'
   AND NOT EXISTS (SELECT 1 FROM project_role_settings s WHERE s.workspace_id = w.id AND s.role = p.role);
`;
