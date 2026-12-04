import {
  PersistentEvent,
  SCHEMA_VERSION,
  type PersistentEvent as PersistentEventT,
  type PersistentEventBody,
} from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';

const INSERT = `
  INSERT INTO events (aggregate_id, type, payload, schema_version, occurred_at)
  VALUES (?, ?, ?, ?, ?)
  RETURNING seq`;

const SELECT_SINCE = `
  SELECT seq, aggregate_id, type, payload, schema_version, occurred_at
    FROM events
   WHERE seq > ?
   ORDER BY seq
   LIMIT ?`;

// seq 是 INTEGER PRIMARY KEY（rowid），max 直接取 B 树末端
const SELECT_HEAD = `SELECT coalesce(max(seq), 0) AS seq FROM events`;

interface EventRow {
  seq: number;
  aggregate_id: string;
  type: string;
  payload: string;
  schema_version: number;
  occurred_at: string;
}

/**
 * 持久事件日志。append 必须在调用方的事务里执行，与状态表更新同时提交；
 * 返回的完整事件直接用于广播，不再回查。
 */
export class EventLog {
  /**
   * 入库时过不了契约的事件序号。桌面收帧按同一份契约校验，过不了会断开连接（2026-12-04：开工会那一轮的 run.created），
   * 所以这些事件照样入库（状态已经变了，丢事件比界面少一条更糟），但不广播、补发时跳过。
   */
  readonly unsendable = new Set<number>();
  /** 过不了契约时记一笔（本地服务接到日志）：只有事件类型、序号、字段路径和错误码，不带字段的值。 */
  reportInvalid: (problem: string) => void = () => {};

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    /** 测试里打开（PALDOCK_STRICT_EVENTS=1，vitest.config 设）：过不了契约直接抛错，用例当场失败。 */
    private readonly strict = process.env.PALDOCK_STRICT_EVENTS === '1',
  ) {}

  append(aggregateId: string, body: PersistentEventBody): PersistentEventT {
    const occurredAt = this.clock.iso();
    const row = this.db.get<{ seq: number }>(INSERT, aggregateId, body.type, JSON.stringify(body.payload), SCHEMA_VERSION, occurredAt)!;
    const event: PersistentEventT = { schemaVersion: SCHEMA_VERSION, seq: row.seq, aggregateId, occurredAt, ...body };
    const checked = PersistentEvent.safeParse(event);
    if (!checked.success) {
      const problem = invalidText(body.type, row.seq, checked.error.issues);
      if (this.strict) throw new Error(`事件过不了契约：${problem}`);
      this.unsendable.add(row.seq);
      this.reportInvalid(problem);
    }
    return event;
  }

  headSeq(): number {
    return this.db.get<{ seq: number }>(SELECT_HEAD)!.seq;
  }

  /** 断线续拉：读库时再按契约校验一次，过不了的行（旧版本或损坏）跳过并报 reportInvalid，不让调用方抛错。 */
  since(afterSeq: number, limit: number): PersistentEventT[] {
    return this.page(afterSeq, limit).events;
  }

  /** 读一页：events 是过得了契约的，lastSeq 是这一页读到的最后一行（含跳过的），rows 是读到几行；补发按它往下翻。 */
  page(afterSeq: number, limit: number): { events: PersistentEventT[]; lastSeq: number; rows: number } {
    const rows = this.db.all<EventRow>(SELECT_SINCE, afterSeq, limit);
    const events = rows.flatMap((r) => {
      let payload: unknown;
      try {
        payload = JSON.parse(r.payload);
      } catch {
        this.reportInvalid(invalidText(r.type, r.seq, [{ path: ['payload'], code: 'json_parse' }]));
        return [];
      }
      const parsed = PersistentEvent.safeParse({ schemaVersion: r.schema_version, seq: r.seq, aggregateId: r.aggregate_id, occurredAt: r.occurred_at, type: r.type, payload });
      if (parsed.success) return [parsed.data];
      this.reportInvalid(invalidText(r.type, r.seq, parsed.error.issues));
      return [];
    });
    return { events, lastSeq: rows.at(-1)?.seq ?? afterSeq, rows: rows.length };
  }
}

/** 过不了契约的说明：事件类型、序号、每个问题的字段路径和错误码（不带值）。 */
export function invalidText(type: string, seq: number, issues: readonly { path: readonly PropertyKey[]; code: string }[]): string {
  return `${type} #${seq} ${issues.map((i) => `${i.path.map(String).join('.')}:${i.code}`).join(', ')}`;
}
