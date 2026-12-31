import { z } from 'zod';
import type { McpToolDefinition } from './ipc.js';
import { TODO_STATUSES } from './todos.js';

/**
 * 个人空间那一轮协调助手才有的工具（P5 第一片）：单独一张表，不进 MCP_TOOLS 的角色表，
 * 所以六个角色按角色的工具表照旧对 92c7aef 逐字节相同；网关只在个人空间那一轮列出、放行。
 * 个人空间里待办都记在个人空间；项目主对话那一轮用同名的另一张表（PROJECT_TODO_TOOLS），只管这个项目的。改「等你确认」为完成、把「要你验收」改成不要，只认你本人直接说的那一轮（宿主判，见 TodoService）。
 */
const LocalDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期写成 YYYY-MM-DD（本机日期）');
/** 时刻一律写本机时间，不带时区（宿主按本机时区换算，夏令时照 todo-time 的规矩）；监督 12-18 复审第 5 条。 */
const LocalMinute = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, '时刻写成本机时间 YYYY-MM-DD HH:MM，不带时区').describe('本机时间 YYYY-MM-DD HH:MM');
/** 周期提醒（只认四种，宿主再用领域层校验）：每天、工作日、每周几、每月几号；at 是本机时间 HH:MM。 */
const Repeat = z
  .object({
    every: z.enum(['day', 'workday', 'week', 'month']),
    at: z.string().describe('本机时间 HH:MM'),
    weekday: z.number().int().optional().describe('每周的写：1 周一 … 7 周日'),
    monthday: z.number().int().optional().describe('每月的写：1 到 31，没有那一天的月份按当月最后一天'),
  })
  .strict();
const Title = z.string().trim().min(1).max(200);

export const PERSONAL_TOOLS = {
  todo_add: {
    description:
      '记一条个人待办。时刻写成本机时间 YYYY-MM-DD HH:MM（唤醒里有「现在」）；他说得含糊（「过阵子」「下周五前后」）先问清楚再记，不要猜。结果里的 receipt 是宿主写好的回执，照它回他。',
    args: z
      .object({
        title: Title.describe('这件事，用他的原话，不要改写'),
        note: z.string().trim().max(2000).optional(),
        plannedOn: LocalDay.optional().describe('计划哪天做'),
        dueAt: LocalMinute.optional().describe('硬截止'),
        remindAt: LocalMinute.optional().describe('什么时候提醒他（一次性，要晚于现在）'),
        repeat: Repeat.optional().describe('周期提醒；和 remindAt 只给一个'),
        importance: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional().describe('1 低、2 普通（缺省）、3 重要'),
      })
      .strict(),
  },
  todo_update: {
    description:
      '改一条待办：字段、状态、置顶（pinned）、稍后提醒（remindAt，只另提醒一次、不改截止）、周期提醒换时间（repeat）、不用再提醒（stopRemind）、今天的次序（todayOrder，整天的次序换成这一份）。先用 todo_list 拿到编号和版本。完成、取消、不用他验收、换周期、停提醒这几种只有他这一轮亲口说了才改，说了就直接改、不要反问；没改时结果里 applied 为 false，把 ask 原样问他。改成了的照 receipt 回他。',
    args: z
      .object({
        id: z.string().min(1),
        version: z
          .number({ error: '没改：version 要填，写 todo_list 或上一次结果给的版本' })
          .int()
          .positive()
          .describe('必填，不填不改：todo_list 或上一次结果给的版本。和现在的对不上（别处改过）也不改，applied 为 false，返回 reason 和现在的内容 current；看过他要的改动还合适，就用 current.version 再改一次，不用重新列'),
        title: Title.optional(),
        note: z.string().trim().max(2000).nullable().optional(),
        plannedOn: LocalDay.nullable().optional(),
        dueAt: LocalMinute.nullable().optional(),
        importance: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
        status: z.enum(TODO_STATUSES).optional(),
        needsConfirm: z.boolean().optional().describe('交办的任务做成以后要不要他验收'),
        nextStep: z.string().trim().max(500).nullable().optional(),
        waitingOn: z.string().trim().max(200).nullable().optional(),
        remindAt: LocalMinute.optional().describe('到这时再提醒一次（要晚于现在）'),
        repeat: Repeat.optional().describe('换掉周期提醒的时间（不另加一条）；原来是一次性提醒的，改成周期。和 remindAt、stopRemind 只给一个'),
        stopRemind: z.literal(true).optional().describe('他说不用再提醒了：周期提醒的整条取消，一次性的只停提醒、待办留着'),
        pinned: z.boolean().optional().describe('置顶 / 取消置顶'),
        todayOrder: z.array(z.string().min(1)).max(50).optional().describe('今天的次序：待办编号，先做的在前'),
      })
      .strict(),
  },
  todo_list: {
    description: '列出没了结的待办（编号、版本、状态、日期，时刻是本机时间），和宿主排好的今天的次序与依据。回答「今天先做什么」时照这个次序和依据说，不要自己重排。',
    args: z.object({}).strict(),
  },
} as const;

