/**
 * 群里 @ 成员的投递记录（2026-12-04，AU-09 第 3 条、AU-10 待判定，监督线程审过字段）。约定同 001。
 * - 一次 @ 一行。id 是投递编号：Claude 插话时就是写进 stdin 的那条 user 消息的 uuid。
 * - status：queued 在 PalDock 队列里；sending 投递编号和目标 Run 已落盘、正在发（发送前先落盘，所以 sending 必须有 target_run_id）；
 *   delivered 执行器收下了；unknown 送达未知（发出后没拿到回执、重启后核对不到、Claude 等不到处理它的 result），不自动重发；
 *   undelivered 未送达（任务已叫停、执行器明确拒绝、你点了「不发了」，原因在 reason）。
 * - stage 是三态下面的说明行：handed 已交给执行器（还没读到）、read 已读到、handled 这次 Run 处理了。
 * - via：steer（Codex 同一轮）、append（Claude 追加）、turn_start（这一轮已结束，另开一轮）、interrupt（打断并纠偏）。
 * - adopted_run_id：带着这条消息开工、或在这一轮里处理了它的 Run（「已采用（第 N 轮）」）。
 * - resend_of：「再发一次」是新的一行，指向原来那条；界面上并成一条看。
 * - judgement / judged_by / judged_at（AU-10）：追问还是改要求。pending 待判定（下游等它）；question 追问；change 改要求。
 *   judged_by：assistant 助手登记了变更；host 助手这一轮正常结束、没登记，宿主记追问；user 你点了「只是问问」「按改要求处理」。
 * - body 存你的原话一份：message_id 指向任务群里那条消息，会话被删时消息跟着删，这里置空（ON DELETE SET NULL），投递记录和原话照样在。
 *   引用的消息同理。删对话前要求它的任务都已结束，所以那时这里的行都已经是终态。
 */
export const mentionsSchema = /* sql */ `
CREATE TABLE mentions (
  id                 TEXT PRIMARY KEY,
  task_id            TEXT NOT NULL REFERENCES tasks (id),
  subtask_id         TEXT NOT NULL REFERENCES subtasks (id),
  member_id          TEXT NOT NULL REFERENCES task_members (id),
  body               TEXT NOT NULL,
  message_id         INTEGER REFERENCES messages (id) ON DELETE SET NULL,
  quoted_message_id  INTEGER REFERENCES messages (id) ON DELETE SET NULL,
  status             TEXT NOT NULL CHECK (status IN ('queued', 'sending', 'delivered', 'unknown', 'undelivered')),
  stage              TEXT CHECK (stage IN ('handed', 'read', 'handled')),
  via                TEXT CHECK (via IN ('steer', 'append', 'turn_start', 'interrupt')),
  target_run_id      TEXT REFERENCES runs (id),
  adopted_run_id     TEXT REFERENCES runs (id),
  resend_of          TEXT REFERENCES mentions (id),
  judgement          TEXT CHECK (judgement IN ('pending', 'question', 'change')),
  judged_by          TEXT CHECK (judged_by IN ('assistant', 'host', 'user')),
  judged_at          TEXT,
  reason             TEXT,
  created_at         TEXT NOT NULL,
  sent_at            TEXT,
  updated_at         TEXT NOT NULL,
  CHECK (status <> 'sending' OR target_run_id IS NOT NULL),
  CHECK ((judged_by IS NULL) = (judged_at IS NULL)),
  CHECK (judged_by IS NULL OR judgement IN ('question', 'change'))
) STRICT;
-- 任务群里按时间列出
CREATE INDEX mentions_by_task ON mentions (task_id, created_at);
-- 还没投出去的：投递循环、重启核对
CREATE INDEX mentions_open ON mentions (status) WHERE status IN ('queued', 'sending');
-- 执行器回报插话走到哪一步时按目标 Run 找
CREATE INDEX mentions_by_run ON mentions (target_run_id) WHERE target_run_id IS NOT NULL;
-- 下游开工前、判通过前看这一步有没有待判定的
CREATE INDEX mentions_judging ON mentions (subtask_id) WHERE judgement = 'pending';
`;
