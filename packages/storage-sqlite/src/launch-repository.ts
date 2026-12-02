import { createHash } from 'node:crypto';
import type { NewRunLaunch, RunLaunchRecord, RunLaunchStorePort, LaunchSegment } from '@paldock/contracts';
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
    INSERT INTO run_launches (run_id, segments, requirement_version, runtime, model_configured, cwd, branch, head, created_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
    ON CONFLICT (run_id) DO UPDATE SET segments = ?2, requirement_version = ?3, runtime = ?4, model_configured = ?5, cwd = ?6, branch = ?7, head = ?8, created_at = ?9, model_reported = NULL`,
  model: `UPDATE run_launches SET model_reported = ? WHERE run_id = ?`,
  get: `
    SELECT run_id AS runId, segments, requirement_version AS requirementVersion, runtime, model_configured AS modelConfigured,
           model_reported AS modelReported, cwd, branch, head, created_at AS createdAt
      FROM run_launches WHERE run_id = ?`,
  // 按主键逐个取（json_each 展开哈希列表）
  bodies: `SELECT hash, body FROM prompt_blobs WHERE hash IN (SELECT value FROM json_each(?))`,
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
      this.db.run(SQL.upsert, input.runId, JSON.stringify(segments), input.requirementVersion, input.runtime, input.modelConfigured, input.cwd, input.branch, input.head, now);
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
}
