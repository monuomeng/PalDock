import { z } from 'zod';
import type { McpToolDefinition } from './ipc.js';

/**
 * 关注规则的工具：和待办、偏好工具同一做法，单独一张表，不进 MCP_TOOLS 的角色表（六个角色的表不变）。
 * 网关只在主对话那一轮的协调助手 / 单人助手那里列出、放行，个人空间和项目里都有；群里、成员、审阅、代批席位、外部 MCP 都没有。
 * 建和撤只认你本人那一轮；返回里只有宿主写的字和你自己起的项目名、标签，GitHub 上的标题、正文一个字都不带。
 */
export const WATCH_TOOLS = {
  project_watch: {
    description:
      '盯着一个项目，出事就叫他：建（add）、撤（remove）、列（list）。他说「盯着某项目，测试挂了叫我」「别盯了」时用。只有他这一轮亲口说了才建、才撤，说了就直接办、不要反问。applied 为 true 时回执 PalDock 已发，不用再说一遍；为 false 就是没办成：有 ask 就原样问他，有 reason 就照着告诉他，不能说已经盯上。',
    args: z
      .object({
        action: z.enum(['add', 'remove', 'list']),
        project: z.string().trim().min(1).max(100).optional().describe('项目名，照他说的写；在项目对话里可以不填，就是这个项目'),
        kind: z
          .enum(['local_check', 'actions', 'new_issue', 'assigned', 'label'])
          .optional()
          .describe('add 必填：local_check 本地测试或检查没过、actions GitHub Actions 失败、new_issue 有新 issue、assigned 有指派给他的、label 打了某个标签。remove 不填就是这个项目的全撤。他要的不在这五种里就不要硬套，直接说现在盯不了'),
        label: z.string().trim().min(1).max(50).optional().describe('kind 为 label 时的标签'),
      })
      .strict(),
  },
} as const;

export type WatchToolName = keyof typeof WATCH_TOOLS;
export type WatchToolArgs = z.infer<(typeof WATCH_TOOLS)['project_watch']['args']>;

export const isWatchTool = (name: string): name is WatchToolName => Object.hasOwn(WATCH_TOOLS, name);

export function watchToolDefinitions(): McpToolDefinition[] {
  return Object.entries(WATCH_TOOLS).map(([name, tool]) => ({ name, description: tool.description, inputSchema: z.toJSONSchema(tool.args, { io: 'input' }) as Record<string, unknown> }));
}
