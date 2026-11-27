/**
 * 请示转给用户（P4-19 收尾，2026-11-27）：协调助手拿不准、要用户拿主意时，把请示转成一个问你的问题（Q 编号），
 * 你的答复直接交回发起请示的助手。escalated_at / escalation：转给你的时间和问你的那句话；answered_by_run 为 NULL 表示是你答的。
 */
export const requestEscalationSchema = /* sql */ `
ALTER TABLE agent_requests ADD COLUMN escalated_at TEXT;
ALTER TABLE agent_requests ADD COLUMN escalation TEXT;
`;
