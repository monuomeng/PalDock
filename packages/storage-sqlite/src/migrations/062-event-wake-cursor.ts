/**
 * 事件游标（2026-12-04，AU-09 第 5 条，监督线程定）。约定同 001。
 * - event_wake_cursor：协调助手已经按事件生成唤醒到第几号事件。唤醒和游标在同一个事务里写，
 *   所以只剩「事件已提交、这一批还没处理」一种崩溃时点：启动时把游标之后的事件重新过一遍（唤醒的去重键 evt:事件号:task:任务 是第二道）。
 * - 只有一行（id = 1）。迁移时按当前最大事件号初始化，第一次启动不重放历史事件。
 */
export const eventWakeCursorSchema = /* sql */ `
CREATE TABLE event_wake_cursor (
  id  INTEGER PRIMARY KEY CHECK (id = 1),
  seq INTEGER NOT NULL CHECK (seq >= 0)
) STRICT;
INSERT INTO event_wake_cursor (id, seq) SELECT 1, COALESCE(MAX(seq), 0) FROM events;
`;
