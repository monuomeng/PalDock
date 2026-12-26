/**
 * 唤醒没有自己开一轮时是怎么处理的（自主协作专项，评估开关后面；监督线程 2026-12-26 同意暂用 075）。约定同 001。
 * - wakes.handling：kept 只记了进度、等下一轮带上；told 已经带给了 into_wake 那一轮；joined 和 into_wake 那一轮的话合在一起处理。
 *   空是照常自己开一轮的。以前靠说明（note）里的文字认，说明现在只给人看。
 * - wakes.into_wake：带给了、合到了哪一次唤醒。不设外键：删对话时按会话整批删，不必逐条查。
 * 不回填：安装包里这几组一直关着，没有这样的唤醒。
 */
export const wakeHandlingSchema = /* sql */ `
ALTER TABLE wakes ADD COLUMN handling TEXT CHECK (handling IN ('kept', 'told', 'joined'));
ALTER TABLE wakes ADD COLUMN into_wake INTEGER;
-- 每开一轮查一次还攒着的
CREATE INDEX wakes_kept ON wakes (session_id, id) WHERE handling = 'kept';
`;
