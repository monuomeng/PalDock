/**
 * 宿主代存的文件（2026-12-04，research-task-analysis.md 2.3.1）。约定同 001。
 * - saved_outputs：协调助手经 save_output 交给宿主存的文件，一次一行。协调助手只读，内容由宿主写，只新建不覆盖。
 *   dir 是要存进的目录（绝对路径），path 是实际写出的文件（同名已存在时加后缀，存好后才有）；bytes、sha256 是内容的大小和哈希，内容不进库。
 *   status：asking 等你批（写到项目外，或「只读」项目里）、saved 存好了、denied 被拒 / 过期 / 撤销、failed 写的时候出错；reason 是没存成的原因。
 *   approval_id 是那条审批（approvals.kind 记 file_change，native_request_id 记 'host:output:' + 本表 ID，Run 结束时不撤销）。
 */
export const savedOutputsSchema = /* sql */ `
CREATE TABLE saved_outputs (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id),
  task_id      TEXT NOT NULL REFERENCES tasks (id),
  run_id       TEXT NOT NULL REFERENCES runs (id),
  name         TEXT NOT NULL,
  dir          TEXT NOT NULL,
  path         TEXT,
  bytes        INTEGER NOT NULL CHECK (bytes >= 0),
  sha256       TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('asking', 'saved', 'denied', 'failed')),
  reason       TEXT,
  approval_id  TEXT REFERENCES approvals (id),
  version      INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
) STRICT;
-- 任务详情里列这个任务存过的文件
CREATE INDEX saved_outputs_by_task ON saved_outputs (task_id, created_at);
-- 审批有了结论时按审批找回
CREATE UNIQUE INDEX saved_outputs_by_approval ON saved_outputs (approval_id) WHERE approval_id IS NOT NULL;
-- 启动时收尾还停在 asking 的（等批，或存到一半 PalDock 退出了）
CREATE INDEX saved_outputs_asking ON saved_outputs (created_at) WHERE status = 'asking';
`;
