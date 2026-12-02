/**
 * 管理端改版 AU-05 补充。约定同 001。
 * - grant_exceptions_by_task：成员资料看某次 Run 时要列当时生效的例外，包括后来撤销的（任务结束时一并撤销）。
 *   已有的 grant_exceptions_active 只收没撤销的。
 */
export const exceptionHistorySchema = /* sql */ `
CREATE INDEX grant_exceptions_by_task ON grant_exceptions (task_id);
`;
