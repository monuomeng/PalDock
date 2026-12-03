/**
 * 管理端改版 AU-14 第 2 个提交（生命周期规则 4）：退出 PalDock 时停掉的托管进程，下次启动时列给你看一次（「上次退出时停掉了这些」）。
 * 启动时只找「退出时停的、还没列过的」，用一个部分索引，不扫整张表。约定同 001。
 */
export const hostedQuitReportSchema = /* sql */ `
CREATE INDEX hosted_quit_unreported ON hosted_processes (created_at) WHERE stop_reason = 'quit' AND reported_at IS NULL;
`;
