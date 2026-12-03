/**
 * 管理端改版 AU-02 b 段。约定同 001。
 * 任务群发言流里判断一句话的回复在不在任务上（MessageStore.ofTask）：按消息找它的唤醒，原来只能扫整个对话的唤醒。
 */
export const wakeByMessageSchema = /* sql */ `
CREATE INDEX wakes_by_message ON wakes (message_id) WHERE message_id IS NOT NULL;
`;
