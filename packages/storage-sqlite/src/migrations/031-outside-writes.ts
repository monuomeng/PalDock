/**
 * P4-20：run_results.outside_writes —— PalDock 观察到的、写到工作目录以外的路径（JSON 数组）；没观察到为 NULL。
 * 单独成一版：030 已随 0.4.0-p4.19 安装包发出，改它不会在已升级的库上重跑。
 */
export const outsideWritesSchema = /* sql */ `
ALTER TABLE run_results ADD COLUMN outside_writes TEXT;
`;
