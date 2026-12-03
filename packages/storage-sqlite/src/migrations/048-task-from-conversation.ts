/**
 * 管理端改版 AU-17（对话页右栏「这个对话里的任务」）。约定同 001。
 * 任务是哪个对话提出的：指向那个对话的对话任务（kind = 'conversation'）。只有一个来源：提出第一版计划的那次协调助手回合
 * 所在的对话（plans.proposed_by_run_id → runs.subtask_id → subtasks.task_id，那个任务是对话的才算）。
 * 新建任务页直接建的、渠道建的单子任务没有发起对话，为空。
 * 老任务回填一次：按第 1 版计划（每个任务的版本号唯一，走 UNIQUE (task_id, revision) 的自动索引）。
 * 清理：任务在库里不删，对话删掉时只删会话和消息（对话任务这一行留着），这一列不会悬空。
 */
export const taskFromConversationSchema = /* sql */ `
ALTER TABLE tasks ADD COLUMN from_conversation_task_id TEXT REFERENCES tasks (id);
UPDATE tasks
   SET from_conversation_task_id = (
     SELECT c.id
       FROM plans p
       JOIN runs r ON r.id = p.proposed_by_run_id
       JOIN subtasks s ON s.id = r.subtask_id
       JOIN tasks c ON c.id = s.task_id AND c.kind = 'conversation'
      WHERE p.task_id = tasks.id AND p.revision = 1)
 WHERE kind <> 'conversation';
CREATE INDEX tasks_from_conversation ON tasks (from_conversation_task_id, created_at) WHERE from_conversation_task_id IS NOT NULL;
`;
