import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Database } from './database.js';
import { MIGRATIONS, migrate } from './migrations/index.js';
import { openStore, type Store } from './index.js';

let store: Store;
beforeEach(async () => (store = await openStore(':memory:')));
afterEach(() => store.close());

function seedRun(key: string) {
  const ws = store.tasks.ensureWorkspace('demo', `D:/demo-${key}`);
  const { subtask, session } = store.tasks.createTask({
    workspaceId: ws.id,
    title: '加记住我',
    goal: '实现记住我',
    role: 'developer',
    checkCommand: null,
    checkConfirmed: false,
    idempotencyKey: `key-${key}-0000`,
  }).record;
  return store.runs.createRun({ subtaskId: subtask.id, sessionId: session.id, runtime: 'codex' }).record;
}

const ROLE = '你是开发助手。'.repeat(200);
const launch = (runId: string, task: string) => ({
  runId,
  segments: [
    { kind: 'role' as const, body: ROLE },
    { kind: 'background' as const, body: null, note: '无', source: '项目规则 / 上次确认单' },
    { kind: 'task' as const, body: task },
    { kind: 'sent' as const, body: `${ROLE}\n${task}` },
  ],
  requirementVersion: 1,
  runtime: 'codex',
  modelConfigured: null,
  cwd: 'D:/demo',
  branch: 'main',
  head: 'abc123',
});

