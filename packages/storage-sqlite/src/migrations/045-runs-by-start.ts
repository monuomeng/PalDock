/**
 * 管理端改版 AU-11 用量。约定同 001。
 * 用量按 Run 的开始时间取一段范围再分组：按开始时间的索引。
 */
export const runsByStartSchema = /* sql */ `
CREATE INDEX runs_by_start ON runs (started_at);
`;
