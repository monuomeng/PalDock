import { z } from 'zod';
import type { McpToolDefinition } from './ipc.js';

/**
 * 每天固定的安静时段：和待办、偏好、关注规则的工具同一做法，单独一张表，不进 MCP_TOOLS 的角色表。
 * 和 set_focus 分开：那个只管「接下来几小时」，这个只管每天固定的，互不改对方。只碰得到通知时段这一种偏好，
 * 审批、授权和别的偏好一条都碰不到。网关只在主对话那一轮列出，增删改只认你本人亲口说的那一轮。
 */
const Clock = z.string().regex(/^\d{2}:\d{2}$/, '钟点写成 HH:MM').optional();

export const QUIET_TOOLS = {
  quiet_hours: {
    description:
      '每天固定的安静时段：列（list）、加或改（set，带 id 和 version 是改那一条，没给的照旧）、暂停（pause）、恢复（resume）、删（remove）。他说「晚上十一点以后都别吵我」「把安静时段改到十二点开始」时用；只说接下来几小时的用 set_focus。改、停、删先 list 拿编号和版本；接着改同一条，用上一步返回的编号和版本。只有他这一轮亲口说了才改，说了就直接改、不要反问。applied 为 true 时回执 PalDock 已发，不用再说一遍；为 false 就是没改：有 ask 就原样问他，有 reason 就照着告诉他，不能说已经设好。只在周末、指定星期几的现在设不了，直接告诉他。管不了审批和授权。',
    args: z
      .object({
        action: z.enum(['list', 'set', 'pause', 'resume', 'remove']),
        id: z.string().min(1).max(100).optional(),
        version: z.number().int().positive().optional(),
        from: Clock.describe('开始，本机时间 HH:MM'),
        to: Clock.describe('结束，本机时间 HH:MM；可以早于开始，就是到第二天'),
        days: z.enum(['every', 'workday']).optional().describe('every 每天（缺省）、workday 周一到周五'),
        tier: z.enum(['quiet', 'silent']).optional().describe('quiet 安静工作（缺省）：项目卡住了照样叫他；silent 完全静音'),
        exceptProjects: z.array(z.string().trim().min(1).max(100)).max(5).optional().describe('只有这几个项目卡住了才叫他，项目名照他说的写；只跟 quiet、管所有项目的一起用。改的时候给空的就是去掉例外'),
        scope: z.enum(['this_project', 'all']).optional().describe('只管这个项目，还是所有项目都算。项目对话里他没说清就不要填，返回的 ask 会问他；个人空间里就是 all'),
      })
      .strict(),
  },
} as const;

export type QuietToolName = keyof typeof QUIET_TOOLS;
export type QuietToolArgs = z.infer<(typeof QUIET_TOOLS)['quiet_hours']['args']>;

export const isQuietTool = (name: string): name is QuietToolName => Object.hasOwn(QUIET_TOOLS, name);

export function quietToolDefinitions(): McpToolDefinition[] {
  return Object.entries(QUIET_TOOLS).map(([name, tool]) => ({ name, description: tool.description, inputSchema: z.toJSONSchema(tool.args, { io: 'input' }) as Record<string, unknown> }));
}
