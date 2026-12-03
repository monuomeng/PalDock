/**
 * 管理端改版 AU-13 开工会（派发前澄清）。约定同 001。
 * - kickoffs：一版计划确认后开的一次开工会（每版计划最多一次）。held 是这次先挂起不派的子任务（新加或改了的节点）；
 *   brief 是协调助手写的「开工说明」（标明是它写的，原样发给成员，不进要求版本）；notice_id 是合起来问你的那张编号问题；
 *   note 是开工时写给你看的一句（谁没问上、协调助手没作答之类）。
 *   status：asking 成员在问、answering 等协调助手作答、waiting_user 等你答、started 已开工、stopped 任务叫停一并停掉。
 * - kickoff_members：每个有节点的角色一轮（按角色，不按节点；审阅不参加），挂在这个角色的第一个节点上跑，只读。
 *   status：pending 还没起、running 在问、asked 交了问题、clear 交了「没有疑问」、silent 没交就结束了（按没有疑问处理）、
 *   failed / stopped / timeout 那一轮失败、被叫停、10 分钟没交（不卡住开工，开工会卡上写明，reason 是原因）。
 * - kickoff_questions：每条问题一行；answered_by 是协调助手还是你，ask_user 是协调助手标了「问用户」，
 *   later 是协调助手标了「以后也适用」（这轮只记标记，记忆功能做好后才能存）。
 * - project_agent_settings.kickoff：项目页「开工前先开会」开关，默认开。
 */
export const kickoffsSchema = /* sql */ `
CREATE TABLE kickoffs (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES tasks (id),
  plan_id    TEXT NOT NULL UNIQUE REFERENCES plans (id),
  status     TEXT NOT NULL CHECK (status IN ('asking', 'answering', 'waiting_user', 'started', 'stopped')),
  held       TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(held)),
  brief      TEXT,
  notice_id  INTEGER,
  note       TEXT,
  version    INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
-- 任务页取最近一次；派单前查这个任务有没有还开着的开工会（挂起的节点不派）；重启时接着走还开着的
CREATE INDEX kickoffs_by_task ON kickoffs (task_id, created_at);
CREATE INDEX kickoffs_open ON kickoffs (status) WHERE status IN ('asking', 'answering', 'waiting_user');

CREATE TABLE kickoff_members (
  kickoff_id TEXT NOT NULL REFERENCES kickoffs (id),
  role       TEXT NOT NULL,
  subtask_id TEXT NOT NULL REFERENCES subtasks (id),
  run_id     TEXT REFERENCES runs (id),
  status     TEXT NOT NULL CHECK (status IN ('pending', 'running', 'asked', 'clear', 'silent', 'failed', 'stopped', 'timeout')),
  reason     TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (kickoff_id, role)
) STRICT;
-- 这次 Run 是不是开工会那一轮（工具只在这一轮能用；Run 结束时找回成员）
CREATE INDEX kickoff_members_by_run ON kickoff_members (run_id) WHERE run_id IS NOT NULL;

CREATE TABLE kickoff_questions (
  id          INTEGER PRIMARY KEY,
  kickoff_id  TEXT NOT NULL REFERENCES kickoffs (id),
  role        TEXT NOT NULL,
  body        TEXT NOT NULL,
  answer      TEXT,
  answered_by TEXT CHECK (answered_by IN ('coordinator', 'user')),
  ask_user    INTEGER NOT NULL DEFAULT 0 CHECK (ask_user IN (0, 1)),
  later       INTEGER NOT NULL DEFAULT 0 CHECK (later IN (0, 1)),
  created_at  TEXT NOT NULL
) STRICT;
CREATE INDEX kickoff_questions_by_kickoff ON kickoff_questions (kickoff_id, id);

ALTER TABLE project_agent_settings ADD COLUMN kickoff INTEGER NOT NULL DEFAULT 1 CHECK (kickoff IN (0, 1));
`;
