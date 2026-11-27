/**
 * 免打扰与提醒投递（P4-09 / P4-02）。约定同 001。
 * - focus_state：只有一行（id = 1），没开免打扰时不存在；结束时间持久化，重启后照样按时结束。
 * - deliveries：每个事项一行，主键是稳定的事项编号；打断次数、最后从哪里打断、为什么；被压住的进结束摘要。
 */
export const focusDeliveriesSchema = /* sql */ `
CREATE TABLE focus_state (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  mode       TEXT NOT NULL CHECK (mode IN ('exceptions', 'silent')),
  until      TEXT NOT NULL,
  exceptions TEXT NOT NULL CHECK (json_valid(exceptions)),
  set_at     TEXT NOT NULL
) STRICT;

CREATE TABLE deliveries (
  matter_key      TEXT PRIMARY KEY,
  class           TEXT NOT NULL CHECK (class IN ('decision', 'result', 'blocker')),
  workspace_id    TEXT NOT NULL,
  task_id         TEXT,
  session_id      TEXT,
  title           TEXT NOT NULL,
  interrupts      INTEGER NOT NULL DEFAULT 0,
  last_via        TEXT CHECK (last_via IN ('desktop', 'channel')),
  why             TEXT,
  held            INTEGER NOT NULL DEFAULT 0 CHECK (held IN (0, 1)),
  acknowledged_at TEXT,
  resolved_at     TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
) STRICT;
CREATE INDEX deliveries_held ON deliveries (created_at) WHERE held = 1;
CREATE INDEX deliveries_updated ON deliveries (updated_at);
`;
