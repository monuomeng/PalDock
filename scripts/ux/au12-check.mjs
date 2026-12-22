#!/usr/bin/env node
/**
 * AU-12 只读核对（装好以后在设备上跑，不耗额度）：
 *   node scripts/ux/au12-check.mjs --data D:\software\PalDockCache [--app D:\software\PalDock] [--days 30] [--out 结果.json]
 *
 * 只读：原目录里的 paldock.db（和留着的 -wal）只被复制到临时目录，读的是临时目录里的那份，读完删掉。直接用只读连接打开
 * WAL 库也会在原目录里建出 -shm / -wal（或改 -shm 的时间），所以不直接开原库。app.asar 和 backups 只读文件头和大小。
 * PalDock 开着时库在变，拷出来的可能不是一致的快照：脚本做 quick_check，不通过就报错；要准就在 PalDock 退出后跑。
 * 只输出数字：数据库版本、各表行数、备份（版本、大小）、app.asar 里的版本，以及用量页按项目的合计和直接用 SQL 算的逐项比对。
 * 不输出任何对话、任务、日志、提示词的正文，也不输出项目名和路径：项目用编号（按加入的先后）代替。
 * 要在 PalDock 仓库里、`pnpm build` 之后运行（用量页那段 SQL 取构建产物里的同一份）。
 */
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * 把数据目录里的库拷到 dir 下打开，原目录只读文件、不打开库（直接开原库，哪怕只读，也会在原目录建出 -shm / -wal 或改 -shm）。
 * 只拷库和留着的 -wal（-shm 是共享内存索引，打开的一方自己重建）；拷完 quick_check，不过就报错（PalDock 正在写时可能拷到一半）。
 * 调用方用完关掉、删掉 dir。返回打开的拷贝，和拷的时候原目录有没有 -wal 或 -shm（有就说明 PalDock 可能开着，快照不一定精确）。
 */
export function openCopy(dataRoot, dir) {
  const file = join(dataRoot, 'paldock.db');
  if (!existsSync(file)) throw new Error('数据目录里没有 paldock.db');
  const sidecars = existsSync(`${file}-wal`) || existsSync(`${file}-shm`);
  for (const suffix of ['', '-wal']) if (existsSync(file + suffix)) copyFileSync(file + suffix, join(dir, `paldock.db${suffix}`));
  const db = new DatabaseSync(join(dir, 'paldock.db'));
  // 校验本身也会抛（不是库、坏页）：抛之前先关，Windows 上开着的拷贝删不掉
  let ok = false;
  try {
    ok = Object.values(db.prepare('PRAGMA quick_check').get())[0] === 'ok';
  } catch (error) {
    db.close();
    throw new Error(`拷出来的库打不开：${error.message}`);
  }
  if (!ok) {
    db.close();
    throw new Error('拷出来的库校验不过（PalDock 可能正在写）：退出 PalDock 后再跑');
  }
  return { db, sidecars };
}

/** 用量比对的指标（用量页合计那几格）。 */
const METRICS = ['runs', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'costRuns'];

/**
 * 核对一个数据目录。UsageRepository 是用量页用的那份查询（命令行取构建产物，用例取源码）。
 * 返回的对象只有数字和编号。
 */
export function inspect(dataRoot, { appDir = null, days = 30, now = new Date(), UsageRepository, latestMigration = null }) {
  const work = mkdtempSync(join(tmpdir(), 'pd-au12-check-'));
  let db;
  try {
    const copy = openCopy(dataRoot, work);
    db = copy.db;
    const one = (sql, ...args) => db.prepare(sql).get(...args);
    const dbVersion = one('SELECT max(version) AS v FROM schema_migrations')?.v ?? 0;
    const tables = Object.fromEntries(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all()
        .map(({ name }) => [name, one(`SELECT count(*) AS n FROM "${name}"`).n]),
    );
    // 旧版本的库（恢复演练回到 35）没有后来加的列：按有没有这一列取
    const has = (table, col) => db.prepare(`PRAGMA table_info("${table}")`).all().some((c) => c.name === col);
    // 项目编号：按加入的先后；个人空间单独标出来
    const workspaces = db.prepare(`SELECT id, ${has('workspaces', 'kind') ? 'kind' : "'project' AS kind"} FROM workspaces ORDER BY created_at, id`).all();
    let n = 0;
    const numberOf = new Map(workspaces.map((w) => [w.id, w.kind === 'personal' ? '个人空间' : `项目${++n}`]));
    const counts = {
      projects: workspaces.filter((w) => w.kind !== 'personal').length,
      personalSpaces: workspaces.length - n,
      tasks: one(`SELECT count(*) AS n FROM tasks${has('tasks', 'kind') ? " WHERE kind <> 'conversation'" : ''}`).n,
      conversations: one("SELECT count(*) AS n FROM sessions WHERE kind = 'main'").n,
      approvals: tables.approvals ?? null,
      runs: tables.runs ?? null,
    };
    // 用量比对只在库已是当前版本时做（旧库没有用量那几列）
    const usage = UsageRepository && (latestMigration === null || dbVersion === latestMigration) ? compareUsage(db, UsageRepository, numberOf, days, now) : null;
    return { maybeRunning: copy.sidecars, dbVersion, latestMigration, upToDate: latestMigration === null ? null : dbVersion === latestMigration, counts, tables, backups: backupsOf(dataRoot), app: appDir ? appVersion(appDir) : null, usage };
  } finally {
    db?.close();
    rmSync(work, { recursive: true, force: true });
  }
}

