/**
 * 团队链路可见（P4-19，2026-11-27 Willem 定）。约定同 001。
 * - dispatches：每次派工一条（谁派、派给哪个角色、做什么），Run 起来后补 run_id；团队动态的派工行只从这里来。
 * - approvals.reason：执行器自述为什么要这项权限（原来拼在 detail 末尾）；
 *   approvals.route_reason / routed_at：协调助手拿不准、超时或这一轮没给决定，转给你的原因和时间。
 * - messages.speaker：这条消息是谁说的（coordinator / reviewer / paldock 之类；你的话为 NULL）。
 * - run_results.outside_writes（P4-20）：PalDock 观察到的、写到工作目录以外的路径（JSON 数组）；没观察到为 NULL。
 * - user_notices.ask_native_id：专业助手（执行器）问你的问题，答复按它交回那次执行（Claude 的 AskUserQuestion，2026-11-27 实测）。
 */
export const teamTraceSchema = /* sql */ `
CREATE TABLE dispatches (
  id            TEXT PRIMARY KEY,
  task_id       TEXT NOT NULL REFERENCES tasks (id),
  subtask_id    TEXT NOT NULL REFERENCES subtasks (id),
  kind          TEXT NOT NULL CHECK (kind IN ('work', 'rework', 'resume', 'review')),
  origin        TEXT NOT NULL CHECK (origin IN ('coordinator', 'you', 'gate', 'restart')),
  role          TEXT NOT NULL,
  brief         TEXT NOT NULL,
  run_id        TEXT REFERENCES runs (id),
  dispatched_at TEXT NOT NULL
) STRICT;
CREATE INDEX dispatches_by_subtask ON dispatches (subtask_id, dispatched_at);
ALTER TABLE approvals ADD COLUMN reason TEXT;
ALTER TABLE approvals ADD COLUMN route_reason TEXT;
ALTER TABLE approvals ADD COLUMN routed_at TEXT;
ALTER TABLE messages ADD COLUMN speaker TEXT;
ALTER TABLE user_notices ADD COLUMN ask_native_id TEXT;
ALTER TABLE run_results ADD COLUMN outside_writes TEXT;
`;
