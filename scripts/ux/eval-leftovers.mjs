// 评估脚本跑完在执行器那边留下的会话怎么清（d-eval 和五个固定任务共用）。只有路径和条数进报告，不记会话内容。
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deleteProbeSessions } from '../../packages/runtime-claude/dist/steer-probe.js';
import { claudeProjectDir, ownsProjectKey, sessionIdsOf, toolNamesOf } from './d-eval-plan.mjs';

/**
 * Claude 的会话按会话 ID 删掉（和 AU-08 的 --delete-sessions 同一个办法），再删掉临时目录对应的项目目录：会话 ID 还没落库就被叫停的那几轮，
 * Claude Code 按工作目录分目录，这次的工作目录都在 work 下（名字带随机后缀，只属于这一次），目录名里带它的整个删掉，删之前把里面会话的工具名记下。
 * 名字不像这次的临时目录（不以 prefix 开头、太短）就不按目录名删，写明没删。
 * Codex：deleteCodex 为真时按 thread ID 删 sessions 和 archived_sessions 下的 rollout 文件；否则只写明留下几条、在哪个目录。
 */
export function cleanExecutorSessions({ dbFile, claudeDir, codexSessions, work, prefix, deleteCodex = false }) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  const threads = db.prepare('SELECT DISTINCT runtime, native_thread_id AS id FROM runs WHERE native_thread_id IS NOT NULL').all();
  db.close();
  // 编号不像会话 ID 的不删（拼进路径会删到别的东西；监督线程 2026-12-18 实测空编号删光了 projects），记几个
  const ids = (runtime) => sessionIdsOf(threads.filter((t) => t.runtime === runtime).map((t) => t.id), runtime);
  const { ok: claude, skipped: skippedClaude } = ids('claude');
  const deleted = claude.length ? deleteProbeSessions(claudeDir, claude) : 0;
  const projects = join(claudeDir, 'projects');
  const ours = claudeProjectDir(basename(work));
  const unlinked = [];
  const skipped = ownsProjectKey(ours, prefix) ? null : `临时目录名「${ours}」不像这次评估的（要以 ${prefix} 开头、至少 ${prefix.length + 6} 个字符），没有删 Claude 的项目目录`;
  for (const dir of !skipped && existsSync(projects) ? readdirSync(projects) : []) {
    if (!dir.includes(ours)) continue;
    for (const name of readdirSync(join(projects, dir)).filter((n) => n.endsWith('.jsonl'))) unlinked.push(toolNamesOf(readFileSync(join(projects, dir, name), 'utf8').split('\n'), 'claude'));
    rmSync(join(projects, dir), { recursive: true, force: true });
  }
  const { ok: codex, skipped: skippedCodex } = ids('codex');
  const codexOut = { dir: codexSessions, threadsLeft: codex.length, skippedIds: skippedCodex };
  if (deleteCodex) {
    let removed = 0;
    for (const sub of [codexSessions, join(dirname(codexSessions), 'archived_sessions')]) {
      for (const id of codex) {
        const file = findFile(sub, (name) => name.endsWith(`${id}.jsonl`), 3);
        if (file) rmSync(file, { force: true }), removed++;
      }
    }
    Object.assign(codexOut, { deletedFiles: removed, threadsLeft: codex.length - Math.min(removed, codex.length) });
  }
  return { claude: { dir: claudeDir, sessions: claude.length, skippedIds: skippedClaude, deletedFiles: deleted, unlinkedSessions: unlinked.length, unlinkedTools: unlinked, ...(skipped ? { unlinkedSkipped: skipped } : {}) }, codex: codexOut };
}

/** 在 dir 下往下找 depth 层，找第一个名字合 match 的文件。 */
export function findFile(dir, match, depth) {
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isFile() && match(entry.name)) return path;
    if (entry.isDirectory() && depth > 0) {
      const found = findFile(path, match, depth - 1);
      if (found) return found;
    }
  }
  return null;
}
