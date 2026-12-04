import type { AttentionItem, AttentionKind, AttentionOptions } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';

/**
 * 「等你」的口径（AU-17 对话左栏、AU-18 待我处理共用这一处）：
 * - 步骤 s 在等你：阻塞；或在交付关口等你（审阅关口到了你这里，AU-00 的未达成、卡住；单子任务交付后等你验收）。
 *   计划里的步骤刚交付、还没进审阅（关口为空）和助手审阅中都不算。
 * - 任务 w 在等你：有这样的步骤、执行状态待确认的 Run、待批的审批，等你确认的计划，开工会等你答（AU-13；成员在问、等协调助手作答时不算），
 *   或有在等你的「需要你做」卡片（E1），或（评估开关开着时）有等你判定的 @（AU-10）。协调助手的通知不算。
 * - 对话在等你：另外还有这个对话里在等你的卡片（不管是协调助手发的还是节点交的）。
 * 每一项都从任务出发按索引找：subtasks_by_task、runs_by_subtask、approvals_by_run、plans 的 (task_id, revision) 唯一索引。
 */
const STEP_NEEDS_YOU = (s: string) => `(${s}.status = 'blocked' OR (${s}.status = 'review' AND (${s}.gate_stage = 'human' OR (${s}.gate_stage IS NULL AND ${s}.plan_id IS NULL))))`;
const STEP_STUCK = (s: string) => `(${s}.status = 'blocked' OR (${s}.status = 'review' AND ${s}.gate_stage = 'human'))`;
/**
 * 等你判定的 @（AU-10）：还没判、宿主也判不了的：送达未知，或交到了但那一轮失败、被叫停（正常结束的宿主判为追问）。
 * 走 mentions_judging 部分索引（条件逐字一致）；和 application 的 awaitsUser 同一口径。
 */
const MENTION_NEEDS_YOU = (m: string) =>
  `(${m}.judgement = 'pending' AND (${m}.status = 'unknown' OR (${m}.status = 'delivered' AND EXISTS (SELECT 1 FROM runs r WHERE r.id = ${m}.target_run_id AND r.status IN ('failed', 'cancelled')))))`;
const TASK_NEEDS_YOU = (w: string, judging: boolean) => `(
  EXISTS (SELECT 1 FROM subtasks s WHERE s.task_id = ${w}.id AND ${STEP_NEEDS_YOU('s')})
  OR EXISTS (SELECT 1 FROM subtasks s JOIN runs r ON r.subtask_id = s.id WHERE s.task_id = ${w}.id AND r.status = 'unconfirmed')
  OR EXISTS (SELECT 1 FROM subtasks s JOIN runs r ON r.subtask_id = s.id JOIN approvals a ON a.run_id = r.id WHERE s.task_id = ${w}.id AND a.status = 'pending')
  OR EXISTS (SELECT 1 FROM plans p WHERE p.task_id = ${w}.id AND p.status = 'proposed')
  OR EXISTS (SELECT 1 FROM kickoffs k WHERE k.task_id = ${w}.id AND k.status = 'waiting_user')
  OR EXISTS (SELECT 1 FROM user_actions a WHERE a.status = 'open' AND a.task_id = ${w}.id)${judging ? `
  OR EXISTS (SELECT 1 FROM mentions m WHERE m.task_id = ${w}.id AND ${MENTION_NEEDS_YOU('m')})` : ''})`;

