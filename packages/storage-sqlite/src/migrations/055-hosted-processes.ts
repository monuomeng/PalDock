/**
 * 管理端改版 AU-14 托管常驻进程和长任务。约定同 001。plan 里写的是 041 `services`，041 已被占用，改为 055，两种进程用同一张表。
 * - hosted_processes：助手经 start_service / start_job 要宿主启动的进程，一条一行。
 *   kind：service 常驻进程（存活满 10 秒且就绪检查通过才算达成）、job 长任务（退出码 0 且结果检查通过才算完成）。
 *   command 是可执行文件加参数（和检查命令同一个结构），ready_check / result_check 是 JSON；max_minutes 只有长任务用。
 *   fingerprint 是命令加目录，「本任务内同范围都允许」按它复用；approval_id 是启动审批（approvals.kind 有 CHECK，
 *   所以那条审批的 kind 记 command、grant_op 记 start_process）；replaces 是同一命令同一目录重复启动时要替换的那一个。
 *   status：asking 等审批、denied 被拒 / 过期 / 撤销、starting 已启动核实中、running 核实过在运行、exited 自己退出了、
 *   stopping 正在停、stopped 停掉并核实过。outcome 是宿主核实的结论（met / unmet），outcome_text 是原因。
 *   进程身份 = PID + 创建时间（沿用 P4-21）：pid / process_started_at 是启动包装，child_pid / child_started_at 是真正那条命令；
 *   wrapper_gone = 1 表示包装没了而命令还活着，结束时记不到退出码。exit_code 由包装写进 `<日志>.exit` 后读回。
 *   stop_reason：user / task_cancelled / replaced / quit / timeout；自己退出为 NULL。
 *   notified_at 自己退出后提醒过一次；reported_at 启动时列给你看过；woke_at 长任务结束后叫醒过发起的成员。
 * - project_agent_settings.hosted_limit：每个项目同时最多几个（默认 5，高级设置里可改）。
 * - runs.leftover（从 AU-00 挪来）：Run 正常结束、宿主结束进程树之前还活着、将被结束的进程（数量、命令行，排除执行器自己的 MCP 子进程，
 *   不是经 start_service / start_job 启动的），JSON；没有为 NULL。显示在节点上、交给审阅当证据。
 */
export const hostedProcessesSchema = /* sql */ `
CREATE TABLE hosted_processes (
  id                 TEXT PRIMARY KEY,
  kind               TEXT NOT NULL CHECK (kind IN ('service', 'job')),
  workspace_id       TEXT NOT NULL REFERENCES workspaces (id),
  task_id            TEXT NOT NULL REFERENCES tasks (id),
  subtask_id         TEXT NOT NULL REFERENCES subtasks (id),
  run_id             TEXT NOT NULL REFERENCES runs (id),
  role               TEXT NOT NULL,
  name               TEXT NOT NULL,
  purpose            TEXT NOT NULL,
  command            TEXT NOT NULL CHECK (json_valid(command)),
  cwd                TEXT NOT NULL,
  ready_check        TEXT CHECK (ready_check IS NULL OR json_valid(ready_check)),
  result_check       TEXT CHECK (result_check IS NULL OR json_valid(result_check)),
  max_minutes        INTEGER CHECK (max_minutes IS NULL OR max_minutes > 0),
  fingerprint        TEXT NOT NULL,
  approval_id        TEXT REFERENCES approvals (id),
  replaces           TEXT REFERENCES hosted_processes (id),
  status             TEXT NOT NULL CHECK (status IN ('asking', 'denied', 'starting', 'running', 'exited', 'stopping', 'stopped')),
  outcome            TEXT CHECK (outcome IS NULL OR outcome IN ('met', 'unmet')),
  outcome_text       TEXT,
  pid                INTEGER,
  process_started_at TEXT,
  child_pid          INTEGER,
  child_started_at   TEXT,
  wrapper_gone       INTEGER NOT NULL DEFAULT 0 CHECK (wrapper_gone IN (0, 1)),
  log_path           TEXT,
  exit_code          INTEGER,
  launched_at        TEXT,
  ready_at           TEXT,
  ended_at           TEXT,
  stop_reason        TEXT,
  notified_at        TEXT,
  reported_at        TEXT,
  woke_at            TEXT,
  version            INTEGER NOT NULL DEFAULT 1,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
) STRICT;
-- 任务群的进程卡、叫停任务时一并停
CREATE INDEX hosted_by_task ON hosted_processes (task_id, created_at);
-- 长任务挂着的节点
CREATE INDEX hosted_by_subtask ON hosted_processes (subtask_id);
-- 闸门看这一轮起的进程核实完没有
CREATE INDEX hosted_by_run ON hosted_processes (run_id);
-- 审批决定后找回要启动的进程
CREATE INDEX hosted_by_approval ON hosted_processes (approval_id) WHERE approval_id IS NOT NULL;
-- 每个项目的名额、重启核实、定时查退出：只看占着名额的
CREATE INDEX hosted_active ON hosted_processes (workspace_id) WHERE status IN ('asking', 'starting', 'running', 'stopping');

ALTER TABLE project_agent_settings ADD COLUMN hosted_limit INTEGER NOT NULL DEFAULT 5 CHECK (hosted_limit BETWEEN 1 AND 20);
ALTER TABLE runs ADD COLUMN leftover TEXT CHECK (leftover IS NULL OR json_valid(leftover));
`;
