/**
 * 评估脚本删执行器会话（scripts/ux/eval-leftovers.mjs）：库里的编号不像会话 ID 的一个都不删（监督线程 2026-12-18 复审 dd796b8 A3：
 * 空编号在沙盒里删光了 Claude 的 projects、file-history、todos，Codex 那边 endsWith('.jsonl') 删到不相干的 rollout）。
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error 脚本是 .mjs，没有类型
import { cleanExecutorSessions } from '../../scripts/ux/eval-leftovers.mjs';

const root = mkdtempSync(join(tmpdir(), 'pd-leftovers-test-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('删执行器会话前核对编号', () => {
  it('空串、a、..、带斜杠的编号一个文件都不删，跳过的计数；像会话 ID 的照删', () => {
    const ours = '11111111-1111-4111-8111-111111111111';
    const other = '22222222-2222-4222-8222-222222222222';
    const claudeDir = join(root, 'claude');
    const codexSessions = join(root, 'codex', 'sessions');
    const userProject = join(claudeDir, 'projects', 'D--work-repo');
    for (const d of [userProject, join(claudeDir, 'todos'), join(claudeDir, 'file-history', other), join(codexSessions, '2026', '12', '18')]) mkdirSync(d, { recursive: true });
    writeFileSync(join(userProject, `${other}.jsonl`), '');
    writeFileSync(join(userProject, `${ours}.jsonl`), '');
    writeFileSync(join(claudeDir, 'todos', `${other}-agent-${other}.json`), '[]');
    writeFileSync(join(codexSessions, '2026', '12', '18', `rollout-2026-12-18T00-00-00-${other}.jsonl`), '');
    const dbFile = join(root, 'paldock.db');
    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE runs (runtime TEXT, native_thread_id TEXT)');
    const add = db.prepare('INSERT INTO runs VALUES (?, ?)');
    for (const [runtime, id] of [['claude', ''], ['claude', '..'], ['claude', 'a'], ['claude', 'x/y'], ['claude', ours], ['codex', ''], ['codex', '..'], ['codex', 'a\\b']]) add.run(runtime, id);
    db.close();

    const result = cleanExecutorSessions({ dbFile, claudeDir, codexSessions, work: join(root, 'pd-ft-Ab12Cd'), prefix: 'pd-ft-', deleteCodex: true });
    expect(result.claude).toMatchObject({ sessions: 1, skippedIds: 4, deletedFiles: 1 });
    expect(result.codex).toMatchObject({ skippedIds: 3, deletedFiles: 0, threadsLeft: 0 });
    expect(readdirSync(userProject)).toEqual([`${other}.jsonl`]);
    expect(readdirSync(join(claudeDir, 'todos'))).toEqual([`${other}-agent-${other}.json`]);
    expect(readdirSync(join(claudeDir, 'file-history'))).toEqual([other]);
    expect(readdirSync(join(codexSessions, '2026', '12', '18'))).toHaveLength(1);
  });
});
