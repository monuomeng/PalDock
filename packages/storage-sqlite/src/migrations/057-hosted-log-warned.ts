/**
 * 管理端改版 AU-14 第 4 个提交：托管进程的日志超过一定大小时提醒你一次（不自动停、不截断），记下提醒过的时间。约定同 001。
 */
export const hostedLogWarnedSchema = /* sql */ `
ALTER TABLE hosted_processes ADD COLUMN log_warned_at TEXT;
`;
