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
 * 结果帧测量（measureResults）：在拷贝上（会升级拷贝的库，原目录不动）用服务同一份命令处理，算每个对话的 chat.get、每个任务的
 * task.get 的结果帧字节数；只报最大值、超过 512 KB 的个数和对应的编号，取不出来的报编号和错误码。
 * 对话量的是界面上打得开的（含归档的、代批席位），删了的只计数；任务量全部（工作任务和对话任务）。scope 里是各自的计数。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

/** 结果帧超过这么多字节的列出编号（离一帧的上限还有一半时就该看看）。 */
const RESULT_WARN_BYTES = 512 * 1024;
/** 对话任务的主会话（含归档的、代批席位）；删了的打不开（chat.get 按不存在拒绝），只计数不量。 */
const CONVERSATIONS = `SELECT ss.id FROM sessions ss JOIN subtasks s ON s.id = ss.subtask_id JOIN tasks t ON t.id = s.task_id
  WHERE ss.kind = 'main' AND ss.deleted_at IS NULL AND t.kind = 'conversation' ORDER BY ss.id`;
/** 量了什么（和 au12-check 的计数对得上）：对话按全部 / 删了 / 归档 / 代批席位分，任务按工作任务 / 对话任务分。 */
const SCOPE = `SELECT
  (SELECT count(*) FROM sessions WHERE kind = 'main') AS conversations,
  (SELECT count(*) FROM sessions WHERE kind = 'main' AND deleted_at IS NOT NULL) AS deleted,
  (SELECT count(*) FROM sessions WHERE kind = 'main' AND deleted_at IS NULL AND archived_at IS NOT NULL) AS archived,
  (SELECT count(*) FROM sessions WHERE kind = 'main' AND deleted_at IS NULL AND lane = 'delegate') AS delegate,
  (SELECT count(*) FROM tasks WHERE kind <> 'conversation') AS workTasks,
  (SELECT count(*) FROM tasks WHERE kind = 'conversation') AS conversationTasks`;

/**
 * 结果帧测量：拷贝打开成服务用的库，用同一份命令处理（createHandlers）取 chat.get / task.get，按服务实际发的样子组帧算字节数。
 * deps：openStore、CoordinatorService、TaskService、createHandlers（命令行取构建产物，用例取源码）。只返回数字和编号。
 */
export async function measureResults(dataRoot, { openStore, CoordinatorService, TaskService, createHandlers }) {
  const work = mkdtempSync(join(tmpdir(), 'pd-result-measure-'));
  let store;
  try {
    openCopy(dataRoot, work).db.close();
    mkdirSync(join(work, 'backups'), { recursive: true });
    store = await openStore(work);
    // 只读这两条命令用不到的服务：任何调用都返回空。progress 也得是个函数：有成员的任务取进展时会调它（没在跑，返回空），
    // 以前这里把它留成 undefined，真实数据上有计划的对话、派出去的任务全报 TypeError（2026-12-09 打包前在设备上撞到，产品没事）
    const none = new Proxy({}, { get: (_, key) => (key === 'then' ? undefined : () => undefined) });
    const quiet = { publish: () => {}, log: () => {} };
    const coordinator = new CoordinatorService({ store, supervisor: none, ...quiet, now: () => Date.now() });
    const tasks = new TaskService({ store, supervisor: none, dataRoot: work, publish: quiet.publish });
    const handlers = createHandlers(store, tasks, none, none, coordinator, none, none, none, none, none, none, none, none, none, none, none, {});
    const measure = (command, ids, args) => {
      const stat = { count: 0, maxBytes: 0, maxId: null, over512KB: [], failed: [] };
      for (const id of ids) {
        try {
          const value = handlers[command](args(id));
          const bytes = Buffer.byteLength(`${JSON.stringify({ kind: 'result', id: 1, ok: true, value: value ?? null })}\n`);
          stat.count++;
          if (bytes > stat.maxBytes) Object.assign(stat, { maxBytes: bytes, maxId: id });
          if (bytes > RESULT_WARN_BYTES) stat.over512KB.push({ id, bytes });
        } catch (error) {
          // 没有错误码的（脚本或代码的错）带上错误类型名，好分清是数据打不开还是脚本自己坏了；不带消息正文
          stat.failed.push({ id, code: error?.code ?? `error:${error?.name ?? 'unknown'}` });
        }
      }
      return stat;
    };
    const ids = (sql) => store.db.all(sql).map((r) => r.id);
    return {
      scope: { ...store.db.get(SCOPE) },
      'chat.get': measure('chat.get', ids(CONVERSATIONS), (id) => ({ sessionId: id, limit: 100 })),
      'task.get': measure('task.get', ids('SELECT id FROM tasks ORDER BY id'), (id) => ({ taskId: id })),
    };
  } finally {
    store?.close();
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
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
  const dist = (path) => import(pathToFileURL(join(root, path)).href);
  const contracts = await dist('packages/contracts/dist/index.js');
  try {
    const { openStore } = await dist('packages/storage-sqlite/dist/index.js');
    const { CoordinatorService, TaskService } = await dist('packages/application/dist/index.js');
    const { createHandlers } = await dist('apps/local-service/dist/commands.js');
    const result = { ...checkFrames(resolve(data), contracts), results: await measureResults(resolve(data), { openStore, CoordinatorService, TaskService, createHandlers }) };
    const text = JSON.stringify(result, null, 2);
    if (opt('out')) writeFileSync(opt('out'), text);
    console.log(text);
    // 取不出来的对话或任务也算没过（以前只看事件，退出码照样是 0）
    const failed = result.results['chat.get'].failed.length + result.results['task.get'].failed.length;
    process.exit(result.unsendable > 0 || failed > 0 ? 1 : 0);
  } catch (error) {
    console.error(`失败：${error.message}`);
    process.exit(1);
  }
}
