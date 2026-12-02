/**
 * 管理端改版 AU-03 运行快照。约定同 001。
 * - prompt_blobs：下发内容的正文，写盘前脱敏，按内容哈希去重（同一份角色说明几百次运行只存一份）；保留期跟随 Run，不受工具输出 7 天的限制。
 * - run_launches：每次 Run 开工时一份：各段正文的哈希（segments，JSON）、任务要求版本、执行器、配置 / 回报的模型、工作目录、分支、开工 HEAD。
 *   改版前的 Run 没有行，界面逐项写「当时未记录」。
 */
export const runLaunchesSchema = /* sql */ `
CREATE TABLE prompt_blobs (
  hash       TEXT PRIMARY KEY,
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE run_launches (
  run_id              TEXT PRIMARY KEY REFERENCES runs (id),
  segments            TEXT NOT NULL CHECK (json_valid(segments)),
  requirement_version INTEGER,
  runtime             TEXT NOT NULL,
  model_configured    TEXT,
  model_reported      TEXT,
  cwd                 TEXT,
  branch              TEXT,
  head                TEXT,
  created_at          TEXT NOT NULL
) STRICT;
`;