/** 用量页（近 N 天、按项目）的合计和直接用 SQL 算的逐项比：两边都按项目把开工会 / 干活两类加起来。 */
function compareUsage(db, UsageRepository, numberOf, days, now) {
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1 - days).toISOString();
  const to = new Date(now.getTime() + 1).toISOString();
  const adapter = { all: (sql, ...args) => db.prepare(sql).all(...args), get: (sql, ...args) => db.prepare(sql).get(...args) };
  const page = new Map();
  for (const g of new UsageRepository(adapter).aggregate({ from, to, by: 'project' })) {
    const sum = page.get(g.key) ?? Object.fromEntries(METRICS.map((m) => [m, 0]));
    for (const m of METRICS) sum[m] += Number(g[m]);
    page.set(g.key, sum);
  }
  // 独立写的一份：不连成员、会话、快照，只按任务所在的项目加
  const direct = new Map(
    db
      .prepare(
        `SELECT t.workspace_id AS key, count(*) AS runs, coalesce(sum(r.input_tokens), 0) AS inputTokens, coalesce(sum(r.output_tokens), 0) AS outputTokens,
                coalesce(sum(r.cache_read_tokens), 0) AS cacheReadTokens,
                coalesce(sum(r.cache_write_tokens), 0) AS cacheWriteTokens, count(r.cost_usd) AS costRuns
           FROM runs r JOIN subtasks s ON s.id = r.subtask_id JOIN tasks t ON t.id = s.task_id
          WHERE r.started_at >= ? AND r.started_at < ? GROUP BY t.workspace_id`,
      )
      .all(from, to)
      .map((row) => [row.key, Object.fromEntries(METRICS.map((m) => [m, Number(row[m])]))]),
  );
  const keys = [...new Set([...page.keys(), ...direct.keys()])];
  const rows = keys.map((key) => {
    const a = page.get(key);
    const b = direct.get(key);
    const same = !!a && !!b && METRICS.every((m) => a[m] === b[m]);
    return { project: numberOf.get(key) ?? '已删除的项目', same, page: a ?? null, sql: b ?? null };
  });
  return { days, projects: rows.length, mismatched: rows.filter((r) => !r.same).length, rows };
}

/** backups 下的备份：从文件名取升级前的版本（paldock-v35-….db），只给版本和大小。 */
function backupsOf(dataRoot) {
  const dir = join(dataRoot, 'backups');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((name) => ({ name, match: /^paldock-v(\d+)-/.exec(name) }))
    .filter(({ match }) => match)
    .map(({ name, match }) => ({ fromVersion: Number(match[1]), bytes: statSync(join(dir, name)).size, modified: statSync(join(dir, name)).mtime.toISOString() }))
    .sort((a, b) => a.modified.localeCompare(b.modified));
}

/** 安装目录 resources\app.asar 里 package.json 的版本（读 asar 文件头，不解包）。 */
export function appVersion(appDir) {
  const asar = join(appDir, 'resources', 'app.asar');
  if (!existsSync(asar)) return { found: false };
  const fd = openSync(asar, 'r');
  try {
    const read = (offset, length) => {
      const buf = Buffer.alloc(length);
      readSync(fd, buf, 0, length, offset);
      return buf;
    };
    // 文件头：[4][头的 pickle 大小]，头的 pickle：[负载大小][字符串长度][JSON]；文件内容从 8 + 头大小开始
    const headerSize = read(4, 4).readUInt32LE(0);
    const jsonLength = read(12, 4).readUInt32LE(0);
    const entry = JSON.parse(read(16, jsonLength).toString('utf8')).files?.['package.json'];
    if (!entry) return { found: true, version: null };
    const pkg = JSON.parse(read(8 + headerSize + Number(entry.offset), entry.size).toString('utf8'));
    return { found: true, version: pkg.version ?? null };
  } finally {
    closeSync(fd);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (name) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : undefined);
  const data = opt('data');
  if (!data) {
    console.error('用法：node scripts/ux/au12-check.mjs --data <数据目录> [--app <安装目录>] [--days 30] [--out 结果.json]');
    process.exit(2);
  }
  const root = resolve(fileURLToPath(import.meta.url), '../../..');
  const dist = (path) => import(pathToFileURL(join(root, 'packages/storage-sqlite/dist', path)).href);
  const [{ UsageRepository }, { MIGRATIONS }] = await Promise.all([dist('usage-repository.js'), dist('index.js')]);
  try {
    const result = inspect(resolve(data), { appDir: opt('app') ? resolve(opt('app')) : null, days: Number(opt('days') ?? 30), UsageRepository, latestMigration: MIGRATIONS.at(-1).version });
    const text = JSON.stringify(result, null, 2);
    if (opt('out')) writeFileSync(opt('out'), text);
    console.log(text);
    process.exit(result.usage && result.usage.mismatched > 0 ? 1 : 0);
  } catch (error) {
    // 只打错误信息，不打堆栈里可能带的路径以外的内容
    console.error(`失败：${error.message}`);
    process.exit(1);
  }
}
