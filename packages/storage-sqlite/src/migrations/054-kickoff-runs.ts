/**
 * 管理端改版 AU-13：开工会那一轮的 Run 要和审阅分开。约定同 001。
 * runs.purpose 的 CHECK（008）只有 work / review，改 CHECK 要重建 runs，而引用它的有 18 张表和一个视图，
 * 所以不重建：开工会的 Run 加标记 kickoff = 1，purpose 仍存 'review'（按 purpose = 'work' 取最近一次工作 Run 的查询照旧排除它），
 * 读出来的记录里 purpose 是 'kickoff'（见 columns.ts），用例层判断「是不是审阅」时不会把它算进去。
 * 开工会的 Run 的 attempt 用负数（-1、-2…）：不占节点的尝试次数，之后第一次工作 Run 仍是第 1 次。
 */
export const kickoffRunsSchema = /* sql */ `
ALTER TABLE runs ADD COLUMN kickoff INTEGER NOT NULL DEFAULT 0 CHECK (kickoff IN (0, 1) AND (kickoff = 0 OR (purpose = 'review' AND attempt < 0)));
`;
