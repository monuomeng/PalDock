import type { StorePort, UsageAggregate, UsageDimension, UsageQuery, UsageReport, UsageRow, UsageTotals } from '@paldock/contracts';
import { runtimeLabel } from '@paldock/domain';
import { memberName } from './members.js';
import type { NameOf } from './team-timeline.js';

/**
 * 用量（AU-11 数据层）：按时间范围、一个维度拆分，可按模型筛选；标签在这里取（项目名、任务标题、成员名、角色名）。
 * 成员按稳定成员 ID 分；改版前没记成员的 Run 单列「当时未记录成员」，不按推断归。
 */
export function usageReport(store: StorePort, input: UsageQuery, nameOf: NameOf): UsageReport {
  // 开始时间存的是 toISOString（带毫秒），范围按字符串比：两端先换成同一写法
  const query = { ...input, from: new Date(input.from).toISOString(), to: new Date(input.to).toISOString() };
  const groups = store.usage.aggregate(query);
  const label = labeler(store, query.by, nameOf);
  const rows: UsageRow[] = groups.map((g) => ({ ...totalsOf([g]), key: g.key, label: label(g), taskId: g.taskId, workspaceId: g.workspaceId, category: 'work' }));
  return { ...query, total: totalsOf(groups), rows };
}

function totalsOf(groups: readonly UsageAggregate[]): UsageTotals {
  const sum = (pick: (g: UsageAggregate) => number) => groups.reduce((n, g) => n + pick(g), 0);
  const costRuns = sum((g) => g.costRuns);
  return {
    runs: sum((g) => g.runs),
    usageRuns: sum((g) => g.usageRuns),
    inputTokens: sum((g) => g.inputTokens),
    outputTokens: sum((g) => g.outputTokens),
    cacheReadTokens: sum((g) => g.cacheReadTokens),
    cacheWriteTokens: sum((g) => g.cacheWriteTokens),
    // 缺金额的不算成 0：一次都没有金额就是 null
    costUsd: costRuns > 0 ? Math.round(sum((g) => g.costUsd ?? 0) * 1e6) / 1e6 : null,
    costRuns,
  };
}

function labeler(store: StorePort, by: UsageDimension, nameOf: NameOf): (g: UsageAggregate) => string {
  switch (by) {
    case 'project':
      return (g) => (g.key ? (store.tasks.getWorkspace(g.key)?.name ?? '已删除的项目') : '');
    case 'task':
      return (g) => g.taskTitle ?? '';
    case 'member': {
      // 角色名按角色取一次（成员分组可能有几千个）
      const roles = new Map<string, string>();
      const roleName = (role: string) => roles.get(role) ?? roles.set(role, nameOf(role)).get(role)!;
      return (g) =>
        g.key && g.role && g.seq ? `${memberName({ role: g.role, seq: g.seq, customName: g.customName }, g.sameRole ?? 1, roleName)} · ${g.taskTitle ?? ''}` : '当时未记录成员';
    }
    case 'role':
      return (g) => (g.key ? nameOf(g.key) : '当时未记录角色');
    case 'executor':
      return (g) => runtimeLabel(g.key ?? '');
    case 'model':
      return (g) => g.key ?? '执行器默认（没回报具体模型）';
  }
}
