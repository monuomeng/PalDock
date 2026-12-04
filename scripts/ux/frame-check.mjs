#!/usr/bin/env node
/**
 * 只读核对：库里的持久事件能不能发到桌面（2026-12-04 开工会那一轮的 run.created 过不了契约，桌面断开后一直「IPC 未连接」）。
 *   node scripts/ux/frame-check.mjs --data D:\software\PalDockCache [--out 结果.json]
 * 要在 PalDock 仓库里、`pnpm build` 之后运行（契约取构建产物里的同一份）。
 *
 * 和 au12-check 一样只读：paldock.db（和留着的 -wal）拷到临时目录读拷贝，读完删掉，原目录不打开库。
 * 每一行事件按服务端实际发的样子组帧（{ kind: 'event', event } 加换行），过一遍桌面收帧用的 ServerFrame 和一帧的上限 MAX_FRAME_BYTES。
 * 只输出：各事件类型的条数和最大字节数；过不了的那几行的类型、序号、字节数、zod 报错的字段路径和错误码。不输出任何字段的值。
 * 命令结果帧桌面不校验内容（value 是 unknown），只可能超长：另外给出消息正文单条最大、单个对话合计最大的字节数（只有数字）。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openCopy } from './au12-check.mjs';

/** 核对一个数据目录。contracts 是 @paldock/contracts（命令行取构建产物，用例取源码）。 */
export function checkFrames(dataRoot, { ServerFrame, MAX_FRAME_BYTES }) {
  const work = mkdtempSync(join(tmpdir(), 'pd-frame-check-'));
  let db;
  try {
    const copy = openCopy(dataRoot, work);
    db = copy.db;
    const types = {};
    const bad = [];
    const rows = db.prepare('SELECT seq, aggregate_id, type, payload, schema_version, occurred_at FROM events ORDER BY seq').iterate();
    let total = 0;
    for (const r of rows) {
      total++;
      let payload;
      try {
        payload = JSON.parse(r.payload);
      } catch {
        bad.push({ type: r.type, seq: r.seq, bytes: null, issues: ['payload:json_parse'] });
        continue;
      }
      const event = { schemaVersion: r.schema_version, seq: r.seq, aggregateId: r.aggregate_id, occurredAt: r.occurred_at, type: r.type, payload };
      const frame = { kind: 'event', event };
      const bytes = Buffer.byteLength(`${JSON.stringify(frame)}\n`);
      const stat = (types[r.type] ??= { count: 0, maxBytes: 0 });
      stat.count++;
      stat.maxBytes = Math.max(stat.maxBytes, bytes);
      const parsed = ServerFrame.safeParse(frame);
      const issues = parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.map(String).join('.')}:${i.code}`);
      if (bytes > MAX_FRAME_BYTES) issues.push('frame:too_large');
      if (issues.length > 0) bad.push({ type: r.type, seq: r.seq, bytes, issues });
    }
    const one = (sql) => Number(Object.values(db.prepare(sql).get() ?? {})[0] ?? 0);
    const messages = {
      maxBodyBytes: one('SELECT coalesce(max(length(CAST(body AS BLOB))), 0) FROM messages'),
      maxSessionBytes: one('SELECT coalesce(max(n), 0) FROM (SELECT sum(length(CAST(body AS BLOB))) AS n FROM messages GROUP BY session_id)'),
    };
    return { maybeRunning: copy.sidecars, maxFrameBytes: MAX_FRAME_BYTES, events: total, unsendable: bad.length, bad, types, messages };
  } finally {
    db?.close();
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (name) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : undefined);
  const data = opt('data');
  if (!data) {
    console.error('用法：node scripts/ux/frame-check.mjs --data <数据目录> [--out 结果.json]');
    process.exit(2);
  }
  const root = resolve(fileURLToPath(import.meta.url), '../../..');
  const contracts = await import(pathToFileURL(join(root, 'packages/contracts/dist/index.js')).href);
  try {
    const result = checkFrames(resolve(data), contracts);
    const text = JSON.stringify(result, null, 2);
    if (opt('out')) writeFileSync(opt('out'), text);
    console.log(text);
    process.exit(result.unsendable > 0 ? 1 : 0);
  } catch (error) {
    console.error(`失败：${error.message}`);
    process.exit(1);
  }
}