export type PersonalToolName = keyof typeof PERSONAL_TOOLS;
export type PersonalToolArgs<N extends PersonalToolName> = z.infer<(typeof PERSONAL_TOOLS)[N]['args']>;

const LinkTask = z.string().trim().min(1).max(64).optional().describe('挂到这个项目的哪个任务上（任务编号，要还没结束）；任务做成后这条变成「等你确认」');

/**
 * 项目主对话那一轮的待办工具：同样三个名字，范围由宿主按对话所在的项目定，助手填不了也改不了。
 * 比个人空间的多 taskId（关联本项目的任务），少置顶和今天的次序（那两样跨项目排，在个人空间改）。
 */
export const PROJECT_TODO_TOOLS = {
  todo_add: {
    description:
      '给这个项目记一条待办，他说「记一下」「给这个任务挂一条待办」「改完提醒我验收」时用。像他个人的事（家里、身体、钱、和这个项目无关的），或者分不清记到哪，先问一次，不要记进项目。时刻写成本机时间 YYYY-MM-DD HH:MM（唤醒里有「现在」）；他说得含糊先问清楚，不要猜。有 receipt 就照它回他；applied 为 false 就是没记，把 ask 原样问他。',
    args: PERSONAL_TOOLS.todo_add.args.extend({ taskId: LinkTask }).strict(),
  },
  todo_update: {
    description:
      '改这个项目的一条待办：字段、状态、稍后提醒（remindAt，只另提醒一次、不改截止）、周期提醒换时间（repeat）、不用再提醒（stopRemind）、挂到任务上（taskId）。先用 todo_list 拿到编号和版本。只有他这一轮亲口说了才改，说了就直接改、不要反问；没改时 applied 为 false，把 ask 原样问他。改成了的照 receipt 回他。置顶、排今天的次序、个人的和别的项目的待办这里改不了，请他到个人空间说。',
    args: PERSONAL_TOOLS.todo_update.args.omit({ pinned: true, todayOrder: true }).extend({ taskId: LinkTask }).strict(),
  },
  todo_list: {
    description: '列出这个项目没了结的待办（编号、版本、状态、日期，时刻是本机时间，挂着的任务编号），和宿主只按这个项目排的今天的次序与依据。个人的和别的项目的看不到，他要看请他到个人空间说。',
    args: z.object({}).strict(),
  },
} as const satisfies Record<PersonalToolName, { description: string; args: z.ZodType }>;

/** 项目里、个人空间里都收得下的参数：taskId 只在项目里有，置顶和今天的次序只在个人空间有。 */
export type TodoAddArgs = z.infer<(typeof PROJECT_TODO_TOOLS)['todo_add']['args']>;
export type TodoUpdateArgs = PersonalToolArgs<'todo_update'> & Pick<z.infer<(typeof PROJECT_TODO_TOOLS)['todo_update']['args']>, 'taskId'>;

export const isPersonalTool = (name: string): name is PersonalToolName => Object.hasOwn(PERSONAL_TOOLS, name);

const definitions = (tools: Record<string, { description: string; args: z.ZodType }>): McpToolDefinition[] =>
  Object.entries(tools).map(([name, tool]) => ({ name, description: tool.description, inputSchema: z.toJSONSchema(tool.args, { io: 'input' }) as Record<string, unknown> }));

/** 个人空间那一轮多出来的工具定义（MCP tools/list 末尾）。 */
export const personalToolDefinitions = (): McpToolDefinition[] => definitions(PERSONAL_TOOLS);

/** 项目主对话那一轮的待办工具定义。 */
export const projectTodoToolDefinitions = (): McpToolDefinition[] => definitions(PROJECT_TODO_TOOLS);
