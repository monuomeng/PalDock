/**
 * 管理端改版 AU-00 完成判定。约定同 001。
 * - task_requirements：任务要求的各个版本，v1 是你的原话；AU-10 的变更、AU-13 的开工确认单接着往上加，不再改结构。
 * - run_handoffs.goal_met：助手自报目标达成没有（必填后才有值，改版前的为 NULL）。
 * - run_reviews.requirement_met：审阅助手对照原话判的做到了没有。
 * - subtasks.outcome：交给你的节点是「未达成」（如实报告没做到）还是「卡住」（检查没过、被拒、冲突等）；你接受未达成后保留，界面写「未达成，已由你关闭」。
 * - plan_preflights：开工预检的结果和你的选择（每版计划一行）；tasks.workspace_mode：计划确认时你选了「这个任务改用共享当前分支」
 *   就记 current，NULL 表示跟项目设置走（节点开工后不再改）。
 * - wakes_by_run、plans_by_proposer：从提出计划的 Run 找回触发它的消息，以及同一对话里上一次提计划的位置。
 */
export const doneCriteriaSchema = /* sql */ `
CREATE TABLE task_requirements (
  id                 INTEGER PRIMARY KEY,
  task_id            TEXT NOT NULL REFERENCES tasks (id),
  subtask_id         TEXT REFERENCES subtasks (id),
  version            INTEGER NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN ('original', 'kickoff', 'change', 'correction')),
  status             TEXT NOT NULL CHECK (status IN ('pending', 'active', 'rejected')),
  source             TEXT NOT NULL CHECK (source IN ('message', 'task_form', 'none')),
  body               TEXT NOT NULL,
  source_message_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(source_message_ids)),
  created_at         TEXT NOT NULL,
  UNIQUE (task_id, version)
) STRICT;

ALTER TABLE run_handoffs ADD COLUMN goal_met INTEGER CHECK (goal_met IN (0, 1));
ALTER TABLE run_reviews ADD COLUMN requirement_met INTEGER CHECK (requirement_met IN (0, 1));
ALTER TABLE subtasks ADD COLUMN outcome TEXT CHECK (outcome IN ('unmet', 'stuck'));
-- 任务列表数「未达成、已由你关闭」的节点
CREATE INDEX subtasks_unmet ON subtasks (task_id) WHERE outcome = 'unmet';

CREATE TABLE plan_preflights (
  plan_id    TEXT PRIMARY KEY REFERENCES plans (id),
  status     TEXT NOT NULL CHECK (status IN ('pending', 'clear', 'issues', 'skipped')),
  issues     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(issues)),
  choice     TEXT CHECK (choice IN ('ignore', 'shared')),
  chosen_via TEXT,
  checked_at TEXT NOT NULL
) STRICT;
-- 启动时把查到一半的预检重新查
CREATE INDEX plan_preflights_pending ON plan_preflights (plan_id) WHERE status = 'pending';
ALTER TABLE tasks ADD COLUMN workspace_mode TEXT CHECK (workspace_mode IN ('current', 'worktree'));

CREATE INDEX wakes_by_run ON wakes (run_id) WHERE run_id IS NOT NULL;
-- 同一对话里上一次为别的任务提计划是哪条消息（原话从那之后算起）
CREATE INDEX plans_by_proposer ON plans (proposed_by_run_id) WHERE proposed_by_run_id IS NOT NULL;
`;
