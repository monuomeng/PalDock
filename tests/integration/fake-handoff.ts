import type { McpGateway } from '@paldock/application';
import type { RunStartRequest } from '@paldock/contracts';

const silent = new Set<string>();

/** 这一轮模拟「助手什么都没交」：完成时不替它交 submit_result。 */
export function withoutHandoff(runId: string): void {
  silent.add(runId);
}

/**
 * AU-00 起专业助手每一轮都要用 submit_result 说明目标达成没有，没说不算完成。
 * 模拟执行器在完成前替工作 Run 按「达成」交一份；审阅和协调助手的 Run、测试自己已经交过的跳过。
 */
export function reportGoalMet(gateway: McpGateway | undefined, request: RunStartRequest, summary = '完成'): void {
  if (silent.delete(request.runId)) return;
  const token = request.mcpServer?.env.PALDOCK_MCP_TOKEN;
  const caller = gateway && token ? gateway.authenticate(token) : undefined;
  if (!gateway || !caller || caller.role === 'reviewer' || caller.role === 'coordinator') return;
  try {
    gateway.call(caller, 'submit_result', { summary, goalMet: true });
  } catch (error) {
    if (!/已经提交过/.test((error as Error).message)) throw error;
  }
}
