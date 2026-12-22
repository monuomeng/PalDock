#!/usr/bin/env node
/**
 * P5-14 记忆实机验收的只读核对（方案 /mnt/project-files/p5/p5-14-plan.md 第五节；监督审过才在设备上用）：
 *   node scripts/memory/p5-14-readonly.mjs --data D:\software\PalDockCache --projects "演示A,演示B" --since <ISO> --until <ISO> [--runs run_x,run_y] [--quote 第1步那句话] [--out D:\PalDock-verify\p5-14]
 *
 * 原库从头到尾不打开：库和留着的 -wal 复制到临时目录（不拷 -shm），读拷贝，读完删掉（和 AU-12 核对同一个 openCopy）。
 * 拷贝的 quick_check 不过就删掉再复制一次，还不过就停下报告。复制前后原目录那几个文件的名字、大小、修改时间照读到的报出来，
 * 不下「没变」的结论（PalDock 开着会自己写库）。
 * 只输出编号、状态、计数和布尔值：不读记忆的待写正文（memory_ops.payload）、候选的正文和原话；快照只报段的类别和哈希，
 * 提示词正文只在脚本里算有没有某个标题、里面出现的 mem_ 编号、第 1 步那句话的前 12 个字在不在，不出脚本。
 * 要在 PalDock 仓库里、`pnpm build` 之后运行（两个标题取构建好的 domain 包里的同一份）。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openCopy } from '../ux/au12-check.mjs';

const FILES = ['paldock.db', 'paldock.db-wal', 'paldock.db-shm'];
const QUOTE_CHARS = 12;
const MEM_ID = /mem_[0-9a-f-]{36}/g;

/** 原目录那几个文件读到的名字、大小、修改时间。 */
const look = (dataRoot) =>
  FILES.filter((f) => existsSync(join(dataRoot, f))).map((f) => {
    const s = statSync(join(dataRoot, f));
    return { name: f, size: s.size, mtime: s.mtime.toISOString() };
  });

/** 复制并打开拷贝；quick_check 不过就换个目录再复制一次。 */
function copyTwice(dataRoot) {
  let lastError;
  for (let i = 0; i < 2; i += 1) {
    const dir = mkdtempSync(join(tmpdir(), 'pd-p514-'));
    try {
      return { dir, db: openCopy(dataRoot, dir).db, attempts: i + 1 };
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      lastError = error;
    }
  }
  throw new Error(`复制两次都没拷到一致的库：${lastError.message}`);
}

/** 项目背景那一段的来源只报类别（「项目记忆（查询：…）」里带着任务目标的字）。 */
function sourceKind(source) {
  if (source === undefined || source === null) return null;
  if (source.startsWith('项目记忆（查询：')) return 'memory_query';
  if (source === '项目记忆') return 'memory_unavailable';
  if (source === '项目规则 / 上次确认单') return 'project_rules';
  return 'other';
}

/** 一段正文里能报的三样：有没有标题、出现的 mem_ 编号、那句话的前几个字在不在。 */
const facts = (body, title, quote) => ({
  hasTitle: body.includes(title),
  memIds: [...new Set(body.match(MEM_ID) ?? [])],
  ...(quote ? { quoteSeen: body.includes(quote) } : {}),
});

/**
 * 核对一个数据目录。titles 是 domain 包里的 MEMORY_LAYER_TITLE、MEMORY_BACKGROUND_TITLE（命令行取构建产物，用例取源码）。
 * 名字对上 0 个或多个项目就报错停下。返回的对象只有编号、状态、计数和布尔值。
 */