const sql = (judging: boolean) => ({
  // 在等你的对话：有没答的提问，或这个对话提出的任务（迁移 048 的来源列）有上面那几类事。对话不多，逐个对话按索引查
  waitingSessions: `
    SELECT ss.id
      FROM sessions ss
      JOIN subtasks cs ON cs.id = ss.subtask_id
     WHERE ss.kind = 'main' AND ss.lane = 'chat' AND ss.deleted_at IS NULL
       AND (EXISTS (SELECT 1 FROM approval_questions q WHERE q.session_id = ss.id AND q.status = 'open')
            OR EXISTS (SELECT 1 FROM user_actions a WHERE a.session_id = ss.id AND a.status = 'open')
            OR EXISTS (SELECT 1 FROM tasks w WHERE w.from_conversation_task_id = cs.task_id AND ${TASK_NEEDS_YOU('w', judging)}))`,
  // 视图里的条目，加上等你确认的计划（AU-18，在代码里合并，不改视图）；步骤条目只留在等你的（同上面的口径）。
  // 项目按任务主键找；步骤条目的 item_id 是最近一次 Run（没有 Run 时是子任务本身），按主键找回子任务；审批、执行状态待确认按 Run 主键找子任务。
  // 等确认的计划不多，按状态过滤整表读
  list: `
    WITH items AS (
      SELECT kind, item_id, task_id, run_id, title, reason, since, NULL AS session_id FROM attention_items
      UNION ALL
      SELECT 'plan', p.id, p.task_id, NULL, t.title, NULL, p.created_at, NULL FROM plans p JOIN tasks t ON t.id = p.task_id WHERE p.status = 'proposed'
      UNION ALL
      -- 开工会等你答（AU-13）：重复写一遍部分索引的条件，才走得上 kickoffs_open；原因写几个问题等你答
      SELECT 'kickoff', k.id, k.task_id, NULL, t.title,
             '开工前成员有 ' || (SELECT count(*) FROM kickoff_questions q WHERE q.kickoff_id = k.id AND q.ask_user = 1) || ' 个问题要你答，答完才开工',
             k.updated_at, NULL
        FROM kickoffs k JOIN tasks t ON t.id = k.task_id
       WHERE k.status IN ('asking', 'answering', 'waiting_user') AND k.status = 'waiting_user'
      UNION ALL
      -- 在等你的「需要你做」卡片（E1 3.3.1）：一张一行，原因写做完发回什么；在等的不多，扫 user_actions_open 部分索引
      SELECT 'user_action', a.id, a.task_id, a.run_id, a.title, '做完发回：' || a.send_back, a.created_at, a.session_id
        FROM user_actions a WHERE a.status = 'open'${judging ? `
      UNION ALL
      -- 等你判定的 @（AU-10）：一条 @ 一行，原因（等你判定 @谁 的那句…）在任务服务里按成员名补
      SELECT 'judgement', m.id, m.task_id, m.target_run_id, t.title, NULL, m.updated_at, NULL
        FROM mentions m JOIN tasks t ON t.id = m.task_id WHERE ${MENTION_NEEDS_YOU('m')}` : ''}
    )
    SELECT i.kind, i.item_id AS itemId, i.task_id AS taskId, i.run_id AS runId, i.title, i.reason, i.since, i.session_id AS sessionId, r.item_id IS NOT NULL AS read,
           t.workspace_id AS workspaceId, coalesce(${STEP_STUCK('u')}, 0) AS stuck,
           coalesce(u.id, CASE WHEN i.kind IN ('approval', 'unconfirmed_run') THEN (SELECT run.subtask_id FROM runs run WHERE run.id = i.run_id)
                                   WHEN i.kind = 'judgement' THEN (SELECT m.subtask_id FROM mentions m WHERE m.id = i.item_id) END) AS subtaskId
      FROM items AS i
      JOIN tasks t ON t.id = i.task_id
      LEFT JOIN subtasks u ON i.kind IN ('blocked', 'review') AND u.id = coalesce((SELECT run.subtask_id FROM runs run WHERE run.id = i.run_id), i.item_id)
      LEFT JOIN attention_reads AS r ON r.item_kind = i.kind AND r.item_id = i.item_id
     WHERE i.kind NOT IN ('blocked', 'review') OR ${STEP_NEEDS_YOU('u')}
     ORDER BY i.since`,
  markRead: `
    INSERT INTO attention_reads (item_kind, item_id, read_at) VALUES (?, ?, ?)
    ON CONFLICT (item_kind, item_id) DO NOTHING`,
});
const SQL = { plain: sql(false), judging: sql(true) } as const;

/**
 * 「待我处理」：列表由业务状态实时派生，只有已读单独存储。
 * 已读不改变待办本身；审批决定、验收完成或退回后，对应条目自然从视图消失。
 */
export class AttentionQueries {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  list({ judging = false }: AttentionOptions = {}): AttentionItem[] {
    return this.db.all<Omit<AttentionItem, 'read' | 'stuck' | 'sessionId'> & { read: number; stuck: number; sessionId: string | null }>(SQL[judging ? 'judging' : 'plain'].list).map(({ sessionId, ...row }) => ({
      ...row,
      ...(sessionId ? { sessionId } : {}),
      read: row.read === 1,
      stuck: row.stuck === 1,
    }));
  }

  /** 在等你的对话（会话 id）：左栏的点、切项目下拉里的数字都用它。 */
  waitingSessions({ judging = false }: AttentionOptions = {}): string[] {
    return this.db.all<{ id: string }>(SQL[judging ? 'judging' : 'plain'].waitingSessions).map((r) => r.id);
  }

  markRead(kind: AttentionKind, itemId: string): void {
    this.db.run(SQL.plain.markRead, kind, itemId, this.clock.iso());
  }
}
