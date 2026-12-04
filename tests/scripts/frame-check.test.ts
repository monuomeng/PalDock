import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_FRAME_BYTES, SCHEMA_VERSION, ServerFrame } from '@paldock/contracts';
import { openStore } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error 脚本是 .mjs，没有类型
import { checkFrames } from '../../scripts/ux/frame-check.mjs';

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
});
