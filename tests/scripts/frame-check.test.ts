import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_FRAME_BYTES, SCHEMA_VERSION, ServerFrame } from '@paldock/contracts';
import { openStore } from '@paldock/storage-sqlite';
import { CoordinatorService, TaskService } from '@paldock/application';
import { createHandlers } from '../../apps/local-service/src/commands.js';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error 脚本是 .mjs，没有类型
import { checkFrames, measureResults } from '../../scripts/ux/frame-check.mjs';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('事件帧只读核对脚本', () => {
  it('列出过不了契约或超长的事件：只有类型、序号、字节数、字段路径和错误码，不带值；原目录不动', async () => {
    const data = mkdtempSync(join(tmpdir(), 'paldock-frame-check-'));
    dirs.push(data);
    const store = await openStore(data);
    const ws = store.tasks.ensureWorkspace('秘密项目名', join(data, 'repo'));
    const task = store.tasks.createTask({ workspaceId: ws.id, title: '不该出现的标题', goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'k' }).record;
    store.runs.createRun({ subtaskId: task.subtask.id, sessionId: task.session.id, runtime: 'codex', purpose: 'kickoff' });
    // 绕过 EventLog 直接写：一行过不了契约（attempt 为 0），一行超过一帧的上限
    const insert = `INSERT INTO events (aggregate_id, type, payload, schema_version, occurred_at) VALUES ('run_x', ?, ?, ${SCHEMA_VERSION}, '2026-12-04T03:02:12.000Z') RETURNING seq`;
    const bad = store.db.get<{ seq: number }>(insert, 'run.created', JSON.stringify({ subtaskId: 'sub_x', runtime: 'codex', attempt: 0 }))!.seq;
    const big = store.db.get<{ seq: number }>(insert, 'task.member_renamed', JSON.stringify({ memberId: 'x'.repeat(MAX_FRAME_BYTES) }))!.seq;
    store.close();
    const before = readdirSync(data).sort();

    const result = checkFrames(data, { ServerFrame, MAX_FRAME_BYTES });
    expect(result.unsendable).toBe(2);
    expect(result.bad).toEqual([
      { type: 'run.created', seq: bad, bytes: expect.any(Number), issues: ['event.payload.attempt:custom'] },
      { type: 'task.member_renamed', seq: big, bytes: expect.any(Number), issues: ['frame:too_large'] },
    ]);
    // 开工会那一轮的 run.created（attempt -1）现在合法
    expect(result.types['run.created'].count).toBe(2);
    expect(JSON.stringify(result)).not.toMatch(/秘密项目名|不该出现的标题|xxxx/);
    expect(readdirSync(data).sort()).toEqual(before);
  });

  it('结果帧测量：每个对话的 chat.get、每个任务的 task.get 的字节数，只报最大值、超过 512 KB 的编号；原目录不动', async () => {
    const data = mkdtempSync(join(tmpdir(), 'paldock-result-measure-'));
    dirs.push(data);
    const store = await openStore(data);
    const ws = store.tasks.ensureWorkspace('秘密项目名', join(data, 'repo'));
    const small = store.coordinator.createMainSession(ws.id, '小对话').record;
    const big = store.coordinator.createMainSession(ws.id, '大对话').record;
    // 大对话：40 条各 20 KB 的消息（每条在一帧里封 32 KB，合计 800 KB 左右）
    for (let i = 0; i < 40; i++) store.messages.append(big.sessionId, 'assistant', `不该出现的正文${i}\n${'长'.repeat(7000)}`, null, null, null, null, null);
    store.messages.append(small.sessionId, 'user', '你好', null, null, null, null, null);
    // 归档的还打得开，要量；删了的打不开，只计数
    store.coordinator.setSessionArchived(small.sessionId, true);
    const gone = store.coordinator.createMainSession(ws.id, '删了的').record;
    store.coordinator.deleteMainSession(gone.sessionId);
    // 派出去的任务：取它时要算成员的进展（会调监管器的 progress）；量的时候监管器是空的，也得取得出来
    store.tasks.createTask({ workspaceId: ws.id, title: '不该出现的标题', goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'work' });
    store.close();
    const before = readdirSync(data).sort();

    const result = await measureResults(data, { openStore, CoordinatorService, TaskService, createHandlers });
    const chat = result['chat.get'];
    expect(chat).toMatchObject({ count: 2, maxId: big.sessionId, failed: [] }); // 归档的量了，删了的没量
    expect(chat.over512KB).toEqual([{ id: big.sessionId, bytes: chat.maxBytes }]);
    expect(chat.maxBytes).toBeLessThan(MAX_FRAME_BYTES);
    expect(result['task.get']).toMatchObject({ count: 4, failed: [] });
    expect(result.scope).toEqual({ conversations: 3, deleted: 1, archived: 1, delegate: 0, workTasks: 1, conversationTasks: 3 });
    expect(JSON.stringify(result)).not.toMatch(/秘密项目名|不该出现的正文|不该出现的标题|小对话/);
    expect(readdirSync(data).sort()).toEqual(before);
  });
});
