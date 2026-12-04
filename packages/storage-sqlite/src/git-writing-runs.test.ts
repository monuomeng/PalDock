/** 撤回前看谁正在项目目录里写（AU-10）：从 runs_active 出发，按主键找快照。 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WRITING_RUNS_SQL } from './git-repository.js';
import { openStore, type Store } from './index.js';

let clock = Date.parse('2026-12-04T09:00:00.000Z');
let store: Store;
beforeEach(async () => {
  store = await openStore(':memory:', () => new Date((clock += 1000)));
});
afterEach(() => store.close());

function runIn(workspaceId: string, key: string) {
  const record = store.tasks.createTask({ workspaceId, title: key, goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: key }).record;
  const run = store.runs.createRun({ subtaskId: record.subtask.id, sessionId: record.session.id, runtime: 'claude' }).record;
  store.git.startSnapshot({ runId: run.id, workspaceId, branch: 'main', head: 'h', startTree: 't' });
  return run.id;
}
const setStatus = (runId: string, status: string) => store.db.run('UPDATE runs SET status = ? WHERE id = ?', status, runId);

describe('writingRunIds', () => {
  it('只列这个项目里快照没结束、Run 还没结束的（还不确定退出了的也算），按快照先后', () => {
    const a = store.tasks.ensureWorkspace('a', 'D:/a');
    const b = store.tasks.ensureWorkspace('b', 'D:/b');
    const first = runIn(a.id, 'first');
    const ended = runIn(a.id, 'ended');
    store.git.endSnapshot(ended, 't2');
    const done = runIn(a.id, 'done');
    setStatus(done, 'succeeded');
    const unsure = runIn(a.id, 'unsure');
    setStatus(unsure, 'unconfirmed');
    runIn(b.id, 'other');
    expect(store.git.writingRunIds(a.id)).toEqual([first, unsure]);
  });

  it('查询走 runs_active，再按主键找快照，不扫项目的全部快照', () => {
    const plan = store.db.raw
      .prepare(`EXPLAIN QUERY PLAN ${WRITING_RUNS_SQL}`)
      .all()
      .map((r) => String(r.detail));
    expect(plan.some((d) => d.includes('INDEX runs_active'))).toBe(true);
    expect(plan.some((d) => d.includes('INDEX sqlite_autoindex_run_snapshots_1 (run_id=?)'))).toBe(true);
  });
});
