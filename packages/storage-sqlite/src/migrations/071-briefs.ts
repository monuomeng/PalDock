/**
 * P5 第四片：每日简报和主动跟进（契约见 /mnt/project-files/p5/slice4/contract-v2.md 第 6 节）。约定同 001。
 * - briefs：一份简报一行；base / snapshot / changes 是领域层的 JSON，只有编号和计数，没有正文。held = 免打扰压着。
 * - brief_keys：每个时机的键（morning:<本机日期>、return:<离开记录>、focus-end:<免打扰开始的快照>）指向它出在 / 并进的那一份：
 *   同一个键只出一次，重启不重发。
 * - away_periods：离开（锁屏、空闲、退出 PalDock）到回来，带离开那一刻的快照。
 * - focus_snapshots：免打扰（手动的或管个人空间的规则时段）开始那一刻的快照；结束时比。
 * - briefs.held_by：压着的为什么压着（'focus' 免打扰、'away' 人不在、'busy' 忙、'cap' 当天上限；后两样第二包起用）。
 * - assistant_settings：只有一行（id = 1），没改过时不存在，读的时候用缺省值；style 风格（包 4）、proactivity 主动程度、
 *   daily_cap 每日上限（空 = 按主动程度，包 2）。第四片的表结构都在这一版里（推上去以后 071 冻结，监督审 5b877b5 N5）。
 * 三张记录表只留 14 天（和日志一样），进个人数据的导出和清除；不进提示词，不发频道。
 * - briefs.quiet：出了但没弹通知的为什么（'empty' 什么都没有的当天那一份，'cap' 过了当天上限）。
 * - briefs.notified_at：桌面回报真的弹到眼前的时刻（没锁屏、窗口不在前台）；每日上限按它数。
 * deliveries.held_by：普通消息被谁压着（'busy' 忙时攒着、'cap' 过了当天上限；'focus' 留着不用，免打扰照旧用 held）。
 *   这一列不动 held：免打扰结束的摘要只认 held，忙时攒的、超过上限的不进那份摘要。
 * deliveries.ordinary_at：作为「普通消息」真的弹到眼前的时刻（桌面回报的；每日上限从这里和 briefs.notified_at 现数）。
 */
export const briefsSchema = /* sql */ `
CREATE TABLE briefs (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('morning', 'return', 'focus_end')),
  status     TEXT NOT NULL CHECK (status IN ('held', 'shown')),
  held_by    TEXT CHECK (held_by IS NULL OR held_by IN ('focus', 'away', 'busy', 'cap')),
  session_id TEXT,
  base       TEXT NOT NULL CHECK (json_valid(base)),
  snapshot   TEXT NOT NULL CHECK (json_valid(snapshot)),
  changes    TEXT NOT NULL CHECK (json_valid(changes)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  shown_at   TEXT,
  quiet      TEXT CHECK (quiet IS NULL OR quiet IN ('empty', 'cap')),
  notified_at TEXT
) STRICT;
CREATE INDEX briefs_notified ON briefs (notified_at) WHERE notified_at IS NOT NULL;
CREATE INDEX briefs_created ON briefs (created_at);
CREATE INDEX briefs_held ON briefs (created_at) WHERE status = 'held';
CREATE INDEX briefs_session ON briefs (session_id, created_at) WHERE status = 'shown';

CREATE TABLE brief_keys (
  key      TEXT PRIMARY KEY,
  brief_id TEXT NOT NULL REFERENCES briefs (id) ON DELETE CASCADE
) STRICT;
CREATE INDEX brief_keys_by_brief ON brief_keys (brief_id);

CREATE TABLE away_periods (
  id         TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  ended_at   TEXT,
  snapshot   TEXT NOT NULL CHECK (json_valid(snapshot))
) STRICT;
CREATE INDEX away_periods_started ON away_periods (started_at);
CREATE INDEX away_periods_open ON away_periods (started_at) WHERE ended_at IS NULL;

CREATE TABLE focus_snapshots (
  id       TEXT PRIMARY KEY,
  at       TEXT NOT NULL,
  ended_at TEXT,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot))
) STRICT;
CREATE INDEX focus_snapshots_at ON focus_snapshots (at);
CREATE INDEX focus_snapshots_open ON focus_snapshots (at) WHERE ended_at IS NULL;

CREATE TABLE assistant_settings (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  style       TEXT NOT NULL DEFAULT 'plain' CHECK (style IN ('plain', 'brief', 'warm')),
  proactivity TEXT NOT NULL DEFAULT 'mid' CHECK (proactivity IN ('low', 'mid', 'high')),
  morning_at  TEXT NOT NULL CHECK (length(morning_at) = 5),
  daily_cap   INTEGER CHECK (daily_cap IS NULL OR daily_cap BETWEEN 1 AND 50),
  updated_at  TEXT NOT NULL
) STRICT;

ALTER TABLE deliveries ADD COLUMN held_by TEXT CHECK (held_by IS NULL OR held_by IN ('focus', 'busy', 'cap'));
ALTER TABLE deliveries ADD COLUMN ordinary_at TEXT;
CREATE INDEX deliveries_held_by ON deliveries (created_at) WHERE held_by IS NOT NULL;
CREATE INDEX deliveries_ordinary ON deliveries (ordinary_at) WHERE ordinary_at IS NOT NULL;
`;
