/**
 * 任务代批（P4-15，2026-11-27 Willem 定）。约定同 001。
 * - sessions.lane：主会话分两条道。chat 是你和协调助手的对话；delegate 是每个项目一条的代批席位，
 *   需要判断的审批在这里开独立的协调回合，不排在主对话后面，也不出现在会话列表里。
 * - approvals.grant_op / fingerprint / purpose：这条审批按任务授权属于哪类操作、范围指纹（「本任务内同范围都允许」按它复用），
 *   以及第一屏给你看的说明（为了完成什么、为什么现在要你决定、和上次有何不同、会造成什么影响）；decision_note 是协调助手判断时给的一句话依据。
 * - audit_by_actor：团队动态（P4-16）按 Run 取宿主放行、拦下的记录。
 */
export const delegationSchema = /* sql */ `
ALTER TABLE sessions ADD COLUMN lane TEXT NOT NULL DEFAULT 'chat' CHECK (lane IN ('chat', 'delegate'));
ALTER TABLE approvals ADD COLUMN grant_op TEXT;
ALTER TABLE approvals ADD COLUMN fingerprint TEXT;
ALTER TABLE approvals ADD COLUMN purpose TEXT;
ALTER TABLE approvals ADD COLUMN decision_note TEXT;
CREATE INDEX audit_by_actor ON audit_log (actor, action, id);
`;
