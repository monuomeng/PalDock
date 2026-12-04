/**
 * 「需要你做」卡片（2026-12-04，research-task-analysis.md 三、E1）。约定同 001。
 * - user_actions：只有你能做的事，一张卡片一行。source coordinator 是协调助手在对话里发的，node 是计划节点的成员交接时带的 needsUser。
 *   session_id 是卡片出在哪个对话；subtask_id 是哪个节点在等（协调助手发的为空）。steps 是 JSON 数组。
 *   content 是卡片上直接摆的全文；太长时另存到任务的输出目录，content 为空、content_path 记文件。
 *   status：open 等你、answered 你发回来了、declined 你不做了、void 作废；reply 是你回的话或不做的原因。
 * 节点「等你」不改 subtasks.outcome 的取值（那一列的 CHECK 改不了，要重建表）：有 open 的 node 卡片就是在等你。
 */
export const userActionsSchema = /* sql */ `
CREATE TABLE user_actions (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspaces (id),
  task_id           TEXT NOT NULL REFERENCES tasks (id),
  session_id        TEXT NOT NULL REFERENCES sessions (id),
  run_id            TEXT NOT NULL REFERENCES runs (id),
  subtask_id        TEXT REFERENCES subtasks (id),
  source            TEXT NOT NULL CHECK (source IN ('coordinator', 'node')),
  title             TEXT NOT NULL,
  steps             TEXT NOT NULL,
  content           TEXT,
  content_path      TEXT,
  content_bytes     INTEGER NOT NULL CHECK (content_bytes >= 0),
  send_back         TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('open', 'answered', 'declined', 'void')),
  reply             TEXT,
  reply_message_id  INTEGER REFERENCES messages (id),
  version           INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL,
  closed_at         TEXT
) STRICT;
-- 对话里列卡片
CREATE INDEX user_actions_by_session ON user_actions (session_id, created_at);
-- 你说话时找这个对话里还在等你的卡片
CREATE INDEX user_actions_open ON user_actions (session_id, created_at) WHERE status = 'open';
`;
