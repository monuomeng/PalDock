import type { RuntimeEvent } from '@paldock/contracts';

/**
 * 执行器这一步有没有把宿主以外的人写的字带进这一轮：带了，这一轮就不再当作「只有他本人说的话」。
 * 只在这里判，按信息从哪来分，不按工具名；适配器只报类别和事实。没见过的类别一律算带了。
 * - PalDock 自己的工具：这里不算，返回里有没有别人的字由网关逐个工具判（McpGateway.hostWordsOnly）
 * - 查工具定义：看得到的工具全是宿主给的才不算；执行器还接着别的 MCP，或者没报清楚，照旧算
 * - 其余（读文件、跑命令、联网、别的 MCP、请过批）：都算
 */
export function bringsOutsideWords(event: RuntimeEvent): boolean {
  if (event.type === 'file_written' || event.type === 'approval_request') return true;
  if (event.type !== 'tool_activity' || event.kind === 'paldock') return false;
  return !(event.kind === 'tool_discovery' && event.hostToolsOnly === true);
}
