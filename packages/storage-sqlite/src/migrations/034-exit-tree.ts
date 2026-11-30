/**
 * 叫停后核实整棵进程树（P4-21 补强，2026-11-30 Willem 定）。约定同 001。
 * - runs.root_started_at：执行器根进程的创建时间，启动后马上记下；身份 = PID + 创建时间（PID 会被复用）。
 * - runs.exit_tree：叫停时追踪到的进程（members）和采集哪里不完整（gaps），JSON；「采集是否完整」和「进程是否退出」分开存。
 * - runs.exit_tracked：核实时追踪到的进程数（「已追踪的 N 个进程均已退出」）。
 */
export const exitTreeSchema = /* sql */ `
ALTER TABLE runs ADD COLUMN root_started_at TEXT;
ALTER TABLE runs ADD COLUMN exit_tree TEXT CHECK (exit_tree IS NULL OR json_valid(exit_tree));
ALTER TABLE runs ADD COLUMN exit_tracked INTEGER;
`;