export function inspect(dataRoot, { projects, since, until, runs = [], quote = '' }, { MEMORY_LAYER_TITLE, MEMORY_BACKGROUND_TITLE }) {
  const before = look(dataRoot);
  const copy = copyTwice(dataRoot);
  const { db } = copy;
  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const head = quote ? [...quote].slice(0, QUOTE_CHARS).join('') : '';
  try {
    const workspaces = projects.map((name) => {
      const ids = all('SELECT id FROM workspaces WHERE name = ?', name).map((r) => r.id);
      if (ids.length !== 1) throw new Error(`项目名对上 ${ids.length} 个项目（要正好 1 个），停下`);
      return ids[0];
    });
    const inList = (n) => `(${Array.from({ length: n }, () => '?').join(', ')})`;
    const ws = inList(workspaces.length);
    const items = all(`SELECT id, workspace_id, kind, status, supersedes, source, channel, source_message_id, source_run_id, created_at FROM memory_items WHERE workspace_id IN ${ws} ORDER BY created_at, rowid`, ...workspaces);
    const ops = all(`SELECT seq, op, memory_id, state, attempts, last_error, created_at, done_at FROM memory_ops WHERE workspace_id IN ${ws} ORDER BY seq`, ...workspaces);
    const tombstones = all(`SELECT memory_id, workspace_id, forgotten_at, clean FROM memory_tombstones WHERE workspace_id IN ${ws} ORDER BY forgotten_at`, ...workspaces);
    const candidates = all(`SELECT id, workspace_id, kind, source_run_id, created_at, length(text) AS text_length FROM memory_candidates WHERE workspace_id IN ${ws} ORDER BY created_at`, ...workspaces);
    // 审计只取这几个项目的记忆编号（条目、墓碑、候选）、项目本身和给的那几轮：同一时间窗里别的项目的行不带出来
    const targets = [...new Set([...items.map((r) => r.id), ...tombstones.map((r) => r.memory_id), ...candidates.map((r) => r.id), ...workspaces, ...runs])];
    const audit = all(
      `SELECT at, actor, action, target, result FROM audit_log
        WHERE at BETWEEN ? AND ? AND (action LIKE 'memory.%' OR action IN ('mcp.memory_remember', 'mcp.memory_recall', 'mcp.memory_correct', 'mcp.memory_forget'))
          AND target IN ${inList(targets.length)} ORDER BY id`,
      since,
      until,
      ...targets,
    );
    const blob = (hash) => (hash ? (db.prepare('SELECT body FROM prompt_blobs WHERE hash = ?').get(hash)?.body ?? '') : '');
    const launches = runs.map((runId) => {
      const row = db.prepare('SELECT run_id, runtime, created_at, segments FROM run_launches WHERE run_id = ?').get(runId);
      if (!row) return { runId, found: false };
      const segments = JSON.parse(row.segments);
      const sent = segments.find((s) => s.kind === 'sent');
      const background = segments.find((s) => s.kind === 'background');
      return {
        runId,
        found: true,
        runtime: row.runtime,
        createdAt: row.created_at,
        segments: segments.map((s) => ({ kind: s.kind, source: sourceKind(s.source), hash: s.hash ?? null, ref: Boolean(s.ref), hasBody: Boolean(s.hash) })),
        // 协调那一轮：整段发出去的提示词里有没有「项目记忆」那一层
        sent: facts(blob(sent?.hash), MEMORY_LAYER_TITLE, head),
        // 成员那一步：单看项目背景那一段（只看整段分不清编号是哪一段的）
        ...(background ? { background: facts(blob(background.hash), MEMORY_BACKGROUND_TITLE, '') } : {}),
      };
    });
    return { before, copyAttempts: copy.attempts, dbVersion: Object.values(db.prepare('PRAGMA user_version').get())[0], workspaces, items, ops, tombstones, candidates, audit, launches };
  } finally {
    db.close();
    rmSync(copy.dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (name) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : undefined);
  const list = (name) => (opt(name) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const data = opt('data');
  if (!data || list('projects').length === 0 || !opt('since') || !opt('until')) {
    console.error('用法：node scripts/memory/p5-14-readonly.mjs --data <数据目录> --projects <项目名,项目名> --since <ISO> --until <ISO> [--runs <run,run>] [--quote <那句话>] [--out <目录>]');
    process.exit(2);
  }
  const root = resolve(fileURLToPath(import.meta.url), '../../..');
  const titles = await import(pathToFileURL(join(root, 'packages/domain/dist/index.js')).href);
  const out = opt('out') ?? 'D:\\PalDock-verify\\p5-14';
  try {
    const result = inspect(resolve(data), { projects: list('projects'), since: opt('since'), until: opt('until'), runs: list('runs'), quote: opt('quote') ?? '' }, titles);
    result.after = look(resolve(data));
    mkdirSync(out, { recursive: true });
    const file = join(out, `readonly-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    writeFileSync(file, JSON.stringify(result, null, 2));
    console.log(`写好了 ${file}；拷贝已删`);
  } catch (error) {
    console.error(`失败：${error.message}`);
    process.exit(1);
  }
}
