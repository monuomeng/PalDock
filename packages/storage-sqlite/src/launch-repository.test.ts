import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
    store.launches.setModelReported(run.id, 'gpt-5.1-codex-max');
    expect(store.launches.get(run.id)!.modelReported).toBe('gpt-5.1-codex-max');
  });

  it('改版前的运行没有快照', () => {
    expect(store.launches.get(seedRun('e').id)).toBeUndefined();
  });
});
