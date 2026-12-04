/**
 * 答复轮（2026-12-04，AU-09 第 3 条 3b，监督线程定的规则）：你 @ 的成员这一步没有在跑、也不会自己开工时，
 * 宿主续用它原来的会话起一轮只读的答复，它在任务群里答你。约定同 001，做法同 054 的开工会：
 * - 不重建 runs（引用它的表太多）：purpose 存 'review'，加标记 reply = 1，读出来的 purpose 是 'reply'（见 columns.ts），
 *   按 purpose = 'work' / 'review' 判断的地方都不会把它算进去，用量按 purpose 分类时单独一类。
 * - attempt 和开工会一样往负数递减，不占节点的尝试次数；不改节点状态。
 * - 和开工会互斥：一次 Run 只能是其中一种。
 * - mentions.reply_message_id：成员对这条 @ 的答复记进任务群的那条消息（答复轮的最后回复，或成员用 reply_in_group 答的）。
 *   一条 @ 最多答一次；消息随对话删掉时置空，同 063 的 message_id。不建索引：只按投递编号读写。
 */
export const replyRunsSchema = /* sql */ `
ALTER TABLE runs ADD COLUMN reply INTEGER NOT NULL DEFAULT 0 CHECK (reply IN (0, 1) AND (reply = 0 OR (purpose = 'review' AND attempt < 0 AND kickoff = 0)));
ALTER TABLE mentions ADD COLUMN reply_message_id INTEGER REFERENCES messages (id) ON DELETE SET NULL;
`;
