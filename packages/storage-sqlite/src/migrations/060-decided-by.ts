/**
 * 决定记下来源（2026-12-04，research-task-analysis.md 3.8）。约定同 001。
 * - run_reviews.decided_by：这条验收结论是谁做的（user 你、reviewer 审阅助手、coordinator 协调助手、host PalDock 按规则）。
 *   老数据留空，不回填：显示时写「来源没有记录」，不按有没有审阅 Run 去猜。
 */
export const decidedBySchema = /* sql */ `
ALTER TABLE run_reviews ADD COLUMN decided_by TEXT CHECK (decided_by IN ('user', 'reviewer', 'coordinator', 'host'));
`;
