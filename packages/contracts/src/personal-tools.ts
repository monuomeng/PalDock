import { z } from 'zod';
import type { McpToolDefinition } from './ipc.js';
import { TODO_STATUSES } from './todos.js';

/**
 * 个人空间那一轮协调助手才有的工具（P5 第一片）：单独一张表，不进 MCP_TOOLS 的角色表，
 * 所以六个角色按角色的工具表照旧对 92c7aef 逐字节相同；网关只在个人空间那一轮列出、放行。
 * 待办都记在个人空间。改「等你确认」为完成、把「要你验收」改成不要，只认你本人直接说的那一轮（宿主判，见 TodoService）。
 */
const LocalDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期写成 YYYY-MM-DD（本机日期）');
const Instant = z.iso.datetime({ offset: true }).describe('绝对时刻，ISO 8601，带时区');
const Title = z.string().trim().min(1).max(200);

export const PERSONAL_TOOLS = {
  todo_add: {
    description: '记一条个人待办。时间要写成绝对的日期时刻；他说得含糊（「过阵子」「下周五前后」）先问清楚再记，不要猜。',
    args: z
      .object({
        title: Title.describe('这件事，用他的原话，不要改写'),
        note: z.string().trim().max(2000).optional(),
        plannedOn: LocalDay.optional().describe('计划哪天做'),
        dueAt: Instant.optional().describe('硬截止'),
        remindAt: Instant.optional().describe('什么时候提醒他（一次性）'),
        importance: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional().describe('1 低、2 普通（缺省）、3 重要'),
      })
      .strict(),
  },
  todo_update: {
    description:
      '改一条待办：字段、状态、稍后提醒（remindAt，只改提醒时间、不改截止）、今天的次序（todayOrder，整天的次序换成这一份）。先用 todo_list 拿到编号和版本。',
    args: z
      .object({
        id: z.string().min(1),
        version: z.number().int().positive().describe('todo_list 给的版本；被别处改过会报冲突'),
        title: Title.optional(),
        note: z.string().trim().max(2000).nullable().optional(),
        plannedOn: LocalDay.nullable().optional(),
        dueAt: Instant.nullable().optional(),
        importance: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
        status: z.enum(TODO_STATUSES).optional(),
        needsConfirm: z.boolean().optional().describe('交办的任务做成以后要不要他验收'),
        nextStep: z.string().trim().max(500).nullable().optional(),
        waitingOn: z.string().trim().max(200).nullable().optional(),
        remindAt: Instant.optional(),
        todayOrder: z.array(z.string().min(1)).max(50).optional().describe('今天的次序：待办编号，先做的在前'),
      })
      .strict(),
  },
  todo_list: {
    description: '列出没了结的待办（编号、版本、状态、日期），和宿主排好的今天的次序与依据。回答「今天先做什么」时照这个次序和依据说，不要自己重排。',
    args: z.object({}).strict(),
  },
} as const;

export type PersonalToolName = keyof typeof PERSONAL_TOOLS;
export type PersonalToolArgs<N extends PersonalToolName> = z.infer<(typeof PERSONAL_TOOLS)[N]['args']>;

export const isPersonalTool = (name: string): name is PersonalToolName => Object.hasOwn(PERSONAL_TOOLS, name);

/** 个人空间那一轮多出来的工具定义（MCP tools/list 末尾）。 */
export function personalToolDefinitions(): McpToolDefinition[] {
  return Object.entries(PERSONAL_TOOLS).map(([name, tool]) => ({ name, description: tool.description, inputSchema: z.toJSONSchema(tool.args, { io: 'input' }) as Record<string, unknown> }));
}