describe('运行快照（AU-03）', () => {
  it('分段存、按哈希去重：同一份角色说明两次运行只存一份；没下发的段写明原因', () => {
    const a = seedRun('a');
    const b = seedRun('b');
    store.launches.record(launch(a.id, '做 A'));
    store.launches.record(launch(b.id, '做 B'));
    const blobs = store.db.all<{ n: number }>(`SELECT count(*) AS n FROM prompt_blobs`)[0]!.n;
    // 角色说明 1 + 任务 2 + 整段 2
    expect(blobs).toBe(5);
    const got = store.launches.get(a.id)!;
    expect(got).toMatchObject({ runId: a.id, requirementVersion: 1, runtime: 'codex', modelConfigured: null, modelReported: null, cwd: 'D:/demo', branch: 'main', head: 'abc123' });
    expect(got.segments.map((s) => [s.kind, s.body?.slice(0, 7) ?? null, s.note ?? null])).toEqual([
      ['role', '你是开发助手。', null],
      ['background', null, '无'],
      ['task', '做 A', null],
      ['sent', '你是开发助手。', null],
    ]);
    expect(got.segments[1]).toMatchObject({ hash: null, source: '项目规则 / 上次确认单' });
  });

  it('写盘前脱敏：库里查不到原来的密钥', () => {
    const run = seedRun('c');
    store.launches.record(launch(run.id, '用这个 key 调接口：sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV'));
    expect(store.launches.get(run.id)!.segments[2]!.body).toBe('用这个 key 调接口：[已脱敏：密钥]');
    expect(store.db.all(`SELECT body FROM prompt_blobs WHERE body LIKE '%ABCDEFGHIJ%'`)).toEqual([]);
  });

  it('模型回报后补记；同一个 Run 重发时以最后发出去的为准，上一次回报的模型清掉，等重发的这次再报', () => {
    const run = seedRun('d');
    store.launches.record(launch(run.id, '第一次（续用会话失败）'));
    store.launches.setModelReported(run.id, 'gpt-5.1-codex');
    store.launches.record(launch(run.id, '换新会话重发'));
    const got = store.launches.get(run.id)!;
    expect(got.segments[2]!.body).toBe('换新会话重发');
    expect(got.modelReported).toBeNull();
    // 第一次那份任务说明和整段没人引用了：清掉；共用的角色说明还在
    expect(store.db.all(`SELECT hash FROM prompt_blobs WHERE body LIKE '%第一次（续用会话失败）%'`)).toEqual([]);
    expect(store.db.all(`SELECT hash FROM prompt_blobs WHERE body = ?`, ROLE)).toHaveLength(1);
    store.launches.setModelReported(run.id, 'gpt-5.1-codex-max');
    expect(store.launches.get(run.id)!.modelReported).toBe('gpt-5.1-codex-max');
  });

  it('改版前的运行没有快照', () => {
    expect(store.launches.get(seedRun('e').id)).toBeUndefined();
  });
  it('续用会话指向同一个原生会话里最近一次下发了角色说明的 Run；之前没记过的没有', () => {
    const a = seedRun('t1');
    const b = seedRun('t2');
    store.launches.record(launch(a.id, '第一轮'));
    store.launches.record({ ...launch(b.id, '第二轮'), segments: [{ kind: 'role', body: null, note: '沿用' }, { kind: 'sent', body: '第二轮' }] });
    for (const id of [a.id, b.id]) store.db.run(`UPDATE runs SET native_thread_id = 'thr_1' WHERE id = ?`, id);
    expect(store.launches.roleOrigin('thr_1')).toEqual({ runId: a.id, hash: store.launches.get(a.id)!.segments[0]!.hash });
    expect(store.launches.roleOrigin('thr_none')).toBeUndefined();
  });

  it('同一个原生会话里最近一次发出去的全文含标记的那份（重启后找回上次发过的偏好）；别的会话、没有标记的不算', () => {
    const runs = ['m1', 'm2', 'm3', 'm4'].map(seedRun);
    const sent = ['甲 标记A 一', '乙 标记B 二', '丙 没有标记', '丁 标记A 别的会话'];
    runs.forEach((r, i) => {
      store.launches.record({ ...launch(r.id, 'x'), segments: [{ kind: 'role', body: null, note: '沿用' }, { kind: 'sent', body: sent[i]! }] });
      store.db.run(`UPDATE runs SET native_thread_id = ?, started_at = ? WHERE id = ?`, i === 3 ? 'thr_other' : 'thr_1', `2026-12-18T00:00:0${i}.000Z`, r.id);
    });
    expect(store.launches.lastSentWith('thr_1', ['标记A', '标记B'])).toBe('乙 标记B 二');
    expect(store.launches.lastSentWith('thr_1', ['标记A'])).toBe('甲 标记A 一');
    expect(store.launches.lastSentWith('thr_1', ['标记C'])).toBeUndefined();
    expect(store.launches.lastSentWith('thr_none', ['标记A'])).toBeUndefined();
  });

  it('删对话：这个对话任务各次 Run 的快照和引用删掉；别的 Run 还在用的正文留着，没人引用的清掉', () => {
    const a = seedRun('del-a');
    const b = seedRun('del-b');
    store.launches.record(launch(a.id, '只有 A 说过的话'));
    store.launches.record(launch(b.id, '做 B'));
    store.launches.deleteForSubtask(store.runs.getRun(a.id)!.subtaskId);
    expect(store.launches.get(a.id)).toBeUndefined();
    expect(store.db.all(`SELECT run_id FROM prompt_blob_refs WHERE run_id = ?`, a.id)).toEqual([]);
    expect(store.db.all(`SELECT hash FROM prompt_blobs WHERE body LIKE '%只有 A 说过的话%'`)).toEqual([]);
    // 角色说明 B 还在用
    expect(store.launches.get(b.id)!.segments[0]!.body).toBe(ROLE);
    expect(store.db.all<{ n: number }>(`SELECT count(*) AS n FROM prompt_blobs`)[0]!.n).toBe(3);
  });
  it('升级到 038 时给 037 已有的快照补登引用', async () => {
    const db = Database.open(':memory:');
    await migrate(db, { migrations: MIGRATIONS.filter((m) => m.version < 38) });
    db.run('PRAGMA foreign_keys = OFF');
    db.run(`INSERT INTO prompt_blobs (hash, body, created_at) VALUES ('h1', '角色', 't'), ('h2', '任务', 't')`);
    const segments = JSON.stringify([{ kind: 'role', hash: 'h1' }, { kind: 'background', hash: null, note: '无' }, { kind: 'task', hash: 'h2' }]);
    db.run(`INSERT INTO run_launches (run_id, segments, runtime, created_at) VALUES ('r1', ?, 'codex', 't')`, segments);
    db.run('PRAGMA foreign_keys = ON');
    await migrate(db);
    expect(db.all(`SELECT hash, run_id FROM prompt_blob_refs ORDER BY hash`)).toEqual([
      { hash: 'h1', run_id: 'r1' },
      { hash: 'h2', run_id: 'r1' },
    ]);
    db.close();
  });
});
