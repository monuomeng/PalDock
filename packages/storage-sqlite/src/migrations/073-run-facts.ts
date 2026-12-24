/**
 * P6-14 出事时说得清：每次运行记下当时的版本和结束原因码（2026-12-24 监督审定）。约定同 001。
 * - run_launches.runtime_version：开工时检测到的执行器版本；run_launches.app_version：PalDock 的版本。
 * - runs.end_code：为什么结束（contracts 的 RunEndCode）。failure_reason 是给人看的句子，报错类别拼进句子以后就认不回来了。
 * 三列都可以为空，不回填：以前的运行没有记，界面写「没记下」。取值不加 CHECK，以后加原因码不用再迁移。
 */
export const runFactsSchema = /* sql */ `
ALTER TABLE run_launches ADD COLUMN runtime_version TEXT;
ALTER TABLE run_launches ADD COLUMN app_version TEXT;
ALTER TABLE runs ADD COLUMN end_code TEXT;
`;
