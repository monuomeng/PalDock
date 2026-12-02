/**
 * 管理端改版 AU-06 审批内容结构。约定同 001。
 * - approvals：背景与目标、改动内容、影响和预期结果、为什么要你决定、建议；批准后的实际结果（outcome 两层：先 pending，收到结果再改）。
 *   改版前的审批这些都为 NULL，界面照旧显示 purpose。
 * - git_ops.confirmed_at：你确认、开始执行的时间；执行期间卡片还是 proposed，有确认时间就不能再确认第二次。
 */
export const approvalContentSchema = /* sql */ `
ALTER TABLE approvals ADD COLUMN background TEXT;
ALTER TABLE approvals ADD COLUMN change_text TEXT;
ALTER TABLE approvals ADD COLUMN impact TEXT;
ALTER TABLE approvals ADD COLUMN ask_why TEXT;
ALTER TABLE approvals ADD COLUMN suggestion TEXT;
ALTER TABLE approvals ADD COLUMN outcome TEXT CHECK (outcome IN ('pending', 'succeeded', 'failed', 'unreported'));
ALTER TABLE approvals ADD COLUMN outcome_text TEXT;
ALTER TABLE approvals ADD COLUMN outcome_at TEXT;
-- Run 结束时取这一轮还在等结果的审批
CREATE INDEX approvals_awaiting_outcome ON approvals (run_id) WHERE outcome = 'pending';

ALTER TABLE git_ops ADD COLUMN confirmed_at TEXT;
-- 服务启动时找执行中途退出的卡片
CREATE INDEX git_ops_unfinished ON git_ops (confirmed_at) WHERE status = 'proposed' AND confirmed_at IS NOT NULL;
`;
