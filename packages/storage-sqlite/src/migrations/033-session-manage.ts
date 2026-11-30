/**
 * 会话管理（2026-11-30，仿 Claude 侧边栏）：置顶、归档、删除、命名来源。约定同 001。
 * - pinned_at：置顶时间，置顶的排在项目分组最前；archived_at：归档时间，列表和 /sessions 不列，收到新消息自动取消归档。
 * - deleted_at：删除时间。消息、通知、问题、摘要、唤醒一并删掉；会话行和对话任务留着，
 *   因为协调助手的 Run、它提出的计划都挂在对话任务上，任务记录要留在「任务」页。
 * - title_source：default（「会话 N」）、auto（用第一条消息自动起的）、user（你改过）；只有 default 会自动改名。
 */
export const sessionManageSchema = /* sql */ `
ALTER TABLE sessions ADD COLUMN pinned_at TEXT;
ALTER TABLE sessions ADD COLUMN archived_at TEXT;
ALTER TABLE sessions ADD COLUMN deleted_at TEXT;
ALTER TABLE sessions ADD COLUMN title_source TEXT NOT NULL DEFAULT 'default' CHECK (title_source IN ('default', 'auto', 'user'));
`;
