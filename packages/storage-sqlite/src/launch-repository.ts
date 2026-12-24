import { createHash } from 'node:crypto';
import type { LaunchSegment, LaunchSegmentRef, NewRunLaunch, RunLaunchRecord, RunLaunchStorePort } from '@paldock/contracts';
import { redact } from '@paldock/domain';
import type { Clock } from './clock.js';
import type { Database } from './database.js';

type Row = Omit<RunLaunchRecord, 'segments'> & { segments: string };
type StoredSegment = Omit<LaunchSegment, 'body'>;

const SQL = {
  // 同样的正文只存一份：哈希是主键，已有就跳过
  blob: `INSERT INTO prompt_blobs (hash, body, created_at) VALUES (?, ?, ?) ON CONFLICT (hash) DO NOTHING`,
  // 每个 Run 一份；同一个 Run 重发（续用会话失败后换新会话重试）时以最后真正发出去的为准，模型回报清空等这次重新报
  upsert: `
    INSERT INTO run_launches (run_id, segments, requirement_version, runtime, model_configured, cwd, branch, head, created_at, runtime_version, app_version)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
    ON CONFLICT (run_id) DO UPDATE SET segments = ?2, requirement_version = ?3, runtime = ?4, model_configured = ?5, cwd = ?6, branch = ?7, head = ?8, created_at = ?9, runtime_version = ?10, app_version = ?11, model_reported = NULL`,
  model: `UPDATE run_launches SET model_reported = ? WHERE run_id = ?`,
  get: `
    SELECT run_id AS runId, segments, requirement_version AS requirementVersion, runtime, model_configured AS modelConfigured,
           model_reported AS modelReported, cwd, branch, head, runtime_version AS runtimeVersion, app_version AS appVersion, created_at AS createdAt
      FROM run_launches WHERE run_id = ?`,
  // 按主键逐个取（json_each 展开哈希列表）
  bodies: `SELECT hash, body FROM prompt_blobs WHERE hash IN (SELECT value FROM json_each(?))`,
  // 引用表（038）：重发时整份换掉
  clearRefs: `DELETE FROM prompt_blob_refs WHERE run_id = ?`,
  ref: `INSERT OR IGNORE INTO prompt_blob_refs (hash, run_id) VALUES (?, ?)`,
  // 同一个原生会话里最近一次下发了角色说明的 Run（runs_by_thread；每个会话只有几十轮）
  roleOrigin: `
    SELECT l.run_id AS runId, json_extract(l.segments, '$[0].hash') AS hash
      FROM runs r JOIN run_launches l ON l.run_id = r.id
     WHERE r.native_thread_id = ? AND json_extract(l.segments, '$[0].kind') = 'role' AND json_extract(l.segments, '$[0].hash') IS NOT NULL
     ORDER BY r.started_at DESC, l.rowid DESC LIMIT 1`,
  // 同一个原生会话里最近一次发出去的全文含某个标记的（runs_by_thread；正文按主键取）
  lastSentWith: `
    SELECT b.body FROM runs r JOIN run_launches l ON l.run_id = r.id, json_each(l.segments) s
      JOIN prompt_blobs b ON b.hash = json_extract(s.value, '$.hash')
     WHERE r.native_thread_id = ? AND json_extract(s.value, '$.kind') = 'sent'
       AND EXISTS (SELECT 1 FROM json_each(?) m WHERE instr(b.body, m.value) > 0)
     ORDER BY r.started_at DESC, l.rowid DESC LIMIT 1`,
  // 删对话：这个对话任务各次 Run（runs_by_subtask）引用的正文先记下，删引用和快照，再删没人引用的正文（主键查引用）
  runsOf: `SELECT id FROM runs WHERE subtask_id = ?`,
  hashesOf: `SELECT DISTINCT hash FROM prompt_blob_refs WHERE run_id IN (SELECT value FROM json_each(?))`,
  dropRefs: `DELETE FROM prompt_blob_refs WHERE run_id IN (SELECT value FROM json_each(?))`,
  dropLaunches: `DELETE FROM run_launches WHERE run_id IN (SELECT value FROM json_each(?))`,
  dropOrphans: `DELETE FROM prompt_blobs WHERE hash IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM prompt_blob_refs r WHERE r.hash = prompt_blobs.hash)`,
} as const;

const hashOf = (body: string) => createHash('sha256').update(body).digest('hex');

/** 运行快照（AU-03）：正文写盘前脱敏、按哈希去重；快照只存各段的哈希。 */
export class LaunchRepository implements RunLaunchStorePort {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  record(input: NewRunLaunch): void {
    const now = this.clock.iso();
    this.db.transaction(() => {
      const segments: StoredSegment[] = input.segments.map(({ body, ...rest }) => {
        if (body === null) return { ...rest, hash: null };
        const clean = redact(body);
        const hash = hashOf(clean);
        this.db.run(SQL.blob, hash, clean, now);
        return { ...rest, hash };
      });
      this.db.run(SQL.upsert, input.runId, JSON.stringify(segments), input.requirementVersion, input.runtime, input.modelConfigured, input.cwd, input.branch, input.head, now, input.runtimeVersion ?? null, input.appVersion ?? null);
      // 重发时换掉引用：上一次引用、这次不再用、也没有别的 Run 用的正文一起清掉
      const previous = JSON.stringify(this.db.all<{ hash: string }>(SQL.hashesOf, JSON.stringify([input.runId])).map((h) => h.hash));
      this.db.run(SQL.clearRefs, input.runId);
      for (const { hash } of segments) if (hash) this.db.run(SQL.ref, hash, input.runId);
      this.db.run(SQL.dropOrphans, previous);
    });
  }

  setModelReported(runId: string, model: string): void {
    this.db.run(SQL.model, model.slice(0, 200), runId);
  }

  get(runId: string): RunLaunchRecord | undefined {
    const row = this.db.get<Row>(SQL.get, runId);
    if (!row) return undefined;
    const stored = JSON.parse(row.segments) as StoredSegment[];
    const hashes = stored.flatMap((s) => (s.hash ? [s.hash] : []));
    const bodies = new Map(this.db.all<{ hash: string; body: string }>(SQL.bodies, JSON.stringify(hashes)).map((b) => [b.hash, b.body]));
    return { ...row, segments: stored.map((s) => ({ ...s, body: s.hash ? (bodies.get(s.hash) ?? null) : null })) };
  }

  roleOrigin(nativeThreadId: string): LaunchSegmentRef | undefined {
    return this.db.get<LaunchSegmentRef>(SQL.roleOrigin, nativeThreadId);
  }

  lastSentWith(nativeThreadId: string, marks: readonly string[]): string | undefined {
    return this.db.get<{ body: string }>(SQL.lastSentWith, nativeThreadId, JSON.stringify(marks))?.body;
  }

  deleteForSubtask(subtaskId: string): void {
    this.db.transaction(() => {
      const runs = JSON.stringify(this.db.all<{ id: string }>(SQL.runsOf, subtaskId).map((r) => r.id));
      const hashes = JSON.stringify(this.db.all<{ hash: string }>(SQL.hashesOf, runs).map((h) => h.hash));
      for (const sql of [SQL.dropRefs, SQL.dropLaunches]) this.db.run(sql, runs);
      this.db.run(SQL.dropOrphans, hashes);
    });
  }
}
