/**
 * P5-10 第二包：「今天先到这」（监督 12-23 定，briefs.kind 的 CHECK 在冻结的 071 里，所以单开一张表）。约定同 001。
 * - day_ends：一天一份（day 是本机日期，唯一）；同一天再说一遍替换那一行（编号不变）。
 *   items 只有编号（已完成 / 卡在哪 / 下一步，domain DayEndItems）；snapshot 是那一刻的快照，当下一份当天简报的底。
 * 只留 14 天（和简报一样），进个人数据的导出和清除；不进提示词，不发频道。
 */
export const dayEndsSchema = /* sql */ `
CREATE TABLE day_ends (
  id         TEXT PRIMARY KEY,
  day        TEXT NOT NULL UNIQUE CHECK (length(day) = 10),
  said_at    TEXT NOT NULL,
  session_id TEXT NOT NULL,
  snapshot   TEXT NOT NULL CHECK (json_valid(snapshot)),
  items      TEXT NOT NULL CHECK (json_valid(items))
) STRICT;
CREATE INDEX day_ends_said ON day_ends (said_at);
CREATE INDEX day_ends_session ON day_ends (session_id, said_at);
`;
