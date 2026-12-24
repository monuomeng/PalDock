import type { Database } from './database.js';

/** 一次运行里能进诊断包的列：版本、状态、原因码、时间。没有目标、回复、路径和报错原文。 */
export interface DiagnosticRun {
  runId: string;
  taskId: string;
  role: string;
  executor: string;
  purpose: string;
  attempt: number;
  resumed: number;
  status: string;
  endCode: string | null;
  startedAt: string;
  endedAt: string | null;
  checkStatus: string | null;
  exitState: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  executorVersion: string | null;
  appVersion: string | null;
}

const SQL = {
  tables: `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'messages_fts%' ORDER BY name`,
  migrations: `SELECT version, applied_at AS at FROM schema_migrations ORDER BY version`,
  pages: `SELECT page_count * page_size AS bytes, freelist_count * page_size AS free FROM pragma_page_count, pragma_page_size, pragma_freelist_count`,
  // 先取最近的几条再连别的表：runs 按时间有索引（045）
  runs: `
    SELECT r.id AS runId, s.task_id AS taskId, s.role, r.runtime AS executor,
           CASE WHEN r.kickoff = 1 THEN 'kickoff' WHEN r.reply = 1 THEN 'reply' ELSE r.purpose END AS purpose,
           r.attempt, r.resumes_run_id IS NOT NULL AS resumed, r.status, r.end_code AS endCode, r.started_at AS startedAt, r.ended_at AS endedAt,
           x.check_status AS checkStatus, r.exit_state AS exitState, r.input_tokens AS inputTokens, r.output_tokens AS outputTokens,
           l.runtime_version AS executorVersion, l.app_version AS appVersion
      FROM (SELECT * FROM runs ORDER BY started_at DESC LIMIT ?) r
      JOIN subtasks s ON s.id = r.subtask_id
      LEFT JOIN run_results x ON x.run_id = r.id
      LEFT JOIN run_launches l ON l.run_id = r.id
     ORDER BY r.started_at DESC`,
} as const;

/** 诊断包要的几样（P6-06）：只读，只挑结构化的列。字符串由调用方再按取值过一遍，这里不保证。 */
export class DiagnosticQueries {
  constructor(private readonly db: Database) {}

  tableRows(): Record<string, number> {
    return Object.fromEntries(this.db.all<{ name: string }>(SQL.tables).map(({ name }) => [name, this.db.get<{ n: number }>(`SELECT count(*) AS n FROM "${name}"`)!.n]));
  }

  migrations(): { version: number; at: string }[] {
    return this.db.all(SQL.migrations);
  }

  size(): { bytes: number; free: number } {
    return this.db.get(SQL.pages)!;
  }

  runs(limit: number): DiagnosticRun[] {
    return this.db.all(SQL.runs, limit);
  }
}
