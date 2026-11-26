/**
 * 执行器里的模型（P4-11）。约定同 001。
 * - agent_profiles.model / agent_overrides.model：null 跟随执行器默认；项目覆盖时执行器和模型整组覆盖。
 * - runs.model：这次 Run 实际传给执行器的模型（Run 详情、审计用）。
 */
export const agentModelsSchema = /* sql */ `
ALTER TABLE agent_profiles ADD COLUMN model TEXT;
ALTER TABLE agent_overrides ADD COLUMN model TEXT;
ALTER TABLE runs ADD COLUMN model TEXT;
`;
