/**
 * 管理端改版 AU-15 等待时看得见状态。约定同 001。
 * - channel_receipts：飞书 / Telegram 发给协调助手的一句话对应的回执卡片（一次唤醒一张，原地更新）。
 *   记下最近一次更新的时间和内容（更新间隔不小于 15 秒、内容没变不更新），「可能卡住了」提醒过没有，收起的时间。
 *   重启后照样接着更新；没收起的走部分索引。
 */
export const channelReceiptsSchema = /* sql */ `
CREATE TABLE channel_receipts (
  wake_id          INTEGER PRIMARY KEY REFERENCES wakes (id),
  conversation_id  TEXT NOT NULL REFERENCES external_conversations (id),
  created_at       TEXT NOT NULL,
  sent_at          TEXT,
  sent_text        TEXT,
  stall_noticed_at TEXT,
  closed_at        TEXT
) STRICT;
CREATE INDEX channel_receipts_open ON channel_receipts (wake_id) WHERE closed_at IS NULL;
`;
