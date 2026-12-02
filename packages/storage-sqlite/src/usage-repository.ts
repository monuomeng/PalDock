import type { UsageAggregate, UsageDimension, UsageQuery, UsageStorePort } from '@paldock/contracts';
import type { Database } from './database.js';

/** 每个维度按什么分组。模型取执行器回报的，没回报取配置的，都没有为 NULL（执行器默认）。 */
const KEY: Record<UsageDimension, string> = {
  project: 't.workspace_id',
  task: 't.id',
  member: 'r.member_id',
  role: 'coalesce(m.role, s.role)',
  executor: 'r.runtime',
  model: 'coalesce(l.model_reported, r.model)',
};

/**
 * 除指标外每行另带的列（没列的为 NULL）：能点回去的任务和项目，标签要用的任务标题、成员名字的几列。
 * 按任务、按成员的行属于一个任务（没记成员的那一行跨任务，不给）；按项目的行属于一个项目。
 */
const OWN_MEMBER = (expr: string) => `CASE WHEN r.member_id IS NULL THEN NULL ELSE ${expr} END`;
const EXTRA: Partial<Record<UsageDimension, Partial<Record<'taskId' | 'workspaceId' | 'taskTitle' | 'role' | 'seq' | 'customName' | 'sameRole', string>>>> = {
  project: { workspaceId: 'min(t.workspace_id)' },
  task: { taskId: 'min(t.id)', workspaceId: 'min(t.workspace_id)', taskTitle: 'min(t.title)' },
  member: {
    taskId: OWN_MEMBER('min(t.id)'),
    workspaceId: OWN_MEMBER('min(t.workspace_id)'),
    taskTitle: OWN_MEMBER('min(t.title)'),
    role: 'min(m.role)',
    seq: 'min(m.seq)',
    customName: 'min(m.custom_name)',
    // 同一任务里这个角色有几个成员（只有一个时就叫角色名）；每个分组算一次，走 task_members 的 (task_id, role, seq) 唯一索引
    sameRole: '(SELECT count(*) FROM task_members x WHERE x.task_id = m.task_id AND x.role = m.role)',
  },
};
const COLUMNS = ['taskId', 'workspaceId', 'taskTitle', 'role', 'seq', 'customName', 'sameRole'] as const;

const METRICS = `count(*) AS runs, count(r.input_tokens) AS usageRuns,
  coalesce(sum(r.input_tokens), 0) AS inputTokens, coalesce(sum(r.output_tokens), 0) AS outputTokens,
  coalesce(sum(r.cache_read_tokens), 0) AS cacheReadTokens, coalesce(sum(r.cache_write_tokens), 0) AS cacheWriteTokens,
  sum(r.cost_usd) AS costUsd, count(r.cost_usd) AS costRuns`;

/** 范围走 runs_by_start（045），其余按主键连；会话只在按角色时连，运行快照只在按模型或按模型筛时连。 */
const sql = (by: UsageDimension, byModel: boolean) => `
  SELECT ${KEY[by]} AS key, ${COLUMNS.map((c) => `${EXTRA[by]?.[c] ?? 'NULL'} AS ${c}`).join(', ')}, ${METRICS}
    FROM runs r
    JOIN subtasks st ON st.id = r.subtask_id
    JOIN tasks t ON t.id = st.task_id
    LEFT JOIN task_members m ON m.id = r.member_id
    ${by === 'role' ? 'LEFT JOIN sessions s ON s.id = r.session_id' : ''}
    ${by === 'model' || byModel ? 'LEFT JOIN run_launches l ON l.run_id = r.id' : ''}
   WHERE r.started_at >= ?1 AND r.started_at < ?2 ${byModel ? `AND ${KEY.model} IS ?3` : ''}
   GROUP BY 1
   ORDER BY runs DESC, key`;

/** 用量（AU-11）。 */
export class UsageRepository implements UsageStorePort {
  constructor(private readonly db: Database) {}

  aggregate(query: UsageQuery): UsageAggregate[] {
    const byModel = query.model !== undefined;
    const args = byModel ? [query.from, query.to, query.model ?? null] : [query.from, query.to];
    return this.db.all<UsageAggregate>(sql(query.by, byModel), ...args);
  }
}
