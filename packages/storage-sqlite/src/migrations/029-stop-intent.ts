/**
 * 停止意图与退出核实（P4-21，2026-11-27 Willem 定）。约定同 001。
 * - tasks.stop_requested_at / stop_requested_by / stop_session_id：叫停的时刻、来源和在哪个对话里叫停的，那一刻在同一事务里写下，之后不再改。
 *   它只证明「不能再续做」：从这一刻起不再派工、旧审批不再生效、迟到的回报不触发后续工作，重启后也不续做。
 * - runs.exit_state：叫停时还活着的 Run 当场记 pending（等核实）；执行器进程树确实退出了记 exited；
 *   等不到、杀不掉或重启后查不实记 unverified。只有 exited 能说「已停止」。exit_note 写核实不了的原因。
 * - runs.pid：执行器根进程的 PID，重启后据此核实进程是否还在（不据此杀进程：PID 可能已被复用）。
 */
export const stopIntentSchema = /* sql */ `
ALTER TABLE tasks ADD COLUMN stop_requested_at TEXT;
ALTER TABLE tasks ADD COLUMN stop_requested_by TEXT;
ALTER TABLE tasks ADD COLUMN stop_session_id TEXT;
ALTER TABLE runs ADD COLUMN exit_state TEXT CHECK (exit_state IN ('pending', 'exited', 'unverified'));
ALTER TABLE runs ADD COLUMN exit_note TEXT;
ALTER TABLE runs ADD COLUMN pid INTEGER;
CREATE INDEX tasks_stop_requested ON tasks (id) WHERE stop_requested_at IS NOT NULL;
`;
