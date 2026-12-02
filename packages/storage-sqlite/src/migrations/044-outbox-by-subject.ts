/**
 * 管理端改版 AU-15 返工。约定同 001。
 * 回执卡片每次原地更新都在 outbox 记一行；回执收起时只留每个主题最后一行（OutboxPort.pruneSubject）。
 * 按会话 + 主题找行的索引：删较早的行、查主题最近一张的投递状态（subjectStatus）都走它。
 */
export const outboxBySubjectSchema = /* sql */ `
CREATE INDEX outbox_by_subject ON outbox (target, subject, id) WHERE subject IS NOT NULL;
`;
