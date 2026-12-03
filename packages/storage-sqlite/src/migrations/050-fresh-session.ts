/**
 * 管理端改版 AU-20（「现在就让助手换新会话」）。约定同 001。
 * 协调助手的对话原来只在换模式 / 换执行器时才开新原生会话；这一列记「下次唤醒开新会话」：下次唤醒用已有的滚动摘要和最近的消息
 * 开新会话（说明在新会话开头重发一次，带上新的使用者档案），开了就清掉。正在跑的那一轮不打断。只用在对话（kind = 'main'）上。
 */
export const freshSessionSchema = /* sql */ `
ALTER TABLE sessions ADD COLUMN fresh_requested INTEGER NOT NULL DEFAULT 0 CHECK (fresh_requested IN (0, 1));
`;
