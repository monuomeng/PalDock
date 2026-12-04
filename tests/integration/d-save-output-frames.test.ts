/**
 * 一帧的上限（1 MiB）：save_output 最多 2 MB，要写的内容不能随审批详情整段回给界面（监督线程审 b0eccc5 之后）。
 * 走一遍「等批 → 待我处理 → 对话里的问题 → 任务详情 → 分段看全文 → 批准 → 写出」：每个结果都回得来（没有一帧超限），全文拼起来和写出的文件都和原文一致。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalCard, type OutputService } from '@paldock/application';
import { LocalService } from '@paldock/local-service';
import { IpcClient, createIpcPath, createToken } from '@paldock/platform';
import { CodexAdapter, MOCK_APP_SERVER_PATH } from '@paldock/runtime-codex';
import type { Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let root: string;
let service: LocalService | undefined;
const logs: string[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pd-output-frames-'));
  logs.length = 0;
});

afterEach(async () => {
  await service?.stop();
  service = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

describe('2 MB 的内容走完一遍，每一帧都在上限内', () => {
  it('等批 → 待我处理 → 对话 → 任务详情 → 看全文 → 批准 → 写出', async () => {
    const dataRoot = join(root, 'data');
    const outside = join(root, '点名的目录');
    mkdirSync(dataRoot);
    mkdirSync(join(root, 'repo'));
    // 中文和长行混着来：按字节、按行都超
    const lines: string[] = [];
    for (let i = 0, bytes = 0; bytes < 2_000_000; i++) {
      const line = `SELECT ${i} AS 第${i}行, '${'数据'.repeat(i % 7 === 0 ? 400 : 15)}';`;
      lines.push(line);
      bytes += Buffer.byteLength(line) + 1;
    }
    const big = lines.join('\n');
    expect(Buffer.byteLength(big)).toBeGreaterThan(1.9 * 1024 * 1024);
    expect(Buffer.byteLength(big)).toBeLessThanOrEqual(2 * 1024 * 1024);

    const ipcPath = createIpcPath(dataRoot);
    const token = createToken();
    service = await LocalService.start({ dataRoot, ipcPath, token, runtime: new CodexAdapter({ configuredPath: MOCK_APP_SERVER_PATH, extraEnv: { MOCK_CODEX_HOME: join(root, 'mock-home') } }), log: (m) => logs.push(m) });
    const client = new IpcClient(() => {});
    await client.connect(ipcPath, token);

    // 协调助手这一轮交了要存的内容（项目外，要批）：用服务自己的存储和输出服务，和 MCP 网关走的是同一个入口
    const inside = service as unknown as { store: Store; outputs: OutputService };
    const main = inside.store.coordinator.createMainSession(inside.store.tasks.ensureWorkspace('repo', join(root, 'repo')).id, '会话 1').record;
    const runId = inside.store.runs.createRun({ subtaskId: main.subtaskId, sessionId: main.sessionId, runtime: 'codex' }).record.id;
    const asked = inside.outputs.save(runId, { name: '大.sql', content: big, dir: outside });
    const approvalId = inside.store.outputs.get(asked.outputId)!.approvalId!;

    // 「待我处理」不列对话任务的审批，这一帧只要回得来；协调助手自己在等，宿主直接在对话里问
    await client.request('attention.list', {});
    const asking = async () => (await client.request('chat.get', { sessionId: main.sessionId, limit: 100 })).questions.flatMap((q) => q.items.map((i) => i.ref));
    await expect.poll(asking, { timeout: 10_000 }).toContain(approvalId);
    const detail = await client.request('task.get', { taskId: main.taskId });
    const approval = detail.runs!.flatMap((r) => r.approvals).find((a) => a.id === approvalId)!;
    expect(Buffer.byteLength(approval.detail!)).toBeLessThan(70 * 1024);
    expect(approval.detail).toMatch(/共 \d+ 字节，下面是前 \d+ 行；全文点「看全文」/);

    // 渠道卡片：文件名、路径、大小、sha256 前 8 位、开头几行，「全文请在桌面上看」
    const remote = approvalCard({ approval: inside.store.runs.getApproval(approvalId)!, remoteApprovalLevel: 'L1', workspaceName: 'repo', taskId: main.taskId, taskTitle: '会话 1' }, { deny: 'deny-token' }, null).lines.join('\n');
    expect(remote).toContain(`${join(outside, '大.sql')}（`);
    expect(remote).toContain(`sha256 ${sha(big).slice(0, 8)}），全文请在桌面上看`);
    expect(remote).toContain('SELECT 0 AS 第0行');
    expect(remote.length).toBeLessThan(2000);

    const parts: string[] = [];
    for (let offset: number | null = 0; offset !== null; ) {
      const chunk = await client.request('output.text', { approvalId, offset });
      parts.push(chunk.text);
      offset = chunk.next;
    }
    expect(parts.length).toBeGreaterThan(1);
    expect(sha(parts.join(''))).toBe(sha(big));

    await client.request('approval.decide', { approvalId, expectedVersion: approval.version, decision: 'allow_once' });
    await expect.poll(() => readFileSync(join(outside, '大.sql'), 'utf8'), { timeout: 5000 }).toBe(big);
    expect(logs.filter((l) => l.includes('ipc frame too large'))).toEqual([]);
    await client.close();
  });
});
