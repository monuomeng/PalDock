import { z } from 'zod';

/**
 * 用量（AU-11 数据层）：按时间范围统计 Run 的次数、token 和已知费用，按一个维度拆分，可按模型筛选。只读，只走桌面。
 * 口径：token 只合计回报了用量的 Run（usageRuns 是其中几次）；费用只合计有金额的 Run（costRuns），缺金额的不算成 0，
 * 一次都没有金额时 costUsd 为 null。金额是执行器自报（Claude 的 total_cost_usd，订阅登录时不等于实际支出；Codex 不回报）。
 */
export const USAGE_DIMENSIONS = ['project', 'task', 'member', 'role', 'executor', 'model'] as const;
export const UsageDimension = z.enum(USAGE_DIMENSIONS);
export type UsageDimension = z.infer<typeof UsageDimension>;

/** 行的种类：一般任务、对话。 */
export type UsageRowKind = 'task' | 'conversation';

/** 用量的分类：一般运行（含审阅 Run）；开工会那一轮（AU-13，runs.kickoff）单独记它花了多少。 */
export const USAGE_CATEGORIES = ['work', 'kickoff', 'reply'] as const;
export type UsageCategory = (typeof USAGE_CATEGORIES)[number];

export interface UsageTotals {
  runs: number;
  /** 回报了 token 用量的 Run 数（token 合计只来自这些）。 */
  usageRuns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** 已知费用合计（美元）；没有一次有金额时为 null。 */
  costUsd: number | null;
  /** 有金额的 Run 数：「覆盖 costRuns/runs 次运行」。 */
  costRuns: number;
}

export interface UsageRow extends UsageTotals {
  /** 分组的值：项目 / 任务 / 成员 ID、角色、执行器、模型；没记录的为 null（成员：改版前的 Run；模型：执行器默认且没回报）。 */
  key: string | null;
  label: string;
  /**
   * 这一行是一般任务还是对话（按任务、按成员时有）。对话是主会话那条任务：协调助手的对话回合、代批回合都挂在它下面，
   * 不能当任务点回任务页，点回去用 sessionId。
   */
  kind: UsageRowKind | null;
  /** 能点回去的任务（一般任务的行）。 */
  taskId: string | null;
  /** 能点回去的对话（对话的行；代批席位、已删的对话没有）。 */
  sessionId: string | null;
  workspaceId: string | null;
  category: UsageCategory;
}

export interface UsageReport extends UsageQuery {
  total: UsageTotals;
  /** 各分类合计（只列有的）：开工会花了多少一眼能看。 */
  byCategory: Partial<Record<UsageCategory, UsageTotals>>;
  /** 同一个 key 的一般运行和开工会分成两行。 */
  rows: UsageRow[];
}

/** 一次用量查询：[from, to) 内开始的 Run，按 by 拆分；model 不给不筛，null 只看执行器默认且没回报模型的。 */
export interface UsageQuery {
  from: string;
  to: string;
  by: UsageDimension;
  model?: string | null | undefined;
}

/** 存储层分组的一行：标签由用例层取。任务标题、成员名字的几列只在按任务、按成员时有。 */
export interface UsageAggregate extends UsageTotals {
  key: string | null;
  category: UsageCategory;
  kind: UsageRowKind | null;
  taskId: string | null;
  sessionId: string | null;
  /** 对话的道（chat 对话、delegate 代批席位）和删了没有：写标签用。 */
  lane: 'chat' | 'delegate' | null;
  deleted: number | null;
  workspaceId: string | null;
  taskTitle: string | null;
  role: string | null;
  seq: number | null;
  customName: string | null;
  /** 同一任务里这个角色有几个成员。 */
  sameRole: number | null;
}

export interface UsageStorePort {
  aggregate(query: UsageQuery): UsageAggregate[];
}
