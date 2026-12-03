/**
 * 管理端改版 AU-02 b 段（任务群的发言流）。约定同 001。
 * 你在任务群输入框里说的话、确定针对某个任务的渠道回复、协调助手对这些话的回复，记下是哪个任务的。
 * 老消息不回填（按时间猜会把别的事混进来），界面上对 046 之前建的任务说明「开工后你在对话里说的话没有记到任务上」。
 * 清理：任务在库里不删，这一列不会悬空。消息只在删对话时连行删掉（chat.delete）：删对话前要求里面提到的任务都已结束
 * （原来只看这个对话提出的任务，现在加上记在这个对话里的任务群发言所属的任务），删掉后任务群里这些话也就没了；
 * 验收依据存的是原话的拷贝（task_requirements），不受影响。消息没有按天数的清理。
 */
export const messageTaskSchema = /* sql */ `
ALTER TABLE messages ADD COLUMN task_id TEXT REFERENCES tasks (id);
CREATE INDEX messages_by_task ON messages (task_id, id) WHERE task_id IS NOT NULL;
`;
