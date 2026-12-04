import type { UsageAggregate, UsageDimension, UsageQuery, UsageStorePort } from '@paldock/contracts';
import type { Database } from './database.js';

const COLUMNS = ['kind', 'taskId', 'sessionId', 'workspaceId', 'taskTitle', 'lane', 'deleted', 'role', 'seq', 'customName', 'sameRole'] as const;

/** 每个维度按什么分组。模型取执行器回报的，没回报取配置的，都没有为 NULL（执行器默认）。 */
const KEY: Record<UsageDimension, string> = {
  project: 't.workspace_id',
  task: 't.id',
  member: 'r.member_id',
  role: 'coalesce(m.role, s.role)',
  executor: 'r.runtime',
  model: 'coalesce(l.model_reported, r.model)',
};

/** 任务行的种类：对话（主会话那条 kind = 'conversation' 的任务，协调助手的对话回合、代批回合挂在它下面）还是一般任务。 */
const KIND = (task: string) => `CASE ${task}.kind WHEN 'conversation' THEN 'conversation' ELSE 'task' END`;
/** 对话任务的主会话：还在的对话给 ID 点回去（代批席位、已删的不给），另给道和删了没有用来写标签。 */
const MAIN = (col: 'id' | 'lane' | 'deleted_at') =>
  `(SELECT ms.${col} FROM subtasks mx JOIN sessions ms ON ms.subtask_id = mx.id WHERE mx.task_id = t.id AND ms.kind = 'main')`;

/**
 * 除指标外每行另带的列（没列的为 NULL）：能点回去的任务 / 对话和项目，标签要用的任务标题、成员名字的几列。
 * 按成员：任务和项目取成员所在的任务（代批回合挂在代批席位的对话下，但成员是被审批那个任务的）；
 * 没有成员的分两行：对话里的协调助手回合，和改版前的任务 Run（跨任务，不给能点回去的）。
 */
const EXTRA: Partial<Record<UsageDimension, Partial<Record<(typeof COLUMNS)[number], string>>>> = {
  project: { workspaceId: 'min(t.workspace_id)' },
  task: {
    kind: KIND('t'),
    taskId: `CASE t.kind WHEN 'conversation' THEN NULL ELSE t.id END`,
    sessionId: `CASE WHEN t.kind = 'conversation' AND ${MAIN('lane')} = 'chat' AND ${MAIN('deleted_at')} IS NULL THEN ${MAIN('id')} END`,
    workspaceId: 't.workspace_id',
    taskTitle: 't.title',
    lane: `CASE t.kind WHEN 'conversation' THEN ${MAIN('lane')} END`,
    deleted: `CASE t.kind WHEN 'conversation' THEN ${MAIN('deleted_at')} IS NOT NULL END`,
  },
  member: {
    kind: `CASE WHEN r.member_id IS NULL THEN ${KIND('t')} ELSE ${KIND('mt')} END`,
    taskId: `CASE WHEN r.member_id IS NOT NULL AND mt.kind <> 'conversation' THEN mt.id END`,
    workspaceId: 'mt.workspace_id',
    taskTitle: 'mt.title',
    role: 'm.role',
    seq: 'm.seq',
    customName: 'm.custom_name',
    // 同一任务里这个角色有几个成员（只有一个时就叫角色名）；每个分组算一次，走 task_members 的 (task_id, role, seq) 唯一索引
    sameRole: '(SELECT count(*) FROM task_members x WHERE x.task_id = m.task_id AND x.role = m.role)',
  },
};

const column = (by: UsageDimension, c: (typeof COLUMNS)[number]) => `${EXTRA[by]?.[c] ?? 'NULL'} AS ${c}`;
/** 开工会那一轮（AU-13，迁移 054 的标记）、答复轮（AU-09 3b，迁移 064）各单独一类。 */
const CATEGORY = `CASE WHEN r.kickoff = 1 THEN 'kickoff' WHEN r.reply = 1 THEN 'reply' ELSE 'work' END`;

const METRICS = `count(*) AS runs, count(r.input_tokens) AS usageRuns,
  coalesce(sum(r.input_tokens), 0) AS inputTokens, coalesce(sum(r.output_tokens), 0) AS outputTokens,
  coalesce(sum(r.cache_read_tokens), 0) AS cacheReadTokens, coalesce(sum(r.cache_write_tokens), 0) AS cacheWriteTokens,
  sum(r.cost_usd) AS costUsd, count(r.cost_usd) AS costRuns`;

/**
 * 范围走 runs_by_start（045），其余按主键连；会话只在按角色时连，运行快照只在按模型或按模型筛时连。
 * 按 key、种类（没有成员的回合按对话 / 任务分两行）和分类（开工会那一轮，054 的 runs.kickoff）分组。
 */
const sql = (by: UsageDimension, byModel: boolean) => `
  SELECT ${KEY[by]} AS key, ${column(by, 'kind')}, ${CATEGORY} AS category, ${COLUMNS.slice(1).map((c) => column(by, c)).join(', ')}, ${METRICS}
    FROM runs r
    JOIN subtasks st ON st.id = r.subtask_id
    JOIN tasks t ON t.id = st.task_id
    LEFT JOIN task_members m ON m.id = r.member_id
    ${by === 'member' ? 'LEFT JOIN tasks mt ON mt.id = m.task_id' : ''}
    ${by === 'role' ? 'LEFT JOIN sessions s ON s.id = r.session_id' : ''}
    ${by === 'model' || byModel ? 'LEFT JOIN run_launches l ON l.run_id = r.id' : ''}
   WHERE r.started_at >= ?1 AND r.started_at < ?2 ${byModel ? `AND ${KEY.model} IS ?3` : ''}
   -- key、种类、分类（前三列）
   GROUP BY 1, 2, 3
   ORDER BY runs DESC, key, category DESC`;

/** 用量（AU-11）。 */
export class UsageRepository implements UsageStorePort {
  constructor(private readonly db: Database) {}

  aggregate(query: UsageQuery): UsageAggregate[] {
    const byModel = query.model !== undefined;
    const args = byModel ? [query.from, query.to, query.model ?? null] : [query.from, query.to];
    return this.db.all<UsageAggregate>(sql(query.by, byModel), ...args);
  }
}
